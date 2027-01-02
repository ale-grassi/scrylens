#!/usr/bin/env python3
"""Build the compact `SLPK` v1 binary data pack + static GitHub Pages bundle for scrylens WASM."""
from __future__ import annotations

import argparse
import datetime
import gzip
import hashlib
import json
import math
import struct
import sys
import uuid
from pathlib import Path
from typing import Any

import numpy as np

from scrylens.cards import (
    EXCLUDED_LAYOUTS,
    card_cache_key,
    card_cmc,
    card_is_new_release,
    card_is_sleeper,
    card_layout_label,
    card_mana_cost,
    card_oracle_text,
    card_pt_loyalty,
    filter_commander_paper_cards,
)
from scrylens.combos import build_slcb_bytes
from scrylens.config import CachePaths
from scrylens.decklist import _can_be_single_commander, _is_the_doctor, _partner_profile
from scrylens.find import front_stat
from scrylens.gaps import card_role_bitmask, card_trigger_bitmask, is_permanent_fast_mana_gc
from scrylens.guardrails import card_hand_colors
from scrylens.tags import load_oracle_tags

PACK_MAGIC = b"SLPK"
PACK_VERSION = 1

SLMV_MAGIC = b"SLMV"
SLPT_MAGIC = b"SLPT"
MODEL_VERSION = 1
SLMV_VERSION_V2 = 2
SLMV_VERSION_V3 = 3
SLMV_FLAG_B2_ATTN4 = 1
SLMV_FLAG_V41_SETTX = 2

SECTION_META = 1
SECTION_FIXED = 2
SECTION_STRINGS = 3
SECTION_TAGS = 4
SECTION_NONLEGAL = 5
SECTION_MARKET = 6

_CI_BITS = {"W": 1, "U": 2, "B": 4, "R": 8, "G": 16}
_MANA_BITS = {"W": 1, "U": 2, "B": 4, "R": 8, "G": 16, "C": 32}
_RARITY_CODE = {"common": 1, "uncommon": 2, "rare": 3, "mythic": 4}


def _encode_varint(n: int, out: bytearray) -> None:
    while n >= 0x80:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)


def _pack_string_column(values: list[str]) -> bytes:
    """Pack strings as `[u32 n][u32 total_bytes][u32 offsets[n+1]][utf8_bytes]`."""
    buf = bytearray()
    offsets = [0]
    for s in values:
        b = s.encode("utf-8")
        buf.extend(b)
        offsets.append(len(buf))
    header = struct.pack(f"<II{len(offsets)}I", len(values), len(buf), *offsets)
    return header + bytes(buf)


def _uuid_bytes(raw_id: str) -> bytes:
    try:
        return uuid.UUID(str(raw_id)).bytes
    except Exception:
        return b"\x00" * 16


def _date_to_u32(rel: str) -> int:
    digits = "".join(ch for ch in str(rel or "")[:10] if ch.isdigit())
    if len(digits) == 8:
        return int(digits)
    return 0


def _stat_x2(val: float | None) -> int:
    if val is None:
        return -32768
    scaled = int(round(val * 2.0))
    return max(-32767, min(32767, scaled))


def _parse_price_cents(prices: dict[str, Any] | None, keys: tuple[str, ...]) -> int:
    if not isinstance(prices, dict):
        return 0
    for k in keys:
        raw = prices.get(k)
        if raw is None or raw == "":
            continue
        try:
            v = float(raw)
        except (TypeError, ValueError):
            continue
        if math.isfinite(v) and v > 0.0:
            return min(2_000_000_000, max(1, int(round(v * 100.0))))
    return 0


def _produced_mana_bits(card: dict[str, Any], tl_front: str, oracle_text: str) -> int:
    bits = 0
    for sym in card.get("produced_mana") or []:
        bits |= _MANA_BITS.get(str(sym).upper(), 0)
    if bits == 0 and "Land" in tl_front:
        low = oracle_text.lower()
        if "search your library" in low:
            if "plains" in low:
                bits |= 1
            if "island" in low:
                bits |= 2
            if "swamp" in low:
                bits |= 4
            if "mountain" in low:
                bits |= 8
            if "forest" in low:
                bits |= 16
            if bits == 0 and "basic land" in low:
                bits |= 0b11111
    return bits


def build_pack_bytes(
    *,
    cache_dir: Path | str | None = None,
    oracle_path: Path | None = None,
    tags_path: Path | None = None,
) -> tuple[bytes, dict[str, Any]]:
    """Build uncompressed `SLPK` v1 bytes + metadata dict from local Scryfall caches."""
    paths = CachePaths.from_dir(cache_dir)
    op = Path(oracle_path) if oracle_path is not None else paths.oracle_json
    tp = Path(tags_path) if tags_path is not None else paths.oracle_tags_json
    if not op.exists():
        raise FileNotFoundError(f"Missing oracle cache at {op}. Run: scrylens refresh")

    raw_cards = json.loads(op.read_text(encoding="utf-8"))
    cards = filter_commander_paper_cards(raw_cards)
    n_cards = len(cards)
    card_keys = [card_cache_key(c) for c in cards]
    card_keys_sha12 = hashlib.sha256("\n".join(card_keys).encode("utf-8")).hexdigest()[:12]

    # Collect non-Commander-legal paper card names + CI bits so WASM `gaps` flags banned cards & commander CI accurately
    legal_names_low = {c["name"].lower() for c in cards}
    nonlegal_entries: list[list[Any]] = []
    seen_nl: set[str] = set()
    for c in raw_cards:
        if not isinstance(c, dict) or not c.get("name"):
            continue
        if c.get("layout") in EXCLUDED_LAYOUTS:
            continue
        tl_low = (c.get("type_line") or "").lower()
        if tl_low.startswith("token ") or tl_low in ("emblem", "card"):
            continue
        if c.get("legalities", {}).get("commander") == "legal":
            continue
        nm = str(c["name"])
        if nm.lower() not in legal_names_low and nm.lower() not in seen_nl:
            seen_nl.add(nm.lower())
            cb = 0
            for col in c.get("color_identity") or []:
                cb |= _CI_BITS.get(col, 0)
            nonlegal_entries.append([nm, cb])
    nonlegal_entries.sort(key=lambda pair: pair[0])

    tag_idx = load_oracle_tags(tp) if tp.exists() else None
    oid_to_idxs: dict[str, list[int]] = {}
    for i, c in enumerate(cards):
        oid_to_idxs.setdefault(c.get("oracle_id") or c["name"], []).append(i)

    # 1. Fixed columnar arrays
    uuids = bytearray()
    cmc_x2: list[int] = []
    edhrec_ranks: list[int] = []
    released_u32: list[int] = []
    ci_bits_arr = bytearray()
    color_bits_arr = bytearray()
    flags_arr = bytearray()
    role_bits_arr = bytearray()
    trig_bits_arr = bytearray()
    pow_x2: list[int] = []
    tou_x2: list[int] = []
    price_usd_cents: list[int] = []
    price_eur_cents: list[int] = []
    rarity_arr = bytearray()
    produced_mana_arr = bytearray()

    names: list[str] = []
    mana_costs: list[str] = []
    type_lines: list[str] = []
    stats_col: list[str] = []
    layout_labels: list[str] = []
    sets_col: list[str] = []
    keywords_col: list[str] = []
    oracles: list[str] = []
    gc_count = 0

    for c in cards:
        uuids.extend(_uuid_bytes(c.get("id") or ""))
        cmc_x2.append(max(0, min(65535, int(round(card_cmc(c) * 2.0)))))
        rk = c.get("edhrec_rank")
        edhrec_ranks.append(int(rk) if rk is not None and int(rk) > 0 else 0)
        released_u32.append(_date_to_u32(c.get("released_at") or ""))

        cb = 0
        for col in c.get("color_identity") or []:
            cb |= _CI_BITS.get(col, 0)
        ci_bits_arr.append(cb)

        hb = 0
        for col in card_hand_colors(c):
            hb |= _CI_BITS.get(col, 0)
        color_bits_arr.append(hb)

        tl_full = str(c.get("type_line") or "")
        tl_front = tl_full.split(" // ")[0]
        lay = str(c.get("layout") or "normal")
        is_gc = bool(c.get("game_changer", False)) or is_permanent_fast_mana_gc(c["name"])
        if is_gc:
            gc_count += 1
        is_mdfc_land = lay == "modal_dfc" and " // " in tl_full and "Land" in tl_full.split(" // ", 1)[1]
        fl = 0
        if is_gc:
            fl |= 1 << 0
        if card_is_new_release(c):
            fl |= 1 << 1
        if card_is_sleeper(c):
            fl |= 1 << 2
        if bool(c.get("reprint", False)):
            fl |= 1 << 3
        if lay in ("transform", "modal_dfc"):
            fl |= 1 << 4
        if is_mdfc_land:
            fl |= 1 << 5
        if "Land" in tl_front:
            fl |= 1 << 6
        if _can_be_single_commander(c):
            fl |= 1 << 7
        flags_arr.append(fl)

        role_bits_arr.append(card_role_bitmask(c))

        tbits = card_trigger_bitmask(c)
        prof = _partner_profile(c)
        if _is_the_doctor(c):
            tbits |= 1 << 3
        if prof["generic"]:
            tbits |= 1 << 4
        if prof["choose_background"]:
            tbits |= 1 << 5
        if prof["doctors_companion"]:
            tbits |= 1 << 6
        if "Legendary" in tl_front and "Background" in tl_front:
            tbits |= 1 << 7
        trig_bits_arr.append(tbits)

        pow_x2.append(_stat_x2(front_stat(c, "power")))
        tou_x2.append(_stat_x2(front_stat(c, "toughness")))

        names.append(str(c["name"]))
        mana_costs.append(card_mana_cost(c))
        type_lines.append(tl_full)
        stats_col.append(card_pt_loyalty(c))
        layout_labels.append(card_layout_label(c))
        sets_col.append(str(c.get("set") or ""))
        keywords_col.append(";".join(str(k).strip() for k in (c.get("keywords") or []) if str(k).strip()))
        oracle_txt = card_oracle_text(c)
        oracles.append(oracle_txt)

        prices = c.get("prices") if isinstance(c.get("prices"), dict) else None
        price_usd_cents.append(_parse_price_cents(prices, ("usd", "usd_foil", "usd_etched")))
        price_eur_cents.append(_parse_price_cents(prices, ("eur", "eur_foil")))
        rarity_arr.append(_RARITY_CODE.get(str(c.get("rarity") or "").lower(), 0))
        produced_mana_arr.append(_produced_mana_bits(c, tl_front, oracle_txt))

    fixed_sec = (
        bytes(uuids)
        + struct.pack(f"<{n_cards}H", *cmc_x2)
        + struct.pack(f"<{n_cards}I", *edhrec_ranks)
        + struct.pack(f"<{n_cards}I", *released_u32)
        + bytes(ci_bits_arr)
        + bytes(color_bits_arr)
        + bytes(flags_arr)
        + bytes(role_bits_arr)
        + bytes(trig_bits_arr)
        + struct.pack(f"<{n_cards}h", *pow_x2)
        + struct.pack(f"<{n_cards}h", *tou_x2)
    )

    # 2. String columns
    strings_sec = b"".join([
        _pack_string_column(names),
        _pack_string_column(mana_costs),
        _pack_string_column(type_lines),
        _pack_string_column(stats_col),
        _pack_string_column(layout_labels),
        _pack_string_column(sets_col),
        _pack_string_column(keywords_col),
        _pack_string_column(oracles),
    ])

    # 3. Functional tags + DAG parent edges + delta-varint postings
    if tag_idx is not None:
        bad_slugs = tag_idx.non_functional_slugs()
        func_slugs = sorted(s for s in tag_idx.by_slug if s not in bad_slugs)
        slug_to_tid = {s: i for i, s in enumerate(func_slugs)}
        descs = [str((tag_idx.by_slug[s] or {}).get("description") or "") for s in func_slugs]

        edges: list[int] = []
        for child_slug, cid in slug_to_tid.items():
            rec = tag_idx.by_slug[child_slug]
            for pid_raw in rec.get("parent_ids") or []:
                par = tag_idx.by_id.get(pid_raw)
                if not par:
                    continue
                pslug = (par.get("slug") or par.get("label") or "").strip().lower()
                if pslug in slug_to_tid and slug_to_tid[pslug] != cid:
                    edges.extend((cid, slug_to_tid[pslug]))

        postings_buf = bytearray()
        for slug in func_slugs:
            doc_idxs: set[int] = set()
            for oid in tag_idx.direct_oids_by_slug.get(slug, set()):
                for di in oid_to_idxs.get(oid, ()):
                    doc_idxs.add(di)
            sorted_docs = sorted(doc_idxs)
            _encode_varint(len(sorted_docs), postings_buf)
            prev = 0
            for d in sorted_docs:
                _encode_varint(d - prev, postings_buf)
                prev = d

        aliases_map: dict[str, int] = {}
        for al, sl in tag_idx.alias_to_slug.items():
            if sl in slug_to_tid and al != sl:
                aliases_map[al] = slug_to_tid[sl]
        aliases_bytes = json.dumps(aliases_map, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

        tags_sec = (
            struct.pack("<I", len(func_slugs))
            + _pack_string_column(func_slugs)
            + _pack_string_column(descs)
            + struct.pack(f"<I{len(edges)}I", len(edges) // 2, *edges)
            + struct.pack("<I", len(postings_buf))
            + bytes(postings_buf)
            + struct.pack("<I", len(aliases_bytes))
            + aliases_bytes
        )
        n_tags = len(func_slugs)
    else:
        tags_sec = struct.pack("<IIII", 0, 0, 0, 0)
        n_tags = 0

    oracle_updated_at = None
    if paths.manifest_json.exists():
        try:
            m = json.loads(paths.manifest_json.read_text(encoding="utf-8"))
            oracle_updated_at = m.get("oracle_cards_updated_at") or m.get("refreshed_at")
        except Exception:
            pass

    meta = {
        "format": "SLPK",
        "version": PACK_VERSION,
        "built_at": datetime.datetime.now(datetime.UTC).isoformat(),
        "oracle_updated_at": oracle_updated_at,
        "card_keys_sha12": card_keys_sha12,
        "n_cards": n_cards,
        "n_tags": n_tags,
        "n_game_changers": gc_count,
        "n_nonlegal": len(nonlegal_entries),
    }
    meta_sec = json.dumps(meta, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    nonlegal_sec = json.dumps(nonlegal_entries, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    market_sec = (
        struct.pack(f"<{n_cards}I", *price_usd_cents)
        + struct.pack(f"<{n_cards}I", *price_eur_cents)
        + bytes(rarity_arr)
        + bytes(produced_mana_arr)
    )

    sections = [
        (SECTION_META, meta_sec),
        (SECTION_FIXED, fixed_sec),
        (SECTION_STRINGS, strings_sec),
        (SECTION_TAGS, tags_sec),
        (SECTION_NONLEGAL, nonlegal_sec),
        (SECTION_MARKET, market_sec),
    ]

    # Assemble 8-byte-aligned SLPK file
    header_size = 16 + len(sections) * 16
    offset = (header_size + 7) & ~7
    table = bytearray()
    body = bytearray()
    if offset > header_size:
        body.extend(b"\x00" * (offset - header_size))
    for sid, sbytes in sections:
        table.extend(struct.pack("<IIII", sid, offset, len(sbytes), 0))
        body.extend(sbytes)
        offset += len(sbytes)
        pad = (-offset) & 7
        if pad:
            body.extend(b"\x00" * pad)
            offset += pad

    header = struct.pack("<4sIII", PACK_MAGIC, PACK_VERSION, n_cards, len(sections))
    return header + bytes(table) + bytes(body), meta


def quantize_per_row_i8(mat: np.ndarray, *, max_q: int = 127) -> tuple[np.ndarray, np.ndarray]:
    """Symmetric per-row int8 quantization with float32 row scales (preserves row norms / Zipf weights)."""
    arr = np.asarray(mat, dtype=np.float32)
    if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
        raise ValueError(f"Expected non-empty 2D matrix, got shape {arr.shape}")
    if not np.all(np.isfinite(arr)):
        raise ValueError("Cannot quantize matrix containing non-finite values")
    if not (1 <= max_q <= 127):
        raise ValueError(f"max_q must be in [1, 127], got {max_q}")
    max_abs = np.max(np.abs(arr), axis=1)
    scales = np.where(max_abs > 1e-12, max_abs / float(max_q), 1.0).astype("<f4")
    if not np.all(np.isfinite(scales)) or np.any(scales < 0.0):
        raise ValueError("Invalid non-finite or negative quantization scales")
    q = np.clip(np.rint(arr / scales[:, None]), -max_q, max_q).astype(np.int8)
    return q, scales


def pack_slmv_bytes(mat: np.ndarray, *, card_keys_sha12: str = "", max_q: int = 127) -> bytes:
    """Pack a 2D float matrix into `SLMV` v1 per-row quantized int8 binary format."""
    q, scales = quantize_per_row_i8(mat, max_q=max_q)
    n_rows, dim = q.shape
    kh = card_keys_sha12.encode("ascii")[:12].ljust(12, b"\x00")
    header = struct.pack("<4sIII12s", SLMV_MAGIC, MODEL_VERSION, n_rows, dim, kh)
    return header + scales.tobytes() + q.tobytes()


def pack_slmv_v2_bytes(
    mat: np.ndarray,
    b2_adapters: dict[str, np.ndarray],
    *,
    card_keys_sha12: str = "",
    max_q: int = 31,
) -> bytes:
    """Pack a 2D float matrix + `B2_multi_theme_attn4` query adapter trailer into `SLMV` v2 binary format."""
    q, scales = quantize_per_row_i8(mat, max_q=max_q)
    n_rows, dim = q.shape
    kh = card_keys_sha12.encode("ascii")[:12].ljust(12, b"\x00")
    header = struct.pack("<4sIII12s", SLMV_MAGIC, SLMV_VERSION_V2, n_rows, dim, kh)

    alpha_in = np.asarray(b2_adapters["alpha_in"], dtype=np.float32).reshape(n_rows)
    wc_res = np.asarray(b2_adapters["wc_res"], dtype="<f2").reshape(dim, dim)
    wd_res = np.asarray(b2_adapters["wd_res"], dtype="<f2").reshape(dim, dim)
    head_key_w = np.asarray(b2_adapters["head_key_w"], dtype="<f2").reshape(dim, dim)
    head_wd = np.asarray(b2_adapters["head_wd"], dtype="<f2")
    n_extra_heads = int(head_wd.shape[0])
    if head_wd.shape != (n_extra_heads, dim, dim):
        raise ValueError(f"Invalid head_wd shape {head_wd.shape} for dim={dim}")
    head_proto_w0 = np.asarray(b2_adapters["head_proto_w0"], dtype="<f2")
    proto_hidden = int(head_proto_w0.shape[0])
    if head_proto_w0.shape != (proto_hidden, 2 * dim):
        raise ValueError(f"Invalid head_proto_w0 shape {head_proto_w0.shape}")
    head_proto_b0 = np.asarray(b2_adapters["head_proto_b0"], dtype="<f4").reshape(proto_hidden)
    head_proto_w1 = np.asarray(b2_adapters["head_proto_w1"], dtype="<f2").reshape(n_extra_heads * dim, proto_hidden)
    head_proto_b1 = np.asarray(b2_adapters["head_proto_b1"], dtype="<f4").reshape(n_extra_heads * dim)
    state_w0 = np.asarray(b2_adapters["state_w0"], dtype="<f4")
    state_hidden = int(state_w0.shape[0])
    if state_w0.shape != (state_hidden, 7):
        raise ValueError(f"Invalid state_w0 shape {state_w0.shape}")
    state_b0 = np.asarray(b2_adapters["state_b0"], dtype="<f4").reshape(state_hidden)
    state_w1 = np.asarray(b2_adapters["state_w1"], dtype="<f4").reshape(state_hidden)
    state_b1 = np.asarray(b2_adapters["state_b1"], dtype="<f4").reshape(1)

    alpha_scale = 1.5 / 127.0
    alpha_i8 = np.clip(np.rint(np.clip(alpha_in, -1.5, 1.5) / alpha_scale), -127, 127).astype(np.int8)
    log_head_tau = float(np.asarray(b2_adapters["log_head_tau"]).reshape(-1)[0])
    head_mix_logit = float(np.asarray(b2_adapters["head_mix_logit"]).reshape(-1)[0])

    for nm, arr in (
        ("alpha_in", alpha_in),
        ("wc_res", wc_res),
        ("wd_res", wd_res),
        ("head_key_w", head_key_w),
        ("head_wd", head_wd),
        ("head_proto_w0", head_proto_w0),
        ("head_proto_b0", head_proto_b0),
        ("head_proto_w1", head_proto_w1),
        ("head_proto_b1", head_proto_b1),
        ("state_w0", state_w0),
        ("state_b0", state_b0),
        ("state_w1", state_w1),
        ("state_b1", state_b1),
    ):
        if not np.all(np.isfinite(arr)):
            raise ValueError(f"SLMV v2 adapter tensor '{nm}' contains non-finite values after packing")
    if not (math.isfinite(log_head_tau) and math.isfinite(head_mix_logit)):
        raise ValueError("SLMV v2 adapter scalar log_head_tau / head_mix_logit is non-finite")

    trailer_hdr = struct.pack(
        "<IIIIfff",
        SLMV_FLAG_B2_ATTN4,
        n_extra_heads,
        proto_hidden,
        state_hidden,
        float(alpha_scale),
        log_head_tau,
        head_mix_logit,
    )
    trailer = (
        trailer_hdr
        + alpha_i8.tobytes()
        + state_w0.tobytes()
        + state_b0.tobytes()
        + state_w1.tobytes()
        + state_b1.tobytes()
        + head_proto_b0.tobytes()
        + head_proto_b1.tobytes()
        + wc_res.tobytes()
        + wd_res.tobytes()
        + head_key_w.tobytes()
        + head_wd.tobytes()
        + head_proto_w0.tobytes()
        + head_proto_w1.tobytes()
    )
    return header + scales.tobytes() + q.tobytes() + trailer


def pack_slmv_v3_bytes(
    mat: np.ndarray,
    v4_adapters: dict[str, np.ndarray],
    *,
    card_keys_sha12: str = "",
    max_q: int = 31,
) -> bytes:
    """Pack a 2D float matrix + `ScryLens v4` (`set_tx_v41`) query encoder trailer into `SLMV` v3 binary format."""
    q, scales = quantize_per_row_i8(mat, max_q=max_q)
    n_rows, dim = q.shape
    kh = card_keys_sha12.encode("ascii")[:12].ljust(12, b"\x00")
    header = struct.pack("<4sIII12s", SLMV_MAGIC, SLMV_VERSION_V3, n_rows, dim, kh)

    alpha_in = np.asarray(v4_adapters["alpha_in"], dtype=np.float32).reshape(n_rows)
    is_bg = np.asarray(v4_adapters["is_bg"], dtype=np.uint8).reshape(n_rows)
    bg_bytes = bytearray((n_rows + 7) // 8)
    for i in np.where(is_bg != 0)[0]:
        bg_bytes[int(i) >> 3] |= 1 << (int(i) & 7)

    null_vis = np.asarray(v4_adapters["null_vis"], dtype="<f4").reshape(dim)
    null_cmdr = np.asarray(v4_adapters["null_cmdr"], dtype="<f4").reshape(dim)
    role_emb = np.asarray(v4_adapters["role_emb"], dtype="<f4").reshape(3, dim)

    state_w0 = np.asarray(v4_adapters["state_w0"], dtype="<f4")
    state_hidden = int(state_w0.shape[0])
    if state_w0.shape != (state_hidden, 8):
        raise ValueError(f"Invalid v4 state_w0 shape {state_w0.shape}")
    state_b0 = np.asarray(v4_adapters["state_b0"], dtype="<f4").reshape(state_hidden)
    state_w1 = np.asarray(v4_adapters["state_w1"], dtype="<f4").reshape(state_hidden)
    state_b1 = np.asarray(v4_adapters["state_b1"], dtype="<f4").reshape(1)

    head_wd = np.asarray(v4_adapters["head_wd"], dtype="<f2")
    n_extra_heads = int(head_wd.shape[0])
    if head_wd.shape != (n_extra_heads, dim, dim):
        raise ValueError(f"Invalid v4 head_wd shape {head_wd.shape}")
    head_proto_w0 = np.asarray(v4_adapters["head_proto_w0"], dtype="<f2")
    proto_hidden = int(head_proto_w0.shape[0])
    if head_proto_w0.shape != (proto_hidden, 2 * dim):
        raise ValueError(f"Invalid v4 head_proto_w0 shape {head_proto_w0.shape}")
    head_proto_b0 = np.asarray(v4_adapters["head_proto_b0"], dtype="<f4").reshape(proto_hidden)
    head_proto_w1 = np.asarray(v4_adapters["head_proto_w1"], dtype="<f2").reshape(n_extra_heads * dim, proto_hidden)
    head_proto_b1 = np.asarray(v4_adapters["head_proto_b1"], dtype="<f4").reshape(n_extra_heads * dim)

    wc_res = np.asarray(v4_adapters["wc_res"], dtype="<f2").reshape(dim, dim)
    wd_res = np.asarray(v4_adapters["wd_res"], dtype="<f2").reshape(dim, dim)
    head_key_w = np.asarray(v4_adapters["head_key_w"], dtype="<f2").reshape(dim, dim)

    partner_attn_w0 = np.asarray(v4_adapters["partner_attn_w0"], dtype="<f2")
    partner_hidden = int(partner_attn_w0.shape[0])
    if partner_attn_w0.shape != (partner_hidden, 3 * dim):
        raise ValueError(f"Invalid v4 partner_attn_w0 shape {partner_attn_w0.shape}")
    partner_attn_b0 = np.asarray(v4_adapters["partner_attn_b0"], dtype="<f4").reshape(partner_hidden)
    partner_attn_w1 = np.asarray(v4_adapters["partner_attn_w1"], dtype="<f4").reshape(partner_hidden)
    partner_attn_b1 = np.asarray(v4_adapters["partner_attn_b1"], dtype="<f4").reshape(1)
    partner_inter_w = np.asarray(v4_adapters["partner_inter_w"], dtype="<f2").reshape(dim, dim)

    tx_qkv_w = np.asarray(v4_adapters["tx_qkv_w"], dtype="<f2")
    n_tx_layers = int(tx_qkv_w.shape[0])
    tx_attn_bias = np.asarray(v4_adapters["tx_attn_bias"], dtype="<f4")
    n_tx_heads = int(tx_attn_bias.shape[1])
    d_h = dim // n_tx_heads

    tx_norm1_w = np.asarray(v4_adapters["tx_norm1_w"], dtype="<f4").reshape(n_tx_layers, dim)
    tx_q_norm_w = np.asarray(v4_adapters["tx_q_norm_w"], dtype="<f4").reshape(n_tx_layers, d_h)
    tx_k_norm_w = np.asarray(v4_adapters["tx_k_norm_w"], dtype="<f4").reshape(n_tx_layers, d_h)
    tx_attn_bias = tx_attn_bias.reshape(n_tx_layers, n_tx_heads)
    tx_ls1 = np.asarray(v4_adapters["tx_ls1"], dtype="<f4").reshape(n_tx_layers, dim)
    tx_norm2_w = np.asarray(v4_adapters["tx_norm2_w"], dtype="<f4").reshape(n_tx_layers, dim)
    tx_ff1_b = np.asarray(v4_adapters["tx_ff1_b"], dtype="<f4").reshape(n_tx_layers, 2 * dim)
    tx_ff2_b = np.asarray(v4_adapters["tx_ff2_b"], dtype="<f4").reshape(n_tx_layers, dim)
    tx_ls2 = np.asarray(v4_adapters["tx_ls2"], dtype="<f4").reshape(n_tx_layers, dim)
    tx_qkv_w = tx_qkv_w.reshape(n_tx_layers, 3 * dim, dim)
    tx_out_w = np.asarray(v4_adapters["tx_out_w"], dtype="<f2").reshape(n_tx_layers, dim, dim)
    tx_ff1_w = np.asarray(v4_adapters["tx_ff1_w"], dtype="<f2").reshape(n_tx_layers, 2 * dim, dim)
    tx_ff2_w = np.asarray(v4_adapters["tx_ff2_w"], dtype="<f2").reshape(n_tx_layers, dim, dim)

    alpha_scale = 1.5 / 127.0
    alpha_i8 = np.clip(np.rint(np.clip(alpha_in, -1.5, 1.5) / alpha_scale), -127, 127).astype(np.int8)
    raw_head_tau = float(np.asarray(v4_adapters["raw_head_tau"]).reshape(-1)[0])
    head_mix_logit = float(np.asarray(v4_adapters["head_mix_logit"]).reshape(-1)[0])
    if not (math.isfinite(raw_head_tau) and math.isfinite(head_mix_logit)):
        raise ValueError("SLMV v3 adapter scalar raw_head_tau / head_mix_logit is non-finite")

    trailer_hdr = struct.pack(
        "<IIIIIIIfff",
        SLMV_FLAG_V41_SETTX,
        n_extra_heads,
        proto_hidden,
        state_hidden,
        n_tx_layers,
        n_tx_heads,
        partner_hidden,
        float(alpha_scale),
        raw_head_tau,
        head_mix_logit,
    )
    parts = [
        trailer_hdr,
        alpha_i8.tobytes(),
        bytes(bg_bytes),
        null_vis.tobytes(),
        null_cmdr.tobytes(),
        role_emb.tobytes(),
        state_w0.tobytes(),
        state_b0.tobytes(),
        state_w1.tobytes(),
        state_b1.tobytes(),
        head_proto_b0.tobytes(),
        head_proto_b1.tobytes(),
        partner_attn_b0.tobytes(),
        partner_attn_w1.tobytes(),
        partner_attn_b1.tobytes(),
        wc_res.tobytes(),
        wd_res.tobytes(),
        head_key_w.tobytes(),
        head_wd.tobytes(),
        head_proto_w0.tobytes(),
        head_proto_w1.tobytes(),
        partner_attn_w0.tobytes(),
        partner_inter_w.tobytes(),
    ]
    for li in range(n_tx_layers):
        parts.extend(
            [
                tx_norm1_w[li].tobytes(),
                tx_q_norm_w[li].tobytes(),
                tx_k_norm_w[li].tobytes(),
                tx_attn_bias[li].tobytes(),
                tx_ls1[li].tobytes(),
                tx_norm2_w[li].tobytes(),
                tx_ff1_b[li].tobytes(),
                tx_ff2_b[li].tobytes(),
                tx_ls2[li].tobytes(),
                tx_qkv_w[li].tobytes(),
                tx_out_w[li].tobytes(),
                tx_ff1_w[li].tobytes(),
                tx_ff2_w[li].tobytes(),
            ]
        )
    return header + scales.tobytes() + q.tobytes() + b"".join(parts)


def pack_slpt_bytes(vocab_list: list[str], tok_mat: np.ndarray, *, unk_id: int) -> bytes:
    """Pack a WordPiece vocab + `SLMV` v1 token embedding table into `SLPT` v1 binary format."""
    if len(vocab_list) != tok_mat.shape[0]:
        raise ValueError(f"Vocab length ({len(vocab_list)}) != token matrix rows ({tok_mat.shape[0]})")
    vocab_bytes = "\n".join(vocab_list).encode("utf-8")
    pad = (-len(vocab_bytes)) & 3
    header = struct.pack(
        "<4sIIIII",
        SLPT_MAGIC,
        MODEL_VERSION,
        len(vocab_list),
        int(tok_mat.shape[1]),
        int(unk_id),
        len(vocab_bytes),
    )
    return header + vocab_bytes + (b"\x00" * pad) + pack_slmv_bytes(tok_mat, card_keys_sha12="")


def _load_potion_token_table() -> tuple[list[str], np.ndarray, int] | None:
    """Load `minishlab/potion-retrieval-32M` WordPiece vocab + token matrix if `model2vec` is installed."""
    try:
        from model2vec import StaticModel  # type: ignore[import-not-found]
    except Exception:
        return None
    try:
        m2v = StaticModel.from_pretrained("minishlab/potion-retrieval-32M")
        tok_json = json.loads(m2v.tokenizer.to_str())
        vocab_map: dict[str, int] = tok_json["model"]["vocab"]
        unk_token = tok_json["model"].get("unk_token", "[UNK]")
        unk_id = int(vocab_map[unk_token])
        vocab_list = [""] * len(vocab_map)
        for tok, tid in vocab_map.items():
            vocab_list[int(tid)] = tok
        tok_mat = np.asarray(m2v.embedding, dtype=np.float32)
        return vocab_list, tok_mat, unk_id
    except Exception as exc:
        print(f"[warn] Could not load Potion-32M token table ({exc}); skipping browser Potion export.", file=sys.stderr)
        return None


def build_optional_model_files(
    out: Path,
    *,
    cache_dir: Path | str | None,
    n_cards: int,
    card_keys_sha12: str,
    synergy_only: bool = False,
) -> dict[str, Any]:
    """Export aligned quantized browser models (`synergy`, and optionally legacy `svd`/`potion`)."""
    paths = CachePaths.from_dir(cache_dir)
    for pattern in ("synergy-*.bin.gz", "svd-*.bin.gz", "potion-cards-*.bin.gz", "potion-tok-*.bin.gz"):
        for old in out.glob(pattern):
            old.unlink()

    models_meta: dict[str, Any] = {}

    # 0. Synergy model (per-row ±31 int8 SLMV v3 ScryLens v4 if available, else SLMV v2 v3, else SLMV v1)
    if paths.synergy_cache.exists() and paths.synergy_meta_cache.exists():
        try:
            smeta = json.loads(paths.synergy_meta_cache.read_text(encoding="utf-8"))
            if smeta.get("card_keys_sha12") == card_keys_sha12:
                syn_mat = np.load(paths.synergy_cache, allow_pickle=False)
                if syn_mat.ndim == 2 and syn_mat.shape[0] == n_cards and syn_mat.shape[1] > 0:
                    has_v4 = False
                    has_b2 = False
                    if bool(smeta.get("has_v4")) and paths.synergy_v4_cache.exists():
                        with np.load(paths.synergy_v4_cache, allow_pickle=False) as vz:
                            v4_dict = {k: vz[k] for k in vz.files}
                        syn_raw = pack_slmv_v3_bytes(syn_mat, v4_dict, card_keys_sha12=card_keys_sha12, max_q=31)
                        has_v4 = True
                    elif bool(smeta.get("has_b2")) and paths.synergy_b2_cache.exists():
                        with np.load(paths.synergy_b2_cache, allow_pickle=False) as bz:
                            b2_dict = {k: bz[k] for k in bz.files}
                        syn_raw = pack_slmv_v2_bytes(syn_mat, b2_dict, card_keys_sha12=card_keys_sha12, max_q=31)
                        has_b2 = True
                    else:
                        syn_raw = pack_slmv_bytes(syn_mat, card_keys_sha12=card_keys_sha12, max_q=31)
                    syn_gz = gzip.compress(syn_raw, compresslevel=9, mtime=0)
                    syn_sha = hashlib.sha256(syn_gz).hexdigest()[:12]
                    syn_file = f"synergy-{syn_sha}.bin.gz"
                    (out / syn_file).write_bytes(syn_gz)
                    models_meta["synergy"] = {
                        "file": syn_file,
                        "raw_bytes": len(syn_raw),
                        "gzip_bytes": len(syn_gz),
                        "sha256_12": syn_sha,
                        "dim": int(syn_mat.shape[1]),
                        "version": 3 if has_v4 else (2 if has_b2 else 1),
                        "set_tx_v4": has_v4,
                        "b2_attn4": has_b2,
                        "beta_k": float(smeta.get("beta_k", 8.0)),
                        "card_keys_sha12": card_keys_sha12,
                    }
            else:
                print(
                    f"[warn] Skipping Synergy export: meta hash ({smeta.get('card_keys_sha12')}) != pack ({card_keys_sha12}).",
                    file=sys.stderr,
                )
        except Exception as exc:
            print(f"[warn] Skipping Synergy model export ({exc}).", file=sys.stderr)

    if synergy_only or not paths.emb_keys_cache.exists():
        return models_meta
    try:
        emb_keys = json.loads(paths.emb_keys_cache.read_text(encoding="utf-8"))
    except Exception:
        return models_meta
    if not isinstance(emb_keys, list) or len(emb_keys) != n_cards:
        return models_meta
    emb_keys_sha12 = hashlib.sha256("\n".join(str(k) for k in emb_keys).encode("utf-8")).hexdigest()[:12]
    if emb_keys_sha12 != card_keys_sha12:
        print(
            f"[warn] Skipping SVD/Potion models: emb_keys hash ({emb_keys_sha12}) != pack card_keys ({card_keys_sha12}).",
            file=sys.stderr,
        )
        return models_meta

    # 1. SVD-192 (per-row int8)
    if paths.svd_cache.exists():
        try:
            svd_mat = np.load(paths.svd_cache, allow_pickle=False)
            if svd_mat.ndim == 2 and svd_mat.shape[0] == n_cards and svd_mat.shape[1] > 0:
                svd_raw = pack_slmv_bytes(svd_mat, card_keys_sha12=card_keys_sha12)
                svd_gz = gzip.compress(svd_raw, compresslevel=9, mtime=0)
                svd_sha = hashlib.sha256(svd_gz).hexdigest()[:12]
                svd_file = f"svd-{svd_sha}.bin.gz"
                (out / svd_file).write_bytes(svd_gz)
                models_meta["svd"] = {
                    "file": svd_file,
                    "raw_bytes": len(svd_raw),
                    "gzip_bytes": len(svd_gz),
                    "sha256_12": svd_sha,
                    "dim": int(svd_mat.shape[1]),
                    "card_keys_sha12": card_keys_sha12,
                }
        except Exception as exc:
            print(f"[warn] Skipping SVD model export ({exc}).", file=sys.stderr)

    # 2. Potion-32M (cards + WordPiece token table, per-row int8)
    if paths.potion_cache.exists():
        try:
            pot_cards = np.load(paths.potion_cache, allow_pickle=False)
            if pot_cards.ndim == 2 and pot_cards.shape[0] == n_cards and pot_cards.shape[1] > 0:
                tok_pack = _load_potion_token_table()
                if tok_pack is not None:
                    vocab_list, tok_mat, unk_id = tok_pack
                    if tok_mat.shape[1] == pot_cards.shape[1]:
                        pc_raw = pack_slmv_bytes(pot_cards, card_keys_sha12=card_keys_sha12)
                        pc_gz = gzip.compress(pc_raw, compresslevel=9, mtime=0)
                        pc_sha = hashlib.sha256(pc_gz).hexdigest()[:12]
                        pc_file = f"potion-cards-{pc_sha}.bin.gz"
                        (out / pc_file).write_bytes(pc_gz)

                        pt_raw = pack_slpt_bytes(vocab_list, tok_mat, unk_id=unk_id)
                        pt_gz = gzip.compress(pt_raw, compresslevel=9, mtime=0)
                        pt_sha = hashlib.sha256(pt_gz).hexdigest()[:12]
                        pt_file = f"potion-tok-{pt_sha}.bin.gz"
                        (out / pt_file).write_bytes(pt_gz)

                        models_meta["potion"] = {
                            "cards_file": pc_file,
                            "cards_raw_bytes": len(pc_raw),
                            "cards_gzip_bytes": len(pc_gz),
                            "cards_sha256_12": pc_sha,
                            "tokens_file": pt_file,
                            "tokens_raw_bytes": len(pt_raw),
                            "tokens_gzip_bytes": len(pt_gz),
                            "tokens_sha256_12": pt_sha,
                            "total_gzip_bytes": len(pc_gz) + len(pt_gz),
                            "dim": int(pot_cards.shape[1]),
                            "vocab_size": len(vocab_list),
                            "card_keys_sha12": card_keys_sha12,
                        }
        except Exception as exc:
            print(f"[warn] Skipping Potion-32M model export ({exc}).", file=sys.stderr)

    return models_meta


def build_site_bundle(
    out_dir: Path | str,
    *,
    cache_dir: Path | str | None = None,
    wasm_path: Path | str | None = None,
    web_src_dir: Path | str | None = None,
    include_models: bool = True,
    synergy_only: bool = False,
) -> dict[str, Any]:
    """Build gzipped content-addressed `pack-<sha12>.bin.gz`, optional quantized models, `manifest.json`, and static assets."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    raw_pack, meta = build_pack_bytes(cache_dir=cache_dir)
    gz_pack = gzip.compress(raw_pack, compresslevel=9, mtime=0)
    sha12 = hashlib.sha256(gz_pack).hexdigest()[:12]
    pack_filename = f"pack-{sha12}.bin.gz"

    # Remove old packs in out_dir before writing new content-addressed pack
    for old in out.glob("pack-*.bin.gz"):
        old.unlink()
    (out / pack_filename).write_bytes(gz_pack)

    models_meta = (
        build_optional_model_files(
            out,
            cache_dir=cache_dir,
            n_cards=int(meta["n_cards"]),
            card_keys_sha12=str(meta["card_keys_sha12"]),
            synergy_only=synergy_only,
        )
        if include_models
        else {}
    )

    # Optional local Commander Spellbook binary combo pack (`combos-<sha12>.bin.gz`)
    for old_c in out.glob("combos-*.bin.gz"):
        old_c.unlink()
    combos_meta: dict[str, Any] | None = None
    paths = CachePaths.from_dir(cache_dir)
    if paths.spellbook_variants_gz.exists():
        try:
            slcb_raw, cmeta = build_slcb_bytes(
                cache_dir=cache_dir,
                card_keys_sha12=str(meta["card_keys_sha12"]),
            )
            slcb_gz = gzip.compress(slcb_raw, compresslevel=9, mtime=0)
            csha = hashlib.sha256(slcb_gz).hexdigest()[:12]
            cfile = f"combos-{csha}.bin.gz"
            (out / cfile).write_bytes(slcb_gz)
            combos_meta = {
                "file": cfile,
                "raw_bytes": len(slcb_raw),
                "gzip_bytes": len(slcb_gz),
                "sha256_12": csha,
                "n_variants": cmeta["n_variants"],
                "n_two_card_exact": cmeta["n_two_card_exact"],
                "snapshot_date": cmeta["snapshot_date"],
                "card_keys_sha12": cmeta["card_keys_sha12"],
            }
        except Exception as exc:
            print(f"[warn] Skipping Spellbook combo pack export ({exc}).", file=sys.stderr)

    # Copy public runtime assets (worker.js, sample-deck.txt) without touching Vite's built index.html / assets/
    src_web = Path(web_src_dir) if web_src_dir is not None else Path(__file__).resolve().parent
    public_dir = src_web / "public"
    for fname in ("worker.js", "sample-deck.txt"):
        src_f = public_dir / fname if (public_dir / fname).exists() else src_web / fname
        if src_f.exists():
            (out / fname).write_bytes(src_f.read_bytes())

    # Copy compiled WASM binary if provided or discoverable
    wasm_file: Path | None = None
    if wasm_path is not None:
        wasm_file = Path(wasm_path)
    else:
        default_wasm = src_web.parent / "wasm" / "target" / "wasm32-unknown-unknown" / "release" / "scrylens_wasm.wasm"
        if default_wasm.exists():
            wasm_file = default_wasm

    wasm_filename: str | None = None
    wasm_bytes_len = 0
    if wasm_file and wasm_file.exists():
        wbytes = wasm_file.read_bytes()
        wsha = hashlib.sha256(wbytes).hexdigest()[:10]
        wasm_filename = f"scrylens-{wsha}.wasm"
        for old_w in out.glob("scrylens-*.wasm"):
            old_w.unlink()
        (out / wasm_filename).write_bytes(wbytes)
        wasm_bytes_len = len(wbytes)

    manifest = {
        **meta,
        "pack_file": pack_filename,
        "pack_raw_bytes": len(raw_pack),
        "pack_gzip_bytes": len(gz_pack),
        "pack_sha256_12": sha12,
        "wasm_file": wasm_filename,
        "wasm_bytes": wasm_bytes_len,
        "models": models_meta,
        **({"combos": combos_meta} if combos_meta is not None else {}),
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if not (out / "index.html").exists():
        print(
            f"Warning: {out / 'index.html'} not found — run `(cd web && npm run build)` before serving {out}.",
            file=sys.stderr,
        )
    return manifest


def main() -> None:
    ap = argparse.ArgumentParser(description="Build scrylens static WASM data pack and web bundle.")
    ap.add_argument("--out", type=Path, default=Path("web/dist"), help="Output directory (default: web/dist).")
    ap.add_argument("--cache-dir", default=None, help="Scryfall cache directory override.")
    ap.add_argument("--wasm", type=Path, default=None, help="Path to compiled scrylens_wasm.wasm.")
    ap.add_argument("--no-models", action="store_true", help="Skip exporting quantized model packs.")
    ap.add_argument(
        "--synergy-only",
        action="store_true",
        help="Export only our custom Synergy-192 v3 model (omit legacy SVD-192 & Potion-32M packs).",
    )
    args = ap.parse_args()

    manifest = build_site_bundle(
        args.out,
        cache_dir=args.cache_dir,
        wasm_path=args.wasm,
        include_models=not args.no_models,
        synergy_only=args.synergy_only,
    )
    m_parts = []
    if "synergy" in manifest.get("models", {}):
        m_parts.append(f"synergy={manifest['models']['synergy']['gzip_bytes'] / 1e6:.2f}MB gz")
    if "svd" in manifest.get("models", {}):
        m_parts.append(f"svd={manifest['models']['svd']['gzip_bytes'] / 1e6:.2f}MB gz")
    if "potion" in manifest.get("models", {}):
        m_parts.append(f"potion={manifest['models']['potion']['total_gzip_bytes'] / 1e6:.2f}MB gz")
    m_str = f" | models: {', '.join(m_parts)}" if m_parts else ""
    c_str = (
        f" | combos={manifest['combos']['n_variants']:,} ({manifest['combos']['gzip_bytes'] / 1e3:.0f} KB gz)"
        if manifest.get("combos")
        else ""
    )
    print(
        f"Built {manifest['pack_file']}: {manifest['n_cards']:,} cards, {manifest['n_tags']:,} tags | "
        f"raw={manifest['pack_raw_bytes'] / 1e6:.2f} MB, gzip={manifest['pack_gzip_bytes'] / 1e6:.2f} MB | "
        f"wasm={manifest['wasm_file']} ({manifest['wasm_bytes'] / 1e3:.1f} KB){m_str}{c_str}"
    )


if __name__ == "__main__":
    main()
