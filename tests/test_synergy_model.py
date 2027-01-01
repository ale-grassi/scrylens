"""Tests for Commander Synergy-128 runtime alignment, cold-start projection, RRF integration, and WASM parity."""
from __future__ import annotations

import hashlib
import io
import json
import subprocess
import tarfile
from pathlib import Path

import numpy as np
import pytest

from scrylens.client import Scrylens
from scrylens.cold_features import (
    build_mechanic_glossary,
    build_struct_features,
    card_input_hash,
    card_text_hash,
    serialize_card,
)
from scrylens.config import CachePaths
from scrylens.discovery import find_similar_cards, run_discovery
from scrylens.index import CardSearchIndex
from scrylens.synergy_model import (
    align_synergy_matrix,
    build_synergy_cache,
    download_cold_onnx_encoder,
    validate_cold_sidecar_npz,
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


def test_cold_features_serializer_omits_name_injects_glossary_and_normalizes_struct():
    cards = [
        {
            "name": "Example Bender",
            "oracle_id": "oid-1",
            "type_line": "Legendary Creature — Human Monk",
            "mana_cost": "{1}{W}{U}",
            "cmc": 3.0,
            "color_identity": ["W", "U"],
            "colors": ["W", "U"],
            "keywords": ["Airbend", "Flying"],
            "oracle_text": "Flying\nWhen Example Bender enters, airbend target creature. (Exile it. While it's exiled, its owner may cast it for {2} rather than its mana cost.)",
            "power": "2",
            "toughness": "3",
        },
        {
            "name": "Silent Bender",
            "oracle_id": "oid-2",
            "type_line": "Instant",
            "mana_cost": "{1}{W}",
            "cmc": 2.0,
            "color_identity": ["W"],
            "colors": ["W"],
            "keywords": ["Airbend"],
            "oracle_text": "Airbend target nonland permanent you control.",
        },
        {
            "name": "Second Example",
            "oracle_id": "oid-3",
            "type_line": "Sorcery",
            "mana_cost": "{2}{W}",
            "cmc": 3.0,
            "color_identity": ["W"],
            "colors": ["W"],
            "keywords": ["Airbend"],
            "oracle_text": "Airbend up to two target creatures. (Exile it. While it's exiled, its owner may cast it for {2} rather than its mana cost.)",
        },
    ]
    glossary = build_mechanic_glossary(cards, min_count=2)
    assert "airbend" in glossary

    ser0 = serialize_card(cards[0], glossary=glossary)
    assert "Example Bender" not in ser0
    assert "CARDNAME" in ser0
    assert "Cmdr: yes" in ser0
    assert "P/T: 2/3" in ser0

    # Card without reminder text gets canonical glossary definition appended automatically!
    ser1 = serialize_card(cards[1], glossary=glossary)
    assert "Silent Bender" not in ser1
    assert "Exile it." in ser1

    struct = build_struct_features(cards)
    assert struct.shape == (3, 48)
    assert np.all(np.isfinite(struct))
    assert np.allclose(np.linalg.norm(struct, axis=1), 1.0, atol=1e-5)


def test_v2_sidecar_validation_priority_and_onnx_two_layer_cache(
    sample_cache: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import scrylens.synergy_model as sm

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    paths = CachePaths.from_dir(sample_cache)
    dim = 16
    warm_sha = _make_synthetic_synergy_npz(paths.synergy_model_npz, sidx.cards, dim=dim, use_mlp=True)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", warm_sha)

    # Identify cold nonland cards in sample_cache
    with np.load(paths.synergy_model_npz, allow_pickle=False) as z:
        warm_oids = {str(x) for x in z["warm_oracle_ids"]}
    cold_cards = [
        (i, c)
        for i, c in enumerate(sidx.cards)
        if "land" not in (c.get("type_line") or "").split(" // ")[0].lower()
        and str(c.get("oracle_id") or c["name"]) not in warm_oids
    ]
    assert len(cold_cards) >= 2

    # 1. Build a valid v2 sidecar for the first cold card only, with a distinctive unit vector
    target_vec = np.zeros(dim, dtype=np.float32)
    target_vec[3] = 0.65
    sc_scale = np.array([0.65 / 127.0], dtype=np.float32)
    sc_q = np.clip(np.rint(target_vec[None, :] / sc_scale[:, None]), -127, 127).astype(np.int8)

    cold0_idx, cold0_card = cold_cards[0]
    cold0_oid = str(cold0_card.get("oracle_id") or cold0_card["name"])
    glossary = build_mechanic_glossary(sidx.cards)
    struct0 = build_struct_features([cold0_card])[0]
    tags_zero = np.zeros(3, dtype=np.float32)
    ih0 = card_input_hash(serialize_card(cold0_card, glossary=glossary), struct0, tags_zero)

    sidecar_meta = {
        "format": "scrylens-cold-sidecar-v2",
        "warm_sha256": warm_sha,
        "model_id": "bge-large-en-v1.5-ens3",
        "serializer_version": 2,
        "dim": dim,
        "n_cold_cards": 1,
    }
    np.savez_compressed(
        paths.synergy_cold_sidecar_npz,
        meta_json=np.frombuffer(json.dumps(sidecar_meta).encode("utf-8"), dtype=np.uint8),
        oracle_ids=np.asarray([cold0_oid], dtype="U36"),
        input_hashes=np.asarray([ih0], dtype="U16"),
        vec_i8=sc_q,
        vec_scale=sc_scale,
    )
    sc_sha = hashlib.sha256(paths.synergy_cold_sidecar_npz.read_bytes()).hexdigest()

    # Sidecar validation checks both SHA-256 and warm_sha256 pinning
    meta_ok, got_sc_sha = validate_cold_sidecar_npz(
        paths.synergy_cold_sidecar_npz, expected_sha256=sc_sha, expected_warm_sha256=warm_sha
    )
    assert got_sc_sha == sc_sha and meta_ok["format"] == "scrylens-cold-sidecar-v2"
    with pytest.raises(ValueError, match="warm_sha256 mismatch"):
        validate_cold_sidecar_npz(paths.synergy_cold_sidecar_npz, expected_warm_sha256="f" * 64)

    # Align using sidecar (without ONNX): cold0 gets sidecar vector, remaining cold card falls back to ResMLP!
    tag_idx = load_oracle_tags(paths.oracle_tags_json)
    mat_sc, sum_sc = align_synergy_matrix(
        sidx.cards, tag_idx, npz_path=paths.synergy_model_npz, sidecar_path=paths.synergy_cold_sidecar_npz
    )
    assert sum_sc["n_cold_sidecar"] == 1
    assert sum_sc["n_cold_resmlp"] == len(cold_cards) - 1
    assert sum_sc["cold_projector"] == "bge-large-v2-sidecar"
    assert np.allclose(mat_sc[cold0_idx], target_vec, atol=0.01)

    # 2. Test ONNX 2-layer persistent h_text cache with a mocked ONNX session & tokenizer!
    onnx_dir = tmp_path / "onnx_mock"
    (onnx_dir / "tokenizer").mkdir(parents=True)
    (onnx_dir / "encoder_int8.onnx").write_bytes(b"mock-onnx")
    (onnx_dir / "tokenizer" / "tokenizer.json").write_text("{}", encoding="utf-8")
    (onnx_dir / ".bundle_sha256").write_text("abc123def456" + "0" * 52, encoding="utf-8")

    h_dim = 8
    rng = np.random.default_rng(11)
    head_meta = {
        "format": "scrylens-cold-encoder-v2",
        "warm_sha256": warm_sha,
        "base_model": "mock-bge",
        "serializer_version": 2,
        "max_len": 128,
        "dim": dim,
        "cold_rho_base": 0.62,
        "old_low_rho": 0.41,
        "frozen_tags": ["draw-matters", "burn", "ramp"],
        "glossary": glossary,
    }
    np.savez_compressed(
        onnx_dir / "fusion_head.npz",
        meta_json=np.frombuffer(json.dumps(head_meta).encode("utf-8"), dtype=np.uint8),
        tag_idf=np.ones(3, dtype=np.float32),
        struct_mlp__0__weight=rng.normal(scale=0.1, size=(128, 48)).astype(np.float32),
        struct_mlp__0__bias=np.zeros(128, dtype=np.float32),
        struct_mlp__2__weight=rng.normal(scale=0.1, size=(96, 128)).astype(np.float32),
        struct_mlp__2__bias=np.zeros(96, dtype=np.float32),
        base_lin__weight=rng.normal(scale=0.1, size=(dim, h_dim + 96)).astype(np.float32),
        base_lin__bias=np.zeros(dim, dtype=np.float32),
        base_mlp__0__weight=rng.normal(scale=0.1, size=(256, h_dim + 96)).astype(np.float32),
        base_mlp__0__bias=np.zeros(256, dtype=np.float32),
        base_mlp__3__weight=np.zeros((dim, 256), dtype=np.float32),
        base_mlp__3__bias=np.zeros(dim, dtype=np.float32),
        tag_lin__weight=np.zeros((dim, 3), dtype=np.float32),
        tag_lin__bias=np.zeros(dim, dtype=np.float32),
        tag_mlp__0__weight=rng.normal(scale=0.1, size=(192, 3)).astype(np.float32),
        tag_mlp__0__bias=np.zeros(192, dtype=np.float32),
        tag_mlp__3__weight=rng.normal(scale=0.1, size=(96, 192)).astype(np.float32),
        tag_mlp__3__bias=np.zeros(96, dtype=np.float32),
        tag_gate__weight=np.zeros((dim, h_dim + 96 + 96), dtype=np.float32),
        tag_gate__bias=np.zeros(dim, dtype=np.float32),
        tag_proj__weight=np.zeros((dim, 96), dtype=np.float32),
        tag_proj__bias=np.zeros(dim, dtype=np.float32),
    )

    class _FakeEnc:
        def __init__(self, n: int):
            self.ids = [1] * n
            self.attention_mask = [1] * n

    class _FakeTok:
        def encode_batch(self, txts):
            return [_FakeEnc(4) for _ in txts]

    class _FakeSess:
        def __init__(self):
            self.calls = 0

        def run(self, _out_names, feed):
            self.calls += 1
            bsz = feed["input_ids"].shape[0]
            return [np.ones((bsz, h_dim), dtype=np.float32) * 0.5]

    enc_cache = tmp_path / "h_cache.npz"
    sess1 = _FakeSess()
    mat_ox1, sum_ox1 = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        encoder_cache_path=enc_cache,
        ort_session=sess1,
        fast_tokenizer=_FakeTok(),
    )
    assert sum_ox1["n_cold_sidecar"] == 1
    assert sum_ox1["n_cold_onnx"] == len(cold_cards) - 1
    assert sum_ox1["onnx_encoded"] == len(cold_cards) - 1
    assert sess1.calls == 1
    assert enc_cache.exists()

    # Second run reuses persistent h_text cache with ZERO ONNX forward calls!
    sess2 = _FakeSess()
    mat_ox2, sum_ox2 = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        encoder_cache_path=enc_cache,
        ort_session=sess2,
        fast_tokenizer=_FakeTok(),
    )
    assert sum_ox2["onnx_cache_hits"] == len(cold_cards) - 1
    assert sum_ox2["onnx_encoded"] == 0
    assert sess2.calls == 0
    assert np.allclose(mat_ox1, mat_ox2, atol=1e-3)


def test_cold_features_golden_hashes_catch_serializer_or_gaps_drift():
    """Golden hash test pinning exact `card_text_hash` and `card_input_hash` on literal cards."""
    c1 = {
        "name": "Example Bender",
        "oracle_id": "oid-1",
        "type_line": "Legendary Creature — Human Monk",
        "mana_cost": "{1}{W}{U}",
        "cmc": 3.0,
        "color_identity": ["W", "U"],
        "colors": ["W", "U"],
        "keywords": ["Airbend", "Flying"],
        "oracle_text": (
            "Flying\nWhen Example Bender enters, airbend target creature. "
            "(Exile it. While it's exiled, its owner may cast it for {2} rather than its mana cost.)"
        ),
        "power": "2",
        "toughness": "3",
    }
    c2 = {
        "name": "Silent Bender",
        "oracle_id": "oid-2",
        "type_line": "Instant",
        "mana_cost": "{1}{W}",
        "cmc": 2.0,
        "color_identity": ["W"],
        "colors": ["W"],
        "keywords": ["Airbend"],
        "oracle_text": "Airbend target nonland permanent you control.",
    }
    gloss = {"airbend": "Exile it. While it's exiled, its owner may cast it for {2} rather than its mana cost."}
    sf = build_struct_features([c1, c2])
    t0 = np.zeros(3, dtype=np.float32)
    t1 = np.array([1.0, 0.0, 0.0], dtype=np.float32)

    s1 = serialize_card(c1, glossary=gloss)
    s2 = serialize_card(c2, glossary=gloss)
    assert card_text_hash(s1) == "04f5fce803888476"
    assert card_input_hash(s1, sf[0], t0) == "d0db00916aa31153"
    assert card_text_hash(s2) == "e77b52e35e879839"
    assert card_input_hash(s2, sf[1], t1) == "ae997117cd7462c6"


def test_v2_onnx_hash_invalidation_pruning_fallbacks_and_shared_cache(
    sample_cache: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import scrylens.synergy_model as sm

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    paths = CachePaths.from_dir(sample_cache)
    dim = 16
    warm_sha = _make_synthetic_synergy_npz(paths.synergy_model_npz, sidx.cards, dim=dim, use_mlp=True)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", warm_sha)

    with np.load(paths.synergy_model_npz, allow_pickle=False) as z:
        warm_oids = {str(x) for x in z["warm_oracle_ids"]}
    cold_cards = [
        (i, c)
        for i, c in enumerate(sidx.cards)
        if "land" not in (c.get("type_line") or "").split(" // ")[0].lower()
        and str(c.get("oracle_id") or c["name"]) not in warm_oids
    ]
    assert len(cold_cards) >= 2
    cold0_idx, cold0_card = cold_cards[0]
    cold0_oid = str(cold0_card.get("oracle_id") or cold0_card["name"])

    # Sidecar with an intentionally STALE input_hash for cold0 -> must trigger ONNX re-encoding!
    target_vec = np.zeros(dim, dtype=np.float32)
    target_vec[4] = 0.62
    sc_scale = np.array([0.62 / 127.0], dtype=np.float32)
    sc_q = np.clip(np.rint(target_vec[None, :] / sc_scale[:, None]), -127, 127).astype(np.int8)
    sidecar_meta = {
        "format": "scrylens-cold-sidecar-v2",
        "warm_sha256": warm_sha,
        "model_id": "bge-large-en-v1.5-ens3",
        "serializer_version": 2,
        "dim": dim,
        "n_cold_cards": 1,
    }
    np.savez_compressed(
        paths.synergy_cold_sidecar_npz,
        meta_json=np.frombuffer(json.dumps(sidecar_meta).encode("utf-8"), dtype=np.uint8),
        oracle_ids=np.asarray([cold0_oid], dtype="U36"),
        input_hashes=np.asarray(["deadbeefcafebabe"], dtype="U16"),
        vec_i8=sc_q,
        vec_scale=sc_scale,
    )

    onnx_dir = paths.synergy_cold_onnx_dir
    (onnx_dir / "tokenizer").mkdir(parents=True, exist_ok=True)
    (onnx_dir / "encoder_int8.onnx").write_bytes(b"mock-onnx")
    (onnx_dir / "tokenizer" / "tokenizer.json").write_text("{}", encoding="utf-8")
    rev = "abc123def456"
    (onnx_dir / ".bundle_sha256").write_text(rev + "0" * 52, encoding="utf-8")

    h_dim = 8
    rng = np.random.default_rng(19)

    def _write_head(sver: int = 2) -> None:
        head_meta = {
            "format": "scrylens-cold-encoder-v2",
            "warm_sha256": warm_sha,
            "base_model": "mock-bge",
            "serializer_version": sver,
            "max_len": 128,
            "dim": dim,
            "cold_rho_base": 0.62,
            "old_low_rho": 0.41,
            "frozen_tags": ["draw-matters", "burn", "ramp"],
            "glossary": {},
        }
        np.savez_compressed(
            onnx_dir / "fusion_head.npz",
            meta_json=np.frombuffer(json.dumps(head_meta).encode("utf-8"), dtype=np.uint8),
            tag_idf=np.ones(3, dtype=np.float32),
            struct_mlp__0__weight=rng.normal(scale=0.1, size=(128, 48)).astype(np.float32),
            struct_mlp__0__bias=np.zeros(128, dtype=np.float32),
            struct_mlp__2__weight=rng.normal(scale=0.1, size=(96, 128)).astype(np.float32),
            struct_mlp__2__bias=np.zeros(96, dtype=np.float32),
            base_lin__weight=rng.normal(scale=0.1, size=(dim, h_dim + 96)).astype(np.float32),
            base_lin__bias=np.zeros(dim, dtype=np.float32),
            base_mlp__0__weight=rng.normal(scale=0.1, size=(256, h_dim + 96)).astype(np.float32),
            base_mlp__0__bias=np.zeros(256, dtype=np.float32),
            base_mlp__3__weight=np.zeros((dim, 256), dtype=np.float32),
            base_mlp__3__bias=np.zeros(dim, dtype=np.float32),
            tag_lin__weight=np.zeros((dim, 3), dtype=np.float32),
            tag_lin__bias=np.zeros(dim, dtype=np.float32),
            tag_mlp__0__weight=rng.normal(scale=0.1, size=(192, 3)).astype(np.float32),
            tag_mlp__0__bias=np.zeros(192, dtype=np.float32),
            tag_mlp__3__weight=rng.normal(scale=0.1, size=(96, 192)).astype(np.float32),
            tag_mlp__3__bias=np.zeros(96, dtype=np.float32),
            tag_gate__weight=np.zeros((dim, h_dim + 96 + 96), dtype=np.float32),
            tag_gate__bias=np.zeros(dim, dtype=np.float32),
            tag_proj__weight=np.zeros((dim, 96), dtype=np.float32),
            tag_proj__bias=np.zeros(dim, dtype=np.float32),
        )

    _write_head(2)

    class _FakeEnc:
        def __init__(self, n: int):
            self.ids = [1] * n
            self.attention_mask = [1] * n

    class _FakeTok:
        def encode_batch(self, txts):
            return [_FakeEnc(4) for _ in txts]

    class _GoodSess:
        def run(self, _out_names, feed):
            return [np.ones((feed["input_ids"].shape[0], h_dim), dtype=np.float32) * 0.4]

    # 1. Stale sidecar hash triggers ONNX re-encoding AND prunes old h_text cache entries to <= 500 + active!
    enc_cache = tmp_path / "prune_cache.npz"
    old_keys = [f"stale-{i}:0000000000000000:{rev}:v2" for i in range(600)] + ["other-rev:0000:oldrev:v2"]
    np.savez_compressed(
        enc_cache,
        keys=np.asarray(old_keys, dtype=str),
        h_text_f16=np.zeros((len(old_keys), h_dim), dtype=np.float16),
    )
    mat_re, sum_re = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        encoder_cache_path=enc_cache,
        ort_session=_GoodSess(),
        fast_tokenizer=_FakeTok(),
    )
    assert sum_re["n_cold_sidecar"] == 0
    assert sum_re["n_cold_onnx"] == len(cold_cards)
    assert sum_re["onnx_failed"] is False
    assert not np.allclose(mat_re[cold0_idx], target_vec, atol=0.01)
    with np.load(enc_cache, allow_pickle=False) as cz:
        assert len(cz["keys"]) == 500 + len(cold_cards)
        assert "other-rev:0000:oldrev:v2" not in set(str(k) for k in cz["keys"])

    # 2. Failed h_text cache write warns only and preserves finished ONNX encodings!
    def _boom_save(*_a, **_kw):
        raise OSError("disk full")

    with monkeypatch.context() as mp:
        mp.setattr(sm, "_atomic_save_npz", _boom_save)
        _, sum_disk = align_synergy_matrix(
            sidx.cards,
            None,
            npz_path=paths.synergy_model_npz,
            sidecar_path=paths.synergy_cold_sidecar_npz,
            onnx_dir=onnx_dir,
            encoder_cache_path=tmp_path / "unwritable.npz",
            ort_session=_GoodSess(),
            fast_tokenizer=_FakeTok(),
        )
    assert sum_disk["onnx_failed"] is False
    assert sum_disk["n_cold_onnx"] == len(cold_cards)

    # 3. Non-finite ONNX output & ONNX exception gracefully fall back and set onnx_failed=True!
    class _NanSess:
        def run(self, _out_names, feed):
            arr = np.ones((feed["input_ids"].shape[0], h_dim), dtype=np.float32)
            arr[0, 0] = np.nan
            return [arr]

    nan_cache = tmp_path / "nan_cache.npz"
    mat_nan, sum_nan = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        encoder_cache_path=nan_cache,
        ort_session=_NanSess(),
        fast_tokenizer=_FakeTok(),
    )
    assert sum_nan["onnx_failed"] is True
    assert sum_nan["n_cold_sidecar_unverified"] == 1
    assert sum_nan["n_cold_resmlp"] == len(cold_cards) - 1
    assert np.all(np.isfinite(mat_nan))
    assert not nan_cache.exists()

    class _ErrSess:
        def run(self, _out_names, _feed):
            raise RuntimeError("ort exploded")

    _, sum_err = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        ort_session=_ErrSess(),
        fast_tokenizer=_FakeTok(),
    )
    assert sum_err["onnx_failed"] is True
    assert sum_err["n_cold_sidecar_unverified"] == 1

    # 4. Corrupt fusion_head.npz and mismatched serializer_version fall back cleanly instead of crashing!
    _write_head(999)
    _, sum_sver = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        ort_session=_GoodSess(),
        fast_tokenizer=_FakeTok(),
    )
    assert sum_sver["onnx_failed"] is True
    assert sum_sver["n_cold_sidecar_unverified"] == 1

    (onnx_dir / "fusion_head.npz").write_bytes(b"not-a-zip")
    _, sum_corrupt = align_synergy_matrix(
        sidx.cards,
        None,
        npz_path=paths.synergy_model_npz,
        sidecar_path=paths.synergy_cold_sidecar_npz,
        onnx_dir=onnx_dir,
        ort_session=_GoodSess(),
        fast_tokenizer=_FakeTok(),
    )
    assert sum_corrupt["onnx_failed"] is True
    assert sum_corrupt["n_cold_sidecar_unverified"] == 1

    # 5. build_synergy_cache retries after onnx_failed=True, and base env does NOT overwrite ONNX-built cache!
    monkeypatch.setattr(sm, "has_cold_onnx_runtime", lambda: True)
    r_fail = build_synergy_cache(cache_dir=sample_cache, force=True)
    assert r_fail["rebuilt"] is True
    assert r_fail["onnx_failed"] is True
    # Because onnx_failed=True and ONNX runtime is present, second call retries (rebuilt=True)!
    r_retry = build_synergy_cache(cache_dir=sample_cache)
    assert r_retry["rebuilt"] is True

    # Simulate a healthy ONNX-built meta on disk; a base environment without [cold] must reuse it!
    meta_disk = json.loads(paths.synergy_meta_cache.read_text(encoding="utf-8"))
    meta_disk["onnx_failed"] = False
    meta_disk["onnx_sig"] = "123:456:789:012"
    paths.synergy_meta_cache.write_text(json.dumps(meta_disk), encoding="utf-8")
    monkeypatch.setattr(sm, "has_cold_onnx_runtime", lambda: False)
    r_base = build_synergy_cache(cache_dir=sample_cache)
    assert r_base["rebuilt"] is False
    sidx_base = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx_base.emb_synergy is not None
    assert json.loads(paths.synergy_meta_cache.read_text(encoding="utf-8"))["onnx_sig"] == "123:456:789:012"


def test_download_cold_onnx_encoder_rejects_tar_traversal_and_symlinks(tmp_path: Path):
    def _make_tar(path: Path, members: list[tuple[tarfile.TarInfo, bytes | None]]) -> str:
        with tarfile.open(path, "w:gz") as tf:
            for ti, data in members:
                if data is not None:
                    tf.addfile(ti, io.BytesIO(data))
                else:
                    tf.addfile(ti)
        return hashlib.sha256(path.read_bytes()).hexdigest()

    # 1. Parent directory traversal
    trav_tar = tmp_path / "traversal.tar.gz"
    ti_trav = tarfile.TarInfo(name="../escape.txt")
    ti_trav.size = 4
    trav_sha = _make_tar(trav_tar, [(ti_trav, b"evil")])
    with pytest.raises(ValueError, match="Path traversal blocked"):
        download_cold_onnx_encoder(cache_dir=tmp_path / "c1", url=trav_tar.as_uri(), expected_sha256=trav_sha)
    assert not (tmp_path / "escape.txt").exists()

    # 2. Symlink member
    sym_tar = tmp_path / "symlink.tar.gz"
    ti_sym = tarfile.TarInfo(name="evil_link")
    ti_sym.type = tarfile.SYMTYPE
    ti_sym.linkname = "/etc/passwd"
    sym_sha = _make_tar(sym_tar, [(ti_sym, None)])
    with pytest.raises(ValueError, match="Unsafe tar member type"):
        download_cold_onnx_encoder(cache_dir=tmp_path / "c2", url=sym_tar.as_uri(), expected_sha256=sym_sha)
    assert not (tmp_path / "c2" / "cold-encoder-v3-onnx").exists()


def _make_synthetic_synergy_v3_b2_npz(dest: Path, cards: list[dict], *, dim: int = 24) -> str:
    """Build a valid synthetic `scrylens-synergy-v3` (`infonce_b2_attn4`) `.npz` with non-trivial B2 adapters."""
    nonlands = [c for c in cards if "land" not in (c.get("type_line") or "").split(" // ")[0].lower()]
    warm = nonlands[: max(3, len(nonlands) - 2)]
    old_low = nonlands[len(warm) : len(warm) + 1]

    rng = np.random.default_rng(123)
    raw_vecs = rng.normal(size=(len(warm), dim)).astype(np.float32)
    raw_vecs /= np.maximum(1e-8, np.linalg.norm(raw_vecs, axis=1, keepdims=True))
    gains = np.linspace(0.85, 1.25, len(warm), dtype=np.float32)
    scaled = raw_vecs * gains[:, None]
    w_max = np.max(np.abs(scaled), axis=1)
    w_scale = np.where(w_max > 1e-12, w_max / 31.0, 1.0).astype(np.float32)
    w_q = np.clip(np.rint(scaled / w_scale[:, None]), -31, 31).astype(np.int8)
    warm_alpha_in = rng.uniform(-0.8, 0.8, size=len(warm)).astype(np.float32)

    lsa_terms = ["creature", "draw", "card", "opponent", "life", "enchantment", "token", "+1/+1"]
    top_kws = ["lifelink", "flying", "cycling", "partner"]
    top_subs = ["human", "cleric", "warlock", "wizard"]
    top_mentions = ["draw", "life", "token", "artifact"]
    frozen_tags = ["draw-matters", "burn", "ramp"]
    pot_dim = 8
    lsa_dim = 4
    f_dim = lsa_dim + pot_dim + 32 + (len(top_kws) + len(top_subs) + len(top_mentions)) + len(frozen_tags) + 2

    h_cnt = 3
    p_hid = 16
    s_hid = 8
    meta = {
        "format": "scrylens-synergy-v3",
        "model_kind": "infonce_b2_attn4",
        "alpha_logp": 0.25,
        "temp": 0.07,
        "steps": 8000,
        "release_masked": True,
        "warm_vec_includes_gain": True,
        "dim": dim,
        "n_extra_heads": h_cnt,
        "proto_hidden": p_hid,
        "state_hidden": s_hid,
        "beta_k": 8.0,
        "blend_tau": 0.0,
        "cold_rho": 0.62,
        "cold_rho_mult": 0.62,
        "old_low_rho": 0.45,
        "old_low_mult": 0.45,
        "training_cutoff": "2025-08-10",
        "n_train_decks": 1000,
        "n_warm_cards": len(warm),
        "n_old_low_support": len(old_low),
        "use_mlp": True,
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
    np.savez_compressed(
        dest,
        meta_json=np.frombuffer(json.dumps(meta).encode("utf-8"), dtype=np.uint8),
        warm_oracle_ids=np.asarray([c.get("oracle_id", c["name"]) for c in warm], dtype="U36"),
        warm_vec_i8=w_q,
        warm_vec_scale=w_scale,
        warm_gains=gains,
        warm_alpha_in=warm_alpha_in,
        warm_n_eff=np.full(len(warm), 100, dtype=np.int32),
        low_sup_oracle_ids=np.asarray([c.get("oracle_id", c["name"]) for c in old_low], dtype="U36"),
        b2_wc_res=rng.normal(scale=0.15, size=(dim, dim)).astype(np.float16),
        b2_wd_res=rng.normal(scale=0.15, size=(dim, dim)).astype(np.float16),
        b2_state_w0=rng.normal(scale=0.2, size=(s_hid, 7)).astype(np.float32),
        b2_state_b0=rng.normal(scale=0.1, size=(s_hid,)).astype(np.float32),
        b2_state_w1=rng.normal(scale=0.2, size=(1, s_hid)).astype(np.float32),
        b2_state_b1=np.array([0.05], dtype=np.float32),
        b2_head_proto_w0=rng.normal(scale=0.15, size=(p_hid, 2 * dim)).astype(np.float16),
        b2_head_proto_b0=rng.normal(scale=0.1, size=(p_hid,)).astype(np.float32),
        b2_head_proto_w1=rng.normal(scale=0.15, size=(h_cnt * dim, p_hid)).astype(np.float16),
        b2_head_proto_b1=rng.normal(scale=0.1, size=(h_cnt * dim,)).astype(np.float32),
        b2_head_key_w=(np.eye(dim, dtype=np.float32) + rng.normal(scale=0.1, size=(dim, dim))).astype(np.float16),
        b2_head_wd=rng.normal(scale=0.12, size=(h_cnt, dim, dim)).astype(np.float16),
        b2_log_head_tau=np.array([-1.3], dtype=np.float32),
        b2_head_mix_logit=np.array([0.4], dtype=np.float32),
        lsa_idf=np.ones(len(lsa_terms), dtype=np.float32),
        lsa_components_f16=rng.normal(scale=0.2, size=(lsa_dim, len(lsa_terms))).astype(np.float16),
        tag_idf=np.ones(len(frozen_tags), dtype=np.float32),
        ridge_w=rng.normal(scale=0.1, size=(f_dim, dim)).astype(np.float16),
        ridge_b=np.zeros(dim, dtype=np.float32),
        mlp_lin_w=rng.normal(scale=0.1, size=(dim, f_dim)).astype(np.float16),
        mlp_lin_b=np.zeros(dim, dtype=np.float32),
        mlp_fc1_w=rng.normal(scale=0.1, size=(12, f_dim)).astype(np.float16),
        mlp_fc1_b=np.zeros(12, dtype=np.float32),
        mlp_fc2_w=rng.normal(scale=0.1, size=(dim, 12)).astype(np.float16),
        mlp_fc2_b=np.zeros(dim, dtype=np.float32),
    )
    return hashlib.sha256(dest.read_bytes()).hexdigest()


def test_synergy_v3_b2_attn4_python_and_wasm_parity(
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

    sidx0 = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    paths = CachePaths.from_dir(sample_cache)
    sha = _make_synthetic_synergy_v3_b2_npz(paths.synergy_model_npz, sidx0.cards, dim=24)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", sha)

    meta, got_sha = validate_synergy_npz(paths.synergy_model_npz, expected_sha256=sha)
    assert got_sha == sha and meta["format"] == "scrylens-synergy-v3"

    info = build_synergy_cache(cache_dir=sample_cache, force=True)
    assert info["has_b2"] is True
    assert paths.synergy_b2_cache.exists()

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx.emb_synergy is not None and sidx.emb_synergy.shape[1] == 24
    assert sidx.synergy_b2 is not None
    # Verify direct extract_b2_adapters output works in score_deck_synergy_b2 on NumPy 2.x (M3 regression!)
    direct_b2 = sm.extract_b2_adapters(sidx.cards, npz_path=paths.synergy_model_npz)
    assert direct_b2 is not None
    direct_scores = sm.score_deck_synergy_b2(
        sidx.emb_synergy, direct_b2, [0], [1, 2], deck_ci_bits=0b00101
    )
    assert direct_scores.shape == (len(sidx.cards),) and np.all(np.isfinite(direct_scores))

    # Match browser `synergy_only=True` runtime + ±31 SLMV matrix quantization + ±127 alpha quantization (M2)
    sidx.emb_svd = None
    sidx.emb_potion = None
    q_s, sc_s = pack_builder.quantize_per_row_i8(sidx.emb_synergy, max_q=31)
    sidx.emb_synergy = (q_s.astype(np.float32) * sc_s[:, None]).astype(np.float32)
    alpha_scale = 1.5 / 127.0
    sidx.synergy_b2["alpha_in"] = (
        np.clip(np.rint(np.clip(sidx.synergy_b2["alpha_in"], -1.5, 1.5) / alpha_scale), -127, 127).astype(np.float32)
        * alpha_scale
    )
    py_disc = run_discovery(sidx, for_deck=sample_deck, top_k=10)
    assert "deck_collab" in py_disc["channels_used"]

    # Pack SLMV v2 + verify WASM loads B2_attn4 and matches Python discover rankings AND RRF scores!
    out_dir = tmp_path / "site_v3"
    manifest = pack_builder.build_site_bundle(
        out_dir,
        cache_dir=sample_cache,
        wasm_path=wasm_bin,
        web_src_dir=repo_root / "web",
        include_models=True,
        synergy_only=True,
    )
    syn_spec = manifest["models"]["synergy"]
    assert syn_spec["version"] == 2
    assert syn_spec["b2_attn4"] is True
    assert syn_spec["dim"] == 24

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
  const pp = writeBytes(packRaw); if (w.load_pack(pp, packRaw.length) !== 0) throw new Error(readOut()); w.dealloc(pp, packRaw.length);
  if (w.build_index() !== 0) throw new Error(readOut());

  const synRaw = zlib.gunzipSync(fs.readFileSync(synGz));
  // Verify truncated SLMV v2 (stripped trailer) is rejected (M1)
  const nRows = synRaw.readUInt32LE(8), dim = synRaw.readUInt32LE(12);
  const truncBuf = synRaw.subarray(0, 28 + nRows * 4 + nRows * dim);
  const truncRes = callOwned("load_synergy_owned", truncBuf);

  const synLoad = callOwned("load_synergy_owned", synRaw);
  const discSyn = callJson("discover", { for_deck_text: deckText, top: 10 });
  console.log(JSON.stringify({ truncRes, synLoad, discSyn }));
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
    assert res["truncRes"]["rc"] != 0, "Truncated SLMV v2 MUST be rejected by WASM"
    assert res["synLoad"]["rc"] == 0
    assert res["synLoad"]["data"]["synergy"] is True
    assert res["synLoad"]["data"]["synergy_dim"] == 24
    assert res["synLoad"]["data"]["synergy_b2"] is True
    assert res["discSyn"]["rc"] == 0
    assert "synergy" in res["discSyn"]["data"]["active_models"]
    wasm_names = [c["name"] for c in res["discSyn"]["data"]["top"]]
    py_names = [c["name"] for c in py_disc["top"]]
    assert wasm_names == py_names, f"WASM vs Python B2_attn4 ranking mismatch: {wasm_names} != {py_names}"
    for wc, pc in zip(res["discSyn"]["data"]["top"], py_disc["top"], strict=True):
        assert abs(float(wc["rrf_score"]) - float(pc["rrf_score"])) < 1e-4, (
            f"RRF score drift for {wc['name']}: wasm={wc['rrf_score']} vs py={pc['rrf_score']}"
        )


def _make_synthetic_synergy_v4_settx_npz(dest: Path, cards: list[dict], *, dim: int = 16) -> str:
    """Build a valid synthetic `scrylens-synergy-v4` (`set_tx_v41`) `.npz` for parity & SLMV v3 tests."""
    nonlands = [c for c in cards if "land" not in (c.get("type_line") or "").split(" // ")[0].lower()]
    warm = nonlands[: max(2, len(nonlands) - 2)]
    old_low = nonlands[len(warm) : len(warm) + 1]

    rng = np.random.default_rng(137)
    raw_vecs = rng.normal(size=(len(warm), dim)).astype(np.float32)
    raw_vecs /= np.maximum(1e-8, np.linalg.norm(raw_vecs, axis=1, keepdims=True))
    gains = np.linspace(0.95, 1.45, len(warm), dtype=np.float32)
    scaled = raw_vecs * gains[:, None]
    w_max = np.max(np.abs(scaled), axis=1)
    w_scale = np.where(w_max > 1e-12, w_max / 31.0, 1.0).astype(np.float32)
    w_q = np.clip(np.rint(scaled / w_scale[:, None]), -31, 31).astype(np.int8)

    lsa_terms = ["creature", "draw", "card", "opponent", "life", "enchantment", "token", "+1/+1"]
    top_kws = ["lifelink", "flying", "cycling", "partner"]
    top_subs = ["human", "cleric", "warlock", "wizard"]
    top_mentions = ["draw", "life", "token", "artifact"]
    frozen_tags = ["draw-matters", "burn", "ramp"]
    pot_dim, lsa_dim = 8, 4
    f_dim = lsa_dim + pot_dim + 32 + (len(top_kws) + len(top_subs) + len(top_mentions)) + len(frozen_tags) + 2

    n_tx_layers, n_tx_heads, n_extra_heads = 2, 4, 3
    d_h = dim // n_tx_heads
    proto_hid, state_hid, partner_hid = 24, 8, 12
    meta = {
        "format": "scrylens-synergy-v4",
        "model_kind": "set_tx_v41",
        "alpha_logp": 0.20,
        "temp": 0.07,
        "steps": 8000,
        "release_masked": True,
        "warm_vec_includes_gain": True,
        "dim": dim,
        "n_tx_layers": n_tx_layers,
        "n_tx_heads": n_tx_heads,
        "n_extra_heads": n_extra_heads,
        "proto_hidden": proto_hid,
        "state_hidden": state_hid,
        "partner_hidden": partner_hid,
        "beta_k": 8.0,
        "blend_tau": 0.0,
        "cold_rho": 0.72,
        "cold_rho_mult": 0.62,
        "old_low_rho": 0.52,
        "old_low_mult": 0.45,
        "training_cutoff": "2027-01-01",
        "n_train_decks": 1000,
        "n_warm_cards": len(warm),
        "n_old_low_support": len(old_low),
        "use_mlp": False,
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
    np.savez_compressed(
        dest,
        meta_json=np.frombuffer(json.dumps(meta).encode("utf-8"), dtype=np.uint8),
        warm_oracle_ids=np.asarray([c.get("oracle_id", c["name"]) for c in warm], dtype="U36"),
        warm_vec_i8=w_q,
        warm_vec_scale=w_scale,
        warm_gains=gains,
        warm_alpha_in=rng.uniform(-0.8, 0.8, size=len(warm)).astype(np.float32),
        warm_is_bg=np.zeros(len(warm), dtype=np.uint8),
        warm_n_eff=np.full(len(warm), 100, dtype=np.int32),
        low_sup_oracle_ids=np.asarray([c.get("oracle_id", c["name"]) for c in old_low], dtype="U36"),
        v4_wc_res=rng.normal(scale=0.04, size=(dim, dim)).astype(np.float16),
        v4_wd_res=rng.normal(scale=0.04, size=(dim, dim)).astype(np.float16),
        v4_null_vis=rng.normal(scale=0.08, size=(dim,)).astype(np.float32),
        v4_null_cmdr=rng.normal(scale=0.08, size=(dim,)).astype(np.float32),
        v4_role_emb=rng.normal(scale=0.06, size=(3, dim)).astype(np.float32),
        v4_state_w0=rng.normal(scale=0.1, size=(state_hid, 8)).astype(np.float32),
        v4_state_b0=np.zeros(state_hid, dtype=np.float32),
        v4_state_w1=rng.normal(scale=0.1, size=(state_hid,)).astype(np.float32),
        v4_state_b1=np.array([-0.1], dtype=np.float32),
        v4_head_proto_w0=rng.normal(scale=0.08, size=(proto_hid, 2 * dim)).astype(np.float16),
        v4_head_proto_b0=np.zeros(proto_hid, dtype=np.float32),
        v4_head_proto_w1=rng.normal(scale=0.08, size=(n_extra_heads * dim, proto_hid)).astype(np.float16),
        v4_head_proto_b1=np.zeros(n_extra_heads * dim, dtype=np.float32),
        v4_head_key_w=rng.normal(scale=0.1, size=(dim, dim)).astype(np.float16),
        v4_head_wd=rng.normal(scale=0.04, size=(n_extra_heads, dim, dim)).astype(np.float16),
        v4_raw_head_tau=np.array([-3.0], dtype=np.float32),
        v4_head_mix_logit=np.array([2.5], dtype=np.float32),
        v4_partner_attn_w0=rng.normal(scale=0.06, size=(partner_hid, 3 * dim)).astype(np.float16),
        v4_partner_attn_b0=np.zeros(partner_hid, dtype=np.float32),
        v4_partner_attn_w1=rng.normal(scale=0.1, size=(partner_hid,)).astype(np.float32),
        v4_partner_attn_b1=np.array([0.0], dtype=np.float32),
        v4_partner_inter_w=rng.normal(scale=0.05, size=(dim, dim)).astype(np.float16),
        v4_tx_norm1_w=np.ones((n_tx_layers, dim), dtype=np.float32),
        v4_tx_qkv_w=rng.normal(scale=0.06, size=(n_tx_layers, 3 * dim, dim)).astype(np.float16),
        v4_tx_q_norm_w=np.ones((n_tx_layers, d_h), dtype=np.float32),
        v4_tx_k_norm_w=np.ones((n_tx_layers, d_h), dtype=np.float32),
        v4_tx_attn_bias=np.full((n_tx_layers, n_tx_heads), -2.0, dtype=np.float32),
        v4_tx_out_w=rng.normal(scale=0.06, size=(n_tx_layers, dim, dim)).astype(np.float16),
        v4_tx_ls1=np.full((n_tx_layers, dim), 0.02, dtype=np.float32),
        v4_tx_norm2_w=np.ones((n_tx_layers, dim), dtype=np.float32),
        v4_tx_ff1_w=rng.normal(scale=0.06, size=(n_tx_layers, 2 * dim, dim)).astype(np.float16),
        v4_tx_ff1_b=np.zeros((n_tx_layers, 2 * dim), dtype=np.float32),
        v4_tx_ff2_w=rng.normal(scale=0.06, size=(n_tx_layers, dim, dim)).astype(np.float16),
        v4_tx_ff2_b=np.zeros((n_tx_layers, dim), dtype=np.float32),
        v4_tx_ls2=np.full((n_tx_layers, dim), 0.02, dtype=np.float32),
        lsa_idf=np.ones(len(lsa_terms), dtype=np.float32),
        lsa_components_f16=rng.normal(scale=0.2, size=(lsa_dim, len(lsa_terms))).astype(np.float16),
        tag_idf=np.ones(len(frozen_tags), dtype=np.float32),
        ridge_w=rng.normal(scale=0.1, size=(f_dim, dim)).astype(np.float16),
        ridge_b=np.zeros(dim, dtype=np.float32),
    )
    return hashlib.sha256(dest.read_bytes()).hexdigest()


def test_scrylens_v4_settx_slmv_v3_and_wasm_parity(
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

    sidx0 = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    paths = CachePaths.from_dir(sample_cache)
    sha = _make_synthetic_synergy_v4_settx_npz(paths.synergy_model_npz, sidx0.cards, dim=16)
    monkeypatch.setattr(sm, "SYNERGY_RELEASE_SHA256", sha)

    meta, got_sha = validate_synergy_npz(paths.synergy_model_npz, expected_sha256=sha)
    assert got_sha == sha and meta["format"] == "scrylens-synergy-v4"

    info = build_synergy_cache(cache_dir=sample_cache, force=True)
    assert info["has_v4"] is True
    assert info["has_b2"] is False
    assert paths.synergy_v4_cache.exists()

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    assert sidx.synergy_v4 is not None
    # Match ±31 SLMV matrix quantization & ±127 alpha quantization for exact Python <-> WASM comparison
    sidx.emb_svd = None
    sidx.emb_potion = None
    q_s, sc_s = pack_builder.quantize_per_row_i8(sidx.emb_synergy, max_q=31)
    sidx.emb_synergy = (q_s.astype(np.float32) * sc_s[:, None]).astype(np.float32)
    alpha_scale = 1.5 / 127.0
    sidx.synergy_v4["alpha_in"] = (
        np.clip(np.rint(np.clip(sidx.synergy_v4["alpha_in"], -1.5, 1.5) / alpha_scale), -127, 127).astype(np.float32)
        * alpha_scale
    )

    py_disc = run_discovery(sidx, for_deck=sample_deck, top_k=10, synergy_cfg_gamma=0.35)
    assert "deck_collab" in py_disc["channels_used"]

    out_dir = tmp_path / "site_v4"
    manifest = pack_builder.build_site_bundle(
        out_dir,
        cache_dir=sample_cache,
        wasm_path=wasm_bin,
        web_src_dir=repo_root / "web",
        include_models=True,
        synergy_only=True,
    )
    syn_spec = manifest["models"]["synergy"]
    assert syn_spec["version"] == 3
    assert syn_spec["set_tx_v4"] is True
    assert syn_spec["dim"] == 16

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
  const pp = writeBytes(packRaw); if (w.load_pack(pp, packRaw.length) !== 0) throw new Error(readOut()); w.dealloc(pp, packRaw.length);
  if (w.build_index() !== 0) throw new Error(readOut());

  const synRaw = zlib.gunzipSync(fs.readFileSync(synGz));
  const nRows = synRaw.readUInt32LE(8), dim = synRaw.readUInt32LE(12);
  const truncBuf = synRaw.subarray(0, 28 + nRows * 4 + nRows * dim);
  const truncRes = callOwned("load_synergy_owned", truncBuf);

  const synLoad = callOwned("load_synergy_owned", synRaw);
  const discSyn = callJson("discover", { for_deck_text: deckText, synergy_cfg_gamma: 0.35, top: 10 });
  console.log(JSON.stringify({ truncRes, synLoad, discSyn }));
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
    assert res["truncRes"]["rc"] != 0, "Truncated SLMV v3 MUST be rejected by WASM"
    assert res["synLoad"]["rc"] == 0
    assert res["synLoad"]["data"]["synergy"] is True
    assert res["synLoad"]["data"]["synergy_v4"] is True
    assert res["discSyn"]["rc"] == 0
    wasm_names = [c["name"] for c in res["discSyn"]["data"]["top"]]
    py_names = [c["name"] for c in py_disc["top"]]
    assert wasm_names == py_names, f"WASM vs Python ScryLens v4 ranking mismatch: {wasm_names} != {py_names}"
    for wc, pc in zip(res["discSyn"]["data"]["top"], py_disc["top"], strict=True):
        assert abs(float(wc["rrf_score"]) - float(pc["rrf_score"])) < 1e-4, (
            f"RRF score drift for {wc['name']}: wasm={wc['rrf_score']} vs py={pc['rrf_score']}"
        )
