"""Offline unit tests for `scrylens.synergy_lab` (clone dedup, first-printing splits, Rung 0-2, Cold-Start, SLMV export)."""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

from scrylens.cards import load_oracle
from scrylens.synergy_lab import (
    ELSA,
    ColdStartProjector,
    ConditionalPopularityModel,
    CorrectedPPMISVD,
    DeckRecord,
    MechanicalSynergyV0,
    SparseEASE,
    build_card_content_features,
    build_leak_free_splits,
    deduplicate_clone_families,
    evaluate_model_4quadrant,
    load_deck_records,
    pack_slmv_bytes,
    paired_bootstrap_ci,
)
from scrylens.synergy_lab.models import card_keys_hash
from scrylens.tags import load_oracle_tags


def _make_synthetic_decks(n_cards: int) -> list[DeckRecord]:
    """Build 24 synthetic decks across 2 clear archetypes + 2 near-duplicate clones."""
    decks: list[DeckRecord] = []
    # Archetype A (WB, ci=5): commander 0 + cards 1..6
    for i in range(12):
        cards = tuple(sorted({0, 1, 2, 3, 4, 5, 6, 7 + (i % 3)}))
        decks.append(
            DeckRecord(
                deck_id=f"arch_a_{i}",
                commanders=(0,),
                cards=cards,
                nonland_cards=cards,
                ci_mask=1 | 4,
                author=f"user_a_{i % 6}",
                era_year=2024,
            )
        )
    # Archetype B (UB, ci=6): commander 2 + cards 5..11 (including card n_cards-1 as cold card)
    for i in range(10):
        c_list = {2, 5, 6, 7, 8, 9, 10}
        if i >= 6 and n_cards > 11:
            c_list.add(n_cards - 1)
        cards = tuple(sorted(c for c in c_list if c < n_cards))
        decks.append(
            DeckRecord(
                deck_id=f"arch_b_{i}",
                commanders=(2,),
                cards=cards,
                nonland_cards=cards,
                ci_mask=2 | 4,
                author=f"user_b_{i % 5}",
                era_year=2025,
            )
        )
    # Exact clone of arch_a_0 (should merge into 1 clone family!)
    decks.append(
        DeckRecord(
            deck_id="arch_a_clone",
            commanders=(0,),
            cards=decks[0].cards,
            nonland_cards=decks[0].nonland_cards,
            ci_mask=1 | 4,
            author="clone_user",
            is_precon=True,
            era_year=2024,
        )
    )
    return decks


def test_clone_deduplication_and_leak_free_first_printing_splits(sample_cache: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    decks = _make_synthetic_decks(len(cards))

    deduped, n_fam = deduplicate_clone_families(decks, jaccard_threshold=0.85, keep_one_per_family=True)
    # Clone deck must be collapsed, preferring non-precon representative
    assert len(deduped) < len(decks)
    assert n_fam == len(deduped)
    assert all(d.deck_id != "arch_a_clone" for d in deduped)

    # Mark last card's TRUE first printing as >= 2025-06-01 (even if its reprint date differs!)
    first_printings = {str(c.get("oracle_id") or ""): "2020-01-01" for c in cards}
    last_oid = str(cards[-1].get("oracle_id") or "")
    first_printings[last_oid] = "2025-11-15"

    splits = build_leak_free_splits(
        decks,
        cards,
        first_printings=first_printings,
        cold_cutoff_date="2025-06-01",
        val_frac=0.2,
        test_frac=0.2,
        seed=7,
    )
    assert splits.cold_card_mask[-1]
    assert not splits.cold_card_mask[0]

    # Zero author overlap across train / val / test!
    tr_auth = {d.author for d in splits.train if d.author}
    va_auth = {d.author for d in splits.val if d.author}
    te_auth = {d.author for d in splits.test if d.author}
    assert tr_auth.isdisjoint(va_auth)
    assert tr_auth.isdisjoint(te_auth)
    assert va_auth.isdisjoint(te_auth)


def test_synergy_lab_models_cold_start_and_slmv_export(sample_cache: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    tag_idx = load_oracle_tags(cache_dir=sample_cache)
    n_cards = len(cards)
    decks = _make_synthetic_decks(n_cards)

    cold_mask = np.zeros(n_cards, dtype=bool)
    cold_mask[-1] = True

    # 1. Clean MechanicalSynergyV0 (zero scraped user decks!)
    mech = MechanicalSynergyV0(dim=8).fit(cards, tag_idx, combos=None)
    assert mech.embeddings.shape[0] == n_cards
    sc_mech = mech.score_candidates([0, 1], ci_mask=1 | 2 | 4, exclude_idxs={0, 1})
    assert sc_mech.shape == (n_cards,)
    kh = card_keys_hash(cards)
    slmv = mech.export_slmv(kh)
    magic, ver, nrows, dim, kh_raw = struct.unpack_from("<4sIII12s", slmv, 0)
    assert (magic, ver, nrows, dim) == (b"SLMV", 1, n_cards, mech.embeddings.shape[1])
    assert kh_raw.decode("ascii").rstrip("\x00") == kh

    # 2. Rung 0: ConditionalPopularity
    pop = ConditionalPopularityModel().fit(decks, n_cards, cold_card_mask=cold_mask)
    assert pop.score_candidates([0], 1 | 4, set()).shape == (n_cards,)

    # 3. Rung 1: CI-Corrected PPMI-SVD
    ppmi = CorrectedPPMISVD(dim=6, min_support=2).fit(decks, n_cards, cold_card_mask=cold_mask)
    assert ppmi.embeddings.shape[0] == n_cards
    # Cold card must have 0 training count (zero temporal leakage!)
    assert ppmi.card_counts[-1] == 0
    assert not ppmi.warm_mask[-1]

    # 4. Rung 2a: SparseEASE
    ease = SparseEASE(l2_reg=10.0, min_support=2, top_k=6, keep_negatives=2).fit(
        decks, n_cards, cold_card_mask=cold_mask
    )
    assert ease.b_mat.shape == (n_cards, n_cards)
    assert ease.card_counts[-1] == 0
    # Diagonal of EASE weight matrix must be strictly zero
    assert np.allclose(ease.b_mat.diagonal(), 0.0)
    sc_ease = ease.score_candidates([0, 1], 1 | 4, {0, 1})
    assert sc_ease.shape == (n_cards,)

    # 5. Rung 2b: ELSA
    elsa = ELSA(dim=6, min_support=2, epochs=6, batch_size=8, seed=42).fit(
        decks, n_cards, cold_card_mask=cold_mask
    )
    assert elsa.embeddings.shape[0] == n_cards
    assert elsa.card_counts[-1] == 0

    # 6. Cold-Start Ridge Projector (both with-tags and no-tags!)
    for use_tags in (True, False):
        feats = build_card_content_features(cards, tag_idx=tag_idx, use_tags=use_tags, text_dim=8, tag_dim=4)
        assert feats.shape[0] == n_cards
        proj = ColdStartProjector(ridge_alpha=5.0, blend_tau=10.0).fit(
            feats, elsa.embeddings, elsa.card_counts, elsa.warm_mask
        )
        # Cold card gets a real non-zero projected embedding even though count==0!
        assert float(np.linalg.norm(proj.blended_all[-1])) > 0.01
        slmv_p = proj.export_slmv(kh)
        assert slmv_p[:4] == b"SLMV"

    # 7. 4-Quadrant evaluator + paired bootstrap CI
    ev_pop = evaluate_model_4quadrant(
        pop.score_candidates,
        decks[-6:],
        cards,
        known_commanders={0},
        cold_card_mask=cold_mask,
        seed=42,
    )
    ev_elsa = evaluate_model_4quadrant(
        elsa.score_candidates,
        decks[-6:],
        cards,
        known_commanders={0},
        cold_card_mask=cold_mask,
        seed=42,
    )
    assert ev_pop["n_eval_decks"] > 0
    assert set(ev_elsa["quadrants_rec20"].keys()) == {
        "known_cmdr__warm_cand",
        "known_cmdr__cold_cand",
        "new_cmdr__warm_cand",
        "new_cmdr__cold_cand",
    }
    mean_d, lo, hi = paired_bootstrap_ci(ev_elsa["_per_deck_ndcg20"], ev_pop["_per_deck_ndcg20"])
    assert lo <= mean_d <= hi


def test_load_deck_records_jsonl_and_slmv_packer(sample_cache: Path, tmp_path: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    jpath = tmp_path / "decks.jsonl"
    row = {
        "id": "d1",
        "author": "alice",
        "commanders": ["Tymna the Weaver", "Sakashima of a Thousand Faces"],
        "cards": ["Sol Ring", "Ominous Seas", "Gixian Puppeteer", "Lightning Bolt", "Island"],
    }
    jpath.write_text(json.dumps(row) + "\n", encoding="utf-8")
    loaded = load_deck_records(jpath, cards, min_nonland_cards=2)
    assert len(loaded) == 1
    # Lightning Bolt (Red) must be filtered out of Esper (WUB) deck; basic Island dropped
    bolt_idx = next(i for i, c in enumerate(cards) if c["name"] == "Lightning Bolt")
    assert bolt_idx not in loaded[0].cards
    assert loaded[0].ci_mask == (1 | 2 | 4)

    # pack_slmv_bytes sanity check
    raw = pack_slmv_bytes(np.eye(4, dtype=np.float32), card_keys_sha12="abcdef123456")
    assert raw[:4] == b"SLMV"


def test_audit_regressions_chronology_authors_and_affinities(sample_cache: Path, tmp_path: Path):
    """Regressions from Opus 5.6 audit: strict chronology requirement, Moxfield/Archidekt authors, and verified affinities."""
    import pytest

    from scrylens.synergy_lab.models import _MECHANICAL_TAG_AFFINITIES

    cards, _ = load_oracle(cache_dir=sample_cache, commander_legal_only=True)
    decks = _make_synthetic_decks(len(cards))

    # 1. Missing first_printings MUST fail loudly (never silently fall back to reprint released_at!)
    with pytest.raises(FileNotFoundError, match="first-printing"):
        build_leak_free_splits(decks, cards, first_printings={}, cold_cutoff_date="2025-06-01")

    # 2. Moxfield publicId + nested createdByUser.userName AND Archidekt dict owner extraction
    mox_and_arch = tmp_path / "mixed.json"
    mox_and_arch.write_text(
        json.dumps(
            [
                {
                    "publicId": "mox_abc123",
                    "createdByUser": {"userName": "AliceMox"},
                    "boards": {
                        "commanders": {"cards": {"c1": {"card": {"name": "Tymna the Weaver"}}}},
                        "mainboard": {
                            "cards": {
                                "m1": {"card": {"name": "Sol Ring"}},
                                "m2": {"card": {"name": "Ominous Seas"}},
                            }
                        },
                    },
                },
                {
                    "id": 9901,
                    "owner": {"id": 77, "username": "BobArch", "avatar": "x.png"},
                    "categories": [{"name": "Commander", "includedInDeck": True}],
                    "cards": [
                        {"categories": ["Commander"], "card": {"oracleCard": {"name": "Tymna the Weaver"}}},
                        {"categories": ["Ramp"], "card": {"oracleCard": {"name": "Sol Ring"}}},
                        {"categories": ["Draw"], "card": {"oracleCard": {"name": "Ominous Seas"}}},
                    ],
                },
            ]
        ),
        encoding="utf-8",
    )
    recs = load_deck_records(mox_and_arch, cards, min_nonland_cards=2)
    assert len(recs) == 2
    assert recs[0].deck_id == "mox_abc123"
    assert recs[0].author == "alicemox"
    assert recs[1].deck_id == "9901"
    assert recs[1].author == "bobarch"

    # 3. Every mechanical affinity slug in _MECHANICAL_TAG_AFFINITIES must be a valid non-empty slug
    assert len(_MECHANICAL_TAG_AFFINITIES) >= 50
    real_tags_path = Path.home() / ".cache" / "scrylens" / "oracle-tags.json"
    if real_tags_path.exists():
        real_tidx = load_oracle_tags(real_tags_path)
        bad = real_tidx.non_functional_slugs()
        for a, b, _w in _MECHANICAL_TAG_AFFINITIES:
            ra = real_tidx.resolve_slug(a)
            rb = real_tidx.resolve_slug(b)
            assert ra is not None and ra not in bad, f"Unresolved/non-functional affinity slug: {a!r}"
            assert rb is not None and rb not in bad, f"Unresolved/non-functional affinity slug: {b!r}"

