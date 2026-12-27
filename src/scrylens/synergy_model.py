"""Commander Synergy-128 runtime loader, frozen cold-start projector, and `±31` SLMV exporter.

Loads the pinned `synergy-v1.npz` artifact (`allow_pickle=False`, SHA-256 verified), aligns warm
card embeddings by `oracle_id`, and projects brand-new or low-support Scryfall cards using the
frozen popularity-free feature transform + Ridge/Residual-MLP projector in pure NumPy.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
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
from .config import USER_AGENT, CachePaths, atomic_write_bytes
from .find import front_stat
from .gaps import card_role_bitmask, card_trigger_bitmask
from .tags import OracleTagIndex, load_oracle_tags

SYNERGY_RELEASE_TAG = "synergy-v1"
SYNERGY_RELEASE_URL = (
    "https://github.com/ale-grassi/scrylens/releases/download/synergy-v1/synergy-v1.npz"
)
# Pinned after Stage 4 export & GitHub Release upload (empty string skips pinning only in local tests).
SYNERGY_RELEASE_SHA256 = "3f8ee34236b803a00f0ad8d5335ae4fe4e82298486a4ce0260c852715de1236a"
SYNERGY_CODE_VERSION = 1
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


def download_synergy_model(
    *,
    cache_dir: Path | str | None = None,
    url: str | None = None,
    expected_sha256: str | None = None,
    force: bool = False,
) -> Path:
    """Download and verify `synergy-v1.npz` into the local scrylens cache directory."""
    paths = CachePaths.from_dir(cache_dir)
    dest = paths.synergy_model_npz
    pin = expected_sha256 if expected_sha256 is not None else SYNERGY_RELEASE_SHA256

    if not force and dest.exists():
        try:
            validate_synergy_npz(dest, expected_sha256=pin or None)
            return dest
        except Exception as exc:
            print(f"[warn] Local synergy model invalid ({exc}); re-downloading...", file=sys.stderr)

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
    return dest


def align_synergy_matrix(
    cards: list[dict[str, Any]],
    tag_idx: OracleTagIndex | None,
    *,
    npz_path: Path,
    potion_emb: np.ndarray | None = None,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Align `synergy-v1.npz` to `cards` by `oracle_id` and project cold/low-support nonlands in pure NumPy."""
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

    # Pre-extract per-card fields matching training feature extraction 1:1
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

    # 1. Frozen LSA-192 (exact mirror of sklearn sublinear TF-IDF + TruncatedSVD)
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

    # 2. Optional Potion-32M (graceful fallback with has_potion=0 when unavailable)
    pot_dim = int(ridge_w.shape[0]) - lsa_comp.shape[0] - 32 - (
        len(meta["top_kws"]) + len(meta["top_subs"]) + len(meta["top_mentions"])
    ) - len(meta["frozen_tags"]) - 2
    if potion_emb is not None and potion_emb.ndim == 2 and potion_emb.shape == (n_cards, pot_dim):
        pn = np.linalg.norm(potion_emb, axis=1, keepdims=True)
        pot_out = np.where(pn > 1e-12, potion_emb / np.maximum(1e-12, pn), 0.0).astype(np.float32)
        has_potion_flag = True
    else:
        pot_out = np.zeros((n_cards, max(1, pot_dim)), dtype=np.float32)
        has_potion_flag = False

    # 3. Structural stats (32-dim, strictly popularity-free)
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

    # 4. Keywords + Subtypes + Oracle-text mentions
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

    # 5. Frozen Functional Tags (direct functional tags per oracle_id)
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

    # Join warm rows by oracle_id, preserve learned warm gain, calibrate old low-support vs new cold!
    oid_to_warm = {oid: wi for wi, oid in enumerate(warm_oids)}
    warm_deq = warm_q * warm_sc[:, None]
    warm_unit = warm_deq / np.maximum(1e-8, np.linalg.norm(warm_deq, axis=1, keepdims=True))

    out = np.zeros((n_cards, dim), dtype=np.float32)
    n_warm_matched = 0
    n_cold_projected = 0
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
            dvec = a * warm_unit[wi] + (1.0 - a) * proj_dir[i]
            dn = float(np.linalg.norm(dvec))
            if dn > 1e-8:
                dvec = dvec / dn
            out[i] = dvec * float(warm_gains[wi])
        elif oid in low_sup_oids:
            n_old_low += 1
            out[i] = proj_dir[i] * old_low_rho
        else:
            n_cold_projected += 1
            out[i] = proj_dir[i] * cold_rho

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
        "n_cold_projected": n_cold_projected,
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
    force: bool = False,
) -> dict[str, Any]:
    """Align `synergy-v1.npz` against the local Scryfall catalog and cache `emb_synergy_128.npy`."""
    paths = CachePaths.from_dir(cache_dir)
    op = Path(oracle_path) if oracle_path is not None else paths.oracle_json
    tp = Path(tags_path) if tags_path is not None else paths.oracle_tags_json
    src_npz = Path(npz_path) if npz_path is not None else paths.synergy_model_npz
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
            if (
                old_m.get("card_keys_sha12") == card_keys_sha12
                and old_m.get("artifact_sha256") == artifact_sha
                and old_m.get("tags_sig") == tags_sig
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
    mat, summary = align_synergy_matrix(cards, tag_idx, npz_path=src_npz, potion_emb=potion_emb)
    meta_out = {
        **summary,
        "card_keys_sha12": card_keys_sha12,
        "artifact_sha256": artifact_sha,
        "tags_sig": tags_sig,
        "code_version": SYNERGY_CODE_VERSION,
        "elapsed_s": round(time.time() - t0, 2),
    }
    _atomic_save_npy(paths.synergy_cache, mat)
    atomic_write_bytes(paths.synergy_meta_cache, json.dumps(meta_out, ensure_ascii=False).encode("utf-8"))
    return {"rebuilt": True, **meta_out}
