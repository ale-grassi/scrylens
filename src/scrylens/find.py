"""Deterministic structured card search over Scryfall Oracle tags, oracle regexes, triggers, and stats."""
from __future__ import annotations

import difflib
import re
from pathlib import Path
from typing import Any

from .cards import (
    base_name,
    card_cmc,
    card_image_urls,
    card_is_new_release,
    card_is_sleeper,
    card_layout_label,
    card_mana_cost,
    card_oracle_text,
    card_pt_loyalty,
    parse_color_identity,
    scryfall_card_url,
    validate_iso_date,
)
from .tags import OracleTagIndex

PERMANENT_TYPES = ("Creature", "Artifact", "Enchantment", "Planeswalker", "Battle")

# Trigger clauses are comma-bounded (`[^,.\n]*`) per CR 603.1 (`Whenever <trigger>, <effect>`)
# and matched after stripping parenthetical reminder text so reminder/effect clauses never match.
TRIG_YOU_RE = re.compile(
    r"\b(?:whenever|when)\s+you\b"
    r"|\b(?:whenever|when)\s+(?![^,.\n]{0,60}\battacks\s+you\b)[^,.\n]{0,80}\b(?:(?<!planeswalker\s)you\s+control|under\s+your\s+control|your\s+graveyard)\b"
    r"|\bat\s+the\s+beginning\s+of\s+your\b",
    re.IGNORECASE,
)
TRIG_OPP_RE = re.compile(
    r"\b(?:whenever|when)\s+(?:an?\s+opponent|each\s+opponent|one\s+or\s+more\s+opponents|"
    r"another\s+player|a\s+player|each\s+player)\b"
    r"|\b(?:whenever|when)\s+[^,.\n]{0,80}\b(?:an?\s+opponent(?:'s|\s+controls)?|another\s+player(?:'s|\s+controls)?)\b"
    r"|\bat\s+the\s+beginning\s+of\s+(?:each|an)\s+(?:opponent|other\s+player|player)'s\b",
    re.IGNORECASE,
)
TRIG_ANY_RE = re.compile(
    r"\b(?:whenever|when)\s+(?:a\s+player|each\s+player|you\s+or\s+an\s+opponent)\b",
    re.IGNORECASE,
)
_REMINDER_RE = re.compile(r"\([^)]*\)")


def _front_type_line(card: dict[str, Any]) -> str:
    tl = card.get("type_line") or ""
    if tl:
        return str(tl).split(" // ")[0].strip()
    faces = card.get("card_faces") or []
    return str(faces[0].get("type_line", "")) if faces else ""


def front_stat(card: dict[str, Any], field: str) -> float | None:
    """Parse numeric front-face `power` or `toughness` (returns `None` for `*` or non-creatures)."""
    raw = card.get(field)
    if raw is None:
        faces = card.get("card_faces") or []
        raw = faces[0].get(field) if faces else None
    if raw is None:
        return None
    try:
        return float(str(raw).strip())
    except ValueError:
        return None


def matches_type_filter(card: dict[str, Any], want_types: list[str]) -> bool:
    if not want_types:
        return True
    tl = _front_type_line(card)
    tl_low = tl.lower()
    for t in want_types:
        tl_q = t.strip().lower()
        if not tl_q:
            continue
        if tl_q == "permanent":
            if any(pt.lower() in tl_low for pt in PERMANENT_TYPES):
                return True
        elif tl_q == "noncreature":
            if "creature" not in tl_low and "land" not in tl_low:
                return True
        elif tl_q == "nonland":
            if "land" not in tl_low:
                return True
        elif tl_q in tl_low:
            return True
    return False


def matches_trigger_subject(oracle_text: str, subject: str | None) -> bool:
    if not subject:
        return True
    cleaned = _REMINDER_RE.sub("", oracle_text)
    lines = [ln.strip() for ln in cleaned.splitlines() if ln.strip()]
    if subject == "you":
        return any(TRIG_YOU_RE.search(ln) for ln in lines)
    if subject == "opponent":
        return any(TRIG_OPP_RE.search(ln) for ln in lines)
    if subject == "any":
        return any(TRIG_ANY_RE.search(ln) for ln in lines)
    raise ValueError(f"Unknown trigger_subject: {subject!r}")


def _resolve_tag_or_raise(tag_idx: OracleTagIndex, raw_tag: str) -> str:
    slug = tag_idx.resolve_slug(raw_tag)
    if slug:
        return slug
    close = difflib.get_close_matches(raw_tag.lower(), list(tag_idx.by_slug.keys()), n=5, cutoff=0.55)
    hint = f" Closest tags: {', '.join(close)}" if close else ""
    raise ValueError(f"Unknown Scryfall oracle tag: {raw_tag!r}.{hint}")


def query_cards(
    cards: list[dict[str, Any]],
    tag_idx: OracleTagIndex,
    *,
    tags_all: list[str] | None = None,
    any_tag_groups: list[list[str]] | None = None,
    tags_not: list[str] | None = None,
    expand_children: bool = True,
    oracle_regexes: list[str] | None = None,
    oracle_any_groups: list[list[str]] | None = None,
    not_oracle_regexes: list[str] | None = None,
    trigger_subject: str | None = None,
    mv_min: float | None = None,
    mv_max: float | None = None,
    power_min: float | None = None,
    power_max: float | None = None,
    toughness_min: float | None = None,
    card_types: list[str] | None = None,
    not_types: list[str] | None = None,
    keywords: list[str] | None = None,
    released_after: str | None = None,
    new_only: bool = False,
    ci: str | None = None,
    no_gc: bool = False,
    exclude_lands: bool = False,
    exclude_names: set[str] | None = None,
    concept: str | None = None,
    sort_by: str | None = None,
    cache_dir: Path | str | None = None,
    sidx: Any | None = None,
) -> list[dict[str, Any]]:
    """Run deterministic structured filtering over Commander-legal paper cards."""
    req_oid_sets: list[set[str]] = []
    for t in tags_all or []:
        slug = _resolve_tag_or_raise(tag_idx, t)
        req_oid_sets.append(tag_idx.oids_for_tag(slug, include_children=expand_children))

    or_oid_sets: list[set[str]] = []
    for grp in any_tag_groups or []:
        union_oids: set[str] = set()
        for t in grp:
            slug = _resolve_tag_or_raise(tag_idx, t)
            union_oids.update(tag_idx.oids_for_tag(slug, include_children=expand_children))
        or_oid_sets.append(union_oids)

    excl_oids: set[str] = set()
    for t in tags_not or []:
        slug = _resolve_tag_or_raise(tag_idx, t)
        excl_oids.update(tag_idx.oids_for_tag(slug, include_children=expand_children))

    pos_res = [re.compile(pat, re.IGNORECASE) for pat in (oracle_regexes or [])]
    any_res_groups = [[re.compile(pat, re.IGNORECASE) for pat in grp] for grp in (oracle_any_groups or []) if grp]
    neg_res = [re.compile(pat, re.IGNORECASE) for pat in (not_oracle_regexes or [])]
    req_kws = {k.strip().lower() for k in (keywords or []) if k.strip()}
    allowed_ci = parse_color_identity(ci) if ci is not None else None
    rel_floor = validate_iso_date(released_after) if released_after else None
    excl_low = {n.lower() for n in (exclude_names or set())}
    excl_low |= {base_name(n).lower() for n in (exclude_names or set())}

    hits: list[dict[str, Any]] = []
    for c in cards:
        if c.get("legalities", {}).get("commander") != "legal":
            continue
        cname = c["name"]
        bn = base_name(cname)
        if excl_low and (cname.lower() in excl_low or bn.lower() in excl_low):
            continue
        card_ci = set(c.get("color_identity") or [])
        if allowed_ci is not None and not card_ci.issubset(allowed_ci):
            continue
        is_gc = bool(c.get("game_changer", False))
        if no_gc and is_gc:
            continue
        tl = _front_type_line(c)
        if exclude_lands and "Land" in tl:
            continue
        if card_types and not matches_type_filter(c, card_types):
            continue
        if not_types and matches_type_filter(c, not_types):
            continue
        mv = card_cmc(c)
        if mv_min is not None and mv < mv_min:
            continue
        if mv_max is not None and mv > mv_max:
            continue
        if power_min is not None or power_max is not None:
            pw = front_stat(c, "power")
            if pw is None:
                continue
            if power_min is not None and pw < power_min:
                continue
            if power_max is not None and pw > power_max:
                continue
        if toughness_min is not None:
            tg = front_stat(c, "toughness")
            if tg is None or tg < toughness_min:
                continue
        card_kws = {str(k).lower() for k in (c.get("keywords") or [])}
        if req_kws and not req_kws.issubset(card_kws):
            continue
        rel = str(c.get("released_at") or "")
        if rel_floor and rel < rel_floor:
            continue
        if new_only and bool(c.get("reprint", False)):
            continue

        oid = c.get("oracle_id") or ""
        if excl_oids and oid in excl_oids:
            continue
        if any(oid not in s for s in req_oid_sets):
            continue
        if any(oid not in s for s in or_oid_sets):
            continue

        ot = card_oracle_text(c)
        if trigger_subject and not matches_trigger_subject(ot, trigger_subject):
            continue
        if any(not rx.search(ot) for rx in pos_res):
            continue
        if any(not any(rx.search(ot) for rx in grp) for grp in any_res_groups):
            continue
        if any(rx.search(ot) for rx in neg_res):
            continue

        faces = c.get("card_faces") or [{}]
        img_front, img_back = card_image_urls(c)
        hits.append({
            "id": c.get("id") or "",
            "name": cname,
            "oracle_id": oid,
            "mana_cost": card_mana_cost(c),
            "cmc": mv,
            "color_identity": "".join(x for x in "WUBRG" if x in card_ci) or "C",
            "type_line": c.get("type_line") or "",
            "layout": c.get("layout") or "normal",
            "layout_label": card_layout_label(c),
            "stats": card_pt_loyalty(c),
            "power": c.get("power") if c.get("power") is not None else faces[0].get("power"),
            "toughness": c.get("toughness") if c.get("toughness") is not None else faces[0].get("toughness"),
            "loyalty": c.get("loyalty") if c.get("loyalty") is not None else faces[0].get("loyalty"),
            "set": c.get("set") or "",
            "released_at": rel,
            "reprint": bool(c.get("reprint", False)),
            "is_new_release": card_is_new_release(c),
            "is_sleeper": card_is_sleeper(c),
            "edhrec_rank": c.get("edhrec_rank"),
            "game_changer": is_gc,
            "keywords": list(c.get("keywords") or []),
            "image_url": img_front,
            "back_image_url": img_back,
            "scryfall_url": scryfall_card_url(c),
            "tags": sorted(tag_idx.tags_for_oid(oid)),
            "functional_tags": sorted(tag_idx.functional_tags_for_oid(oid)),
            "oracle": ot,
        })

    eff_sort = sort_by or ("relevance" if concept else "edhrec")
    if concept and hits:
        if sidx is None:
            from .index import CardSearchIndex

            sidx = CardSearchIndex(cache_dir=cache_dir, load_dense=False, quiet=True)
        s_bm25 = sidx.score_bm25(concept)
        s_tf = sidx.score_tfidf_text(concept)
        max_b = float(s_bm25.max()) if len(s_bm25) else 1.0
        max_t = float(s_tf.max()) if len(s_tf) else 1.0
        for row in hits:
            ci_i = sidx.name_to_idx.get(row["name"])
            if ci_i is not None:
                b_norm = float(s_bm25[ci_i]) / max(1e-6, max_b)
                t_norm = float(s_tf[ci_i]) / max(1e-6, max_t)
                row["relevance"] = round(0.65 * b_norm + 0.35 * t_norm, 4)
            else:
                row["relevance"] = 0.0

    if eff_sort == "relevance" and concept:
        hits.sort(
            key=lambda r: (
                -r.get("relevance", 0.0),
                r["edhrec_rank"] if r["edhrec_rank"] is not None else 10**9,
                r["name"],
            )
        )
    elif eff_sort == "sleeper":
        hits.sort(
            key=lambda r: (
                0 if r["is_sleeper"] else 1,
                -r.get("relevance", 0.0),
                r["edhrec_rank"] if r["edhrec_rank"] is not None else 10**9,
                r["name"],
            )
        )
    elif eff_sort == "newest":
        hits.sort(
            key=lambda r: (
                0 if r["is_new_release"] else 1,
                -int(re.sub(r"\D", "", r.get("released_at") or "") or 0),
                r["edhrec_rank"] if r["edhrec_rank"] is not None else 10**9,
                r["name"],
            )
        )
    elif eff_sort == "mv":
        hits.sort(
            key=lambda r: (
                r["cmc"],
                r["edhrec_rank"] if r["edhrec_rank"] is not None else 10**9,
                r["name"],
            )
        )
    elif eff_sort == "name":
        hits.sort(key=lambda r: r["name"])
    else:
        hits.sort(
            key=lambda r: (
                r["edhrec_rank"] if r["edhrec_rank"] is not None else 10**9,
                r["cmc"],
                r["name"],
            )
        )
    return hits
