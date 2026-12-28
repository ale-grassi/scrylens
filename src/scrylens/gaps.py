"""Deck role, curve, legality, and gap analyzer for any Commander decklist."""
from __future__ import annotations

import re
import shlex
from collections import Counter
from pathlib import Path
from typing import Any

from .cards import (
    base_name,
    card_cmc,
    card_colors,
    card_oracle_text,
    load_oracle,
)
from .deck_sources import Deck, resolve_deck
from .decklist import validate_commander_pairing
from .find import matches_trigger_subject
from .tags import OracleTagIndex, load_oracle_tags

OWN_DRAW_TRIGGER_RE = re.compile(r"\bwhenever\s+you\s+draw\b", re.IGNORECASE)
OPP_DRAW_TRIGGER_RE = re.compile(
    r"\bwhenever\s+(?:an?\s+opponent|each\s+opponent|a\s+player)\s+"
    r"(?:draws?\b|(?:[^,\n]{0,80},\s*){1,2}draws\s+(?:a|an|their|one\s+or\s+more)\b)"
    r"|\bat\s+the\s+beginning\s+of\b[^.\n]{0,120}\bfor\s+each\s+opponent\s+who\s+drew\b",
    re.IGNORECASE,
)
DAMAGE_OR_DRAIN_RE = re.compile(r"\b(?:loses?\s+(?:\d+|x)\s+life|deals?\s+(?:\d+|x)\s+damage)\b", re.IGNORECASE)
SELF_LIFE_LOSS_RE = re.compile(r"\byou\s+lose\s+(?:\d+|x)\s+life\b|\bpay\s+(?:\d+|x)\s+life\b", re.IGNORECASE)
BOARD_OR_TOKEN_RE = re.compile(
    r"\b(?:create\s+(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|that\s+many|\d+|x)\s+.*?\bcreature\s+tokens?"
    r"|create\s+a\s+token\s+that's\s+a\s+copy"
    r"|put\s+(?:a|an|one|two|three|four|five|six|seven|eight|nine|ten|that\s+many|\d+|x)\s+(?:\+1/\+1|\+\d+/\+\d+)\s+counters?)\b",
    re.IGNORECASE,
)
CREATURE_TOKEN_ANYWHERE_RE = re.compile(r"\bcreate\b[^.\n]*\bcreature\s+tokens?\b", re.IGNORECASE)
COUNTER_ON_DRAW_RE = re.compile(r"\bput\s+(?:a|an|one|two|three|\d+|x)\s+[a-z0-9+/\-]+\s+counters?\b", re.IGNORECASE)
PHASING_RE = re.compile(r"\b(?:phase\s+out|phases?\s+out)\b", re.IGNORECASE)
COUNTER_RE = re.compile(r"\bcounter\s+target\b", re.IGNORECASE)
COST_REDUCER_OR_ALT_RE = re.compile(
    r"\b(?:convoke|delve|affinity|improvise|without\s+paying\s+(?:this\s+spell's|its)\s+mana\s+cost|costs?\s+\{\d+\}\s+less\s+to\s+cast)\b",
    re.IGNORECASE,
)
ANY_NUMBER_RE = re.compile(r"\ba\s+deck\s+can\s+have\s+any\s+number\s+of\s+cards\s+named\b", re.IGNORECASE)


def _has_tag(tag_idx: OracleTagIndex, oid: str, slug: str) -> bool:
    return oid in tag_idx.oids_for_tag(slug, include_children=True)


def _is_basic_or_relentless(card: dict[str, Any]) -> bool:
    tl = (card.get("type_line") or "").split(" // ")[0]
    if "Basic" in tl:
        return True
    ot = card_oracle_text(card)
    if ANY_NUMBER_RE.search(ot):
        return True
    return "up to seven cards named" in ot.lower() or "up to nine cards named" in ot.lower()


def _is_effective_sorcery_four_drop(card: dict[str, Any]) -> bool:
    """True for a 4-MV mainboard card that actually competes for your sorcery-speed Turn-4 mana."""
    if card_cmc(card) != 4.0:
        return False
    tl_full = card.get("type_line") or ""
    tl_front = tl_full.split(" // ")[0]
    if "Instant" in tl_front:
        return False
    if card.get("layout") == "modal_dfc" and " // " in tl_full and "Land" in tl_full.split(" // ", 1)[1]:
        return False
    kws = {str(k).lower() for k in (card.get("keywords") or [])}
    if "flash" in kws or "convoke" in kws or "delve" in kws or "evoke" in kws:
        return False
    return not COST_REDUCER_OR_ALT_RE.search(card_oracle_text(card))


# Bitmask constants shared with `web/pack_builder.py` and the Rust WASM engine
ROLE_BIT_OWN_DRAW_DAMAGE = 1 << 0
ROLE_BIT_OWN_DRAW_BOARD = 1 << 1
ROLE_BIT_OPP_DRAW_TRIGGER = 1 << 2
ROLE_BIT_PHASING = 1 << 3
ROLE_BIT_STACK_COUNTER = 1 << 4
ROLE_BIT_SELF_LIFE_LOSS = 1 << 5
ROLE_BIT_EFF_FOUR_DROP = 1 << 6
ROLE_BIT_RELENTLESS = 1 << 7

TRIG_BIT_YOU = 1 << 0
TRIG_BIT_OPPONENT = 1 << 1
TRIG_BIT_ANY = 1 << 2


def card_role_bitmask(card: dict[str, Any]) -> int:
    """Precompute regex-based role & legality flags for a card (shared with WASM pack builder)."""
    ot = card_oracle_text(card)
    lines = [ln.strip() for ln in ot.splitlines() if ln.strip()]
    bits = 0
    if any(OWN_DRAW_TRIGGER_RE.search(ln) and DAMAGE_OR_DRAIN_RE.search(ln) for ln in lines):
        bits |= ROLE_BIT_OWN_DRAW_DAMAGE
    if any(OWN_DRAW_TRIGGER_RE.search(ln) and BOARD_OR_TOKEN_RE.search(ln) for ln in lines) or (
        any(OWN_DRAW_TRIGGER_RE.search(ln) and COUNTER_ON_DRAW_RE.search(ln) for ln in lines)
        and CREATURE_TOKEN_ANYWHERE_RE.search(ot)
    ):
        bits |= ROLE_BIT_OWN_DRAW_BOARD
    if any(OPP_DRAW_TRIGGER_RE.search(ln) for ln in lines):
        bits |= ROLE_BIT_OPP_DRAW_TRIGGER
    if PHASING_RE.search(ot):
        bits |= ROLE_BIT_PHASING
    if COUNTER_RE.search(ot):
        bits |= ROLE_BIT_STACK_COUNTER
    if SELF_LIFE_LOSS_RE.search(ot):
        bits |= ROLE_BIT_SELF_LIFE_LOSS
    if _is_effective_sorcery_four_drop(card):
        bits |= ROLE_BIT_EFF_FOUR_DROP
    if _is_basic_or_relentless(card):
        bits |= ROLE_BIT_RELENTLESS
    return bits


def card_trigger_bitmask(card: dict[str, Any]) -> int:
    """Precompute trigger-subject flags (`you` / `opponent` / `any`) for a card."""
    ot = card_oracle_text(card)
    bits = 0
    if matches_trigger_subject(ot, "you"):
        bits |= TRIG_BIT_YOU
    if matches_trigger_subject(ot, "opponent"):
        bits |= TRIG_BIT_OPPONENT
    if matches_trigger_subject(ot, "any"):
        bits |= TRIG_BIT_ANY
    return bits


def analyze_deck_gaps(
    deck_path: Deck | Path | str,
    *,
    cache_dir: Path | str | None = None,
    by_name: dict[str, dict[str, Any]] | None = None,
    tag_idx: OracleTagIndex | None = None,
    refresh_deck: bool = False,
) -> dict[str, Any]:
    """Analyze composition, legality, roles, functional tags, and upgrade gaps for any Commander decklist."""
    if by_name is None:
        _, by_name = load_oracle(cache_dir=cache_dir)
    if tag_idx is None:
        tag_idx = load_oracle_tags(cache_dir=cache_dir)

    by_name_lower = {k.lower(): v for k, v in by_name.items()}
    deck = resolve_deck(deck_path, cache_dir=cache_dir, refresh=refresh_deck)
    cmdrs, main_pairs = deck.commanders, deck.mainboard
    missing: list[str] = []

    def _resolve_card(name: str) -> dict[str, Any] | None:
        return by_name.get(name) or by_name.get(base_name(name)) or by_name_lower.get(name.lower())

    cmdr_cards: list[dict[str, Any]] = []
    for c_nm in cmdrs:
        c = _resolve_card(c_nm)
        if not c:
            missing.append(c_nm)
        else:
            cmdr_cards.append(c)

    ci_set: set[str] = set()
    for cc in cmdr_cards:
        ci_set.update(cc.get("color_identity") or [])
    ci_str = "".join(x for x in "WUBRG" if x in ci_set) or "C"

    main_cards: list[tuple[str, dict[str, Any]]] = []
    for nm, _cat in main_pairs:
        c = _resolve_card(nm)
        if not c:
            missing.append(nm)
        else:
            main_cards.append((c["name"], c))

    all_cards = [(c["name"], c) for c in cmdr_cards] + main_cards

    # Commander legality & construction checks (deduplicated while preserving order)
    legality_issues: list[str] = []

    def _add_issue(msg: str) -> None:
        if msg not in legality_issues:
            legality_issues.append(msg)

    for msg in validate_commander_pairing(cmdrs, by_name):
        _add_issue(msg)
    total_submitted = len(cmdrs) + len(main_pairs)
    if total_submitted != 100:
        _add_issue(f"deck has {total_submitted} cards (Commander requires 100)")

    seen_counts: Counter[str] = Counter()
    for nm, c in all_cards:
        seen_counts[nm] += 1
        if c.get("legalities", {}).get("commander") != "legal":
            _add_issue(f"not Commander-legal: {nm}")
        if cmdr_cards:
            card_ci = set(c.get("color_identity") or [])
            if not card_ci.issubset(ci_set):
                _add_issue(f"outside commander color identity ({ci_str}): {nm}")

    for nm, cnt in sorted(seen_counts.items()):
        if cnt > 1:
            card_obj = _resolve_card(nm)
            if card_obj and not _is_basic_or_relentless(card_obj):
                _add_issue(f"duplicate non-basic card ({cnt}x): {nm}")

    # Composition & curve (main deck excluding front-face lands)
    mv_buckets: Counter[str] = Counter()
    nonland_mvs: list[float] = []
    creatures = 0
    noncreatures = 0
    lands = 0
    mdfc_lands = 0
    effective_four_drops = 0
    color_counts: Counter[str] = Counter()
    gcs: list[str] = []

    for nm, c in all_cards:
        if c.get("game_changer"):
            gcs.append(nm)

    for _nm, c in main_cards:
        tl_full = c.get("type_line") or ""
        tl = tl_full.split(" // ")[0]
        if "Land" in tl:
            lands += 1
            continue
        if c.get("layout") == "modal_dfc" and " // " in tl_full and "Land" in tl_full.split(" // ", 1)[1]:
            mdfc_lands += 1
        mv = card_cmc(c)
        nonland_mvs.append(mv)
        if mv <= 1:
            mv_buckets["0-1"] += 1
        elif mv >= 6:
            mv_buckets["6+"] += 1
        else:
            mv_buckets[str(int(mv))] += 1
        if _is_effective_sorcery_four_drop(c):
            effective_four_drops += 1
        if "Creature" in tl:
            creatures += 1
        else:
            noncreatures += 1
        for col in card_colors(c):
            color_counts[col] += 1

    roles: dict[str, list[str]] = {
        "draw_engine": [],
        "draw_matters": [],
        "second_draw_matters": [],
        "own_draw_damage": [],
        "own_draw_board": [],
        "opponent_draw_trigger": [],
        "token_producer": [],
        "token_payoff": [],
        "board_wipe": [],
        "spot_removal": [],
        "phasing_protection": [],
        "stack_counters": [],
        "graveyard_hate": [],
        "ramp": [],
        "lifegain": [],
        "self_life_loss": [],
    }
    func_tag_counts: Counter[str] = Counter()

    for nm, c in all_cards:
        oid = c.get("oracle_id") or ""
        ot = card_oracle_text(c)
        for ft in tag_idx.functional_tags_for_oid(oid):
            func_tag_counts[ft] += 1
        if _has_tag(tag_idx, oid, "draw-engine") or _has_tag(tag_idx, oid, "repeatable-draw"):
            roles["draw_engine"].append(nm)
        if _has_tag(tag_idx, oid, "draw-matters"):
            roles["draw_matters"].append(nm)
        if _has_tag(tag_idx, oid, "second-draw-matters"):
            roles["second_draw_matters"].append(nm)
        lines = [ln.strip() for ln in ot.splitlines() if ln.strip()]
        if any(OWN_DRAW_TRIGGER_RE.search(ln) and DAMAGE_OR_DRAIN_RE.search(ln) for ln in lines):
            roles["own_draw_damage"].append(nm)
        if any(OWN_DRAW_TRIGGER_RE.search(ln) and BOARD_OR_TOKEN_RE.search(ln) for ln in lines) or (
            any(OWN_DRAW_TRIGGER_RE.search(ln) and COUNTER_ON_DRAW_RE.search(ln) for ln in lines)
            and CREATURE_TOKEN_ANYWHERE_RE.search(ot)
        ):
            roles["own_draw_board"].append(nm)
        if any(OPP_DRAW_TRIGGER_RE.search(ln) for ln in lines) or _has_tag(tag_idx, oid, "draw-hate"):
            roles["opponent_draw_trigger"].append(nm)
        if _has_tag(tag_idx, oid, "repeatable-creature-tokens") or _has_tag(tag_idx, oid, "repeatable-token-generator"):
            roles["token_producer"].append(nm)
        if _has_tag(tag_idx, oid, "tokenfall") or _has_tag(tag_idx, oid, "synergy-token"):
            roles["token_payoff"].append(nm)
        is_sweeper = _has_tag(tag_idx, oid, "sweeper")
        if is_sweeper:
            roles["board_wipe"].append(nm)
        if (_has_tag(tag_idx, oid, "spot-removal") or _has_tag(tag_idx, oid, "removal-creature")) and not is_sweeper:
            roles["spot_removal"].append(nm)
        if _has_tag(tag_idx, oid, "phasing") or PHASING_RE.search(ot):
            roles["phasing_protection"].append(nm)
        if _has_tag(tag_idx, oid, "counterspell") or COUNTER_RE.search(ot):
            roles["stack_counters"].append(nm)
        if _has_tag(tag_idx, oid, "hate-graveyard") or _has_tag(tag_idx, oid, "sweeper-graveyard"):
            roles["graveyard_hate"].append(nm)
        if _has_tag(tag_idx, oid, "ramp"):
            roles["ramp"].append(nm)
        if _has_tag(tag_idx, oid, "lifegain") or _has_tag(tag_idx, oid, "drain-life"):
            roles["lifegain"].append(nm)
        if _has_tag(tag_idx, oid, "life-payment") or SELF_LIFE_LOSS_RE.search(ot):
            roles["self_life_loss"].append(nm)

    is_virtual_deck = deck.source in ("<stdin>", "<text>")
    deck_arg = "" if is_virtual_deck else shlex.quote(deck.source)
    excl_suffix = "" if is_virtual_deck else f" --exclude-deck {deck_arg}"
    gaps: list[dict[str, Any]] = []

    is_draw_theme = (
        len(roles["draw_matters"]) >= 2
        or len(roles["opponent_draw_trigger"]) >= 3
        or len(roles["second_draw_matters"]) >= 1
    )

    if is_draw_theme and len(roles["draw_engine"]) >= 10 and (
        len(roles["own_draw_damage"]) <= 3 or len(roles["own_draw_board"]) == 0 or len(roles["second_draw_matters"]) <= 1
    ):
        gaps.append({
            "id": "own_draw_payoffs",
            "severity": "high",
            "summary": (
                f"High card-draw density ({len(roles['draw_engine'])} draw engines, {len(roles['opponent_draw_trigger'])} opponent-draw triggers) "
                f"but thin own-draw payoffs ({len(roles['draw_matters'])} draw-matters, {len(roles['second_draw_matters'])} second-draw-matters, "
                f"{len(roles['own_draw_damage'])} own-draw damage, {len(roles['own_draw_board'])} own-draw board makers)."
            ),
            "query": {
                "mode": "discover",
                "tags_all": ["draw-matters"],
                "any_tag_groups": [["opponent-loses-life", "repeatable-creature-tokens"]],
                "card_types": ["permanent"],
                "mv_max": 4,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens discover --tag draw-matters --any-tag opponent-loses-life repeatable-creature-tokens "
                f"--type permanent --mv-max 4 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if is_draw_theme and len(roles["draw_engine"]) >= 10 and len(roles["own_draw_damage"]) <= 4:
        gaps.append({
            "id": "draw_engine_with_damage",
            "severity": "medium",
            "summary": "Consider dual-purpose draw engines that also deal damage/drain or build board presence standalone.",
            "query": {
                "mode": "find",
                "tags_all": ["draw-engine"],
                "any_tag_groups": [["opponent-loses-life", "repeatable-creature-tokens"]],
                "card_types": ["permanent"],
                "mv_max": 4,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --tag draw-engine --any-tag opponent-loses-life repeatable-creature-tokens "
                f"--type permanent --mv-max 4 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if len(roles["token_producer"]) >= 8 and len(roles["token_payoff"]) <= 5:
        gaps.append({
            "id": "token_payoffs",
            "severity": "medium",
            "summary": f"High token generation ({len(roles['token_producer'])}) with relatively few token payoffs ({len(roles['token_payoff'])}).",
            "query": {
                "mode": "find",
                "any_tag_groups": [["tokenfall", "synergy-token"], ["opponent-loses-life", "draw-engine"]],
                "card_types": ["permanent"],
                "mv_max": 4,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --any-tag tokenfall synergy-token --any-tag opponent-loses-life draw-engine "
                f"--type permanent --mv-max 4 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if len(roles["board_wipe"]) < 3:
        gaps.append({
            "id": "board_wipes",
            "severity": "medium",
            "summary": f"Only {len(roles['board_wipe'])} board wipes; consider asymmetric or modal wipes.",
            "query": {
                "mode": "find",
                "tags_all": ["sweeper"],
                "mv_max": 5,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --tag sweeper --mv-max 5 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if len(roles["graveyard_hate"]) < 2:
        gaps.append({
            "id": "graveyard_hate",
            "severity": "low",
            "summary": f"Only {len(roles['graveyard_hate'])} graveyard-hate pieces.",
            "query": {
                "mode": "find",
                "any_tag_groups": [["hate-graveyard", "sweeper-graveyard"]],
                "mv_max": 3,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --any-tag hate-graveyard sweeper-graveyard --mv-max 3 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if mv_buckets.get("4", 0) >= 16 and effective_four_drops >= 12:
        gaps.append({
            "id": "four_drop_crowding",
            "severity": "medium",
            "summary": (
                f"Heavy 4-MV cluster ({mv_buckets['4']} mainboard 4-drops; {effective_four_drops} effective sorcery-speed 4-drops, "
                f"plus {sum(1 for c in cmdr_cards if card_cmc(c) == 4)} 4-MV commander(s)). Prefer MV <= 3 upgrades."
            ),
            "query": {
                "mode": "discover",
                "for_deck": True,
                "mv_max": 3,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens discover --mv-max 3 --ci {ci_str} --no-gc"
                + ("" if is_virtual_deck else f" --for-deck {deck_arg}")
            ),
        })

    if len(roles["ramp"]) < 8:
        gaps.append({
            "id": "ramp",
            "severity": "medium",
            "summary": f"Only {len(roles['ramp'])} ramp pieces detected (typical Commander baseline is 8-12).",
            "query": {
                "mode": "find",
                "tags_all": ["ramp"],
                "mv_max": 3,
                "ci": ci_str,
                "no_gc": True,
                "exclude_lands": True,
            },
            "suggested_command": (
                f"scrylens find --tag ramp --mv-max 3 --ci {ci_str} --no-gc --exclude-lands{excl_suffix}"
            ),
        })

    if len(roles["spot_removal"]) < 6:
        gaps.append({
            "id": "spot_removal",
            "severity": "medium",
            "summary": f"Only {len(roles['spot_removal'])} spot-removal spells detected (typical Commander baseline is 6-10).",
            "query": {
                "mode": "find",
                "tags_all": ["spot-removal"],
                "mv_max": 3,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --tag spot-removal --mv-max 3 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if "U" in ci_set and len(roles["stack_counters"]) < 3:
        gaps.append({
            "id": "stack_counters",
            "severity": "low",
            "summary": f"Blue deck with only {len(roles['stack_counters'])} stack counterspell(s).",
            "query": {
                "mode": "find",
                "tags_all": ["counterspell"],
                "mv_max": 3,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --tag counterspell --mv-max 3 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if len(roles["self_life_loss"]) >= 15 and len(roles["lifegain"]) < 3:
        gaps.append({
            "id": "lifegain_offset",
            "severity": "low",
            "summary": f"High self-life-loss density ({len(roles['self_life_loss'])}) with only {len(roles['lifegain'])} lifegain/drain offset(s).",
            "query": {
                "mode": "find",
                "any_tag_groups": [["repeatable-lifegain", "drain-life"]],
                "card_types": ["permanent"],
                "mv_max": 4,
                "ci": ci_str,
                "no_gc": True,
            },
            "suggested_command": (
                f"scrylens find --any-tag repeatable-lifegain drain-life --type permanent --mv-max 4 --ci {ci_str} --no-gc{excl_suffix}"
            ),
        })

    if len(gcs) > 3:
        gaps.append({
            "id": "game_changers_over_cap",
            "severity": "high",
            "summary": f"Deck has {len(gcs)} Game Changers ({', '.join(gcs)}), exceeding Bracket 3's max of 3.",
            "query": None,
            "suggested_command": None,
        })

    return {
        "deck": deck.source,
        "title": deck.title,
        "commanders": cmdrs,
        "color_identity": ci_str,
        "missing_from_oracle": missing,
        "legality_issues": legality_issues,
        "composition": {
            "total": total_submitted,
            "resolved": len(all_cards),
            "lands": lands,
            "mdfc_lands": mdfc_lands,
            "creatures": creatures,
            "noncreatures": noncreatures,
            "effective_four_drops": effective_four_drops,
            "color_counts": {k: color_counts.get(k, 0) for k in ("W", "U", "B", "R", "G")},
            "avg_mv_nonland": round(sum(nonland_mvs) / len(nonland_mvs), 2) if nonland_mvs else 0.0,
            "curve": {k: mv_buckets.get(k, 0) for k in ("0-1", "2", "3", "4", "5", "6+")},
            "game_changers_count": len(gcs),
            "game_changers": gcs,
        },
        "role_counts": {k: len(v) for k, v in roles.items()},
        "roles": roles,
        "top_functional_tags": [{"tag": slug, "count": cnt} for slug, cnt in func_tag_counts.most_common(15)],
        "gaps": gaps,
    }
