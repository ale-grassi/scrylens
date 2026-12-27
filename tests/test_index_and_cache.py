"""Offline tests for OracleTagIndex, CardSearchIndex, security/corruption resilience, and validation."""
from __future__ import annotations

import datetime
import json
from pathlib import Path

import numpy as np
import pytest

from scrylens import refresh as refresh_mod
from scrylens.cards import (
    build_card_search_texts,
    check_cache_freshness,
    normalize_self_name,
    parse_color_identity,
    validate_iso_date,
)
from scrylens.config import CachePaths, atomic_write_text
from scrylens.index import CardSearchIndex, rrf_fuse, tokenize_mtg
from scrylens.tags import load_oracle_tags


def test_oracle_tag_hierarchy_and_non_functional_filtering(sample_cache: Path):
    tidx = load_oracle_tags(cache_dir=sample_cache)
    assert tidx.resolve_slug("draw_matters") == "draw-matters"
    assert tidx.expand_tag("draw-matters") == {"draw-matters", "second-draw-matters"}
    assert tidx.ancestors_of_tag("second-draw-matters") == {"draw-matters"}
    assert tidx.hierarchy_leakage_slugs("draw-matters") == {"draw-matters", "second-draw-matters"}

    assert "cycle-mh3-mdfc-land" in tidx.non_functional_slugs()
    assert "cycle-mh3-mdfc-land" in tidx.tags_for_oid("oid-sink")
    assert "cycle-mh3-mdfc-land" not in tidx.functional_tags_for_oid("oid-sink")
    assert "spot-removal" in tidx.functional_tags_for_oid("oid-sink")


def test_tokenize_mtg_preserves_inflection_and_symbols():
    toks = tokenize_mtg("Whenever you draw a card, add {U}{B} and put a +1/+1 counter")
    assert "{u}" in toks and "{b}" in toks
    assert "+1/+1" in toks
    assert "draw" in toks and "draws" not in toks
    assert "whenever_you" in toks


def test_normalize_self_name_legendary_vs_nonlegendary():
    out = normalize_self_name("Sheoldred, the Apocalypse", "When Sheoldred enters, draw a card.", is_legendary=True)
    assert "CARDNAME" in out and "Sheoldred" not in out

    # Non-legendary sorcery "Destroy the Evidence" must NOT replace "Destroy" with CARDNAME!
    card = {
        "name": "Destroy the Evidence",
        "type_line": "Sorcery",
        "oracle_text": "Destroy target land.",
    }
    rich, _ = build_card_search_texts(card)
    assert "Destroy target land" in rich
    assert "CARDNAME target land" not in rich


def test_validation_helpers():
    assert parse_color_identity("wub") == {"W", "U", "B"}
    assert parse_color_identity("esper") == {"W", "U", "B"}
    assert parse_color_identity("sultai") == {"U", "B", "G"}
    assert parse_color_identity("five-color") == {"W", "U", "B", "R", "G"}
    assert parse_color_identity("colorless") == set()
    assert parse_color_identity("C") == set()
    with pytest.raises(ValueError, match="Invalid color identity"):
        parse_color_identity("notacolor")
    assert validate_iso_date("2025-01-01") == "2025-01-01"
    with pytest.raises(ValueError, match="Invalid date"):
        validate_iso_date("01/01/2025")


def test_atomic_write_preserves_symlink(tmp_path: Path):
    target = tmp_path / "real.json"
    target.write_text("old", encoding="utf-8")
    link = tmp_path / "link.json"
    link.symlink_to(target)
    atomic_write_text(link, "new")
    assert link.is_symlink()
    assert target.read_text(encoding="utf-8") == "new"


def test_rrf_fuse_deduplicates_within_channel():
    fused = rrf_fuse({"a": [1, 1, 2], "b": [2, 3]}, weights={"a": 1.0, "b": 1.0}, k=10)
    by_id = {idx: (sc, rks) for idx, sc, rks in fused}
    assert by_id[1][1] == {"a": 1}
    assert by_id[2][1] == {"a": 2, "b": 1}
    assert fused[0][0] == 2


def test_index_build_reload_zero_pickle_and_corrupt_svd_recovery(sample_cache: Path):
    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert "Black Lotus" not in sidx.name_to_idx
    assert "Bird Token" not in sidx.name_to_idx
    assert sidx.emb_svd is not None
    assert sidx.emb_potion is None

    # Warm reload keeps rich_texts lazy and preserves planeswalker loyalty + battle defense
    sidx2 = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx2._rich_texts is None
    jace_row = sidx2.format_card_row(sidx2.resolve_card("Jace, the Mind Sculptor"))
    fiora_row = sidx2.format_card_row(sidx2.resolve_card("Invasion of Fiora"))
    assert jace_row["stats"] == "L=3"
    assert fiora_row["stats"] == "D=4 // 3/6"
    assert fiora_row["layout_label"] == "transform"

    # Security: pickled object array in BGE cache MUST be rejected (never loaded with allow_pickle=True!)
    paths = CachePaths.from_dir(sample_cache)
    np.savez_compressed(
        paths.bge_cache,
        keys=np.asarray([sidx2.card_keys[0]], dtype=object),
        embs=np.ones((1, 8), dtype=np.float32),
    )
    assert sidx2._load_bge_cache(paths.bge_cache) == 0

    # Corrupt/truncated SVD file triggers clean automatic rebuild instead of crashing
    paths.svd_cache.write_bytes(b"corrupt-truncated-npy")
    sidx3 = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx3.emb_svd is not None
    assert sidx3.emb_svd.shape[0] == sidx3.n_cards


def test_rebuild_embeddings_custom_encoder_and_offline_fallback(sample_cache: Path, monkeypatch: pytest.MonkeyPatch):
    res = refresh_mod.rebuild_embeddings(
        cache_dir=sample_cache,
        force=True,
        potion_encoder=lambda texts: np.ones((len(texts), 16), dtype=np.float32),
    )
    assert res["rebuilt"] is True
    assert res["has_potion"] is True
    assert res["potion_shape"][1] == 16
    assert CachePaths.from_dir(sample_cache).potion_cache.exists()

    # Simulate model2vec installed but Hugging Face offline -> must fall back to SVD-192 cleanly
    import sys
    import types

    fake_m2v = types.ModuleType("model2vec")

    class _OfflineStaticModel:
        @staticmethod
        def from_pretrained(_name: str):
            raise OSError("Simulated offline Hugging Face failure")

    fake_m2v.StaticModel = _OfflineStaticModel  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "model2vec", fake_m2v)
    monkeypatch.setattr(refresh_mod, "has_model2vec", lambda: True)
    res_fb = refresh_mod.rebuild_embeddings(cache_dir=sample_cache, force=True)
    assert res_fb["rebuilt"] is True
    assert res_fb["has_potion"] is False
    assert "warning" in res_fb


def test_quality_tiebreak_protects_new_releases(sample_cache: Path):
    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    i_new = sidx.resolve_card("Recent Draw Token Maker")  # 2026, rk=12000 -> protected
    i_old = sidx.resolve_card("Deep Sleeper Draw Burn")   # 2018, rk=14500 -> unprotected
    i_pop = sidx.resolve_card("Ominous Seas")             # 2020, rk=1900  -> top
    ordered = sidx.quality_tiebreak_order([i_old, i_new, i_pop])
    assert ordered == [i_pop, i_new, i_old]


def test_cache_freshness_checks(sample_cache: Path):
    info = check_cache_freshness(warn=False, cache_dir=sample_cache)
    assert info["stale"] is False

    mp = sample_cache / "manifest.json"
    m = json.loads(mp.read_text(encoding="utf-8"))
    m["refreshed_at"] = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(days=10)).isoformat()
    mp.write_text(json.dumps(m), encoding="utf-8")
    with pytest.raises(RuntimeError):
        check_cache_freshness(max_age_days=7, strict=True, warn=False, cache_dir=sample_cache)
