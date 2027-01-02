"""Deterministic, popularity-free MTG card serializer, mechanic reminder glossary,
and structured feature extractor for ScryLens v4 cold-start projection.

Used identically across offline training, GitHub Actions CI, and optional local ONNX encoding.
"""
from __future__ import annotations

import hashlib
import math
import re
from collections import Counter
from typing import Any

import numpy as np

from .cards import card_cmc, card_colors, card_oracle_text
from .find import front_stat
from .gaps import card_role_bitmask, card_trigger_bitmask

COLD_SERIALIZER_VERSION = 2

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
_SELF_REF_RE = re.compile(
    r"\bthis\s+(?:creature|artifact|enchantment|planeswalker|permanent|spell|card|land|vehicle|spacecraft|aura|equipment)\b",
    flags=re.IGNORECASE,
)
_MANA_PIP_RE = re.compile(r"\{([^}]+)\}")
_REMINDER_RE = re.compile(r"\(([^()]{18,320})\)")
_WS_RE = re.compile(r"[ \t]+")

_EVERGREEN_NO_GLOSSARY = frozenset(
    {
        "flying", "first strike", "double strike", "deathtouch", "haste", "hexproof",
        "indestructible", "lifelink", "menace", "reach", "trample", "vigilance",
        "flash", "defender", "shroud", "protection", "equip", "enchant",
    }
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


def _fmt_stat(v: Any) -> str:
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)


def _normalize_card_dict(card: dict[str, Any]) -> dict[str, Any]:
    """Normalize either a raw Scryfall oracle card dict or a slim catalog dict into canonical fields."""
    faces_raw = card.get("card_faces") or []
    faces_slim = [
        {
            "name": str(f.get("name") or ""),
            "mana_cost": str(f.get("mana_cost") or ""),
            "type_line": str(f.get("type_line") or ""),
            "oracle_text": str(f.get("oracle_text") or ""),
            "power": f.get("power"),
            "toughness": f.get("toughness"),
            "loyalty": f.get("loyalty"),
            "defense": f.get("defense"),
        }
        for f in faces_raw[:2]
        if isinstance(f, dict)
    ]
    power = card["power"] if ("role_bits" in card and "power" in card) else front_stat(card, "power")
    toughness = card["toughness"] if ("role_bits" in card and "toughness" in card) else front_stat(card, "toughness")
    loyalty = card.get("loyalty") if card.get("loyalty") is not None else (faces_slim[0]["loyalty"] if faces_slim else None)
    defense = card.get("defense") if card.get("defense") is not None else (faces_slim[0]["defense"] if faces_slim else None)
    return {
        "name": str(card.get("name") or ""),
        "oracle_id": str(card.get("oracle_id") or ""),
        "layout": str(card.get("layout") or "normal"),
        "mana_cost": str(card.get("mana_cost") or (faces_slim[0]["mana_cost"] if faces_slim else "")),
        "color_identity": list(card.get("color_identity") or []),
        "colors": list(card["colors"]) if ("role_bits" in card and "colors" in card) else list(card_colors(card)),
        "cmc": float(card["cmc"]) if ("role_bits" in card and "cmc" in card) else float(card_cmc(card)),
        "type_line": str(card.get("type_line") or ""),
        "oracle_text": str(card["oracle_text"]) if ("role_bits" in card and "oracle_text" in card) else card_oracle_text(card),
        "card_faces": faces_slim,
        "keywords": list(card.get("keywords") or []),
        "power": power,
        "toughness": toughness,
        "loyalty": loyalty,
        "defense": defense,
        "role_bits": int(card["role_bits"]) if "role_bits" in card else int(card_role_bitmask(card)),
        "trig_bits": int(card["trig_bits"]) if "trig_bits" in card else int(card_trigger_bitmask(card)),
    }


def detect_commander_and_partner(card: dict[str, Any]) -> tuple[bool, str]:
    """Return `(commander_eligible, partner_kind)` from card rules metadata."""
    tl = str(card.get("type_line") or "")
    front_tl = tl.split(" // ")[0].lower()
    ot = str(card.get("oracle_text") or "").lower()
    kws = {str(k).strip().lower() for k in (card.get("keywords") or [])}

    is_legend_creature = ("legendary" in front_tl) and ("creature" in front_tl)
    is_legend_vehicle_or_spacecraft = ("legendary" in front_tl) and (
        ("vehicle" in front_tl and card.get("power") is not None)
        or ("spacecraft" in front_tl and card.get("power") is not None)
    )
    can_be_cmdr = "can be your commander" in ot
    cmdr_ok = bool(is_legend_creature or is_legend_vehicle_or_spacecraft or can_be_cmdr)

    partner_kind = "none"
    if "background" in front_tl and "enchantment" in front_tl:
        partner_kind = "background"
    elif "choose a background" in ot or "choose a background" in kws:
        partner_kind = "choose_background"
    elif "doctor's companion" in ot or "doctor's companion" in kws:
        partner_kind = "doctors_companion"
    elif "partner with " in ot:
        partner_kind = "partner_with"
    elif "friends forever" in ot or "friends forever" in kws:
        partner_kind = "friends_forever"
    elif "partner" in kws or re.search(r"(?:^|\n)partner(?:\s*\(|\s*$)", ot):
        partner_kind = "partner"
    elif "time lord" in front_tl and "doctor" in front_tl and is_legend_creature:
        partner_kind = "doctor"

    return cmdr_ok, partner_kind


def normalize_face_text(face_name: str, text: str) -> str:
    """Face-aware self-name & self-reference normalization (omits card names)."""
    if not text:
        return ""
    out = text
    nm = face_name.strip()
    if nm:
        out = re.sub(re.escape(nm), "CARDNAME", out, flags=re.IGNORECASE)
        if "," in nm:
            short = nm.split(",", 1)[0].strip()
            if len(short) >= 4:
                out = re.sub(rf"\b{re.escape(short)}\b", "CARDNAME", out, flags=re.IGNORECASE)
        elif " the " in nm.lower():
            short = nm.split(" the ", 1)[0].strip()
            if len(short) >= 4:
                out = re.sub(rf"\b{re.escape(short)}\b", "CARDNAME", out, flags=re.IGNORECASE)
    out = _SELF_REF_RE.sub("CARDNAME", out)
    out = _WS_RE.sub(" ", out).strip()
    return out


def build_mechanic_glossary(
    cards: list[dict[str, Any]],
    *,
    eligible_mask: np.ndarray | None = None,
    min_count: int = 2,
) -> dict[str, str]:
    """Extract canonical keyword reminder text from catalog cards."""
    cand_defs: dict[str, Counter[str]] = {}
    for i, raw_c in enumerate(cards):
        if eligible_mask is not None and not bool(eligible_mask[i]):
            continue
        kws = [str(k).strip() for k in (raw_c.get("keywords") or []) if str(k).strip()]
        if not kws:
            continue
        ot = str(raw_c["oracle_text"]) if ("role_bits" in raw_c and "oracle_text" in raw_c) else card_oracle_text(raw_c)
        if "(" not in ot:
            continue
        for line in ot.splitlines():
            m_rem = _REMINDER_RE.search(line)
            if not m_rem:
                continue
            rem = m_rem.group(1).strip()
            if len(rem) < 20 or len(rem) > 260:
                continue
            prefix = line[: m_rem.start()].strip().lower()
            for kw in kws:
                kl = kw.lower()
                if kl in _EVERGREEN_NO_GLOSSARY or len(kl) < 4:
                    continue
                if prefix.startswith(kl) or re.search(rf"(?:^|[,\s]){re.escape(kl)}(?:$|[\s—\d{{])", prefix):
                    cand_defs.setdefault(kl, Counter())[rem] += 1

    glossary: dict[str, str] = {}
    for kl, ctr in cand_defs.items():
        top_rem, top_cnt = min(ctr.items(), key=lambda kv: (-kv[1], kv[0]))
        if top_cnt >= min_count or sum(ctr.values()) >= min_count:
            glossary[kl] = top_rem
    return glossary


def _format_pt_loyalty(power: Any, toughness: Any, loyalty: Any = None, defense: Any = None) -> str:
    parts = []
    if power is not None and toughness is not None:
        parts.append(f"P/T: {_fmt_stat(power)}/{_fmt_stat(toughness)}")
    if loyalty is not None:
        parts.append(f"Loyalty: {_fmt_stat(loyalty)}")
    if defense is not None:
        parts.append(f"Defense: {_fmt_stat(defense)}")
    return " | ".join(parts)


def serialize_card(
    raw_card: dict[str, Any],
    *,
    glossary: dict[str, str] | None = None,
) -> str:
    """Serialize an MTG card into compact, name-free, face-aware text matching ScryLens v4 cold-start training 1:1."""
    card = _normalize_card_dict(raw_card)
    ci_list = card["color_identity"]
    ci_str = "".join(c for c in ("W", "U", "B", "R", "G") if c in ci_list) or "Colorless"
    mv = card["cmc"]
    mv_str = str(int(mv)) if float(mv).is_integer() else f"{float(mv):.1f}"
    cmdr_ok, partner_kind = detect_commander_and_partner(card)
    cmdr_str = "yes" if cmdr_ok else "no"
    if partner_kind != "none":
        cmdr_str += f" ({partner_kind})"

    layout = card["layout"]
    faces = card["card_faces"]
    kws = [str(k).strip() for k in card["keywords"] if str(k).strip()]

    def _process_rules(face_name: str, raw_ot: str) -> str:
        norm = normalize_face_text(face_name, raw_ot)
        if glossary and kws:
            ot_low = norm.lower()
            extra = []
            for kw in kws:
                kl = kw.lower()
                if kl not in glossary:
                    continue
                if kl in ot_low:
                    pos = ot_low.find(kl)
                    window = norm[pos : pos + 90]
                    if "(" not in window:
                        extra.append(f"{kw} ({glossary[kl]})")
            if extra:
                norm = f"{norm}\n" + " ".join(extra) if norm else " ".join(extra)
        return norm

    if len(faces) >= 2:
        header = f"Layout: {layout} | MV: {mv_str} | CI: {ci_str} | Cmdr: {cmdr_str}"
        face_blocks = []
        for fi, fc in enumerate(faces[:2]):
            flbl = "Front" if fi == 0 else "Back"
            ftl = str(fc.get("type_line") or "")
            fmc = str(fc.get("mana_cost") or "")
            fpt = _format_pt_loyalty(fc.get("power"), fc.get("toughness"), fc.get("loyalty"), fc.get("defense"))
            fmeta = [f"{flbl}: {ftl}"]
            if fmc:
                fmeta.append(f"Cost: {fmc}")
            if fpt:
                fmeta.append(fpt)
            frules = _process_rules(str(fc.get("name") or card["name"]), str(fc.get("oracle_text") or ""))
            face_blocks.append((" | ".join(fmeta) + "\n" + frules) if frules else " | ".join(fmeta))
        return header + "\n" + "\n".join(face_blocks)

    tl = card["type_line"]
    mc = card["mana_cost"]
    pt = _format_pt_loyalty(card["power"], card["toughness"], card["loyalty"], card["defense"])
    meta_parts = [f"Type: {tl}"]
    if mc:
        meta_parts.append(f"Cost: {mc}")
    meta_parts.append(f"MV: {mv_str}")
    meta_parts.append(f"CI: {ci_str}")
    if pt:
        meta_parts.append(pt)
    meta_parts.append(f"Cmdr: {cmdr_str}")
    rules = _process_rules(card["name"], card["oracle_text"])
    return (" | ".join(meta_parts) + "\nRules: " + rules) if rules else " | ".join(meta_parts)


def build_struct_features(raw_cards: list[dict[str, Any]]) -> np.ndarray:
    """Build exact, popularity-free 48-dim structured feature matrix `(N, 48)` (L2-normalized)."""
    n = len(raw_cards)
    out = np.zeros((n, 48), dtype=np.float32)
    for i, raw_c in enumerate(raw_cards):
        c = _normalize_card_dict(raw_c)
        ci = 0
        for col in c["color_identity"]:
            ci |= _CI_BITS.get(col, 0)
        cols = 0
        for col in c["colors"]:
            cols |= _CI_BITS.get(col, 0)
        for b in range(5):
            out[i, b] = 1.0 if (ci & (1 << b)) else 0.0
            out[i, 5 + b] = 1.0 if (cols & (1 << b)) else 0.0
        n_ci = bin(ci).count("1")
        out[i, 10] = n_ci / 5.0
        out[i, 11] = 1.0 if n_ci == 0 else 0.0
        out[i, 12] = 1.0 if n_ci == 1 else 0.0
        out[i, 13] = 1.0 if n_ci >= 2 else 0.0

        mv = min(12.0, max(0.0, float(c["cmc"])))
        out[i, 14] = mv / 12.0
        out[i, 15] = 1.0 if mv <= 1.0 else 0.0
        out[i, 16] = 1.0 if mv <= 2.0 else 0.0
        out[i, 17] = 1.0 if 3.0 <= mv <= 5.0 else 0.0
        out[i, 18] = 1.0 if mv >= 6.0 else 0.0

        mc = c["mana_cost"]
        pips = _MANA_PIP_RE.findall(mc)
        has_x = any("X" in p for p in pips)
        colored_pips = sum(1 for p in pips if any(ch in p for ch in "WUBRG"))
        out[i, 19] = 1.0 if has_x else 0.0
        out[i, 20] = min(1.0, colored_pips / max(1.0, mv))

        tl_low = c["type_line"].lower()
        for ti, tok in enumerate(_TYPE_TOKENS):
            out[i, 21 + ti] = 1.0 if tok in tl_low else 0.0

        faces = c["card_faces"]
        out[i, 29] = 1.0 if len(faces) >= 2 else 0.0
        out[i, 30] = 1.0 if (len(faces) >= 2 and "land" in str(faces[1].get("type_line") or "").lower()) else 0.0

        pw = _safe_float(c["power"])
        tg = _safe_float(c["toughness"])
        ly = _safe_float(c["loyalty"])
        out[i, 31] = (min(12.0, max(0.0, pw)) / 12.0) if pw is not None else 0.0
        out[i, 32] = (min(12.0, max(0.0, tg)) / 12.0) if tg is not None else 0.0
        out[i, 33] = 1.0 if (pw is not None or tg is not None) else 0.0
        out[i, 34] = (min(8.0, max(0.0, ly)) / 8.0) if ly is not None else 0.0
        out[i, 35] = 1.0 if ly is not None else 0.0

        cmdr_ok, pkind = detect_commander_and_partner(c)
        out[i, 36] = 1.0 if cmdr_ok else 0.0
        out[i, 37] = 1.0 if pkind != "none" else 0.0
        out[i, 38] = 1.0 if pkind == "background" else 0.0

        tb = c["trig_bits"]
        out[i, 39] = 1.0 if (tb & 1) else 0.0
        out[i, 40] = 1.0 if (tb & 2) else 0.0
        out[i, 41] = 1.0 if (tb & 4) else 0.0
        rb = c["role_bits"]
        for ri in range(6):
            out[i, 42 + ri] = 1.0 if (rb & (1 << ri)) else 0.0

    nrm = np.linalg.norm(out, axis=1, keepdims=True)
    return np.where(nrm > 1e-12, out / np.maximum(1e-12, nrm), 0.0).astype(np.float32)


def card_text_hash(serialized_text: str) -> str:
    """Short stable SHA-256 fingerprint of a card's serialized rules/metadata text."""
    return hashlib.sha256(serialized_text.encode("utf-8")).hexdigest()[:16]


def card_input_hash(serialized_text: str, struct_row: np.ndarray, tags_row: np.ndarray) -> str:
    """Short stable SHA-256 fingerprint covering serialized text + struct features + frozen tags."""
    h = hashlib.sha256()
    h.update(serialized_text.encode("utf-8"))
    h.update(b"\x00")
    h.update(np.round(struct_row, 4).tobytes())
    h.update(b"\x00")
    h.update(np.round(tags_row, 4).tobytes())
    return h.hexdigest()[:16]
