"""Commander Synergy-128 runtime loader, v2 Transformer cold-start sidecar/ONNX projector, and `±31` SLMV exporter.

Loads the pinned `synergy-v1.npz` warm collaborative matrix (`allow_pickle=False`, SHA-256 verified),
aligns warm card embeddings by `oracle_id` (untouched), and resolves brand-new or low-support nonland
cards in strict priority order:
  1. Precomputed `cold-synergy-v2.npz` (~527 KB, 3-seed fine-tuned BGE-large ensemble with epistemic
     confidence gains; pure NumPy, zero ML runtime dependencies). Base installs match by `oracle_id`;
     when the optional `scrylens[cold]` ONNX bundle is present, exact `input_hash` verification
     detects card errata or new oracle tags and re-encodes changed/new cards automatically.
  2. Optional local `cold-encoder-v2-onnx` (`scrylens[cold]`: `onnxruntime` + `tokenizers`, with a
     2-layer incremental `h_text` cache so only newly spoiled or changed cards run the Transformer).
  3. Built-in pure-NumPy Residual MLP / Ridge projector inside `synergy-v1.npz` (automatic offline fallback).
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

SYNERGY_RELEASE_TAG = "synergy-v1"
SYNERGY_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v1/synergy-v1.npz"
)
SYNERGY_RELEASE_SHA256 = "3f8ee34236b803a00f0ad8d5335ae4fe4e82298486a4ce0260c852715de1236a"

COLD_SIDECAR_RELEASE_TAG = "synergy-v2"
COLD_SIDECAR_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v2/cold-synergy-v2.npz"
)
COLD_SIDECAR_RELEASE_SHA256 = "7049d5b7c9f8e0308df60858ef413127ca4abf474c4d0f73ae11182363b646d4"

COLD_ONNX_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v2/cold-encoder-v2-onnx.tar.gz"
)
COLD_ONNX_RELEASE_SHA256 = "17666f234aa8053c464de1888b2e507fd514342895ddba4d2bfb31b0dff258d3"

SYNERGY_CODE_VERSION = 2
DEFAULT_SYNERGY_BETA_K = 8.0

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
        if meta.get("format") != "scrylens-synergy-v1":
            raise ValueError(f"Unsupported synergy model format: {meta.get('format')!r}")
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
        if meta.get("format") != "scrylens-cold-sidecar-v2":
            raise ValueError(f"Unsupported cold sidecar format: {meta.get('format')!r}")
        if expected_warm_sha256 and str(meta.get("warm_sha256", "")).lower() != expected_warm_sha256.lower():
            raise ValueError(
                f"Cold sidecar warm_sha256 mismatch: sidecar={str(meta.get('warm_sha256',''))[:16]}... "
                f"vs warm={expected_warm_sha256[:16]}..."
            )
    return meta, sha


def download_cold_sidecar(
    *,
    cache_dir: Path | str | None = None,
    url: str | None = None,
    expected_sha256: str | None = None,
    expected_warm_sha256: str | None = None,
    force: bool = False,
) -> Path:
    """Download and verify the compact (~527 KB) `cold-synergy-v2.npz` precomputed sidecar."""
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
    print(f"[synergy] Downloading Synergy-128 v2 cold-start sidecar from {src_url} ...", file=sys.stderr)
    t0 = time.time()
    req = urllib.request.Request(src_url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=120) as resp:
        raw = resp.read()
    print(f"[synergy] Downloaded cold sidecar: {len(raw) / 1024:.1f} KB in {time.time() - t0:.1f}s", file=sys.stderr)

    got_sha = hashlib.sha256(raw).hexdigest()
    if pin and got_sha.lower() != pin.lower():
        raise ValueError(
            f"Downloaded cold-synergy-v2.npz SHA-256 mismatch: expected {pin[:16]}..., got {got_sha[:16]}..."
        )

    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".cold-synergy-v2.", suffix=".npz")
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
    """Download, verify SHA-256, and safely extract `cold-encoder-v2-onnx.tar.gz` for incremental ONNX encoding."""
    paths = CachePaths.from_dir(cache_dir)
    dest_dir = paths.synergy_cold_onnx_dir
    marker = dest_dir / ".bundle_sha256"
    pin = expected_sha256 if expected_sha256 is not None else COLD_ONNX_RELEASE_SHA256

    if not force and _onnx_dir_sig(dest_dir) != "none" and marker.exists():
        got = marker.read_text(encoding="utf-8").strip().lower()
        if (not pin) or got == pin.lower():
            return dest_dir

    src_url = url or COLD_ONNX_RELEASE_URL
    print(f"[synergy] Downloading Synergy-128 v2 ONNX INT8 cold encoder from {src_url} ...", file=sys.stderr)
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
                f"Downloaded cold-encoder-v2-onnx.tar.gz SHA-256 mismatch: expected {pin[:16]}..., got {got_sha[:16]}..."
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
    """Download and verify `synergy-v1.npz` (and compact `cold-synergy-v2.npz` sidecar) into the local cache."""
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
        print(f"[synergy] Downloading Synergy-128 artifact from {src_url} ...", file=sys.stderr)
        t0 = time.time()
        req = urllib.request.Request(src_url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=180) as resp:
            raw = resp.read()
        print(f"[synergy] Downloaded {len(raw) / 1e6:.2f} MB in {time.time() - t0:.1f}s", file=sys.stderr)

        got_sha = hashlib.sha256(raw).hexdigest()
        if pin and got_sha.lower() != pin.lower():
            raise ValueError(
                f"Downloaded synergy-v1.npz SHA-256 mismatch: expected {pin[:16]}..., got {got_sha[:16]}..."
            )

        target = dest.resolve() if dest.is_symlink() else dest
        target.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".synergy-v1.", suffix=".npz")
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
                f"[warn] Could not download Synergy-128 v2 cold-start sidecar ({exc}); "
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
        if hmeta.get("format") != "scrylens-cold-encoder-v2":
            raise ValueError(f"Unsupported ONNX fusion head format: {hmeta.get('format')!r}")
        if expected_warm_sha256 and str(hmeta.get("warm_sha256", "")).lower() != expected_warm_sha256.lower():
            raise ValueError("ONNX cold encoder warm_sha256 does not match synergy-v1.npz")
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
    encoder_rev = (
        (onnx_dir / ".bundle_sha256").read_text(encoding="utf-8").strip()[:12]
        if (onnx_dir / ".bundle_sha256").exists()
        else hashlib.sha256(str(hmeta.get("warm_sha256", "")).encode("utf-8")).hexdigest()[:12]
    )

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
            pad_id = fast_tokenizer.token_to_id("[PAD]")
            fast_tokenizer.enable_padding(pad_id=int(pad_id if pad_id is not None else 0), pad_token="[PAD]")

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

        print(
            f"[synergy] Encoding {n_encoded:,} new/changed cold cards with BGE-large ONNX INT8 "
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
        if meta.get("format") != "scrylens-synergy-v1":
            raise ValueError(f"Unsupported synergy format: {meta.get('format')!r}")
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
                if hmeta.get("format") != "scrylens-cold-encoder-v2":
                    raise ValueError(f"Unsupported ONNX fusion head format: {hmeta.get('format')!r}")
                if str(hmeta.get("warm_sha256", "")).lower() != warm_sha.lower():
                    raise ValueError("ONNX cold encoder warm_sha256 does not match synergy-v1.npz")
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

    if n_cold_onnx > 0 and n_cold_sidecar > 0:
        cold_proj_label = "bge-large-v2-sidecar+onnx"
    elif n_cold_sidecar > 0:
        cold_proj_label = "bge-large-v2-sidecar"
    elif n_cold_onnx > 0:
        cold_proj_label = "bge-large-v2-onnx"
    else:
        cold_proj_label = "resmlp-v1"

    summary = {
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
            if (
                old_m.get("card_keys_sha12") == card_keys_sha12
                and old_m.get("artifact_sha256") == artifact_sha
                and old_m.get("tags_sig") == tags_sig
                and old_m.get("sidecar_sig") == sidecar_sig
                and onnx_ok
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
