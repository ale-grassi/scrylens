"""Tests for Commander Synergy-128 runtime alignment, cold-start projection, RRF integration, and WASM parity."""
from __future__ import annotations

import hashlib
import json
import subprocess
from pathlib import Path

import numpy as np
import pytest

from scrylens.client import Scrylens
from scrylens.config import CachePaths
from scrylens.discovery import find_similar_cards, run_discovery
from scrylens.index import CardSearchIndex
from scrylens.synergy_model import (
    align_synergy_matrix,
    build_synergy_cache,
    validate_synergy_npz,
)
from scrylens.tags import load_oracle_tags


def _make_synthetic_synergy_npz(dest: Path, cards: list[dict], *, dim: int = 16, use_mlp: bool = True) -> str:
    """Build a valid synthetic `scrylens-synergy-v1` `.npz` (`allow_pickle=False`) for tests."""
    nonlands = [c for c in cards if "land" not in (c.get("type_line") or "").split(" // ")[0].lower()]
    warm = nonlands[: max(2, len(nonlands) - 2)]
    old_low = nonlands[len(warm) : len(warm) + 1]

    rng = np.random.default_rng(7)
    raw_vecs = rng.normal(size=(len(warm), dim)).astype(np.float32)
    raw_vecs /= np.maximum(1e-8, np.linalg.norm(raw_vecs, axis=1, keepdims=True))
    # Give card 0 and card 1 strong synergy alignment so commander-weighted queries rank card 1 highest
    raw_vecs[0] = np.eye(1, dim, 0, dtype=np.float32)[0]
    raw_vecs[1] = np.eye(1, dim, 0, dtype=np.float32)[0] * 0.96 + np.eye(1, dim, 1, dtype=np.float32)[0] * 0.28
    gains = np.linspace(0.85, 1.15, len(warm), dtype=np.float32)
    scaled = raw_vecs * gains[:, None]
    w_max = np.max(np.abs(scaled), axis=1)
    w_scale = np.where(w_max > 1e-12, w_max / 31.0, 1.0).astype(np.float32)
    w_q = np.clip(np.rint(scaled / w_scale[:, None]), -31, 31).astype(np.int8)

    lsa_terms = ["creature", "draw", "card", "opponent", "life", "enchantment", "token", "+1/+1"]
    top_kws = ["lifelink", "flying", "cycling", "partner"]
    top_subs = ["human", "cleric", "warlock", "wizard"]
    top_mentions = ["draw", "life", "token", "artifact"]
    frozen_tags = ["draw-matters", "burn", "ramp"]
    pot_dim = 8
    lsa_dim = 4
    f_dim = lsa_dim + pot_dim + 32 + (len(top_kws) + len(top_subs) + len(top_mentions)) + len(frozen_tags) + 2

    meta = {
        "format": "scrylens-synergy-v1",
        "model_kind": "infonce",
        "alpha_logp": 0.25,
        "temp": 0.07,
        "variant": "B",
        "steps": 5000,
        "release_masked": True,
        "warm_vec_includes_gain": True,
        "dim": dim,
        "beta_k": 8.0,
        "blend_tau": 0.0,
        "cold_rho": 0.55,
        "cold_rho_mult": 0.55,
        "old_low_rho": 0.42,
        "old_low_mult": 0.45,
        "training_cutoff": "2025-08-10",
        "n_train_decks": 1000,
        "n_warm_cards": len(warm),
        "n_old_low_support": len(old_low),
        "use_mlp": use_mlp,
        "feature_code_version": 2,
        "token_pattern": r"[a-z0-9\+\-/']+",
        "block_scales": {
            "lsa": 0.45,
            "potion": 0.45,
            "stats": 0.25,
            "meta": 0.35,
            "tags": 0.50,
            "has_tags": 0.25,
            "has_potion": 0.25,
        },
        "lsa_terms": lsa_terms,
        "top_kws": top_kws,
        "top_subs": top_subs,
        "top_mentions": top_mentions,
        "frozen_tags": frozen_tags,
    }
    payload: dict[str, np.ndarray] = {
        "meta_json": np.frombuffer(json.dumps(meta).encode("utf-8"), dtype=np.uint8),
        "warm_oracle_ids": np.asarray([c.get("oracle_id", c["name"]) for c in warm], dtype="U36"),
        "warm_vec_i8": w_q,
        "warm_vec_scale": w_scale,
        "warm_gains": gains,
        "warm_n_eff": np.full(len(warm), 100, dtype=np.int32),
        "low_sup_oracle_ids": np.asarray([c.get("oracle_id", c["name"]) for c in old_low], dtype="U36"),
        "lsa_idf": np.ones(len(lsa_terms), dtype=np.float32),
        "lsa_components_f16": rng.normal(scale=0.2, size=(lsa_dim, len(lsa_terms))).astype(np.float16),
        "tag_idf": np.ones(len(frozen_tags), dtype=np.float32),
        "ridge_w": rng.normal(scale=0.1, size=(f_dim, dim)).astype(np.float16),
        "ridge_b": np.zeros(dim, dtype=np.float32),
    }
    if use_mlp:
        payload["mlp_lin_w"] = rng.normal(scale=0.1, size=(dim, f_dim)).astype(np.float16)
        payload["mlp_lin_b"] = np.zeros(dim, dtype=np.float32)
        payload["mlp_fc1_w"] = rng.normal(scale=0.1, size=(12, f_dim)).astype(np.float16)
        payload["mlp_fc1_b"] = np.zeros(12, dtype=np.float32)
        payload["mlp_fc2_w"] = rng.normal(scale=0.1, size=(dim, 12)).astype(np.float16)
        payload["mlp_fc2_b"] = np.zeros(dim, dtype=np.float32)
    np.savez_compressed(dest, **payload)
    return hashlib.sha256(dest.read_bytes()).hexdigest()


def test_synergy_alignment_cold_start_no_potion_and_sha_check(sample_cache: Path, monkeypatch: pytest.MonkeyPatch):
    import scrylens.synergy_model as sm

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    paths = CachePaths.from_dir(sample_cache)
    sha = _make_synthetic_synergy_npz(paths.synergy_model_npz, sidx.cards, dim=16, use_mlp=True)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", sha)

    meta, got_sha = validate_synergy_npz(paths.synergy_model_npz, expected_sha256=sha)
    assert got_sha == sha
    assert meta["format"] == "scrylens-synergy-v1"
    with pytest.raises(ValueError, match="SHA-256 mismatch"):
        validate_synergy_npz(paths.synergy_model_npz, expected_sha256="0" * 64)

    # Align without Potion-32M (graceful no-potion fallback) and verify lands are strictly zeroed
    tag_idx = load_oracle_tags(paths.oracle_tags_json)
    mat, summary = align_synergy_matrix(sidx.cards, tag_idx, npz_path=paths.synergy_model_npz, potion_emb=None)
    assert mat.shape == (sidx.n_cards, 16)
    assert summary["has_potion"] is False
    assert summary["n_warm_matched"] >= 2
    assert summary["n_cold_projected"] >= 1
    assert summary["n_old_low"] == 1
    for i, c in enumerate(sidx.cards):
        tl = (c.get("type_line") or "").split(" // ")[0].lower()
        if "land" in tl:
            assert float(np.linalg.norm(mat[i])) == 0.0
        else:
            assert float(np.linalg.norm(mat[i])) > 0.1

    # Cache build + idempotent second call
    res1 = build_synergy_cache(cache_dir=sample_cache)
    assert res1["rebuilt"] is True
    res2 = build_synergy_cache(cache_dir=sample_cache)
    assert res2["rebuilt"] is False


def test_similar_byte_identical_and_for_deck_no_group_inflation(
    sample_cache: Path, sample_deck: Path, monkeypatch: pytest.MonkeyPatch
):
    import scrylens.synergy_model as sm

    # 1. Baseline similar & status WITHOUT Synergy-128
    sidx_before = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx_before.emb_synergy is None
    sim_before = json.dumps(
        find_similar_cards(sidx_before, ["Gixian Puppeteer"], top_k=5),
        sort_keys=True,
    )

    # 2. Install synthetic Synergy-128 & reload
    paths = CachePaths.from_dir(sample_cache)
    sha = _make_synthetic_synergy_npz(paths.synergy_model_npz, sidx_before.cards, dim=16, use_mlp=True)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", sha)
    build_synergy_cache(cache_dir=sample_cache)

    sidx_after = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx_after.emb_synergy is not None
    sim_after = json.dumps(
        find_similar_cards(sidx_after, ["Gixian Puppeteer"], top_k=5),
        sort_keys=True,
    )
    # Ship gate (a): `similar` MUST be 100% byte-identical with Synergy-128 loaded vs unloaded!
    assert sim_before == sim_after

    # Ship gate: `--for-deck` fuses `deck_mech` + `deck_collab` under the SAME `"for_deck"` group
    disc = run_discovery(sidx_after, for_deck=sample_deck, top_k=10)
    assert "deck_collab" in disc["channels_used"]
    assert "deck_mech" in disc["channels_used"]
    assert disc["channel_groups"] == ["for_deck"]
    assert all(r["channel_count"] == 1 for r in disc["top"])

    # Status reports synergy_128=True and upgrade runs cleanly with synergy gap reranking
    client = Scrylens(cache_dir=sample_cache)
    assert client.status().files["synergy_128"] is True
    upg = client.upgrade(sample_deck, per_gap=3, top_synergy=5)
    assert upg.synergy_picks


def test_pack_builder_exports_synergy_without_emb_keys_and_wasm_parity(
    sample_cache: Path, sample_deck: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import sys

    import scrylens.synergy_model as sm

    repo_root = Path(__file__).resolve().parents[1]
    wasm_bin = repo_root / "wasm" / "target" / "wasm32-unknown-unknown" / "release" / "scrylens_wasm.wasm"
    if not wasm_bin.exists():
        pytest.skip("Compiled WASM binary not present")

    sys.path.insert(0, str(repo_root / "web"))
    import pack_builder  # type: ignore[import-not-found]

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    paths = CachePaths.from_dir(sample_cache)
    sha = _make_synthetic_synergy_npz(paths.synergy_model_npz, sidx.cards, dim=16, use_mlp=False)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", sha)
    build_synergy_cache(cache_dir=sample_cache)
    # Ensure `emb_keys.json` is ABSENT to verify Synergy-128 exports independently!
    paths.emb_keys_cache.unlink(missing_ok=True)

    out_dir = tmp_path / "site"
    manifest = pack_builder.build_site_bundle(
        out_dir,
        cache_dir=sample_cache,
        wasm_path=wasm_bin,
        web_src_dir=repo_root / "web",
        include_models=True,
    )
    assert "synergy" in manifest["models"]
    syn_spec = manifest["models"]["synergy"]
    assert syn_spec["card_keys_sha12"] == manifest["card_keys_sha12"]
    assert (out_dir / syn_spec["file"]).exists()

    # Load pack + synergy SLMV into compiled +simd128 WASM via Node & check parity + similar byte-identity!
    js = r"""
const fs = require("fs");
const zlib = require("zlib");
(async () => {
  const [wasmPath, packGz, synGz, deckText] = process.argv.slice(1);
  const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasmPath), {});
  const w = instance.exports;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const readOut = () => dec.decode(new Uint8Array(w.memory.buffer, w.out_ptr(), w.out_len()));
  const writeBytes = (b) => { const p = w.alloc(b.length); new Uint8Array(w.memory.buffer, p, b.length).set(b); return p; };
  const callJson = (fn, obj) => {
    const b = enc.encode(JSON.stringify(obj)); const p = writeBytes(b);
    const rc = w[fn](p, b.length); w.dealloc(p, b.length);
    return { rc, data: JSON.parse(readOut()) };
  };
  const callOwned = (fn, b) => {
    const p = writeBytes(b); const rc = w[fn](p, b.length);
    return { rc, data: JSON.parse(readOut()) };
  };
  const packRaw = zlib.gunzipSync(fs.readFileSync(packGz));
  const pp = writeBytes(packRaw); const lrc = w.load_pack(pp, packRaw.length); w.dealloc(pp, packRaw.length);
  if (lrc !== 0) throw new Error(readOut());
  if (w.build_index() !== 0) throw new Error(readOut());

  const simBefore = JSON.stringify(callJson("similar", { like: ["Gixian Puppeteer"], top: 5 }).data);
  const synRaw = zlib.gunzipSync(fs.readFileSync(synGz));
  const synLoad = callOwned("load_synergy_owned", synRaw);
  const simAfter = JSON.stringify(callJson("similar", { like: ["Gixian Puppeteer"], top: 5 }).data);
  const discSyn = callJson("discover", { for_deck_text: deckText, top: 10 });
  const unlSyn = callJson("unload_model", { model: "synergy" });
  console.log(JSON.stringify({ simIdentical: simBefore === simAfter, synLoad, discSyn, unlSyn }));
})();
"""
    proc = subprocess.run(
        [
            "node",
            "-e",
            js,
            str(wasm_bin),
            str(out_dir / manifest["pack_file"]),
            str(out_dir / syn_spec["file"]),
            sample_deck.read_text(encoding="utf-8"),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    res = json.loads(proc.stdout)
    assert res["simIdentical"] is True
    assert res["synLoad"]["rc"] == 0
    assert res["synLoad"]["data"]["synergy"] is True
    assert res["discSyn"]["rc"] == 0
    assert "synergy" in res["discSyn"]["data"]["active_models"]
    assert res["discSyn"]["data"]["channel_groups"] == ["for_deck"]
    assert res["unlSyn"]["data"]["synergy"] is False
