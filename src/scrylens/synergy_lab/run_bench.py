"""Source-agnostic Synergy Lab benchmark runner (`python -m scrylens.synergy_lab.run_bench`)."""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Any

from ..cards import load_oracle
from ..chronology import load_first_printings
from ..combos import load_local_combos
from ..config import CachePaths
from ..tags import load_oracle_tags
from .models import (
    ELSA,
    ColdStartProjector,
    ConditionalPopularityModel,
    CorrectedPPMISVD,
    MechanicalSynergyV0,
    SparseEASE,
    build_card_content_features,
)
from .splits import (
    build_leak_free_splits,
    evaluate_model_4quadrant,
    load_deck_records,
    paired_bootstrap_ci,
)


def run_benchmark(
    decks_path: Path | str,
    *,
    cache_dir: Path | str | None = None,
    cold_cutoff_date: str = "2025-06-01",
    min_support: int = 3,
    dim: int = 96,
    seed: int = 42,
) -> dict[str, Any]:
    """Run full leak-free 4-quadrant synergy benchmark across Rung 0, Mechanical v0, PPMI, EASE, ELSA, and Cold-Start."""
    paths = CachePaths.from_dir(cache_dir)
    cards, _ = load_oracle(cache_dir=paths.root, commander_legal_only=True)
    tag_idx = load_oracle_tags(cache_dir=paths.root)
    first_printings = load_first_printings(cache_dir=paths.root)
    if not first_printings:
        raise FileNotFoundError(
            f"Missing true first-printing chronology table at {paths.first_printings_json}. "
            "Build it first with: scrylens refresh --with-chronology"
        )
    combos = load_local_combos(cards, cache_dir=paths.root)

    decks = load_deck_records(decks_path, cards, first_printings=first_printings)
    splits = build_leak_free_splits(
        decks,
        cards,
        first_printings=first_printings,
        cold_cutoff_date=cold_cutoff_date,
        seed=seed,
    )
    eval_set = splits.test if splits.test else splits.val
    n_cards = len(cards)

    # Fit models strictly on `splits.train` with cold cards masked out!
    timings: dict[str, float] = {}

    t0 = time.perf_counter()
    m_pop = ConditionalPopularityModel().fit(splits.train, n_cards, cold_card_mask=splits.cold_card_mask)
    timings["cond_pop"] = round(time.perf_counter() - t0, 2)

    t0 = time.perf_counter()
    m_mech = MechanicalSynergyV0(dim=dim).fit(
        cards, tag_idx, combos=combos, cold_card_mask=splits.cold_card_mask
    )
    timings["mech_v0"] = round(time.perf_counter() - t0, 2)

    t0 = time.perf_counter()
    m_ppmi = CorrectedPPMISVD(dim=dim, min_support=min_support).fit(
        splits.train, n_cards, cold_card_mask=splits.cold_card_mask
    )
    timings["ppmi_96"] = round(time.perf_counter() - t0, 2)

    t0 = time.perf_counter()
    m_ease = SparseEASE(min_support=min_support, top_k=32).fit(
        splits.train, n_cards, cold_card_mask=splits.cold_card_mask
    )
    timings["ease_32"] = round(time.perf_counter() - t0, 2)

    t0 = time.perf_counter()
    m_elsa = ELSA(dim=dim, min_support=min_support, epochs=12, seed=seed).fit(
        splits.train, n_cards, cold_card_mask=splits.cold_card_mask
    )
    timings["elsa_96"] = round(time.perf_counter() - t0, 2)

    # Cold-start projectors on top of PPMI-96 (strongest warm dense latent): BOTH with-tags and no-tags ablations!
    t0 = time.perf_counter()
    f_with_tags = build_card_content_features(
        cards, tag_idx=tag_idx, use_tags=True, svd_emb_path=paths.svd_cache, emb_keys_path=paths.emb_keys_cache
    )
    m_cold_tags = ColdStartProjector().fit(f_with_tags, m_ppmi.embeddings, m_ppmi.card_counts, m_ppmi.warm_mask)
    timings["ppmi_cold_with_tags"] = round(time.perf_counter() - t0, 2)

    t0 = time.perf_counter()
    f_no_tags = build_card_content_features(
        cards, tag_idx=tag_idx, use_tags=False, svd_emb_path=paths.svd_cache, emb_keys_path=paths.emb_keys_cache
    )
    m_cold_notags = ColdStartProjector().fit(f_no_tags, m_ppmi.embeddings, m_ppmi.card_counts, m_ppmi.warm_mask)
    timings["ppmi_cold_no_tags"] = round(time.perf_counter() - t0, 2)

    models = {
        "cond_pop": m_pop,
        "mech_v0": m_mech,
        "ppmi_96": m_ppmi,
        "ease_32": m_ease,
        "elsa_96": m_elsa,
        "ppmi_cold_with_tags": m_cold_tags,
        "ppmi_cold_no_tags": m_cold_notags,
    }

    results: dict[str, Any] = {}
    pop_ndcg: list[float] = []
    pop_ns_ndcg: list[float] = []
    for name, mdl in models.items():
        ev = evaluate_model_4quadrant(
            mdl.score_candidates,
            eval_set,
            cards,
            known_commanders=splits.known_commanders,
            cold_card_mask=splits.cold_card_mask,
            first_printings=first_printings,
            seed=seed,
        )
        if name == "cond_pop":
            pop_ndcg = ev["_per_deck_ndcg20"]
            pop_ns_ndcg = ev["_per_deck_nonstaple_ndcg20"]
        delta_all = paired_bootstrap_ci(
            ev["_per_deck_ndcg20"], pop_ndcg, groups=ev["_per_deck_groups"], seed=seed
        )
        delta_ns = paired_bootstrap_ci(
            ev["_per_deck_nonstaple_ndcg20"], pop_ns_ndcg, groups=ev["_per_deck_nonstaple_groups"], seed=seed
        )
        results[name] = {
            "fit_s": timings[name],
            "ndcg20": ev["ndcg20"],
            "nonstaple_ndcg20": ev["nonstaple_ndcg20"],
            "recall20": ev["recall20"],
            "p25": ev["p25"],
            "delta_vs_pop_ndcg20": [round(x, 4) for x in delta_all],
            "delta_vs_pop_nonstaple": [round(x, 4) for x in delta_ns],
            "quadrants_rec20": ev["quadrants_rec20"],
            "popularity_bands_rec20": ev["popularity_bands_rec20"],
        }

    return {
        "decks_before_dedup": splits.decks_before_dedup,
        "decks_after_dedup": splits.decks_after_dedup,
        "clone_families_total": splits.clone_families_total,
        "n_train": len(splits.train),
        "n_val": len(splits.val),
        "n_test": len(splits.test),
        "n_cold_cards": int(splits.cold_card_mask.sum()),
        "cold_cutoff_date": cold_cutoff_date,
        "models": results,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description="Run leak-free 4-quadrant Commander Synergy Lab benchmark.")
    ap.add_argument("--decks", required=True, type=Path, help="Authorized JSON or JSONL decklist corpus.")
    ap.add_argument("--cache-dir", default=None, help="Scryfall cache directory override.")
    ap.add_argument("--cold-cutoff", default="2025-06-01", help="True first-printing cold-start cutoff (YYYY-MM-DD).")
    ap.add_argument("--min-support", type=int, default=3, help="Min train deck count for warm vocab (default 3).")
    ap.add_argument("--dim", type=int, default=96, help="Embedding dimensionality (default 96).")
    ap.add_argument("--json", action="store_true", help="Emit JSON report.")
    args = ap.parse_args()

    rep = run_benchmark(
        args.decks,
        cache_dir=args.cache_dir,
        cold_cutoff_date=args.cold_cutoff,
        min_support=args.min_support,
        dim=args.dim,
    )
    if args.json:
        print(json.dumps(rep, indent=2))
        return

    print(
        f"=== Synergy Lab Benchmark | decks: {rep['decks_before_dedup']} -> {rep['decks_after_dedup']} deduped "
        f"(train={rep['n_train']}, val={rep['n_val']}, test={rep['n_test']}) | "
        f"cold cards (>={rep['cold_cutoff_date']}): {rep['n_cold_cards']:,} ==="
    )
    print(f"{'Model':<21} {'Fit(s)':>6} {'NDCG@20':>8} {'NS-NDCG':>8} {'Rec@20':>7} {'P@25':>7} {'ColdRec':>8} {'dNS [95% CI]':>22}")
    print("-" * 93)
    for name, m in rep["models"].items():
        q = m["quadrants_rec20"]
        cold_vals = [
            v["rec20"]
            for k, v in q.items()
            if k.endswith("__cold_cand") and v["n"] > 0
        ]
        cold_s = f"{sum(cold_vals) / len(cold_vals):8.4f}" if cold_vals else f"{'—':>8}"
        d_m, d_lo, d_hi = m["delta_vs_pop_nonstaple"]
        ci_s = f"{d_m:+.4f} [{d_lo:+.4f},{d_hi:+.4f}]"
        print(
            f"{name:<21} {m['fit_s']:>6.2f} {m['ndcg20']:>8.4f} {m['nonstaple_ndcg20']:>8.4f} "
            f"{m['recall20']:>7.4f} {m['p25']:>7.4f} {cold_s} {ci_s:>22}"
        )


if __name__ == "__main__":
    main()
