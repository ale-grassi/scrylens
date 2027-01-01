"""ScryLens v4 runtime loader, 2-family Transformer cold-start sidecar/ONNX projector, and `SLMV` v3 exporter.

Loads the pinned `synergy-v4.npz` warm collaborative matrix (`allow_pickle=False`, SHA-256 verified,
192d embeddings + 2-layer Set Transformer, Partner/Background attention, cold-commander support, and
Commander-CFG tactical steering), aligns warm card embeddings by `oracle_id` (untouched), and resolves
brand-new or low-support nonland cards in strict priority order:
  1. Precomputed `cold-synergy-v4.npz` (~262 KB, 2-family GTE-large + BGE-large ensemble with
     epistemic confidence gains; pure NumPy, zero ML runtime dependencies). Base installs match by
     `oracle_id`; when the optional `scrylens[cold]` ONNX bundle is present, exact `input_hash`
     verification detects card errata or new oracle tags and re-encodes changed/new cards automatically.
  2. Optional local `cold-encoder-v4-onnx` (`scrylens[cold]`: `onnxruntime` + `tokenizers`, weight-only
     INT8 `GTE-large-en-v1.5` with `0.9995` parity and a 2-layer incremental `h_text` cache so only
     newly spoiled or changed cards run the Transformer).
  3. Built-in pure-NumPy Residual MLP / Ridge projector inside `synergy-v4.npz` (automatic offline fallback).
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import os
import re
import shutil
import sys
import tarfile
import tempfile
import time
import urllib.request
from collections import Counter
from pathlib import Path
from typing import Any

import numpy as np
from scipy.special import erf

from .cards import (
    card_cache_key,
    card_cmc,
    card_colors,
    card_oracle_text,
    filter_commander_paper_cards,
)
from .cold_features import (
    COLD_SERIALIZER_VERSION,
    build_mechanic_glossary,
    build_struct_features,
    card_input_hash,
    card_text_hash,
    serialize_card,
)
from .config import USER_AGENT, CachePaths, atomic_write_bytes
from .find import front_stat
from .gaps import card_role_bitmask, card_trigger_bitmask
from .tags import OracleTagIndex, load_oracle_tags

SYNERGY_RELEASE_TAG = "synergy-v4"
SYNERGY_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v4/synergy-v4.npz"
)
SYNERGY_RELEASE_SHA256 = "b084a85529405f6807d3339e98940f50c7781484190a394eb341255d5e5c1645"

COLD_SIDECAR_RELEASE_TAG = "synergy-v4"
COLD_SIDECAR_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v4/cold-synergy-v4.npz"
)
COLD_SIDECAR_RELEASE_SHA256 = "2d53cac0879df319de5bd481289262fd321ef829130282b919f31bc60fd180a7"

COLD_ONNX_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v4/cold-encoder-v4-onnx.tar.gz"
)
COLD_ONNX_RELEASE_SHA256 = "19118d3c5bb8df9ce5f8eb05674d67f81bc8bda5d6d760fd996537f9a4f46b19"

SYNERGY_CODE_VERSION = 4
DEFAULT_SYNERGY_BETA_K = 8.0
SUPPORTED_SYNERGY_FORMATS = frozenset({"scrylens-synergy-v1", "scrylens-synergy-v3", "scrylens-synergy-v4"})
SUPPORTED_COLD_SIDECAR_FORMATS = frozenset({"scrylens-cold-sidecar-v2", "scrylens-cold-sidecar-v3", "scrylens-cold-sidecar-v4"})
SUPPORTED_COLD_ONNX_FORMATS = frozenset({"scrylens-cold-encoder-v2", "scrylens-cold-encoder-v3", "scrylens-cold-encoder-v4"})
V4_ADAPTER_REQUIRED_KEYS = frozenset({
    "warm_alpha_in",
    "warm_is_bg",
    "v4_wc_res",
    "v4_wd_res",
    "v4_null_vis",
    "v4_null_cmdr",
    "v4_role_emb",
    "v4_state_w0",
    "v4_state_b0",
    "v4_state_w1",
    "v4_state_b1",
    "v4_head_proto_w0",
    "v4_head_proto_b0",
    "v4_head_proto_w1",
    "v4_head_proto_b1",
    "v4_head_key_w",
    "v4_head_wd",
    "v4_raw_head_tau",
    "v4_head_mix_logit",
    "v4_partner_attn_w0",
    "v4_partner_attn_b0",
    "v4_partner_attn_w1",
    "v4_partner_attn_b1",
    "v4_partner_inter_w",
    "v4_tx_norm1_w",
    "v4_tx_qkv_w",
    "v4_tx_q_norm_w",
    "v4_tx_k_norm_w",
    "v4_tx_attn_bias",
    "v4_tx_out_w",
    "v4_tx_ls1",
    "v4_tx_norm2_w",
    "v4_tx_ff1_w",
    "v4_tx_ff1_b",
    "v4_tx_ff2_w",
    "v4_tx_ff2_b",
    "v4_tx_ls2",
})
B2_ADAPTER_REQUIRED_KEYS = frozenset({
    "warm_alpha_in",
    "b2_wc_res",
    "b2_wd_res",
    "b2_state_w0",
    "b2_state_b0",
    "b2_state_w1",
    "b2_state_b1",
    "b2_head_proto_w0",
    "b2_head_proto_b0",
    "b2_head_proto_w1",
    "b2_head_proto_b1",
    "b2_head_key_w",
    "b2_head_wd",
    "b2_log_head_tau",
    "b2_head_mix_logit",
})

_CI_BITS = {"W": 1, "U": 2, "B": 4, "R": 8, "G": 16}
_TYPE_TOKENS = (
    "creature",
    "instant",
    "sorcery",
    "artifact",
    "enchantment",
    "planeswalker",
    "land",
    "legendary",
)


def has_cold_onnx_runtime() -> bool:
    """Return True if optional `scrylens[cold]` (`onnxruntime` + `tokenizers`) is installed."""
    return (
        importlib.util.find_spec("onnxruntime") is not None
        and importlib.util.find_spec("tokenizers") is not None
    )


def _safe_float(val: Any) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)):
        return float(val) if math.isfinite(float(val)) else None
    try:
        v = float(str(val).strip())
        return v if math.isfinite(v) else None
    except Exception:
        return None


def _normalize_self_name(name: str, text: str) -> str:
    if not text:
        return ""
    front = name.split(" // ")[0].strip()
    out = re.sub(re.escape(front), "CARDNAME", text, flags=re.IGNORECASE)
    if "," in front:
        short = front.split(",", 1)[0].strip()
        if len(short) >= 4:
            out = re.sub(rf"\b{re.escape(short)}\b", "CARDNAME", out, flags=re.IGNORECASE)
    return out


def _file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _atomic_save_npy(dest: Path, arr: np.ndarray) -> None:
    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".npy")
    tmp = Path(tmp_name)
    try:
        os.close(fd)
        np.save(tmp, arr)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _atomic_save_npz(dest: Path, **arrays: Any) -> None:
    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".npz")
    tmp = Path(tmp_name)
    try:
        os.close(fd)
        np.savez_compressed(tmp, **arrays)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _sidecar_cache_sig(path: Path) -> str:
    if not path.exists():
        return "none"
    st = path.stat()
    return f"{st.st_size}:{int(st.st_mtime)}"


def _onnx_dir_sig(onnx_dir: Path) -> str:
    model_p = onnx_dir / "encoder_int8.onnx"
    head_p = onnx_dir / "fusion_head.npz"
    tok_p = onnx_dir / "tokenizer" / "tokenizer.json"
    if not (model_p.exists() and head_p.exists() and tok_p.exists()):
        return "none"
    st_m = model_p.stat()
    st_h = head_p.stat()
    return f"{st_m.st_size}:{int(st_m.st_mtime)}:{st_h.st_size}:{int(st_h.st_mtime)}"


def validate_synergy_npz(path: Path, *, expected_sha256: str | None = None) -> tuple[dict[str, Any], str]:
    """Validate `synergy-v1.npz` integrity (`allow_pickle=False` + optional SHA-256 pin)."""
    sha = _file_sha256(path)
    if expected_sha256 and sha.lower() != expected_sha256.lower():
        raise ValueError(
            f"Synergy model SHA-256 mismatch for {path}: expected {expected_sha256[:16]}..., got {sha[:16]}..."
        )
    with np.load(path, allow_pickle=False) as z:
        required = {
            "meta_json",
            "warm_oracle_ids",
            "warm_vec_i8",
            "warm_vec_scale",
            "warm_gains",
            "warm_n_eff",
            "lsa_idf",
            "lsa_components_f16",
            "tag_idf",
            "ridge_w",
            "ridge_b",
        }
        missing = required - set(z.files)
        if missing:
            raise ValueError(f"Synergy model {path} missing required arrays: {sorted(missing)}")
        meta = json.loads(z["meta_json"].tobytes().decode("utf-8"))
        if meta.get("format") not in SUPPORTED_SYNERGY_FORMATS:
            raise ValueError(f"Unsupported synergy model format: {meta.get('format')!r}")
        if meta.get("model_kind") == "infonce_b2_attn4":
            missing_b2 = B2_ADAPTER_REQUIRED_KEYS - set(z.files)
            if missing_b2:
                raise ValueError(f"Synergy v3 B2 model {path} missing B2 arrays: {sorted(missing_b2)}")
        elif meta.get("model_kind") == "set_tx_v41":
            missing_v4 = V4_ADAPTER_REQUIRED_KEYS - set(z.files)
            if missing_v4:
                raise ValueError(f"ScryLens v4 model {path} missing v4 arrays: {sorted(missing_v4)}")
    return meta, sha


def validate_cold_sidecar_npz(
    path: Path,
    *,
    expected_sha256: str | None = None,
    expected_warm_sha256: str | None = None,
) -> tuple[dict[str, Any], str]:
    """Validate `cold-synergy-v2.npz` sidecar (`allow_pickle=False`, SHA-256, and warm-matrix pin)."""
    sha = _file_sha256(path)
    if expected_sha256 and sha.lower() != expected_sha256.lower():
        raise ValueError(
            f"Cold sidecar SHA-256 mismatch for {path}: expected {expected_sha256[:16]}..., got {sha[:16]}..."
        )
    with np.load(path, allow_pickle=False) as z:
        required = {"meta_json", "oracle_ids", "input_hashes", "vec_i8", "vec_scale"}
        missing = required - set(z.files)
        if missing:
            raise ValueError(f"Cold sidecar {path} missing required arrays: {sorted(missing)}")
        meta = json.loads(z["meta_json"].tobytes().decode("utf-8"))
        if meta.get("format") not in SUPPORTED_COLD_SIDECAR_FORMATS:
            raise ValueError(f"Unsupported cold sidecar format: {meta.get('format')!r}")
        if expected_warm_sha256 and str(meta.get("warm_sha256", "")).lower() != expected_warm_sha256.lower():
            raise ValueError(
                f"Cold sidecar warm_sha256 mismatch: sidecar={str(meta.get('warm_sha256',''))[:16]}... "
                f"vs warm={expected_warm_sha256[:16]}..."
            )
        oids = z["oracle_ids"]
        ihashes = z["input_hashes"]
        vec_i8 = z["vec_i8"]
        vec_scale = z["vec_scale"].astype(np.float32)
        if vec_i8.ndim != 2 or vec_i8.shape[0] != len(oids) or len(ihashes) != len(oids) or vec_scale.shape != (len(oids),):
            raise ValueError(f"Cold sidecar {path} has inconsistent array shapes")
        if not np.all(np.isfinite(vec_scale)) or np.any(vec_scale < 0.0):
            raise ValueError(f"Cold sidecar {path} contains negative or non-finite vec_scale")
        exp_dim = int(meta.get("dim", 0) or 0)
        if exp_dim > 0 and vec_i8.shape[1] != exp_dim:
            raise ValueError(f"Cold sidecar {path} dim mismatch: meta={exp_dim} vs vec_i8={vec_i8.shape[1]}")
    return meta, sha


def download_cold_sidecar(
    *,
    cache_dir: Path | str | None = None,
    url: str | None = None,
    expected_sha256: str | None = None,
    expected_warm_sha256: str | None = None,
    force: bool = False,
) -> Path:
    """Download and verify the compact (~715 KB) `cold-synergy-v3.npz` precomputed sidecar."""
    paths = CachePaths.from_dir(cache_dir)
    dest = paths.synergy_cold_sidecar_npz
    pin = expected_sha256 if expected_sha256 is not None else COLD_SIDECAR_RELEASE_SHA256
    warm_pin = expected_warm_sha256 if expected_warm_sha256 is not None else (SYNERGY_RELEASE_SHA256 or None)

    if not force and dest.exists():
        try:
            validate_cold_sidecar_npz(dest, expected_sha256=pin or None, expected_warm_sha256=warm_pin)
            return dest
        except Exception as exc:
            print(f"[warn] Local cold sidecar invalid ({exc}); re-downloading...", file=sys.stderr)

    src_url = url or COLD_SIDECAR_RELEASE_URL
    print(f"[synergy] Downloading Synergy-192 v3 cold-start sidecar from {src_url} ...", file=sys.stderr)
    t0 = time.time()
    req = urllib.request.Request(src_url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=120) as resp:
        raw = resp.read()
    print(f"[synergy] Downloaded cold sidecar: {len(raw) / 1024:.1f} KB in {time.time() - t0:.1f}s", file=sys.stderr)

    got_sha = hashlib.sha256(raw).hexdigest()
    if pin and got_sha.lower() != pin.lower():
        raise ValueError(
            f"Downloaded cold-synergy-v3.npz SHA-256 mismatch: expected {pin[:16]}..., got {got_sha[:16]}..."
        )

    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".cold-synergy-v3.", suffix=".npz")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(raw)
        validate_cold_sidecar_npz(tmp, expected_sha256=pin or None, expected_warm_sha256=warm_pin)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise
    return dest


def download_cold_onnx_encoder(
    *,
    cache_dir: Path | str | None = None,
    url: str | None = None,
    expected_sha256: str | None = None,
    force: bool = False,
) -> Path:
    """Download, verify SHA-256, and safely extract `cold-encoder-v3-onnx.tar.gz` for incremental ONNX encoding."""
    paths = CachePaths.from_dir(cache_dir)
    dest_dir = paths.synergy_cold_onnx_dir
    marker = dest_dir / ".bundle_sha256"
    pin = expected_sha256 if expected_sha256 is not None else COLD_ONNX_RELEASE_SHA256

    if not force and _onnx_dir_sig(dest_dir) != "none" and marker.exists():
        got = marker.read_text(encoding="utf-8").strip().lower()
        if (not pin) or got == pin.lower():
            return dest_dir

    src_url = url or COLD_ONNX_RELEASE_URL
    print(f"[synergy] Downloading Synergy-192 v3 ONNX INT8 cold encoder from {src_url} ...", file=sys.stderr)
    t0 = time.time()
    req = urllib.request.Request(src_url, headers={"User-Agent": USER_AGENT})
    dest_dir.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_tar_name = tempfile.mkstemp(dir=str(dest_dir.parent), prefix=".cold-onnx.", suffix=".tar.gz")
    tmp_tar = Path(tmp_tar_name)
    stage_dir = Path(tempfile.mkdtemp(dir=str(dest_dir.parent), prefix=".cold-onnx-stage."))
    try:
        h = hashlib.sha256()
        n_bytes = 0
        with os.fdopen(fd, "wb") as out_f, urllib.request.urlopen(req, timeout=300) as resp:
            while True:
                chunk = resp.read(1 << 20)
                if not chunk:
                    break
                out_f.write(chunk)
                h.update(chunk)
                n_bytes += len(chunk)
        got_sha = h.hexdigest()
        print(f"[synergy] Downloaded ONNX bundle: {n_bytes / 1e6:.1f} MB in {time.time() - t0:.1f}s", file=sys.stderr)
        if pin and got_sha.lower() != pin.lower():
            raise ValueError(
                f"Downloaded cold-encoder-v3-onnx.tar.gz SHA-256 mismatch: expected {pin[:16]}..., got {got_sha[:16]}..."
            )

        # Safe tar extraction: reject absolute paths, symlinks, and parent-dir traversal!
        stage_res = stage_dir.resolve()
        with tarfile.open(tmp_tar, "r:gz") as tf:
            for member in tf.getmembers():
                if member.issym() or member.islnk() or member.isdev():
                    raise ValueError(f"Unsafe tar member type in ONNX bundle: {member.name!r}")
                target_path = (stage_res / member.name).resolve()
                if stage_res != target_path and stage_res not in target_path.parents:
                    raise ValueError(f"Path traversal blocked in ONNX bundle: {member.name!r}")
            if hasattr(tarfile, "data_filter"):
                tf.extractall(path=stage_res, filter="data")
            else:
                tf.extractall(path=stage_res)

        if _onnx_dir_sig(stage_res) == "none":
            raise ValueError("Extracted ONNX bundle missing required encoder_int8.onnx / fusion_head.npz / tokenizer.json")
        (stage_res / ".bundle_sha256").write_text(got_sha + "\n", encoding="utf-8")

        if dest_dir.exists():
            backup = dest_dir.with_name(f".{dest_dir.name}.old.{os.getpid()}")
            os.replace(dest_dir, backup)
            try:
                os.replace(stage_res, dest_dir)
            except Exception:
                os.replace(backup, dest_dir)
                raise
            shutil.rmtree(backup, ignore_errors=True)
        else:
            os.replace(stage_res, dest_dir)
    except Exception:
        shutil.rmtree(stage_dir, ignore_errors=True)
        raise
    finally:
        tmp_tar.unlink(missing_ok=True)
    return dest_dir


def download_synergy_model(
    *,
    cache_dir: Path | str | None = None,
    url: str | None = None,
    expected_sha256: str | None = None,
    with_sidecar: bool = True,
    with_onnx: bool = False,
    force: bool = False,
) -> Path:
    """Download and verify `synergy-v3.npz` (and compact `cold-synergy-v3.npz` sidecar) into the local cache."""
    paths = CachePaths.from_dir(cache_dir)
    dest = paths.synergy_model_npz
    pin = expected_sha256 if expected_sha256 is not None else SYNERGY_RELEASE_SHA256

    warm_ready = False
    if not force and dest.exists():
        try:
            validate_synergy_npz(dest, expected_sha256=pin or None)
            warm_ready = True
        except Exception as exc:
            print(f"[warn] Local synergy model invalid ({exc}); re-downloading...", file=sys.stderr)

    if not warm_ready:
        src_url = url or SYNERGY_RELEASE_URL
        print(f"[synergy] Downloading Synergy-192 v3 artifact from {src_url} ...", file=sys.stderr)
        t0 = time.time()
        req = urllib.request.Request(src_url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=180) as resp:
            raw = resp.read()
        print(f"[synergy] Downloaded {len(raw) / 1e6:.2f} MB in {time.time() - t0:.1f}s", file=sys.stderr)

        got_sha = hashlib.sha256(raw).hexdigest()
        if pin and got_sha.lower() != pin.lower():
            raise ValueError(
                f"Downloaded synergy-v3.npz SHA-256 mismatch: expected {pin[:16]}..., got {got_sha[:16]}..."
            )

        target = dest.resolve() if dest.is_symlink() else dest
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".synergy-v3.", suffix=".npz")
        tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw)
            validate_synergy_npz(tmp, expected_sha256=pin or None)
            os.replace(tmp, target)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    if with_sidecar and url is None:
        try:
            download_cold_sidecar(cache_dir=paths.root, force=force)
        except Exception as exc:
            print(
                f"[warn] Could not download Synergy-192 v3 cold-start sidecar ({exc}); "
                "falling back to built-in ResMLP projector.",
                file=sys.stderr,
            )

    if with_onnx and url is None:
        download_cold_onnx_encoder(cache_dir=paths.root, force=force)

    return dest


def _numpy_forward_v2_head(
    h_text: np.ndarray,
    struct_x: np.ndarray,
    tags_x: np.ndarray,
    head_w: dict[str, np.ndarray],
) -> tuple[np.ndarray, np.ndarray]:
    """Pure-NumPy mirror of `HybridBGELargeV2.forward_heads` (exact match to training & ONNX export)."""

    def gelu(x: np.ndarray) -> np.ndarray:
        return 0.5 * x * (1.0 + erf(x / math.sqrt(2.0)))

    def sigmoid(x: np.ndarray) -> np.ndarray:
        return 1.0 / (1.0 + np.exp(-np.clip(x, -30.0, 30.0)))

    hs = gelu(struct_x @ head_w["struct_mlp.0.weight"].T + head_w["struct_mlp.0.bias"])
    hs = hs @ head_w["struct_mlp.2.weight"].T + head_w["struct_mlp.2.bias"]
    h = np.concatenate([h_text, hs], axis=1)

    b_lin = h @ head_w["base_lin.weight"].T + head_w["base_lin.bias"]
    b_m1 = gelu(h @ head_w["base_mlp.0.weight"].T + head_w["base_mlp.0.bias"])
    b_m2 = b_m1 @ head_w["base_mlp.3.weight"].T + head_w["base_mlp.3.bias"]
    base = b_lin + b_m2
    p_notag = base / np.maximum(1e-8, np.linalg.norm(base, axis=1, keepdims=True))

    ht = (np.abs(tags_x).sum(axis=1, keepdims=True) > 1e-8).astype(np.float32)
    gt = gelu(tags_x @ head_w["tag_mlp.0.weight"].T + head_w["tag_mlp.0.bias"])
    gt = gt @ head_w["tag_mlp.3.weight"].T + head_w["tag_mlp.3.bias"]
    gate = sigmoid(np.concatenate([h, gt], axis=1) @ head_w["tag_gate.weight"].T + head_w["tag_gate.bias"])
    tag_delta = (tags_x @ head_w["tag_lin.weight"].T + head_w["tag_lin.bias"]) + gate * (
        gt @ head_w["tag_proj.weight"].T + head_w["tag_proj.bias"]
    )
    full = base + ht * tag_delta
    p_full = full / np.maximum(1e-8, np.linalg.norm(full, axis=1, keepdims=True))
    return p_notag.astype(np.float32), p_full.astype(np.float32)


def _build_v2_frozen_tags(
    cards: list[dict[str, Any]],
    tag_idx: OracleTagIndex | None,
    frozen_tags: list[str],
    tag_idf: np.ndarray,
    *,
    subset_idxs: list[int] | None = None,
) -> np.ndarray:
    """Build L2-normalized 800-dim frozen tag matrix for all cards or a subset."""
    idxs = subset_idxs if subset_idxs is not None else list(range(len(cards)))
    mat = np.zeros((len(idxs), len(frozen_tags)), dtype=np.float32)
    if tag_idx is None or not idxs:
        return mat
    oid_to_pos: dict[str, list[int]] = {}
    for pos, ci in enumerate(idxs):
        oid = str(cards[ci].get("oracle_id") or cards[ci]["name"])
        oid_to_pos.setdefault(oid, []).append(pos)
    for tid, sl in enumerate(frozen_tags):
        wt = float(tag_idf[tid])
        for oid in tag_idx.direct_oids_by_slug.get(sl, ()):
            for pos in oid_to_pos.get(oid, ()):
                mat[pos, tid] = wt
    nrm = np.linalg.norm(mat, axis=1, keepdims=True)
    return np.where(nrm > 1e-12, mat / np.maximum(1e-12, nrm), 0.0).astype(np.float32)


def _encode_cold_subset_onnx(
    cards: list[dict[str, Any]],
    target_idxs: list[int],
    tag_idx: OracleTagIndex | None,
    *,
    onnx_dir: Path,
    encoder_cache_path: Path | None,
    low_sup_oids: set[str],
    expected_warm_sha256: str | None = None,
    glossary_override: dict[str, str] | None = None,
    ort_session=None,
    fast_tokenizer=None,
) -> tuple[np.ndarray, int, int]:
    """Encode `target_idxs` via INT8 ONNX + 2-layer `h_text` cache + pure-NumPy v2 fusion head.

    Returns `(scaled_vecs, n_cache_hits, n_onnx_encoded)`.
    """
    with np.load(onnx_dir / "fusion_head.npz", allow_pickle=False) as hz:
        hmeta = json.loads(hz["meta_json"].tobytes().decode("utf-8"))
        if hmeta.get("format") not in SUPPORTED_COLD_ONNX_FORMATS:
            raise ValueError(f"Unsupported ONNX fusion head format: {hmeta.get('format')!r}")
        if expected_warm_sha256 and str(hmeta.get("warm_sha256", "")).lower() != expected_warm_sha256.lower():
            raise ValueError("ONNX cold encoder warm_sha256 does not match warm synergy artifact")
        if int(hmeta.get("serializer_version", -1)) != COLD_SERIALIZER_VERSION:
            raise ValueError(
                f"ONNX cold encoder serializer_version={hmeta.get('serializer_version')!r} "
                f"does not match runtime COLD_SERIALIZER_VERSION={COLD_SERIALIZER_VERSION}"
            )
        tag_idf = hz["tag_idf"].astype(np.float32)
        head_w = {k.replace("__", "."): hz[k].astype(np.float32) for k in hz.files if "__" in k}

    frozen_tags = list(hmeta["frozen_tags"])
    # Frozen training glossary wins for existing keywords; deploy glossary supplies newly coined mechanics.
    glossary = {**(glossary_override or {}), **(hmeta.get("glossary") or {})}
    cold_rho = float(hmeta["cold_rho_base"])
    old_low_rho = float(hmeta["old_low_rho"])
    max_len = int(hmeta.get("max_len", 256))
    pad_token = str(hmeta.get("pad_token", "[PAD]"))
    bundle_sha_file = onnx_dir / ".bundle_sha256"
    if bundle_sha_file.exists():
        encoder_rev = bundle_sha_file.read_text(encoding="utf-8").strip()[:12]
    else:
        rev_h = hashlib.sha256()
        for rel in ("encoder_int8.onnx", "fusion_head.npz", "tokenizer/tokenizer.json"):
            fp = onnx_dir / rel
            if fp.exists():
                rev_h.update(_file_sha256(fp).encode("ascii"))
        encoder_rev = rev_h.hexdigest()[:12]

    # Layer 1: Serialize texts & check persistent `h_text` cache keyed by `oid:text_hash:encoder_rev:sver`
    texts = [serialize_card(cards[i], glossary=glossary) for i in target_idxs]
    cache_keys = [
        f"{cards[ci].get('oracle_id') or cards[ci]['name']}:{card_text_hash(txt)}:{encoder_rev}:v{COLD_SERIALIZER_VERSION}"
        for ci, txt in zip(target_idxs, texts, strict=True)
    ]

    cached_map: dict[str, np.ndarray] = {}
    if encoder_cache_path is not None and encoder_cache_path.exists():
        try:
            with np.load(encoder_cache_path, allow_pickle=False) as cz:
                ck = [str(x) for x in cz["keys"]]
                ch = cz["h_text_f16"].astype(np.float32)
                for k, v in zip(ck, ch, strict=False):
                    cached_map[k] = v
        except Exception:
            cached_map = {}

    h_dim = int(head_w["base_lin.weight"].shape[1]) - 96
    h_text = np.zeros((len(target_idxs), h_dim), dtype=np.float32)
    miss_positions: list[int] = []
    for pos, ck in enumerate(cache_keys):
        vec = cached_map.get(ck)
        if vec is not None and vec.shape == (h_dim,):
            h_text[pos] = vec
        else:
            miss_positions.append(pos)

    n_hits = len(target_idxs) - len(miss_positions)
    n_encoded = len(miss_positions)
    if miss_positions:
        if fast_tokenizer is None:
            from tokenizers import Tokenizer as FastTok  # type: ignore[import-not-found]

            fast_tokenizer = FastTok.from_file(str(onnx_dir / "tokenizer" / "tokenizer.json"))
            fast_tokenizer.enable_truncation(max_length=max_len)
            pad_id = fast_tokenizer.token_to_id(pad_token)
            if pad_id is None:
                pad_id = fast_tokenizer.token_to_id("[PAD]")
            fast_tokenizer.enable_padding(pad_id=int(pad_id if pad_id is not None else 0), pad_token=pad_token)

        if ort_session is None:
            import onnxruntime as ort  # type: ignore[import-not-found]

            so = ort.SessionOptions()
            so.intra_op_num_threads = min(4, max(1, os.cpu_count() or 2))
            so.inter_op_num_threads = 1
            ort_session = ort.InferenceSession(
                str(onnx_dir / "encoder_int8.onnx"),
                sess_options=so,
                providers=["CPUExecutionProvider"],
            )

        backbone_label = str(hmeta.get("backbone_name") or hmeta.get("backbone") or "Transformer")
        print(
            f"[synergy] Encoding {n_encoded:,} new/changed cold cards with {backbone_label} ONNX INT8 "
            f"({n_hits:,} encoder cache hits)...",
            file=sys.stderr,
        )
        t0 = time.time()
        order_m = sorted(miss_positions, key=lambda p: len(texts[p]))
        for s0 in range(0, len(order_m), 32):
            sub = order_m[s0 : s0 + 32]
            encs = fast_tokenizer.encode_batch([texts[p] for p in sub])
            ids_np = np.asarray([e.ids for e in encs], dtype=np.int64)
            mask_np = np.asarray([e.attention_mask for e in encs], dtype=np.int64)
            out_h = ort_session.run(["h_text"], {"input_ids": ids_np, "attention_mask": mask_np})[0].astype(np.float32)
            if out_h.shape != (len(sub), h_dim) or not np.all(np.isfinite(out_h)):
                raise ValueError(
                    f"ONNX cold encoder returned invalid output (shape={out_h.shape}, expected={(len(sub), h_dim)})"
                )
            for j, p in enumerate(sub):
                h_text[p] = out_h[j]
                cached_map[cache_keys[p]] = out_h[j]
        print(f"[synergy] ONNX cold encoding finished in {time.time() - t0:.1f}s", file=sys.stderr)

        if encoder_cache_path is not None and cached_map:
            # Keep active catalog keys plus up to 500 recent same-revision entries of matching width.
            suffix = f":{encoder_rev}:v{COLD_SERIALIZER_VERSION}"
            active = set(cache_keys)
            recent = [
                k
                for k in cached_map
                if k not in active and k.endswith(suffix) and cached_map[k].shape == (h_dim,)
            ][-500:]
            keep_keys = recent + [k for k in cached_map if k in active and cached_map[k].shape == (h_dim,)]
            if keep_keys:
                try:
                    _atomic_save_npz(
                        encoder_cache_path,
                        keys=np.asarray(keep_keys, dtype=str),
                        h_text_f16=np.vstack([cached_map[k] for k in keep_keys]).astype(np.float16),
                    )
                except Exception as exc:
                    print(
                        f"[warn] Could not persist ONNX cold encoder cache ({exc}); continuing with encoded vectors.",
                        file=sys.stderr,
                    )

    # Layer 2: Pure-NumPy fusion head over current structured stats + current Scryfall tags!
    struct_sub = build_struct_features([cards[i] for i in target_idxs])
    tags_sub = _build_v2_frozen_tags(cards, tag_idx, frozen_tags, tag_idf, subset_idxs=target_idxs)
    p_notag, p_full = _numpy_forward_v2_head(h_text, struct_sub, tags_sub, head_w)
    has_t = (np.abs(tags_sub).sum(axis=1, keepdims=True) > 1e-8)
    dirs = np.where(has_t, p_full, p_notag).astype(np.float32)

    gains = np.array(
        [
            old_low_rho if str(cards[i].get("oracle_id") or cards[i]["name"]) in low_sup_oids else cold_rho
            for i in target_idxs
        ],
        dtype=np.float32,
    )
    return (dirs * gains[:, None]).astype(np.float32), n_hits, n_encoded


def align_synergy_matrix(
    cards: list[dict[str, Any]],
    tag_idx: OracleTagIndex | None,
    *,
    npz_path: Path,
    potion_emb: np.ndarray | None = None,
    sidecar_path: Path | None = None,
    onnx_dir: Path | None = None,
    encoder_cache_path: Path | None = None,
    ort_session=None,
    fast_tokenizer=None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Align `synergy-v1.npz` warm vectors and project cold/low-support nonlands (v2 sidecar -> ONNX -> ResMLP)."""
    warm_sha = _file_sha256(npz_path)
    with np.load(npz_path, allow_pickle=False) as z:
        meta = json.loads(z["meta_json"].tobytes().decode("utf-8"))
        if meta.get("format") not in SUPPORTED_SYNERGY_FORMATS:
            raise ValueError(f"Unsupported synergy format: {meta.get('format')!r}")
        has_b2 = B2_ADAPTER_REQUIRED_KEYS.issubset(set(z.files))
        has_v4 = V4_ADAPTER_REQUIRED_KEYS.issubset(set(z.files))
        warm_oids = [str(x) for x in z["warm_oracle_ids"]]
        warm_q = z["warm_vec_i8"].astype(np.float32)
        warm_sc = z["warm_vec_scale"].astype(np.float32)
        warm_gains = z["warm_gains"].astype(np.float32)
        warm_neff = z["warm_n_eff"].astype(np.float32)
        low_sup_oids = set(str(x) for x in z["low_sup_oracle_ids"]) if "low_sup_oracle_ids" in z.files else set()
        lsa_idf = z["lsa_idf"].astype(np.float32)
        lsa_comp = z["lsa_components_f16"].astype(np.float32)
        tag_idf = z["tag_idf"].astype(np.float32)
        ridge_w = z["ridge_w"].astype(np.float32)
        ridge_b = z["ridge_b"].astype(np.float32)
        use_mlp = bool(meta.get("use_mlp")) and ("mlp_lin_w" in z.files)
        mlp = (
            {
                "lin_w": z["mlp_lin_w"].astype(np.float32),
                "lin_b": z["mlp_lin_b"].astype(np.float32),
                "fc1_w": z["mlp_fc1_w"].astype(np.float32),
                "fc1_b": z["mlp_fc1_b"].astype(np.float32),
                "fc2_w": z["mlp_fc2_w"].astype(np.float32),
                "fc2_b": z["mlp_fc2_b"].astype(np.float32),
            }
            if use_mlp
            else None
        )

    n_cards = len(cards)
    dim = int(meta["dim"])
    tau = float(meta["blend_tau"])
    cold_rho = float(meta["cold_rho"])
    old_low_rho = float(meta.get("old_low_rho", cold_rho))
    scales = meta["block_scales"]
    tok_re = re.compile(meta["token_pattern"])

    is_land = np.zeros(n_cards, dtype=bool)
    type_lines: list[str] = []
    oracle_texts: list[str] = []
    oid_to_idxs: dict[str, list[int]] = {}
    for i, c in enumerate(cards):
        tl = str(c.get("type_line") or "")
        type_lines.append(tl)
        oracle_texts.append(card_oracle_text(c))
        if "land" in tl.split(" // ")[0].lower():
            is_land[i] = True
        oid = str(c.get("oracle_id") or c["name"])
        oid_to_idxs.setdefault(oid, []).append(i)

    oid_to_warm = {oid: wi for wi, oid in enumerate(warm_oids)}
    warm_deq = warm_q * warm_sc[:, None]
    warm_unit = warm_deq / np.maximum(1e-8, np.linalg.norm(warm_deq, axis=1, keepdims=True))

    # Optional precomputed v2 sidecar (3-seed fine-tuned BGE-large ensemble + epistemic confidence gain)
    sidecar_vecs: dict[str, np.ndarray] = {}
    sidecar_hashes: dict[str, str] = {}
    sidecar_sha = "none"
    if sidecar_path is not None and sidecar_path.exists():
        try:
            _, sidecar_sha = validate_cold_sidecar_npz(sidecar_path, expected_warm_sha256=warm_sha)
            with np.load(sidecar_path, allow_pickle=False) as sz:
                s_oids = [str(x) for x in sz["oracle_ids"]]
                s_ih = [str(x) for x in sz["input_hashes"]]
                s_arr = (sz["vec_i8"].astype(np.float32) * sz["vec_scale"][:, None]).astype(np.float32)
                for oid, ih, vec in zip(s_oids, s_ih, s_arr, strict=True):
                    if vec.shape == (dim,):
                        sidecar_vecs[oid] = vec
                        sidecar_hashes[oid] = ih
        except Exception as exc:
            print(f"[warn] Ignoring incompatible cold sidecar {sidecar_path}: {exc}", file=sys.stderr)
            sidecar_vecs = {}
            sidecar_hashes = {}
            sidecar_sha = "none"

    onnx_ready = (
        onnx_dir is not None
        and _onnx_dir_sig(onnx_dir) != "none"
        and (ort_session is not None or has_cold_onnx_runtime())
    )

    # Identify all nonland cold/low-support cards and classify into: sidecar-exact / onnx / sidecar-oid / resmlp
    cold_nonland_idxs = [
        i for i, c in enumerate(cards)
        if (not is_land[i]) and (str(c.get("oracle_id") or c["name"]) not in oid_to_warm)
    ]

    # When both sidecar and ONNX are available, verify input_hash so edited/newly tagged cards re-encode via ONNX!
    onnx_needed_idxs: list[int] = []
    sidecar_exact_idxs: list[int] = []
    sidecar_oid_idxs: list[int] = []
    resmlp_needed_idxs: list[int] = []

    deploy_glossary: dict[str, str] | None = None
    onnx_failed = False
    if onnx_ready and cold_nonland_idxs:
        try:
            deploy_glossary = build_mechanic_glossary(cards, eligible_mask=(~is_land))
            # Load ONNX frozen tags to compute exact input hashes matching sidecar
            assert onnx_dir is not None
            with np.load(onnx_dir / "fusion_head.npz", allow_pickle=False) as hz:
                hmeta = json.loads(hz["meta_json"].tobytes().decode("utf-8"))
                if hmeta.get("format") not in SUPPORTED_COLD_ONNX_FORMATS:
                    raise ValueError(f"Unsupported ONNX fusion head format: {hmeta.get('format')!r}")
                if str(hmeta.get("warm_sha256", "")).lower() != warm_sha.lower():
                    raise ValueError("ONNX cold encoder warm_sha256 does not match warm synergy artifact")
                if int(hmeta.get("serializer_version", -1)) != COLD_SERIALIZER_VERSION:
                    raise ValueError(
                        f"ONNX fusion head serializer_version={hmeta.get('serializer_version')!r} "
                        f"!= {COLD_SERIALIZER_VERSION}"
                    )
                v2_tags_list = list(hmeta["frozen_tags"])
                v2_tag_idf = hz["tag_idf"].astype(np.float32)
                v2_gloss = {**deploy_glossary, **(hmeta.get("glossary") or {})}
            struct_cold = build_struct_features([cards[i] for i in cold_nonland_idxs])
            tags_cold = _build_v2_frozen_tags(cards, tag_idx, v2_tags_list, v2_tag_idf, subset_idxs=cold_nonland_idxs)
            for pos, ci in enumerate(cold_nonland_idxs):
                oid = str(cards[ci].get("oracle_id") or cards[ci]["name"])
                if oid in sidecar_vecs:
                    cur_ih = card_input_hash(
                        serialize_card(cards[ci], glossary=v2_gloss), struct_cold[pos], tags_cold[pos]
                    )
                    if cur_ih == sidecar_hashes.get(oid):
                        sidecar_exact_idxs.append(ci)
                    else:
                        onnx_needed_idxs.append(ci)
                else:
                    onnx_needed_idxs.append(ci)
        except Exception as exc:
            print(
                f"[warn] ONNX fusion head invalid or unreadable ({exc}); falling back to sidecar/ResMLP.",
                file=sys.stderr,
            )
            onnx_needed_idxs.clear()
            sidecar_exact_idxs.clear()
            onnx_ready = False
            onnx_failed = True

    if not onnx_ready:
        for ci in cold_nonland_idxs:
            oid = str(cards[ci].get("oracle_id") or cards[ci]["name"])
            if oid in sidecar_vecs:
                sidecar_oid_idxs.append(ci)
            else:
                resmlp_needed_idxs.append(ci)

    # Encode any ONNX-needed cold cards (0 on normal days when all current cards match sidecar!)
    onnx_vecs_by_idx: dict[int, np.ndarray] = {}
    onnx_cache_hits = 0
    onnx_encoded = 0
    if onnx_needed_idxs and onnx_ready and onnx_dir is not None:
        try:
            vecs_o, onnx_cache_hits, onnx_encoded = _encode_cold_subset_onnx(
                cards,
                onnx_needed_idxs,
                tag_idx,
                onnx_dir=onnx_dir,
                encoder_cache_path=encoder_cache_path,
                low_sup_oids=low_sup_oids,
                expected_warm_sha256=warm_sha,
                glossary_override=deploy_glossary,
                ort_session=ort_session,
                fast_tokenizer=fast_tokenizer,
            )
            for ci, v in zip(onnx_needed_idxs, vecs_o, strict=True):
                onnx_vecs_by_idx[ci] = v
        except Exception as exc:
            print(
                f"[warn] ONNX cold encoding failed ({exc}); falling back to sidecar/ResMLP.",
                file=sys.stderr,
            )
            onnx_failed = True
            for ci in onnx_needed_idxs:
                oid = str(cards[ci].get("oracle_id") or cards[ci]["name"])
                if oid in sidecar_vecs:
                    sidecar_oid_idxs.append(ci)
                else:
                    resmlp_needed_idxs.append(ci)

    # Only compute v1 ResMLP features when actually needed (tau > 0 warm blending OR fallback cold cards)!
    need_resmlp = (tau > 0.0) or bool(resmlp_needed_idxs)
    proj_dir: np.ndarray | None = None
    has_potion_flag = False
    if need_resmlp:
        lsa_vocab = {t: idx for idx, t in enumerate(meta["lsa_terms"])}
        lsa_out = np.zeros((n_cards, lsa_comp.shape[0]), dtype=np.float32)
        comp_t = lsa_comp.T
        for i, c in enumerate(cards):
            if is_land[i]:
                continue
            txt = f"{type_lines[i]} | {_normalize_self_name(c['name'], oracle_texts[i])}".lower()
            words = tok_re.findall(txt)
            grams = words + [f"{a} {b}" for a, b in zip(words, words[1:], strict=False)]
            cnt = Counter(g for g in grams if g in lsa_vocab)
            if not cnt:
                continue
            cols = np.fromiter((lsa_vocab[g] for g in cnt), dtype=np.int32, count=len(cnt))
            vals = np.fromiter(
                ((1.0 + math.log(cnt[g])) * float(lsa_idf[lsa_vocab[g]]) for g in cnt),
                dtype=np.float32,
                count=len(cnt),
            )
            nrm = float(np.linalg.norm(vals))
            if nrm > 1e-12:
                v = (vals / nrm) @ comp_t[cols]
                vn = float(np.linalg.norm(v))
                if vn > 1e-12:
                    lsa_out[i] = v / vn

        pot_dim = int(ridge_w.shape[0]) - lsa_comp.shape[0] - 32 - (
            len(meta["top_kws"]) + len(meta["top_subs"]) + len(meta["top_mentions"])
        ) - len(meta["frozen_tags"]) - 2
        if potion_emb is not None and potion_emb.ndim == 2 and potion_emb.shape == (n_cards, pot_dim):
            pn = np.linalg.norm(potion_emb, axis=1, keepdims=True)
            pot_out = np.where(pn > 1e-12, potion_emb / np.maximum(1e-12, pn), 0.0).astype(np.float32)
            has_potion_flag = True
        else:
            pot_out = np.zeros((n_cards, max(1, pot_dim)), dtype=np.float32)

        stats = np.zeros((n_cards, 32), dtype=np.float32)
        for i, c in enumerate(cards):
            if is_land[i]:
                continue
            ci = 0
            for col in c.get("color_identity") or []:
                ci |= _CI_BITS.get(col, 0)
            cols_b = 0
            for col in card_colors(c):
                cols_b |= _CI_BITS.get(col, 0)
            for b in range(5):
                stats[i, b] = 1.0 if (ci & (1 << b)) else 0.0
                stats[i, 5 + b] = 1.0 if (cols_b & (1 << b)) else 0.0
            mv = min(10.0, float(card_cmc(c)))
            stats[i, 10] = mv / 10.0
            stats[i, 11] = 1.0 if mv <= 2.0 else 0.0
            stats[i, 12] = 1.0 if mv >= 6.0 else 0.0
            tl_low = type_lines[i].lower()
            for ti, tok in enumerate(_TYPE_TOKENS):
                stats[i, 13 + ti] = 1.0 if tok in tl_low else 0.0
            pw = _safe_float(front_stat(c, "power"))
            tg = _safe_float(front_stat(c, "toughness"))
            stats[i, 21] = (min(12.0, max(0.0, pw)) / 12.0) if pw is not None else 0.0
            stats[i, 22] = (min(12.0, max(0.0, tg)) / 12.0) if tg is not None else 0.0
            tb = int(card_trigger_bitmask(c))
            stats[i, 23] = 1.0 if (tb & 1) else 0.0
            stats[i, 24] = 1.0 if (tb & 2) else 0.0
            stats[i, 25] = 1.0 if (tb & 4) else 0.0
            rb = int(card_role_bitmask(c))
            for ri in range(6):
                stats[i, 26 + ri] = 1.0 if (rb & (1 << ri)) else 0.0
        sn = np.linalg.norm(stats, axis=1, keepdims=True)
        stats = np.where(sn > 1e-12, stats / np.maximum(1e-12, sn), 0.0).astype(np.float32)

        top_kws = meta["top_kws"]
        top_subs = meta["top_subs"]
        top_mentions = meta["top_mentions"]
        meta_mat = np.zeros((n_cards, len(top_kws) + len(top_subs) + len(top_mentions)), dtype=np.float32)
        kw_pos = {k: idx for idx, k in enumerate(top_kws)}
        sub_pos = {s: len(top_kws) + idx for idx, s in enumerate(top_subs)}
        men_base = len(top_kws) + len(top_subs)
        for i, c in enumerate(cards):
            if is_land[i]:
                continue
            for kw in c.get("keywords") or []:
                p = kw_pos.get(str(kw).strip().lower())
                if p is not None:
                    meta_mat[i, p] = 1.0
            tl = type_lines[i]
            if " — " in tl:
                for face in tl.split(" // "):
                    if " — " in face:
                        for sub in face.split(" — ", 1)[1].split():
                            p = sub_pos.get(sub.strip().lower())
                            if p is not None:
                                meta_mat[i, p] = 1.0
            ot_low = oracle_texts[i].lower()
            for mi, term in enumerate(top_mentions):
                if term in ot_low:
                    meta_mat[i, men_base + mi] = 1.0
        mn = np.linalg.norm(meta_mat, axis=1, keepdims=True)
        meta_mat = np.where(mn > 1e-12, meta_mat / np.maximum(1e-12, mn), 0.0).astype(np.float32)

        frozen_tags = meta["frozen_tags"]
        tags_mat = np.zeros((n_cards, len(frozen_tags)), dtype=np.float32)
        if tag_idx is not None:
            for tid, sl in enumerate(frozen_tags):
                wt = float(tag_idf[tid])
                for oid in tag_idx.direct_oids_by_slug.get(sl, ()):
                    for di in oid_to_idxs.get(oid, ()):
                        tags_mat[di, tid] = wt
        tn = np.linalg.norm(tags_mat, axis=1, keepdims=True)
        tags_mat = np.where(tn > 1e-12, tags_mat / np.maximum(1e-12, tn), 0.0).astype(np.float32)

        ht = (np.abs(tags_mat).sum(axis=1, keepdims=True) > 1e-8).astype(np.float32)
        hp = (np.abs(pot_out).sum(axis=1, keepdims=True) > 1e-8).astype(np.float32)
        x = np.hstack(
            [
                lsa_out * float(scales["lsa"]),
                (pot_out * hp) * float(scales["potion"]),
                stats * float(scales["stats"]),
                meta_mat * float(scales["meta"]),
                (tags_mat * ht) * float(scales["tags"]),
                ht * float(scales["has_tags"]),
                hp * float(scales["has_potion"]),
            ]
        ).astype(np.float32)

        if mlp is not None:
            lin_o = x @ mlp["lin_w"].T + mlp["lin_b"]
            h1 = x @ mlp["fc1_w"].T + mlp["fc1_b"]
            h1 = 0.5 * h1 * (1.0 + erf(h1 / math.sqrt(2.0)))
            raw_p = lin_o + (h1 @ mlp["fc2_w"].T + mlp["fc2_b"])
        else:
            raw_p = x @ ridge_w + ridge_b
        proj_dir = (raw_p / np.maximum(1e-8, np.linalg.norm(raw_p, axis=1, keepdims=True))).astype(np.float32)
    else:
        has_potion_flag = potion_emb is not None and potion_emb.ndim == 2 and potion_emb.shape[0] == n_cards

    # Assemble final aligned matrix (warm untouched; cold resolved via sidecar -> ONNX -> ResMLP)
    out = np.zeros((n_cards, dim), dtype=np.float32)
    sidecar_used_set = set(sidecar_exact_idxs) | set(sidecar_oid_idxs)
    n_warm_matched = 0
    n_cold_sidecar = 0
    n_cold_onnx = 0
    n_cold_resmlp = 0
    n_old_low = 0

    for i, c in enumerate(cards):
        if is_land[i]:
            continue
        oid = str(c.get("oracle_id") or c["name"])
        wi = oid_to_warm.get(oid)
        if wi is not None:
            n_warm_matched += 1
            ne = float(warm_neff[wi])
            a = ne / (ne + tau) if tau > 0.0 else 1.0
            if a < 1.0 and proj_dir is not None:
                dvec = a * warm_unit[wi] + (1.0 - a) * proj_dir[i]
                dn = float(np.linalg.norm(dvec))
                if dn > 1e-8:
                    dvec = dvec / dn
            else:
                dvec = warm_unit[wi]
            out[i] = dvec * float(warm_gains[wi])
        elif i in onnx_vecs_by_idx:
            n_cold_onnx += 1
            if oid in low_sup_oids:
                n_old_low += 1
            out[i] = onnx_vecs_by_idx[i]
        elif i in sidecar_used_set and oid in sidecar_vecs:
            n_cold_sidecar += 1
            if oid in low_sup_oids:
                n_old_low += 1
            out[i] = sidecar_vecs[oid]
        else:
            assert proj_dir is not None
            n_cold_resmlp += 1
            if oid in low_sup_oids:
                n_old_low += 1
                out[i] = proj_dir[i] * old_low_rho
            else:
                out[i] = proj_dir[i] * cold_rho

    sidecar_model_id = ""
    if sidecar_path is not None and sidecar_path.exists() and sidecar_sha != "none":
        try:
            with np.load(sidecar_path, allow_pickle=False) as sz_m:
                sidecar_model_id = str(json.loads(sz_m["meta_json"].tobytes().decode("utf-8")).get("model_id", ""))
        except Exception:
            sidecar_model_id = ""
    if "v4" in sidecar_model_id or meta.get("format") == "scrylens-synergy-v4":
        proj_prefix = "v4-ens2"
    elif "v3" in sidecar_model_id or meta.get("format") == "scrylens-synergy-v3":
        proj_prefix = "v3-ens3"
    else:
        proj_prefix = "bge-large-v2"
    if n_cold_onnx > 0 and n_cold_sidecar > 0:
        cold_proj_label = f"{proj_prefix}-sidecar+onnx"
    elif n_cold_sidecar > 0:
        cold_proj_label = f"{proj_prefix}-sidecar"
    elif n_cold_onnx > 0:
        cold_proj_label = f"{proj_prefix}-onnx"
    else:
        cold_proj_label = "resmlp-v1"

    summary = {
        "format": str(meta.get("format", "scrylens-synergy-v1")),
        "model_kind": str(meta.get("model_kind", "infonce")),
        "has_b2": has_b2,
        "has_v4": has_v4,
        "dim": dim,
        "beta_k": float(meta.get("beta_k", DEFAULT_SYNERGY_BETA_K)),
        "blend_tau": tau,
        "cold_rho": cold_rho,
        "old_low_rho": old_low_rho,
        "training_cutoff": str(meta.get("training_cutoff", "")),
        "n_cards": n_cards,
        "n_warm_matched": n_warm_matched,
        "n_old_low": n_old_low,
        "n_cold_projected": n_cold_sidecar + n_cold_onnx + n_cold_resmlp,
        "n_cold_sidecar": n_cold_sidecar,
        "n_cold_sidecar_unverified": len(sidecar_oid_idxs),
        "n_cold_onnx": n_cold_onnx,
        "n_cold_resmlp": n_cold_resmlp,
        "onnx_cache_hits": onnx_cache_hits,
        "onnx_encoded": onnx_encoded,
        "onnx_failed": onnx_failed,
        "cold_projector": cold_proj_label,
        "sidecar_sha256": sidecar_sha,
        "has_potion": has_potion_flag,
        "has_tags": tag_idx is not None,
    }
    return out, summary


def build_synergy_cache(
    *,
    cache_dir: Path | str | None = None,
    oracle_path: Path | None = None,
    tags_path: Path | None = None,
    npz_path: Path | None = None,
    sidecar_path: Path | None = None,
    onnx_dir: Path | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Align `synergy-v1.npz` (+ optional v2 cold sidecar / ONNX encoder) and cache `emb_synergy_128.npy`."""
    paths = CachePaths.from_dir(cache_dir)
    op = Path(oracle_path) if oracle_path is not None else paths.oracle_json
    tp = Path(tags_path) if tags_path is not None else paths.oracle_tags_json
    src_npz = Path(npz_path) if npz_path is not None else paths.synergy_model_npz
    sc_path = Path(sidecar_path) if sidecar_path is not None else paths.synergy_cold_sidecar_npz
    ox_dir = Path(onnx_dir) if onnx_dir is not None else paths.synergy_cold_onnx_dir
    if not op.exists():
        raise FileNotFoundError(f"Scryfall oracle cards cache not found at {op}. Run: scrylens refresh")
    if not src_npz.exists():
        raise FileNotFoundError(
            f"Synergy model artifact not found at {src_npz}. Run: scrylens refresh --with-synergy"
        )

    pin = SYNERGY_RELEASE_SHA256 if (npz_path is None and SYNERGY_RELEASE_SHA256) else None
    _, artifact_sha = validate_synergy_npz(src_npz, expected_sha256=pin)

    raw_cards = json.loads(op.read_text(encoding="utf-8"))
    cards = filter_commander_paper_cards(raw_cards)
    n_cards = len(cards)
    card_keys = [card_cache_key(c) for c in cards]
    card_keys_sha12 = hashlib.sha256("\n".join(card_keys).encode("utf-8")).hexdigest()[:12]
    tags_sig = f"{tp.stat().st_size}:{int(tp.stat().st_mtime)}" if tp.exists() else "none"
    sidecar_sig = _sidecar_cache_sig(sc_path)
    onnx_sig = _onnx_dir_sig(ox_dir) if has_cold_onnx_runtime() else "none"

    potion_emb: np.ndarray | None = None
    if paths.potion_cache.exists() and paths.emb_keys_cache.exists():
        try:
            emb_keys = json.loads(paths.emb_keys_cache.read_text(encoding="utf-8"))
            if emb_keys == card_keys:
                p_arr = np.load(paths.potion_cache, allow_pickle=False)
                if p_arr.ndim == 2 and p_arr.shape[0] == n_cards:
                    potion_emb = p_arr.astype(np.float32)
        except Exception:
            potion_emb = None
    has_pot = potion_emb is not None

    if not force and paths.synergy_cache.exists() and paths.synergy_meta_cache.exists():
        try:
            old_m = json.loads(paths.synergy_meta_cache.read_text(encoding="utf-8"))
            onnx_ok = (not has_cold_onnx_runtime()) or (
                old_m.get("onnx_sig") == onnx_sig and not (onnx_sig != "none" and old_m.get("onnx_failed"))
            )
            b2_ok = (not bool(old_m.get("has_b2"))) or paths.synergy_b2_cache.exists()
            v4_ok = (not bool(old_m.get("has_v4"))) or paths.synergy_v4_cache.exists()
            if (
                old_m.get("card_keys_sha12") == card_keys_sha12
                and old_m.get("artifact_sha256") == artifact_sha
                and old_m.get("tags_sig") == tags_sig
                and old_m.get("sidecar_sig") == sidecar_sig
                and onnx_ok
                and b2_ok
                and v4_ok
                and bool(old_m.get("has_potion")) == has_pot
                and int(old_m.get("code_version", 0)) == SYNERGY_CODE_VERSION
            ):
                arr = np.load(paths.synergy_cache, allow_pickle=False)
                if arr.ndim == 2 and arr.shape[0] == n_cards:
                    return {"rebuilt": False, **old_m}
        except Exception:
            pass

    t0 = time.time()
    tag_idx = load_oracle_tags(tp) if tp.exists() else None
    mat, summary = align_synergy_matrix(
        cards,
        tag_idx,
        npz_path=src_npz,
        potion_emb=potion_emb,
        sidecar_path=sc_path if sc_path.exists() else None,
        onnx_dir=ox_dir if onnx_sig != "none" else None,
        encoder_cache_path=paths.synergy_cold_encoder_cache,
    )
    v4_adapters = extract_v4_adapters(cards, npz_path=src_npz)
    if v4_adapters is not None:
        _atomic_save_npz(paths.synergy_v4_cache, **v4_adapters)
        paths.synergy_b2_cache.unlink(missing_ok=True)
        summary["has_v4"] = True
        summary["has_b2"] = False
    else:
        paths.synergy_v4_cache.unlink(missing_ok=True)
        summary["has_v4"] = False
        b2_adapters = extract_b2_adapters(cards, npz_path=src_npz)
        if b2_adapters is not None:
            _atomic_save_npz(paths.synergy_b2_cache, **b2_adapters)
            summary["has_b2"] = True
        else:
            paths.synergy_b2_cache.unlink(missing_ok=True)
            summary["has_b2"] = False

    meta_out = {
        **summary,
        "card_keys_sha12": card_keys_sha12,
        "artifact_sha256": artifact_sha,
        "tags_sig": tags_sig,
        "sidecar_sig": sidecar_sig,
        "onnx_sig": onnx_sig,
        "code_version": SYNERGY_CODE_VERSION,
        "elapsed_s": round(time.time() - t0, 2),
    }
    _atomic_save_npy(paths.synergy_cache, mat)
    atomic_write_bytes(paths.synergy_meta_cache, json.dumps(meta_out, ensure_ascii=False).encode("utf-8"))
    return {"rebuilt": True, **meta_out}


def extract_b2_adapters(cards: list[dict[str, Any]], *, npz_path: Path) -> dict[str, np.ndarray] | None:
    """Extract and align `B2_multi_theme_attn4` query adapter arrays from a `synergy-v3.npz` artifact."""
    with np.load(npz_path, allow_pickle=False) as z:
        if not B2_ADAPTER_REQUIRED_KEYS.issubset(set(z.files)):
            return None
        warm_oids = [str(x) for x in z["warm_oracle_ids"]]
        warm_alpha = np.clip(z["warm_alpha_in"].astype(np.float32), -1.5, 1.5)
        oid_to_warm = {oid: wi for wi, oid in enumerate(warm_oids)}

        alpha_in = np.zeros(len(cards), dtype=np.float32)
        for i, c in enumerate(cards):
            tl = str(c.get("type_line") or "").split(" // ")[0].lower()
            if "land" in tl:
                continue
            oid = str(c.get("oracle_id") or c["name"])
            wi = oid_to_warm.get(oid)
            if wi is not None:
                alpha_in[i] = warm_alpha[wi]

        b2_out = {
            "alpha_in": alpha_in,
            "wc_res": z["b2_wc_res"].astype(np.float16),
            "wd_res": z["b2_wd_res"].astype(np.float16),
            "state_w0": z["b2_state_w0"].astype(np.float32),
            "state_b0": z["b2_state_b0"].astype(np.float32),
            "state_w1": z["b2_state_w1"].astype(np.float32).reshape(-1),
            "state_b1": z["b2_state_b1"].astype(np.float32).reshape(1),
            "head_proto_w0": z["b2_head_proto_w0"].astype(np.float16),
            "head_proto_b0": z["b2_head_proto_b0"].astype(np.float32),
            "head_proto_w1": z["b2_head_proto_w1"].astype(np.float16),
            "head_proto_b1": z["b2_head_proto_b1"].astype(np.float32),
            "head_key_w": z["b2_head_key_w"].astype(np.float16),
            "head_wd": z["b2_head_wd"].astype(np.float16),
            "log_head_tau": np.asarray([float(np.asarray(z["b2_log_head_tau"]).reshape(-1)[0])], dtype=np.float32),
            "head_mix_logit": np.asarray([float(np.asarray(z["b2_head_mix_logit"]).reshape(-1)[0])], dtype=np.float32),
        }
        dim = int(b2_out["wc_res"].shape[0])
        if not _validate_b2_adapter_dict(b2_out, len(cards), dim):
            raise ValueError("Invalid or non-finite B2 adapter tensors in synergy artifact")
        return b2_out


def _validate_b2_adapter_dict(d: dict[str, Any], expected_n_cards: int, expected_dim: int) -> bool:
    """Validate exact shapes and finiteness of all B2_attn4 adapter tensors."""
    try:
        if expected_dim <= 0 or expected_n_cards < 0:
            return False
        if np.asarray(d["alpha_in"]).shape != (expected_n_cards,):
            return False
        if np.asarray(d["wc_res"]).shape != (expected_dim, expected_dim):
            return False
        if np.asarray(d["wd_res"]).shape != (expected_dim, expected_dim):
            return False
        if np.asarray(d["head_key_w"]).shape != (expected_dim, expected_dim):
            return False
        head_wd = np.asarray(d["head_wd"])
        if head_wd.ndim != 3 or head_wd.shape[1:] != (expected_dim, expected_dim) or not (1 <= head_wd.shape[0] <= 16):
            return False
        h_cnt = int(head_wd.shape[0])
        proto_w0 = np.asarray(d["head_proto_w0"])
        if proto_w0.ndim != 2 or proto_w0.shape[1] != 2 * expected_dim or proto_w0.shape[0] <= 0:
            return False
        p_hid = int(proto_w0.shape[0])
        if np.asarray(d["head_proto_b0"]).shape != (p_hid,):
            return False
        if np.asarray(d["head_proto_w1"]).shape != (h_cnt * expected_dim, p_hid):
            return False
        if np.asarray(d["head_proto_b1"]).shape != (h_cnt * expected_dim,):
            return False
        state_w0 = np.asarray(d["state_w0"])
        if state_w0.ndim != 2 or state_w0.shape[1] != 7 or state_w0.shape[0] <= 0:
            return False
        s_hid = int(state_w0.shape[0])
        if np.asarray(d["state_b0"]).shape != (s_hid,) or np.asarray(d["state_w1"]).shape != (s_hid,):
            return False
        if np.asarray(d["state_b1"]).size != 1:
            return False
        if np.asarray(d["log_head_tau"]).size != 1 or np.asarray(d["head_mix_logit"]).size != 1:
            return False
        return all(bool(np.all(np.isfinite(np.asarray(v, dtype=np.float32)))) for v in d.values())
    except Exception:
        return False


def load_b2_adapters_npz(path: Path, expected_n_cards: int, expected_dim: int) -> dict[str, Any] | None:
    """Load cached `emb_synergy_b2.npz` adapters for fast NumPy `B2_attn4` scoring."""
    if not path.exists():
        return None
    req = {
        "alpha_in",
        "wc_res",
        "wd_res",
        "state_w0",
        "state_b0",
        "state_w1",
        "state_b1",
        "head_proto_w0",
        "head_proto_b0",
        "head_proto_w1",
        "head_proto_b1",
        "head_key_w",
        "head_wd",
        "log_head_tau",
        "head_mix_logit",
    }
    try:
        with np.load(path, allow_pickle=False) as z:
            if not req.issubset(set(z.files)):
                return None
            out = {
                "alpha_in": np.clip(z["alpha_in"].astype(np.float32), -1.5, 1.5),
                "wc_res": z["wc_res"].astype(np.float32),
                "wd_res": z["wd_res"].astype(np.float32),
                "state_w0": z["state_w0"].astype(np.float32),
                "state_b0": z["state_b0"].astype(np.float32),
                "state_w1": z["state_w1"].astype(np.float32).reshape(-1),
                "state_b1": z["state_b1"].astype(np.float32).reshape(1),
                "head_proto_w0": z["head_proto_w0"].astype(np.float32),
                "head_proto_b0": z["head_proto_b0"].astype(np.float32),
                "head_proto_w1": z["head_proto_w1"].astype(np.float32),
                "head_proto_b1": z["head_proto_b1"].astype(np.float32),
                "head_key_w": z["head_key_w"].astype(np.float32),
                "head_wd": z["head_wd"].astype(np.float32),
                "log_head_tau": float(np.asarray(z["log_head_tau"]).reshape(-1)[0]),
                "head_mix_logit": float(np.asarray(z["head_mix_logit"]).reshape(-1)[0]),
            }
            if not _validate_b2_adapter_dict(out, expected_n_cards, expected_dim):
                return None
            return out
    except Exception:
        return None


def score_deck_synergy_b2(
    mat: np.ndarray,
    b2: dict[str, Any],
    cmdr_idxs: list[int],
    nonland_idxs: list[int],
    *,
    deck_ci_bits: int,
    valid_mask: np.ndarray | None = None,
    beta_k: float = DEFAULT_SYNERGY_BETA_K,
) -> np.ndarray:
    """Exact pure-NumPy `B2_multi_theme_attn4` deck synergy scorer (1:1 parity with PyTorch & Rust WASM)."""
    n_cards, dim = mat.shape
    if n_cards == 0 or dim == 0:
        return np.zeros(n_cards, dtype=np.float32)

    def _gelu(x: np.ndarray) -> np.ndarray:
        return (0.5 * x * (1.0 + erf(x / math.sqrt(2.0)))).astype(np.float32)

    def _sigmoid(x: float) -> float:
        c = max(-30.0, min(30.0, float(x)))
        return 1.0 / (1.0 + math.exp(-c))

    def _unit_rows(idxs: list[int]) -> tuple[np.ndarray, list[int]]:
        if not idxs:
            return np.zeros((0, dim), dtype=np.float32), []
        valid_i = [i for i in idxs if 0 <= i < n_cards]
        if not valid_i:
            return np.zeros((0, dim), dtype=np.float32), []
        rows = mat[valid_i].astype(np.float64, copy=False)
        norms = np.linalg.norm(rows, axis=1)
        ok = norms > 1e-8
        if not np.any(ok):
            return np.zeros((0, dim), dtype=np.float32), []
        kept = [valid_i[pos] for pos, flag in enumerate(ok) if flag]
        units = (rows[ok] / norms[ok, None]).astype(np.float32)
        return units, kept

    c_units, c_kept = _unit_rows(cmdr_idxs)
    v_units, v_kept = _unit_rows(nonland_idxs)
    n_cmdr = len(c_kept)
    k = len(v_kept)
    if n_cmdr == 0 and k == 0:
        return np.zeros(n_cards, dtype=np.float32)

    eye = np.eye(dim, dtype=np.float32)
    wc = eye + b2["wc_res"].astype(np.float32, copy=False)
    wd = eye + b2["wd_res"].astype(np.float32, copy=False)

    vc = c_units.mean(axis=0).astype(np.float32) if n_cmdr > 0 else np.zeros(dim, dtype=np.float32)
    vc_t = (vc @ wc).astype(np.float32) if n_cmdr > 0 else np.zeros(dim, dtype=np.float32)

    if k == 0:
        qn = float(np.linalg.norm(vc_t))
        if qn <= 1e-12:
            return np.zeros(n_cards, dtype=np.float32)
        q0 = (vc_t / qn).astype(np.float32)
        if valid_mask is not None:
            out = np.zeros(n_cards, dtype=np.float32)
            v_idx = np.where(valid_mask)[0]
            if len(v_idx) > 0:
                out[v_idx] = (mat[v_idx] @ q0).astype(np.float32)
            return out
        return (mat @ q0).astype(np.float32)

    alpha_all = b2["alpha_in"]
    vis_alpha = np.clip(alpha_all[v_kept].astype(np.float32, copy=False), -1.5, 1.5)
    w_in = np.exp(vis_alpha)
    w_sum = max(1e-6, float(w_in.sum()))
    vv_w = ((v_units * w_in[:, None]).sum(axis=0) / w_sum).astype(np.float32)
    vv_t = (vv_w @ wd).astype(np.float32)

    st_feat = np.array(
        [
            math.log1p(float(k)) / 4.0,
            1.0 if n_cmdr > 1.5 else 0.0,
            float((deck_ci_bits >> 0) & 1),
            float((deck_ci_bits >> 1) & 1),
            float((deck_ci_bits >> 2) & 1),
            float((deck_ci_bits >> 3) & 1),
            float((deck_ci_bits >> 4) & 1),
        ],
        dtype=np.float32,
    )
    h_st = _gelu(st_feat @ b2["state_w0"].T + b2["state_b0"])
    delta_beta = float(np.dot(h_st, b2["state_w1"]) + float(b2["state_b1"][0]))
    bk = max(0.0, float(beta_k))
    base_beta = max(1e-4, min(1.0 - 1e-4, bk / (bk + float(k))))
    base_logit = math.log(base_beta / (1.0 - base_beta))
    beta = _sigmoid(base_logit + delta_beta)
    omb = 1.0 - beta

    q0_raw = beta * vc_t + omb * vv_t
    q0_n = float(np.linalg.norm(q0_raw))
    if q0_n <= 1e-12:
        return np.zeros(n_cards, dtype=np.float32)
    q0 = (q0_raw / q0_n).astype(np.float32)

    # Extra multi-theme attention heads
    head_wd = b2["head_wd"].astype(np.float32, copy=False)
    h_cnt = int(head_wd.shape[0])
    proto_in = np.concatenate([vc, vv_w], axis=0)
    hp = _gelu(proto_in @ b2["head_proto_w0"].astype(np.float32, copy=False).T + b2["head_proto_b0"])
    protos_raw = (hp @ b2["head_proto_w1"].astype(np.float32, copy=False).T + b2["head_proto_b1"]).reshape(h_cnt, dim)
    protos = protos_raw / np.maximum(1e-12, np.linalg.norm(protos_raw, axis=1, keepdims=True))

    keys_raw = v_units @ b2["head_key_w"].astype(np.float32, copy=False).T
    keys = keys_raw / np.maximum(1e-12, np.linalg.norm(keys_raw, axis=1, keepdims=True))

    d_scale = float(dim) ** 0.25
    attn_logits = (protos @ keys.T) * d_scale + 0.5 * vis_alpha[None, :]  # [H, k]
    attn_logits = attn_logits - attn_logits.max(axis=1, keepdims=True)
    attn_e = np.exp(attn_logits)
    attn_w = attn_e / np.maximum(1e-12, attn_e.sum(axis=1, keepdims=True))
    pooled_h = attn_w @ v_units  # [H, D]
    q_list = [q0]
    for h in range(h_cnt):
        pooled_ht = pooled_h[h] @ (eye + head_wd[h])
        qh_raw = beta * vc_t + omb * pooled_ht
        qh_n = float(np.linalg.norm(qh_raw))
        q_list.append((qh_raw / max(1e-12, qh_n)).astype(np.float32))
    q_all = np.stack(q_list, axis=0)  # [1+H, D]

    log_tau_scalar = float(np.asarray(b2["log_head_tau"]).reshape(-1)[0])
    mix_logit_scalar = float(np.asarray(b2["head_mix_logit"]).reshape(-1)[0])
    tau_h = math.exp(max(math.log(0.08), min(math.log(0.80), log_tau_scalar)))
    mix = _sigmoid(mix_logit_scalar)
    log_m = math.log(float(q_all.shape[0]))

    def _score_rows(sub_mat: np.ndarray) -> np.ndarray:
        sh = (sub_mat @ q_all.T).astype(np.float32)  # [N, M]
        m_max = sh.max(axis=1, keepdims=True)
        lse = m_max[:, 0] + tau_h * (np.log(np.exp((sh - m_max) / tau_h).sum(axis=1)) - log_m)
        return ((1.0 - mix) * sh[:, 0] + mix * lse).astype(np.float32)

    if valid_mask is not None:
        out = np.zeros(n_cards, dtype=np.float32)
        v_idx = np.where(valid_mask)[0]
        if len(v_idx) > 0:
            out[v_idx] = _score_rows(mat[v_idx])
        return out
    return _score_rows(mat)


_V4_CACHE_KEYS = frozenset({
    "alpha_in",
    "is_bg",
    "wc_res",
    "wd_res",
    "null_vis",
    "null_cmdr",
    "role_emb",
    "state_w0",
    "state_b0",
    "state_w1",
    "state_b1",
    "head_proto_w0",
    "head_proto_b0",
    "head_proto_w1",
    "head_proto_b1",
    "head_key_w",
    "head_wd",
    "raw_head_tau",
    "head_mix_logit",
    "partner_attn_w0",
    "partner_attn_b0",
    "partner_attn_w1",
    "partner_attn_b1",
    "partner_inter_w",
    "tx_norm1_w",
    "tx_qkv_w",
    "tx_q_norm_w",
    "tx_k_norm_w",
    "tx_attn_bias",
    "tx_out_w",
    "tx_ls1",
    "tx_norm2_w",
    "tx_ff1_w",
    "tx_ff1_b",
    "tx_ff2_w",
    "tx_ff2_b",
    "tx_ls2",
})


def _validate_v4_adapter_dict(d: dict[str, Any], expected_n_cards: int, expected_dim: int) -> bool:
    """Validate exact shapes and finiteness of all ScryLens v4 (`set_tx_v41`) adapter tensors."""
    try:
        if expected_dim <= 0 or expected_n_cards < 0:
            return False
        if not _V4_CACHE_KEYS.issubset(set(d.keys())):
            return False
        if np.asarray(d["alpha_in"]).shape != (expected_n_cards,):
            return False
        if np.asarray(d["is_bg"]).shape != (expected_n_cards,):
            return False
        if np.asarray(d["wc_res"]).shape != (expected_dim, expected_dim):
            return False
        if np.asarray(d["wd_res"]).shape != (expected_dim, expected_dim):
            return False
        if np.asarray(d["null_vis"]).reshape(-1).shape != (expected_dim,):
            return False
        if np.asarray(d["null_cmdr"]).reshape(-1).shape != (expected_dim,):
            return False
        if np.asarray(d["role_emb"]).shape != (3, expected_dim):
            return False
        if np.asarray(d["head_key_w"]).shape != (expected_dim, expected_dim):
            return False
        head_wd = np.asarray(d["head_wd"])
        if head_wd.ndim != 3 or head_wd.shape[1:] != (expected_dim, expected_dim) or not (1 <= head_wd.shape[0] <= 16):
            return False
        h_cnt = int(head_wd.shape[0])
        proto_w0 = np.asarray(d["head_proto_w0"])
        if proto_w0.ndim != 2 or proto_w0.shape[1] != 2 * expected_dim or proto_w0.shape[0] <= 0:
            return False
        p_hid = int(proto_w0.shape[0])
        if np.asarray(d["head_proto_b0"]).shape != (p_hid,):
            return False
        if np.asarray(d["head_proto_w1"]).shape != (h_cnt * expected_dim, p_hid):
            return False
        if np.asarray(d["head_proto_b1"]).shape != (h_cnt * expected_dim,):
            return False
        state_w0 = np.asarray(d["state_w0"])
        if state_w0.ndim != 2 or state_w0.shape[1] != 8 or state_w0.shape[0] <= 0:
            return False
        s_hid = int(state_w0.shape[0])
        if np.asarray(d["state_b0"]).shape != (s_hid,) or np.asarray(d["state_w1"]).reshape(-1).shape != (s_hid,):
            return False
        if np.asarray(d["state_b1"]).size != 1:
            return False
        if np.asarray(d["raw_head_tau"]).size != 1 or np.asarray(d["head_mix_logit"]).size != 1:
            return False
        pw0 = np.asarray(d["partner_attn_w0"])
        if pw0.ndim != 2 or pw0.shape[1] != 3 * expected_dim or pw0.shape[0] <= 0:
            return False
        par_hid = int(pw0.shape[0])
        if np.asarray(d["partner_attn_b0"]).shape != (par_hid,):
            return False
        if np.asarray(d["partner_attn_w1"]).reshape(-1).shape != (par_hid,):
            return False
        if np.asarray(d["partner_attn_b1"]).size != 1:
            return False
        if np.asarray(d["partner_inter_w"]).shape != (expected_dim, expected_dim):
            return False
        qkv = np.asarray(d["tx_qkv_w"])
        if qkv.ndim != 3 or qkv.shape[1:] != (3 * expected_dim, expected_dim) or not (1 <= qkv.shape[0] <= 8):
            return False
        n_l = int(qkv.shape[0])
        ab = np.asarray(d["tx_attn_bias"])
        if ab.ndim != 2 or ab.shape[0] != n_l or ab.shape[1] <= 0 or (expected_dim % ab.shape[1]) != 0:
            return False
        d_h = expected_dim // int(ab.shape[1])
        if np.asarray(d["tx_norm1_w"]).shape != (n_l, expected_dim):
            return False
        if np.asarray(d["tx_q_norm_w"]).shape != (n_l, d_h) or np.asarray(d["tx_k_norm_w"]).shape != (n_l, d_h):
            return False
        if np.asarray(d["tx_out_w"]).shape != (n_l, expected_dim, expected_dim):
            return False
        if np.asarray(d["tx_ls1"]).shape != (n_l, expected_dim) or np.asarray(d["tx_ls2"]).shape != (n_l, expected_dim):
            return False
        if np.asarray(d["tx_norm2_w"]).shape != (n_l, expected_dim):
            return False
        if np.asarray(d["tx_ff1_w"]).shape != (n_l, 2 * expected_dim, expected_dim):
            return False
        if np.asarray(d["tx_ff1_b"]).shape != (n_l, 2 * expected_dim):
            return False
        if np.asarray(d["tx_ff2_w"]).shape != (n_l, expected_dim, expected_dim):
            return False
        if np.asarray(d["tx_ff2_b"]).shape != (n_l, expected_dim):
            return False
        return all(bool(np.all(np.isfinite(np.asarray(v, dtype=np.float32)))) for v in d.values())
    except Exception:
        return False


def extract_v4_adapters(cards: list[dict[str, Any]], *, npz_path: Path) -> dict[str, np.ndarray] | None:
    """Extract and align `ScryLens v4` (`set_tx_v41`) query encoder arrays from `synergy-v4.npz`."""
    with np.load(npz_path, allow_pickle=False) as z:
        if not V4_ADAPTER_REQUIRED_KEYS.issubset(set(z.files)):
            return None
        warm_oids = [str(x) for x in z["warm_oracle_ids"]]
        warm_alpha = np.clip(z["warm_alpha_in"].astype(np.float32), -1.5, 1.5)
        warm_bg = z["warm_is_bg"].astype(np.uint8)
        oid_to_warm = {oid: wi for wi, oid in enumerate(warm_oids)}

        alpha_in = np.zeros(len(cards), dtype=np.float32)
        is_bg = np.zeros(len(cards), dtype=np.uint8)
        for i, c in enumerate(cards):
            tl = str(c.get("type_line") or "").split(" // ")[0].lower()
            if "land" in tl:
                continue
            oid = str(c.get("oracle_id") or c["name"])
            wi = oid_to_warm.get(oid)
            if wi is not None:
                alpha_in[i] = warm_alpha[wi]
                is_bg[i] = warm_bg[wi]
            elif "legendary" in tl and "background" in tl:
                is_bg[i] = 1

        v4_out: dict[str, np.ndarray] = {
            "alpha_in": alpha_in,
            "is_bg": is_bg,
            "wc_res": z["v4_wc_res"].astype(np.float16),
            "wd_res": z["v4_wd_res"].astype(np.float16),
            "null_vis": z["v4_null_vis"].reshape(-1).astype(np.float32),
            "null_cmdr": z["v4_null_cmdr"].reshape(-1).astype(np.float32),
            "role_emb": z["v4_role_emb"].astype(np.float32),
            "state_w0": z["v4_state_w0"].astype(np.float32),
            "state_b0": z["v4_state_b0"].astype(np.float32),
            "state_w1": z["v4_state_w1"].astype(np.float32).reshape(-1),
            "state_b1": z["v4_state_b1"].astype(np.float32).reshape(1),
            "head_proto_w0": z["v4_head_proto_w0"].astype(np.float16),
            "head_proto_b0": z["v4_head_proto_b0"].astype(np.float32),
            "head_proto_w1": z["v4_head_proto_w1"].astype(np.float16),
            "head_proto_b1": z["v4_head_proto_b1"].astype(np.float32),
            "head_key_w": z["v4_head_key_w"].astype(np.float16),
            "head_wd": z["v4_head_wd"].astype(np.float16),
            "raw_head_tau": np.asarray([float(np.asarray(z["v4_raw_head_tau"]).reshape(-1)[0])], dtype=np.float32),
            "head_mix_logit": np.asarray([float(np.asarray(z["v4_head_mix_logit"]).reshape(-1)[0])], dtype=np.float32),
            "partner_attn_w0": z["v4_partner_attn_w0"].astype(np.float16),
            "partner_attn_b0": z["v4_partner_attn_b0"].astype(np.float32),
            "partner_attn_w1": z["v4_partner_attn_w1"].astype(np.float32).reshape(-1),
            "partner_attn_b1": z["v4_partner_attn_b1"].astype(np.float32).reshape(1),
            "partner_inter_w": z["v4_partner_inter_w"].astype(np.float16),
            "tx_norm1_w": z["v4_tx_norm1_w"].astype(np.float32),
            "tx_qkv_w": z["v4_tx_qkv_w"].astype(np.float16),
            "tx_q_norm_w": z["v4_tx_q_norm_w"].astype(np.float32),
            "tx_k_norm_w": z["v4_tx_k_norm_w"].astype(np.float32),
            "tx_attn_bias": z["v4_tx_attn_bias"].astype(np.float32),
            "tx_out_w": z["v4_tx_out_w"].astype(np.float16),
            "tx_ls1": z["v4_tx_ls1"].astype(np.float32),
            "tx_norm2_w": z["v4_tx_norm2_w"].astype(np.float32),
            "tx_ff1_w": z["v4_tx_ff1_w"].astype(np.float16),
            "tx_ff1_b": z["v4_tx_ff1_b"].astype(np.float32),
            "tx_ff2_w": z["v4_tx_ff2_w"].astype(np.float16),
            "tx_ff2_b": z["v4_tx_ff2_b"].astype(np.float32),
            "tx_ls2": z["v4_tx_ls2"].astype(np.float32),
        }
        dim = int(v4_out["wc_res"].shape[0])
        if not _validate_v4_adapter_dict(v4_out, len(cards), dim):
            raise ValueError("Invalid or non-finite ScryLens v4 adapter tensors in synergy artifact")
        return v4_out


def load_v4_adapters_npz(path: Path, expected_n_cards: int, expected_dim: int) -> dict[str, Any] | None:
    """Load cached `emb_synergy_v4.npz` adapters for fast pure-NumPy `ScryLens v4` scoring."""
    if not path.exists():
        return None
    try:
        with np.load(path, allow_pickle=False) as z:
            if not _V4_CACHE_KEYS.issubset(set(z.files)):
                return None
            out: dict[str, Any] = {
                k: (z[k].astype(np.uint8) if k == "is_bg" else z[k].astype(np.float32))
                for k in _V4_CACHE_KEYS
            }
            out["alpha_in"] = np.clip(out["alpha_in"], -1.5, 1.5)
            out["state_w1"] = out["state_w1"].reshape(-1)
            out["state_b1"] = out["state_b1"].reshape(1)
            out["partner_attn_w1"] = out["partner_attn_w1"].reshape(-1)
            out["partner_attn_b1"] = out["partner_attn_b1"].reshape(1)
            out["raw_head_tau"] = float(out["raw_head_tau"].reshape(-1)[0])
            out["head_mix_logit"] = float(out["head_mix_logit"].reshape(-1)[0])
            if not _validate_v4_adapter_dict(out, expected_n_cards, expected_dim):
                return None
            return out
    except Exception:
        return None


def score_deck_synergy_v4(
    mat: np.ndarray,
    v4: dict[str, Any],
    cmdr_idxs: list[int],
    nonland_idxs: list[int],
    *,
    deck_ci_bits: int,
    valid_mask: np.ndarray | None = None,
    beta_k: float = DEFAULT_SYNERGY_BETA_K,
    cfg_gamma: float = 0.0,
) -> np.ndarray:
    """Exact pure-NumPy `ScryLens v4` (`set_tx_v41`) scorer with 1:1 parity to PyTorch & Rust WASM."""
    n_cards, dim = mat.shape
    if n_cards == 0 or dim == 0:
        return np.zeros(n_cards, dtype=np.float32)

    def _gelu(x: np.ndarray) -> np.ndarray:
        return (0.5 * x * (1.0 + erf(x / math.sqrt(2.0)))).astype(np.float32)

    def _sigmoid(x: np.ndarray) -> np.ndarray:
        return (1.0 / (1.0 + np.exp(-np.clip(x, -60.0, 60.0)))).astype(np.float32)

    def _silu(x: np.ndarray) -> np.ndarray:
        return (x * _sigmoid(x)).astype(np.float32)

    def _softplus(x: float) -> float:
        return x + math.log1p(math.exp(-x)) if x > 0.0 else math.log1p(math.exp(x))

    def _l2(x: np.ndarray, axis: int = -1) -> np.ndarray:
        return (x / np.maximum(1e-8, np.linalg.norm(x, axis=axis, keepdims=True))).astype(np.float32)

    def _rms(x: np.ndarray, w: np.ndarray) -> np.ndarray:
        return ((x / np.sqrt(np.mean(x * x, axis=-1, keepdims=True) + 1e-5)) * w).astype(np.float32)

    def _softmax(x: np.ndarray, axis: int = -1) -> np.ndarray:
        e = np.exp(x - np.max(x, axis=axis, keepdims=True))
        return (e / np.maximum(1e-12, np.sum(e, axis=axis, keepdims=True))).astype(np.float32)

    def _unit_rows(idxs: list[int], max_n: int | None = None) -> tuple[np.ndarray, list[int]]:
        if not idxs:
            return np.zeros((0, dim), dtype=np.float32), []
        valid_i = [i for i in idxs if 0 <= i < n_cards]
        if not valid_i:
            return np.zeros((0, dim), dtype=np.float32), []
        rows = mat[valid_i].astype(np.float64, copy=False)
        norms = np.linalg.norm(rows, axis=1)
        ok = norms > 1e-8
        if not np.any(ok):
            return np.zeros((0, dim), dtype=np.float32), []
        kept = [valid_i[pos] for pos, flag in enumerate(ok) if flag]
        units = (rows[ok] / norms[ok, None]).astype(np.float32)
        if max_n is not None and len(kept) > max_n:
            kept = kept[:max_n]
            units = units[:max_n]
        return units, kept

    c_units_full, c_kept_full = _unit_rows(cmdr_idxs, max_n=2)
    v_units_full, v_kept_full = _unit_rows(nonland_idxs)
    if len(c_kept_full) == 0 and len(v_kept_full) == 0:
        return np.zeros(n_cards, dtype=np.float32)

    eye = np.eye(dim, dtype=np.float32)
    wc = eye + v4["wc_res"].astype(np.float32, copy=False)
    wd = eye + v4["wd_res"].astype(np.float32, copy=False)
    head_wd = v4["head_wd"].astype(np.float32, copy=False)
    n_extra_heads = int(head_wd.shape[0])
    n_tx_layers = int(v4["tx_qkv_w"].shape[0])
    n_tx_heads = int(v4["tx_attn_bias"].shape[1])
    d_h = dim // n_tx_heads
    role_emb = v4["role_emb"].astype(np.float32, copy=False)
    is_bg_arr = v4["is_bg"]
    alpha_all = v4["alpha_in"].astype(np.float32, copy=False)

    def _run_settx(c_kept: list[int], c_u: np.ndarray, v_u: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        n_c, n_v = len(c_kept), len(v_u)
        n_tot = n_c + n_v
        if n_tot == 0:
            return c_u, v_u
        c_roles = role_emb[1 + is_bg_arr[c_kept].astype(np.int64)] if n_c > 0 else np.zeros((0, dim), dtype=np.float32)
        v_roles = np.broadcast_to(role_emb[0], (n_v, dim)) if n_v > 0 else np.zeros((0, dim), dtype=np.float32)
        if n_c > 0 and n_v > 0:
            raw_toks = np.vstack([c_u, v_u]).astype(np.float32)
            role = np.vstack([c_roles, v_roles]).astype(np.float32)
        elif n_c > 0:
            raw_toks = c_u.astype(np.float32, copy=True)
            role = c_roles.astype(np.float32, copy=True)
        else:
            raw_toks = v_u.astype(np.float32, copy=True)
            role = v_roles.astype(np.float32, copy=True)
        toks_init = raw_toks + role
        toks = toks_init.copy()
        scale = d_h**-0.5
        denom = math.sqrt(float(max(n_tot, 1)))
        for li in range(n_tx_layers):
            h = _rms(toks, v4["tx_norm1_w"][li])
            qkv = (h @ v4["tx_qkv_w"][li].T).reshape(n_tot, 3, n_tx_heads, d_h)
            q = _rms(qkv[:, 0], v4["tx_q_norm_w"][li]).transpose(1, 0, 2)
            k = _rms(qkv[:, 1], v4["tx_k_norm_w"][li]).transpose(1, 0, 2)
            v = qkv[:, 2].transpose(1, 0, 2)
            attn_logits = (q @ k.transpose(0, 2, 1)) * scale + v4["tx_attn_bias"][li][:, None, None]
            attn_w = _sigmoid(attn_logits) / denom
            ctx = (attn_w @ v).transpose(1, 0, 2).reshape(n_tot, dim)
            toks = toks + v4["tx_ls1"][li] * (ctx @ v4["tx_out_w"][li].T)
            h2 = _rms(toks, v4["tx_norm2_w"][li])
            ff1_out = h2 @ v4["tx_ff1_w"][li].T + v4["tx_ff1_b"][li]
            ff_hid = _silu(ff1_out[:, :dim]) * ff1_out[:, dim:]
            toks = toks + v4["tx_ls2"][li] * (ff_hid @ v4["tx_ff2_w"][li].T + v4["tx_ff2_b"][li])
        out_toks = raw_toks + (toks - toks_init)
        return out_toks[:n_c], out_toks[n_c:]

    def _encode(c_kept: list[int], c_u: np.ndarray, v_kept: list[int], v_u: np.ndarray) -> tuple[np.ndarray, bool]:
        n_c, n_v = len(c_kept), len(v_kept)
        has_vis = n_v > 0
        has_cmdr = n_c > 0
        c_vecs, v_vecs = _run_settx(c_kept, c_u, v_u)
        if has_vis:
            vis_al = np.clip(alpha_all[v_kept], -1.5, 1.5)
            w_in = np.exp(vis_al)
            vv_w = ((v_vecs * w_in[:, None]).sum(axis=0) / max(1e-6, float(w_in.sum()))).astype(np.float32)
        else:
            vis_al = np.zeros(0, dtype=np.float32)
            vv_w = v4["null_vis"].reshape(dim).astype(np.float32)

        if n_c == 0:
            vc = np.zeros(dim, dtype=np.float32)
            vc_for_proto = v4["null_cmdr"].reshape(dim).astype(np.float32)
        elif n_c == 1:
            vc = c_vecs[0]
            vc_for_proto = vc
        else:
            vv_ctx = np.broadcast_to(vv_w[None, :], (2, dim))
            p_in = np.concatenate([c_vecs, c_vecs * vv_ctx, vv_ctx], axis=-1)
            p_h = _gelu(p_in @ v4["partner_attn_w0"].T + v4["partner_attn_b0"])
            p_logits = (p_h @ v4["partner_attn_w1"] + float(v4["partner_attn_b1"][0])).ravel()
            p_w = _softmax(p_logits, axis=0)
            vc = (p_w[0] * c_vecs[0] + p_w[1] * c_vecs[1]) + (c_vecs[0] * c_vecs[1]) @ v4["partner_inter_w"].T
            vc_for_proto = vc

        vc_t = (vc @ wc).astype(np.float32) if has_cmdr else np.zeros(dim, dtype=np.float32)
        vv_t = (vv_w @ wd).astype(np.float32)
        if not has_cmdr:
            beta = 0.0
        elif has_vis:
            st_feat = np.array(
                [
                    math.log1p(float(n_v)) / 4.0,
                    1.0 if n_c >= 2 else 0.0,
                    1.0,
                    float((deck_ci_bits >> 0) & 1),
                    float((deck_ci_bits >> 1) & 1),
                    float((deck_ci_bits >> 2) & 1),
                    float((deck_ci_bits >> 3) & 1),
                    float((deck_ci_bits >> 4) & 1),
                ],
                dtype=np.float32,
            )
            h_st = _gelu(st_feat @ v4["state_w0"].T + v4["state_b0"])
            delta_beta = float(np.dot(h_st, v4["state_w1"]) + float(v4["state_b1"][0]))
            bk = max(0.0, float(beta_k))
            base_beta = max(1e-4, min(1.0 - 1e-4, bk / (bk + float(n_v))))
            base_logit = math.log(base_beta / (1.0 - base_beta))
            beta = float(_sigmoid(np.array(base_logit + delta_beta, dtype=np.float64)))
        else:
            beta = 1.0
        omb = 1.0 - beta
        q0 = _l2(beta * vc_t + omb * vv_t, axis=0)
        if not has_vis:
            return q0[None, :], False

        hp_in = np.concatenate([vc_for_proto, vv_w], axis=0)
        hp = _gelu(hp_in @ v4["head_proto_w0"].T + v4["head_proto_b0"])
        protos = _l2((hp @ v4["head_proto_w1"].T + v4["head_proto_b1"]).reshape(n_extra_heads, dim), axis=1)
        keys = _l2(v_vecs @ v4["head_key_w"].T, axis=1)
        attn_logits = (protos @ keys.T) * (float(dim) ** 0.25) + 0.5 * vis_al[None, :]
        attn_w = _softmax(attn_logits, axis=1)
        pooled_h = attn_w @ v_vecs
        q_list = [q0]
        for h in range(n_extra_heads):
            pooled_ht = pooled_h[h] @ (eye + head_wd[h])
            q_list.append(_l2(beta * vc_t + omb * pooled_ht, axis=0))
        return np.stack(q_list, axis=0).astype(np.float32), True

    tau_h = 0.04 + _softplus(float(np.asarray(v4["raw_head_tau"]).reshape(-1)[0]))
    mix = float(_sigmoid(np.array(float(np.asarray(v4["head_mix_logit"]).reshape(-1)[0]), dtype=np.float64)))
    log_m = math.log(float(1 + n_extra_heads))

    def _score_with(sub_mat: np.ndarray, q_all: np.ndarray, has_vis: bool) -> np.ndarray:
        if not has_vis or q_all.shape[0] == 1:
            return (sub_mat @ q_all[0]).astype(np.float32)
        sh = (sub_mat @ q_all.T).astype(np.float32)
        m_max = sh.max(axis=1, keepdims=True)
        lse = m_max[:, 0] + tau_h * (np.log(np.exp((sh - m_max) / tau_h).sum(axis=1)) - log_m)
        return ((1.0 - mix) * sh[:, 0] + mix * lse).astype(np.float32)

    q_full, hv_full = _encode(c_kept_full, c_units_full, v_kept_full, v_units_full)
    gamma = float(max(-0.35, min(0.75, cfg_gamma))) if math.isfinite(cfg_gamma) else 0.0
    use_cfg = abs(gamma) > 1e-4 and len(c_kept_full) > 0 and len(v_kept_full) > 0
    if use_cfg:
        q_99, hv_99 = _encode([], np.zeros((0, dim), dtype=np.float32), v_kept_full, v_units_full)
        q_cm, hv_cm = _encode(c_kept_full, c_units_full, [], np.zeros((0, dim), dtype=np.float32))

    def _eval_sub(sub_mat: np.ndarray) -> np.ndarray:
        s_f = _score_with(sub_mat, q_full, hv_full)
        if not use_cfg:
            return s_f
        return (s_f + gamma * (_score_with(sub_mat, q_99, hv_99) - _score_with(sub_mat, q_cm, hv_cm))).astype(np.float32)

    if valid_mask is not None:
        out = np.zeros(n_cards, dtype=np.float32)
        v_idx = np.where(valid_mask)[0]
        if len(v_idx) > 0:
            out[v_idx] = _eval_sub(mat[v_idx])
        return out
    return _eval_sub(mat)
