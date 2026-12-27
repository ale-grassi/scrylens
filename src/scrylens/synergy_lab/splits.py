"""Source-agnostic deck loading, clone-family deduplication, first-printing temporal splits, and 4-quadrant evaluation."""
from __future__ import annotations

import hashlib
import json
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import numpy as np

from ..cards import base_name

_CI_BITS = {"W": 1, "U": 2, "B": 4, "R": 8, "G": 16}
_BASIC_LANDS = frozenset(
    {
        "plains",
        "island",
        "swamp",
        "mountain",
        "forest",
        "wastes",
        "snow-covered plains",
        "snow-covered island",
        "snow-covered swamp",
        "snow-covered mountain",
        "snow-covered forest",
        "snow-covered wastes",
    }
)


def ci_to_mask(colors: list[str] | set[str] | str) -> int:
    mask = 0
    for ch in colors:
        mask |= _CI_BITS.get(str(ch).upper(), 0)
    return mask


@dataclass
class DeckRecord:
    """Normalized Commander decklist mapped cleanly to canonical card indices."""

    deck_id: str
    commanders: tuple[int, ...]
    cards: tuple[int, ...]  # non-basic, in-CI mainboard + commander card indices (deduped)
    nonland_cards: tuple[int, ...]
    ci_mask: int
    author: str = ""
    is_precon: bool = False
    era_year: int = 2025
    clone_family_id: str = ""


@dataclass
class SplitResult:
    """Leak-free train / val / test deck splits + cold-start card mask."""

    train: list[DeckRecord]
    val: list[DeckRecord]
    test: list[DeckRecord]
    cold_card_mask: np.ndarray  # bool[n_cards]: True if true first printing >= cutoff_date
    known_commanders: set[int] = field(default_factory=set)
    clone_families_total: int = 0
    decks_before_dedup: int = 0
    decks_after_dedup: int = 0


def _build_card_lookup(cards: list[dict[str, Any]]) -> tuple[dict[str, int], dict[str, int], np.ndarray, np.ndarray]:
    oid_to_idx: dict[str, int] = {}
    name_to_idx: dict[str, int] = {}
    ci_masks = np.zeros(len(cards), dtype=np.uint8)
    is_land = np.zeros(len(cards), dtype=bool)
    for i, c in enumerate(cards):
        oid = c.get("oracle_id")
        if oid:
            oid_to_idx[str(oid)] = i
        nm = str(c["name"]).lower()
        name_to_idx[nm] = i
        name_to_idx.setdefault(base_name(nm), i)
        ci_masks[i] = ci_to_mask(c.get("color_identity") or [])
        tl_front = str(c.get("type_line") or "").split(" // ")[0]
        is_land[i] = "Land" in tl_front
    return oid_to_idx, name_to_idx, ci_masks, is_land


def _extract_author(raw: dict[str, Any]) -> str:
    for key in ("author", "createdByUserName"):
        val = raw.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip().lower()
    # Moxfield nested `createdByUser: {userName: ...}`
    cbu = raw.get("createdByUser")
    if isinstance(cbu, dict):
        for k in ("userName", "username", "name", "id"):
            v = cbu.get(k)
            if v:
                return str(v).strip().lower()
    # Archidekt `owner` (may be a string or a nested dict `{username, id, ...}`)
    owner = raw.get("owner")
    if isinstance(owner, str) and owner.strip():
        return owner.strip().lower()
    if isinstance(owner, dict):
        for k in ("username", "userName", "name", "id"):
            v = owner.get(k)
            if v:
                return str(v).strip().lower()
    return ""


def _extract_raw_deck_fields(raw: dict[str, Any], idx_fallback: int) -> dict[str, Any] | None:
    """Adapt standard JSONL, Archidekt, Moxfield, or holdout deck objects into a uniform dict."""
    if not isinstance(raw, dict):
        return None
    deck_id = str(raw.get("id") or raw.get("publicId") or raw.get("deck_id") or raw.get("slug") or f"deck_{idx_fallback}")
    author = _extract_author(raw)
    is_precon = bool(raw.get("is_precon") or raw.get("precon"))
    tags_raw = raw.get("tags") or raw.get("deck_tags") or []
    if isinstance(tags_raw, list) and any("precon" in str(t).lower() for t in tags_raw):
        is_precon = True

    cmdrs: list[str] = []
    main: list[str] = []

    if isinstance(raw.get("commanders"), list) and (
        isinstance(raw.get("cards"), list)
        or isinstance(raw.get("mainboard"), list)
        or isinstance(raw.get("main"), list)
    ):
        for c in raw["commanders"]:
            if isinstance(c, str):
                cmdrs.append(c)
            elif isinstance(c, dict) and c.get("name"):
                cmdrs.append(str(c["name"]))
        raw_main = (
            raw.get("cards")
            if isinstance(raw.get("cards"), list)
            else raw.get("mainboard")
            if isinstance(raw.get("mainboard"), list)
            else raw.get("main") or []
        )
        for c in raw_main:
            if isinstance(c, str):
                main.append(c)
            elif isinstance(c, dict):
                nm = c.get("name") or (c.get("card") or {}).get("name")
                if nm:
                    main.append(str(nm))
    elif isinstance(raw.get("boards"), dict):
        # Moxfield-style schema
        b = raw["boards"]
        for entry in ((b.get("commanders") or {}).get("cards") or {}).values():
            nm = (entry.get("card") or {}).get("name")
            if nm:
                cmdrs.append(str(nm))
        for entry in ((b.get("mainboard") or {}).get("cards") or {}).values():
            nm = (entry.get("card") or {}).get("name")
            if nm:
                main.append(str(nm))
    elif isinstance(raw.get("cards"), list):
        # Archidekt-style schema
        excl_cats = {
            str(cat.get("name", "")).lower()
            for cat in (raw.get("categories") or [])
            if isinstance(cat, dict) and cat.get("includedInDeck") is False
        }
        excl_cats.update({"maybeboard", "sideboard"})
        for entry in raw["cards"]:
            if not isinstance(entry, dict) or entry.get("deletedAt"):
                continue
            cats = [str(x).lower() for x in (entry.get("categories") or [])]
            if any(c in excl_cats for c in cats):
                continue
            card_obj = entry.get("card") or {}
            nm = (card_obj.get("oracleCard") or {}).get("name") or card_obj.get("name")
            if not nm:
                continue
            if any(c == "commander" for c in cats):
                cmdrs.append(str(nm))
            else:
                main.append(str(nm))
    else:
        return None

    return {
        "id": deck_id,
        "commanders": cmdrs,
        "main": main,
        "author": author,
        "is_precon": is_precon,
    }


def load_deck_records(
    source_path: Path | str,
    cards: list[dict[str, Any]],
    *,
    first_printings: dict[str, str] | None = None,
    min_nonland_cards: int = 15,
) -> list[DeckRecord]:
    """Load any supported JSON or JSONL deck corpus into clean, CI-validated `DeckRecord` items."""
    p = Path(source_path)
    raw_items: list[dict[str, Any]] = []
    if p.suffix.lower() == ".jsonl":
        with p.open("r", encoding="utf-8") as fh:
            for line in fh:
                s = line.strip()
                if s:
                    raw_items.append(json.loads(s))
    else:
        data = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(data, list):
            raw_items = data
        elif isinstance(data, dict):
            for key in ("decks", "items", "data"):
                if isinstance(data.get(key), list):
                    raw_items = data[key]
                    break

    _, name_to_idx, ci_masks, is_land = _build_card_lookup(cards)
    card_years = np.zeros(len(cards), dtype=np.int16)
    for i, c in enumerate(cards):
        oid = str(c.get("oracle_id") or "")
        fp = (first_printings or {}).get(oid) or str(c.get("released_at") or "2020-01-01")
        try:
            card_years[i] = int(fp[:4])
        except ValueError:
            card_years[i] = 2020

    records: list[DeckRecord] = []
    for k, raw in enumerate(raw_items):
        norm = _extract_raw_deck_fields(raw, k)
        if norm is None:
            continue
        cmdr_idxs: list[int] = []
        cmdr_ci = 0
        for nm in norm["commanders"]:
            low = nm.strip().lower()
            idx = name_to_idx.get(low) or name_to_idx.get(base_name(low))
            if idx is not None and idx not in cmdr_idxs:
                cmdr_idxs.append(idx)
                cmdr_ci |= int(ci_masks[idx])
        if not cmdr_idxs:
            continue

        all_set: set[int] = set(cmdr_idxs)
        nonland_set: set[int] = {i for i in cmdr_idxs if not is_land[i]}
        for nm in norm["main"]:
            low = nm.strip().lower()
            if low in _BASIC_LANDS:
                continue
            idx = name_to_idx.get(low) or name_to_idx.get(base_name(low))
            if idx is None:
                continue
            # Drop cards illegal in the commander's color identity
            if (int(ci_masks[idx]) & ~cmdr_ci) != 0:
                continue
            all_set.add(idx)
            if not is_land[idx]:
                nonland_set.add(idx)

        if len(nonland_set) < min_nonland_cards:
            continue
        max_yr = int(max(card_years[i] for i in all_set))
        records.append(
            DeckRecord(
                deck_id=norm["id"],
                commanders=tuple(sorted(cmdr_idxs)),
                cards=tuple(sorted(all_set)),
                nonland_cards=tuple(sorted(nonland_set)),
                ci_mask=cmdr_ci,
                author=norm["author"],
                is_precon=norm["is_precon"],
                era_year=max_yr,
            )
        )
    return records


def deduplicate_clone_families(
    decks: list[DeckRecord],
    *,
    jaccard_threshold: float = 0.85,
    keep_one_per_family: bool = True,
    seed: int = 42,
) -> tuple[list[DeckRecord], int]:
    """Cluster near-duplicate decks (Jaccard >= threshold on nonland sets) using banded MinHash LSH + exact verification."""
    n = len(decks)
    if n == 0:
        return [], 0

    rng = np.random.default_rng(seed)
    n_perm = 64
    n_bands = 16
    rows_per_band = n_perm // n_bands
    prime = (1 << 31) - 1
    a_coef = rng.integers(1, prime - 1, size=n_perm, dtype=np.int64)
    b_coef = rng.integers(0, prime - 1, size=n_perm, dtype=np.int64)

    card_sets = [frozenset(d.nonland_cards) for d in decks]
    buckets: dict[tuple[int, bytes], list[int]] = {}
    cand_pairs: set[tuple[int, int]] = set()

    for idx, cset in enumerate(card_sets):
        if not cset:
            continue
        arr = np.fromiter(cset, dtype=np.int64, count=len(cset))
        # (len(arr), n_perm) minhash signature
        hashes = (arr[:, None] * a_coef[None, :] + b_coef[None, :]) % prime
        sig = hashes.min(axis=0).astype(np.uint32)
        for band in range(n_bands):
            key = (band, sig[band * rows_per_band : (band + 1) * rows_per_band].tobytes())
            prev = buckets.setdefault(key, [])
            for other in prev:
                cand_pairs.add((other, idx) if other < idx else (idx, other))
            prev.append(idx)

    parent = list(range(n))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(x: int, y: int) -> None:
        rx, ry = find(x), find(y)
        if rx != ry:
            if rx < ry:
                parent[ry] = rx
            else:
                parent[rx] = ry

    for i, j in cand_pairs:
        si, sj = card_sets[i], card_sets[j]
        inter = len(si & sj)
        if inter == 0:
            continue
        uni = len(si) + len(sj) - inter
        if inter / uni >= jaccard_threshold:
            union(i, j)

    families: dict[int, list[int]] = {}
    for i in range(n):
        root = find(i)
        families.setdefault(root, []).append(i)

    out: list[DeckRecord] = []
    for root, members in sorted(families.items()):
        fam_id = f"fam_{root}"
        if keep_one_per_family:
            # Keep the most complete non-precon representative deterministically
            best = max(members, key=lambda idx: (0 if decks[idx].is_precon else 1, len(decks[idx].nonland_cards), -idx))
            d = decks[best]
            d.clone_family_id = fam_id
            out.append(d)
        else:
            for idx in members:
                d = decks[idx]
                d.clone_family_id = fam_id
                out.append(d)
    return out, len(families)


def build_leak_free_splits(
    decks: list[DeckRecord],
    cards: list[dict[str, Any]],
    *,
    first_printings: dict[str, str] | None = None,
    cold_cutoff_date: str = "2025-06-01",
    allow_missing_first_printings: bool = False,
    jaccard_threshold: float = 0.85,
    val_frac: float = 0.15,
    test_frac: float = 0.15,
    seed: int = 42,
) -> SplitResult:
    """Deduplicate clone families, group by author + clone family, and flag true first-printing cold cards."""
    decks_before = len(decks)
    deduped, n_families = deduplicate_clone_families(
        decks, jaccard_threshold=jaccard_threshold, keep_one_per_family=True, seed=seed
    )

    # Cold-start card mask based strictly on true FIRST printing date (never silently fall back to reprint dates!)
    fp_map = first_printings or {}
    covered = sum(1 for c in cards if str(c.get("oracle_id") or "") in fp_map)
    if not allow_missing_first_printings and (not fp_map or (cards and covered / len(cards) < 0.95)):
        raise FileNotFoundError(
            f"True first-printing chronology table is missing or incomplete ({covered}/{len(cards)} cards covered). "
            "Refusing to fall back to Scryfall `released_at` (reprint dates). "
            "Build it first with: scrylens refresh --with-chronology"
        )

    cold_mask = np.zeros(len(cards), dtype=bool)
    for i, c in enumerate(cards):
        oid = str(c.get("oracle_id") or "")
        fp_date = fp_map.get(oid) or (str(c.get("released_at") or "") if allow_missing_first_printings else "")
        if fp_date and fp_date[:10] >= cold_cutoff_date:
            cold_mask[i] = True

    # Group decks by author (if known) else clone_family_id so no user or clone spans train/val/test
    groups: dict[str, list[DeckRecord]] = {}
    for d in deduped:
        gkey = f"author:{d.author}" if d.author else f"fam:{d.clone_family_id or d.deck_id}"
        groups.setdefault(gkey, []).append(d)

    gkeys = sorted(groups.keys(), key=lambda g: hashlib.sha256(f"{seed}:{g}".encode()).hexdigest())
    train: list[DeckRecord] = []
    val: list[DeckRecord] = []
    test: list[DeckRecord] = []

    n_total = len(deduped)
    n_test_target = max(1, int(round(n_total * test_frac))) if n_total >= 3 else 0
    n_val_target = max(1, int(round(n_total * val_frac))) if n_total >= 5 else 0

    for g in gkeys:
        bucket = groups[g]
        if len(test) < n_test_target:
            test.extend(bucket)
        elif len(val) < n_val_target:
            val.extend(bucket)
        else:
            train.extend(bucket)

    known_cmdrs: set[int] = set()
    for d in train:
        known_cmdrs.update(d.commanders)

    return SplitResult(
        train=train,
        val=val,
        test=test,
        cold_card_mask=cold_mask,
        known_commanders=known_cmdrs,
        clone_families_total=n_families,
        decks_before_dedup=decks_before,
        decks_after_dedup=len(deduped),
    )


def _dcg_at_k(hits: np.ndarray, k: int) -> float:
    h = hits[:k]
    if not np.any(h):
        return 0.0
    discounts = 1.0 / np.log2(np.arange(2, len(h) + 2, dtype=np.float64))
    return float(np.dot(h.astype(np.float64), discounts))


def paired_bootstrap_ci(
    a_scores: list[float],
    b_scores: list[float],
    *,
    groups: list[str] | None = None,
    n_boot: int = 500,
    seed: int = 42,
) -> tuple[float, float, float]:
    """Paired bootstrap mean delta `(a - b)` and 95% confidence interval `(lo, hi)`.

    When `groups` (e.g. deck author IDs) is supplied, resamples at the group level so multiple decks
    from the same author do not artificially narrow confidence intervals.
    """
    if not a_scores or len(a_scores) != len(b_scores):
        return (0.0, 0.0, 0.0)
    diffs = np.asarray(a_scores, dtype=np.float64) - np.asarray(b_scores, dtype=np.float64)
    rng = np.random.default_rng(seed)
    if groups and len(groups) == len(diffs):
        by_g: dict[str, list[float]] = {}
        for g, dval in zip(groups, diffs, strict=True):
            by_g.setdefault(g, []).append(float(dval))
        g_vals = [np.asarray(v, dtype=np.float64) for v in by_g.values()]
        ng = len(g_vals)
        boot_means = np.empty(n_boot, dtype=np.float64)
        for bi in range(n_boot):
            sampled = rng.integers(0, ng, size=ng)
            tot = 0.0
            cnt = 0
            for gi in sampled:
                arr = g_vals[int(gi)]
                tot += float(arr.sum())
                cnt += len(arr)
            boot_means[bi] = tot / max(1, cnt)
    else:
        n = len(diffs)
        idx = rng.integers(0, n, size=(n_boot, n))
        boot_means = diffs[idx].mean(axis=1)
    lo, hi = np.percentile(boot_means, [2.5, 97.5])
    return (float(diffs.mean()), float(lo), float(hi))


def evaluate_model_4quadrant(
    model_score_fn: Callable[[list[int], int, set[int], int], np.ndarray],
    eval_decks: list[DeckRecord],
    cards: list[dict[str, Any]],
    *,
    known_commanders: set[int],
    cold_card_mask: np.ndarray,
    first_printings: dict[str, str] | None = None,
    holdout_frac: float = 0.25,
    staple_rank_cutoff: int = 500,
    seed: int = 42,
) -> dict[str, Any]:
    """Full-catalog ranking evaluation across all 4 quadrants (known/new cmdr × warm/cold cand) + popularity bands.

    For each held-out deck, holds out a deterministic 25% of non-commander nonland cards (always
    retaining all cold-start cards in the target set if present) and ranks ALL Commander-legal
    nonland cards within the deck's color identity.
    """
    n_cards = len(cards)
    ci_masks = np.zeros(n_cards, dtype=np.uint8)
    is_land = np.zeros(n_cards, dtype=bool)
    ranks = np.full(n_cards, 999999, dtype=np.int32)
    card_years = np.full(n_cards, 2020, dtype=np.int16)
    fp_map = first_printings or {}
    for i, c in enumerate(cards):
        ci_masks[i] = ci_to_mask(c.get("color_identity") or [])
        tl_front = str(c.get("type_line") or "").split(" // ")[0]
        is_land[i] = "Land" in tl_front
        rk = c.get("edhrec_rank")
        if rk is not None and int(rk) > 0:
            ranks[i] = int(rk)
        oid = str(c.get("oracle_id") or "")
        fp = fp_map.get(oid) or str(c.get("released_at") or "2020-01-01")
        try:
            card_years[i] = int(fp[:4])
        except ValueError:
            card_years[i] = 2020

    non_staple_mask = ranks > staple_rank_cutoff
    band_masks = {
        "staple_<=500": ranks <= 500,
        "mid_501_2500": (ranks > 500) & (ranks <= 2500),
        "niche_2501_8000": (ranks > 2500) & (ranks <= 8000),
        "deep_>8000": ranks > 8000,
    }

    rng = np.random.default_rng(seed)
    per_deck_ndcg20: list[float] = []
    per_deck_groups: list[str] = []
    per_deck_nonstaple_ndcg20: list[float] = []
    per_deck_nonstaple_groups: list[str] = []
    per_deck_rec20: list[float] = []
    per_deck_p25: list[float] = []

    quad_buckets: dict[str, list[float]] = {
        "known_cmdr__warm_cand": [],
        "known_cmdr__cold_cand": [],
        "new_cmdr__warm_cand": [],
        "new_cmdr__cold_cand": [],
    }
    band_rec20: dict[str, list[float]] = {k: [] for k in band_masks}

    for d in eval_decks:
        cmdr_set = set(d.commanders)
        pool = [i for i in d.nonland_cards if i not in cmdr_set]
        if len(pool) < 4:
            continue

        # Hold out cold cards + random warm sample so cold-start quadrant is faithfully measured
        cold_in_deck = [i for i in pool if cold_card_mask[i]]
        warm_in_deck = [i for i in pool if not cold_card_mask[i]]
        n_hold = max(2, int(round(len(pool) * holdout_frac)))
        perm = rng.permutation(len(warm_in_deck))
        n_warm_hold = max(1, n_hold - len(cold_in_deck)) if warm_in_deck else 0
        held_warm = [warm_in_deck[int(j)] for j in perm[:n_warm_hold]]
        held_set = set(cold_in_deck) | set(held_warm)
        seed_nonlands = [i for i in pool if i not in held_set]
        seed_idxs = list(d.commanders) + seed_nonlands
        if not held_set or not seed_idxs:
            continue

        excl = set(seed_idxs) | set(i for i in d.cards if is_land[i])
        valid = ((ci_masks & ~np.uint8(d.ci_mask)) == 0) & (~is_land)
        for ex in excl:
            valid[ex] = False

        # Compute observed era strictly from seed cards (never leak held-out target release years!)
        seed_era = int(max(card_years[i] for i in seed_idxs))
        scores = np.asarray(model_score_fn(seed_idxs, d.ci_mask, excl, seed_era), dtype=np.float32)
        if scores.shape != (n_cards,):
            raise ValueError(f"Expected score vector of shape ({n_cards},), got {scores.shape}")

        # Full-catalog top-25 over all legal in-CI nonland cards
        masked = np.where(valid, scores, -np.inf)
        k_top = min(25, int(np.sum(valid)))
        if k_top <= 0:
            continue
        top_part = np.argpartition(-masked, k_top - 1)[:k_top]
        top_ranked = top_part[np.argsort(-masked[top_part], kind="mergesort")]

        hits_all = np.array([1 if int(c) in held_set else 0 for c in top_ranked], dtype=np.int32)
        ideal_all = np.ones(min(len(held_set), 20), dtype=np.int32)
        ndcg20 = _dcg_at_k(hits_all, 20) / max(1e-12, _dcg_at_k(ideal_all, 20))
        rec20 = float(hits_all[:20].sum()) / max(1, len(held_set))
        p25 = float(hits_all[:25].sum()) / min(25, k_top)

        glabel = f"author:{d.author}" if d.author else f"deck:{d.deck_id}"
        per_deck_ndcg20.append(ndcg20)
        per_deck_groups.append(glabel)
        per_deck_rec20.append(rec20)
        per_deck_p25.append(p25)

        # Non-staple slice (reranking restricted to non-staple targets & non-staple candidates)
        held_ns = {i for i in held_set if non_staple_mask[i]}
        if held_ns:
            ns_valid = valid & non_staple_mask
            k_ns = min(20, int(np.sum(ns_valid)))
            if k_ns > 0:
                ns_masked = np.where(ns_valid, scores, -np.inf)
                ns_part = np.argpartition(-ns_masked, k_ns - 1)[:k_ns]
                ns_ranked = ns_part[np.argsort(-ns_masked[ns_part], kind="mergesort")]
                ns_hits = np.array([1 if int(c) in held_ns else 0 for c in ns_ranked], dtype=np.int32)
                ns_ideal = np.ones(min(len(held_ns), 20), dtype=np.int32)
                per_deck_nonstaple_ndcg20.append(_dcg_at_k(ns_hits, 20) / max(1e-12, _dcg_at_k(ns_ideal, 20)))
                per_deck_nonstaple_groups.append(glabel)

        # 4-Quadrant Recall@20 breakdown
        cmdr_known = any(c in known_commanders for c in d.commanders)
        c_prefix = "known_cmdr" if cmdr_known else "new_cmdr"
        top20_set = {int(x) for x in top_ranked[:20]}
        warm_targets = [i for i in held_set if not cold_card_mask[i]]
        cold_targets = [i for i in held_set if cold_card_mask[i]]
        if warm_targets:
            quad_buckets[f"{c_prefix}__warm_cand"].append(
                sum(1 for t in warm_targets if t in top20_set) / len(warm_targets)
            )
        if cold_targets:
            quad_buckets[f"{c_prefix}__cold_cand"].append(
                sum(1 for t in cold_targets if t in top20_set) / len(cold_targets)
            )

        # Popularity-band Recall@20 breakdown
        for bname, bmask in band_masks.items():
            btargets = [i for i in held_set if bmask[i]]
            if btargets:
                band_rec20[bname].append(sum(1 for t in btargets if t in top20_set) / len(btargets))

    def _mean(xs: list[float]) -> float:
        return round(float(sum(xs) / len(xs)), 4) if xs else 0.0

    return {
        "n_eval_decks": len(per_deck_ndcg20),
        "ndcg20": _mean(per_deck_ndcg20),
        "nonstaple_ndcg20": _mean(per_deck_nonstaple_ndcg20),
        "recall20": _mean(per_deck_rec20),
        "p25": _mean(per_deck_p25),
        "quadrants_rec20": {k: {"n": len(v), "rec20": _mean(v)} for k, v in quad_buckets.items()},
        "popularity_bands_rec20": {k: {"n": len(v), "rec20": _mean(v)} for k, v in band_rec20.items()},
        "_per_deck_ndcg20": per_deck_ndcg20,
        "_per_deck_groups": per_deck_groups,
        "_per_deck_nonstaple_ndcg20": per_deck_nonstaple_ndcg20,
        "_per_deck_nonstaple_groups": per_deck_nonstaple_groups,
    }
