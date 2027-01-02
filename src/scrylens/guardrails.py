"""Deterministic MTG mechanical guardrails, trigger semantics, and typicality audit.

Addresses real-deck recommender blind spots identified during adversarial audits:
  1. Off-color mechanical prerequisites (e.g. Kederekt Parasite needing a red permanent in WUB) —
     heavy soft penalty + explicit warning, NEVER falsely marked Commander-illegal.
  2. Commander cheat-into-play compatibility & attack-declaration semantics (e.g. Archon of Cruelty
     non-A/D/D bleed in Kaalia; Aurelia/Goldspan 'enters attacking != attacks'; Hellkite Courser).
  3. Commander static-ability redundancy (e.g. Thought Vessel / Price of Knowledge with The Second Doctor).
  4. Trigger-window & strategy nonbos (e.g. Notion Thief in draw-punisher decks; Psychic Possession
     skipping draw step in second-draw decks; The Council of Four own-turn restriction; Starscream monarch).
  5. Curve-compression taper so compressed high-power decks aren't flooded with 7+ MV bricks.
  6. True zone-color pitch counts (distinguishing Devoid & DFC front-face colors from color identity).
  7. Typicality ('Least Typical / Spice') audit that separates statistical rarity from 'weakest cut'.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from .cards import card_cmc, card_colors, card_oracle_text

_REMINDER_RE = re.compile(r"\([^)]*\)")

_COLOR_WORD_TO_BIT: tuple[tuple[str, str], ...] = (
    ("white", "W"),
    ("blue", "U"),
    ("black", "B"),
    ("red", "R"),
    ("green", "G"),
)

_BASIC_LAND_TO_COLOR: tuple[tuple[str, str], ...] = (
    ("plains", "W"),
    ("island", "U"),
    ("swamp", "B"),
    ("mountain", "R"),
    ("forest", "G"),
)

_COLOR_REQ_PATTERNS: dict[str, tuple[re.Pattern[str], ...]] = {
    col: (
        re.compile(rf"\bif\s+you\s+control\s+(?:a|another)\s+{word}\b", re.IGNORECASE),
        re.compile(rf"\bas\s+long\s+as\s+you\s+control\s+(?:a|another)\s+{word}\b", re.IGNORECASE),
        re.compile(rf"\bwhenever\s+you\s+cast\s+(?:a|another)\s+{word}\b", re.IGNORECASE),
        re.compile(rf"\b{word}\s+(?:creatures?|permanents?|spells?)\s+you\s+control\b", re.IGNORECASE),
    )
    for word, col in _COLOR_WORD_TO_BIT
}

_LAND_REQ_PATTERNS: dict[str, tuple[re.Pattern[str], ...]] = {
    col: (
        re.compile(rf"\bif\s+you\s+control\s+(?:a|two\s+or\s+more)\s+{land}\b", re.IGNORECASE),
        re.compile(rf"\bas\s+long\s+as\s+you\s+control\s+(?:a|two\s+or\s+more)\s+{land}\b", re.IGNORECASE),
        re.compile(rf"\bfor\s+each\s+{land}\s+you\s+control\b", re.IGNORECASE),
        re.compile(rf"\baffinity\s+for\s+{land}s?\b", re.IGNORECASE),
    )
    for land, col in _BASIC_LAND_TO_COLOR
}

_COL_LABELS = {"W": "white", "U": "blue", "B": "black", "R": "red", "G": "green"}

_NO_MAX_HAND_RE = re.compile(r"\bno\s+maximum\s+hand\s+size\b", re.IGNORECASE)
_CMDR_CHEAT_ATTACK_RE = re.compile(
    r"put\s+an?\s+([a-z,\s]+?)\s+(?:creature\s+)?card\s+from\s+your\s+(?:hand|library)\s+onto\s+the\s+battlefield\s+tapped\s+and\s+attacking",
    re.IGNORECASE,
)
_CMDR_OFF_TURN_OPP_DRAW_RE = re.compile(
    r"(?:at\s+the\s+beginning\s+of\s+your\s+(?:end\s+step|upkeep|combat)[^.\n]*opponent[^.\n]*draws?\s+a\s+card"
    r"|each\s+player\s+may\s+draw\s+a\s+card"
    r"|you\s+and\s+target\s+opponent\s+each\s+draw)",
    re.IGNORECASE,
)
_OPP_DRAW_PUNISHER_RE = re.compile(
    r"\bwhenever\s+(?:an?\s+opponent|each\s+opponent|a\s+player)\s+draws?\b",
    re.IGNORECASE,
)
_SECOND_DRAW_SELF_RE = re.compile(r"\bwhenever\s+you\s+draw\s+your\s+second\s+card\b", re.IGNORECASE)
_MONARCH_GRANT_RE = re.compile(r"\byou\s+become\s+the\s+monarch\b", re.IGNORECASE)
_NEEDS_MONARCH_RE = re.compile(r"\bif\s+you(?:'re|\s+are)\s+the\s+monarch\b", re.IGNORECASE)
_REPLACE_OPP_DRAW_RE = re.compile(
    r"\bif\s+an\s+opponent\s+would\s+draw\s+a\s+card[^.\n]*instead\b",
    re.IGNORECASE,
)
_SKIP_DRAW_STEP_RE = re.compile(r"\bskip\s+your\s+draw\s+step\b", re.IGNORECASE)
_OWN_TURN_SECOND_DRAW_RE = re.compile(
    r"\bwhenever\s+a\s+player\s+draws\s+their\s+second\s+card\s+during\s+their\s+turn\b",
    re.IGNORECASE,
)
_CMDR_FROM_ZONE_RE = re.compile(
    r"\bput\s+a\s+commander\s+you\s+own\s+from\s+the\s+command\s+zone\s+onto\s+the\s+battlefield\b",
    re.IGNORECASE,
)
def _has_self_only_attack_trigger(ot: str) -> bool:
    """True when `ot` has a self-attack trigger ("Whenever ~ attacks") that misses when cheated in attacking,
    excluding global/defensive triggers ("Whenever a creature attacks you", "Whenever a player attacks", etc.)."""
    for raw in ot.splitlines():
        s = raw.strip().lower()
        wpos = s.find("whenever ")
        if wpos < 0 or "enters" in s:
            continue
        rest = s[wpos + len("whenever ") :]
        apos = rest.find(" attacks")
        if apos < 0:
            continue
        subj = rest[:apos].strip()
        if not subj or len(subj) > 56 or subj.count(",") > 1:
            continue
        after = rest[apos + len(" attacks") :]
        if after.startswith((" you", " a player", " an opponent")):
            continue
        if (
            subj.startswith(("a ", "an ", "another ", "one or more ", "any ", "each ", "target "))
            or "player" in subj
            or "opponent" in subj
            or "creatures" in subj
        ):
            continue
        return True
    return False
_KNOWN_SUBTYPES = frozenset({
    "angel", "demon", "dragon", "human", "dinosaur", "elf", "goblin", "zombie",
    "vampire", "wizard", "warrior", "knight", "soldier", "merfolk", "sliver",
    "pirate", "cat", "dog", "bird", "faerie", "spirit", "rogue", "cleric",
    "shaman", "druid", "beast", "elemental", "giant", "hydra", "sphinx", "kraken",
    "artifact",
})


def _strip_reminder(text: str) -> str:
    return _REMINDER_RE.sub("", text or "")


def card_required_off_colors(card: dict[str, Any]) -> set[str]:
    """Return colors mechanically required by the card's own rules text outside its color identity."""
    ci = set(card.get("color_identity") or [])
    ot = _strip_reminder(card_oracle_text(card))
    if not ot:
        return set()
    needed: set[str] = set()
    for col, pats in _COLOR_REQ_PATTERNS.items():
        if col in ci:
            continue
        if any(p.search(ot) for p in pats):
            needed.add(col)
    for col, pats in _LAND_REQ_PATTERNS.items():
        if col in ci:
            continue
        if any(p.search(ot) for p in pats):
            needed.add(col)
    return needed


def card_hand_colors(card: dict[str, Any]) -> set[str]:
    """Return true card colors while in hand (for pitch spells like Force of Negation/Will).

    Distinguishes:
      - Devoid cards (e.g. Emrakul's Messenger -> colorless `{}` despite `{U}` CI)
      - Double-faced cards (e.g. Heliod, the Radiant Dawn -> `{'W'}` front face, NOT blue in hand!)
    """
    kws = {str(k).lower() for k in (card.get("keywords") or [])}
    if "devoid" in kws:
        return set()
    ot_front = _strip_reminder(card_oracle_text(card).split("\n//\n")[0])
    if re.search(r"\bdevoid\b", ot_front, re.IGNORECASE):
        return set()
    return card_colors(card)


def compute_pitch_color_counts(cards: list[dict[str, Any]], *, exclude_name: str | None = None) -> dict[str, int]:
    """Count mainboard nonland cards pitchable for each WUBRG color using true in-hand colors."""
    counts = {c: 0 for c in "WUBRG"}
    excl_l = exclude_name.strip().lower() if exclude_name else None
    for card in cards:
        if excl_l and str(card.get("name") or "").strip().lower() == excl_l:
            continue
        front_tl = str(card.get("type_line") or "").split(" // ")[0]
        if "Land" in front_tl:
            continue
        for col in card_hand_colors(card):
            if col in counts:
                counts[col] += 1
    return counts


@dataclass
class DeckGuardrailProfile:
    deck_ci: set[str] = field(default_factory=set)
    cmdr_names: list[str] = field(default_factory=list)
    cmdr_no_max_hand: bool = False
    cmdr_cheat_types: set[str] = field(default_factory=set)
    cmdr_enters_attacking: bool = False
    cmdr_off_turn_opp_draw: bool = False
    opp_draw_punisher_count: int = 0
    second_draw_count: int = 0
    monarch_count: int = 0
    deck_gc_count: int = 0
    nonland_count: int = 0
    high_mv7_count: int = 0
    avg_nonland_mv: float = 0.0
    compressed_high_curve: bool = False
    pitch_color_counts: dict[str, int] = field(default_factory=dict)


def build_deck_guardrail_profile(
    cmdr_cards: list[dict[str, Any]],
    main_cards: list[dict[str, Any]],
    *,
    deck_ci: set[str] | None = None,
) -> DeckGuardrailProfile:
    """Build deterministic mechanical profile for a Commander deck."""
    ci_set: set[str] = set(deck_ci or set())
    cmdr_names: list[str] = []
    cmdr_no_max_hand = False
    cmdr_cheat_types: set[str] = set()
    cmdr_enters_attacking = False
    cmdr_off_turn_opp_draw = False

    for c in cmdr_cards:
        ci_set.update(c.get("color_identity") or [])
        cmdr_names.append(str(c.get("name") or ""))
        ot = _strip_reminder(card_oracle_text(c))
        if _NO_MAX_HAND_RE.search(ot):
            cmdr_no_max_hand = True
        m = _CMDR_CHEAT_ATTACK_RE.search(ot)
        if m:
            cmdr_enters_attacking = True
            tokens = re.findall(r"[a-z]+", m.group(1).lower())
            for tok in tokens:
                if tok in _KNOWN_SUBTYPES:
                    cmdr_cheat_types.add(tok)
        if _CMDR_OFF_TURN_OPP_DRAW_RE.search(ot):
            cmdr_off_turn_opp_draw = True

    opp_draw_punishers = 0
    second_draw = 0
    monarch = 0
    gc_count = 0
    nonland_mvs: list[float] = []
    high_mv7 = 0

    from .gaps import is_permanent_fast_mana_gc

    for c in cmdr_cards + main_cards:
        if c.get("game_changer") or is_permanent_fast_mana_gc(c.get("name") or ""):
            gc_count += 1
        ot = _strip_reminder(card_oracle_text(c))
        if _OPP_DRAW_PUNISHER_RE.search(ot):
            opp_draw_punishers += 1
        if _SECOND_DRAW_SELF_RE.search(ot):
            second_draw += 1
        if _MONARCH_GRANT_RE.search(ot):
            monarch += 1

    for c in main_cards:
        front_tl = str(c.get("type_line") or "").split(" // ")[0]
        if "Land" in front_tl:
            continue
        mv = card_cmc(c)
        nonland_mvs.append(mv)
        if mv >= 7.0:
            high_mv7 += 1

    n_nl = len(nonland_mvs)
    avg_mv = (sum(nonland_mvs) / n_nl) if n_nl > 0 else 0.0
    compressed = n_nl >= 40 and high_mv7 <= 5 and avg_mv <= 3.40

    return DeckGuardrailProfile(
        deck_ci=ci_set,
        cmdr_names=cmdr_names,
        cmdr_no_max_hand=cmdr_no_max_hand,
        cmdr_cheat_types=cmdr_cheat_types,
        cmdr_enters_attacking=cmdr_enters_attacking,
        cmdr_off_turn_opp_draw=cmdr_off_turn_opp_draw,
        opp_draw_punisher_count=opp_draw_punishers,
        second_draw_count=second_draw,
        monarch_count=monarch,
        deck_gc_count=gc_count,
        nonland_count=n_nl,
        high_mv7_count=high_mv7,
        avg_nonland_mv=round(avg_mv, 2),
        compressed_high_curve=compressed,
        pitch_color_counts=compute_pitch_color_counts(main_cards),
    )


def evaluate_card_guardrails(
    card: dict[str, Any],
    profile: DeckGuardrailProfile,
    *,
    has_explicit_mv_filter: bool = False,
) -> tuple[float, list[str]]:
    """Return `(score_multiplier, warnings)` for a candidate card against `profile`.

    Uses heavy soft penalties rather than hard bans for mechanical prerequisites (e.g. Kederekt Parasite),
    preserving Commander legality accuracy while suppressing practically dead cards from Top-20.
    """
    mult = 1.0
    warnings: list[str] = []
    ot = _strip_reminder(card_oracle_text(card))
    tl = str(card.get("type_line") or "")
    front_tl = tl.split(" // ")[0]
    mv = card_cmc(card)

    # 1. Off-color mechanical prerequisite (e.g. Kederekt Parasite requiring red permanent in WUB)
    req_cols = card_required_off_colors(card)
    missing_cols = sorted(c for c in req_cols if c not in profile.deck_ci)
    if missing_cols:
        mult *= 0.15
        labels = "/".join(_COL_LABELS[c] for c in missing_cols)
        ci_label = "".join(c for c in "WUBRG" if c in profile.deck_ci) or "C"
        warnings.append(f"Needs a {labels} permanent/land (0 native in {ci_label} deck)")

    # 2. Cheat-into-play commander deployment & trigger semantics (e.g. Kaalia of the Vast)
    if profile.cmdr_cheat_types and "Creature" in front_tl:
        subtypes = set(re.findall(r"[a-z]+", front_tl.lower()))
        is_changeling = "changeling" in ot.lower()
        matches_tribe = is_changeling or bool(subtypes & profile.cmdr_cheat_types)
        if not matches_tribe and mv >= 5.0:
            mult *= 0.72
            want_s = "/".join(t.capitalize() for t in sorted(profile.cmdr_cheat_types))
            warnings.append(f"Not a {want_s} (cannot cheat with commander)")
        elif matches_tribe and profile.cmdr_enters_attacking:
            if _CMDR_FROM_ZONE_RE.search(ot):
                mult *= 0.70
                warnings.append("Commander is already on the battlefield when cheated")
            elif mv >= 4.0 and _has_self_only_attack_trigger(ot):
                mult *= 0.85
                warnings.append("Enters attacking ≠ attacks (attack trigger misses when cheated)")

    # 3. Commander static-ability redundancy (e.g. Thought Vessel / Price of Knowledge with Second Doctor)
    if profile.cmdr_no_max_hand and _NO_MAX_HAND_RE.search(ot):
        mult *= 0.78
        warnings.append("Redundant: commander already removes max hand size")

    # 4. Trigger-window & strategy nonbos
    if profile.cmdr_off_turn_opp_draw and _OWN_TURN_SECOND_DRAW_RE.search(ot):
        mult *= 0.90
        warnings.append("Only triggers on each player's own turn (misses off-turn draws)")

    if profile.opp_draw_punisher_count >= 4 and _REPLACE_OPP_DRAW_RE.search(ot):
        mult *= 0.55
        warnings.append("Replaces opponent draws (shuts off your draw punishers)")

    if profile.second_draw_count >= 3 and _SKIP_DRAW_STEP_RE.search(ot):
        mult *= 0.80
        warnings.append("Skips your draw step (hurts your second-draw triggers)")

    if profile.monarch_count <= 1 and _NEEDS_MONARCH_RE.search(ot) and not _MONARCH_GRANT_RE.search(ot.split("\n//\n")[0]):
        mult *= 0.92
        warnings.append("Requires holding the monarch (low monarch support in deck)")

    # 5. Curve-compression taper (e.g. Kaalia v2.1 capped at <= 4 seven-drops)
    if profile.compressed_high_curve and not has_explicit_mv_filter and "Land" not in front_tl:
        if mv >= 8.0:
            mult *= 0.82
            warnings.append("High MV (8+) in a curve-compressed deck")
        elif mv >= 7.0:
            mult *= 0.88
            warnings.append("High MV (7+) in a curve-compressed deck")

    return mult, warnings


def classify_typicality_note(card: dict[str, Any], loo_rank: int) -> str:
    """Explain why an incumbent card has a low leave-one-out typicality rank without calling it 'weak'."""
    ot = _strip_reminder(card_oracle_text(card)).lower()
    tl = str(card.get("type_line") or "").lower()
    mv = card_cmc(card)
    if loo_rank <= 50:
        return "Core archetype staple"
    if "sunburst" in ot or ("add" in ot and "any color" in ot and mv <= 2):
        return "Intentional spice / burst color fixing (low statistical frequency != weak)"
    if ("each opponent" in ot and "sacrifice" in ot) or "destroy all tapped" in ot or "destroy all untapped" in ot:
        return "Intentional asymmetric sweeper (statistically unusual, often strategically justified)"
    if "fuse" in ot or "choose one" in ot or "spree" in ot:
        return "Flexible modal answer (atypical flex slot)"
    if "graveyard" in ot and ("cast" in ot or "play" in ot or "return" in ot) and "creature" in tl:
        return "Specialized recursion engine (atypical spice)"
    if loo_rank >= 300:
        return "Unusual / custom tech choice (review only if underperforming in play)"
    return "Flex slot"


def deck_typicality_audit(
    sidx: Any,
    cmdr_idxs: list[int],
    nonland_idxs: list[int],
    valid_mask_base: Any,
) -> dict[str, Any]:
    """Compute Leave-One-Out deck typicality ('Least Typical / Spice' vs 'Core Fit').

    Explicitly separates typicality auditing from cut recommendations so unusual high-skill tech
    (like Pentad Prism or Make an Example) is never mislabeled as 'weakest'.
    """
    import numpy as np

    if getattr(sidx, "emb_synergy", None) is None:
        return {
            "mode": "typicality_audit",
            "disclaimer": "Synergy model not loaded; typicality audit unavailable.",
            "least_typical": [],
            "most_typical": [],
        }

    rows: list[dict[str, Any]] = []
    for target in nonland_idxs:
        others = [i for i in nonland_idxs if i != target]
        vm = valid_mask_base.copy()
        for idx in cmdr_idxs:
            vm[idx] = False
        for idx in others:
            vm[idx] = False
        vm[target] = True
        sc = sidx.score_deck_synergy(cmdr_idxs, others, valid_mask=vm)
        t_sc = float(sc[target])
        rank = int(np.sum(sc[vm] > t_sc)) + 1
        card = sidx.cards[target]
        rows.append({
            "name": card["name"],
            "typicality_rank": rank,
            "typicality_label": "Least Typical / Spice" if rank >= 150 else ("Flex" if rank > 50 else "Core"),
            "note": classify_typicality_note(card, rank),
            "synergy_score": round(t_sc, 4),
            "edhrec_rank": card.get("edhrec_rank"),
        })

    rows.sort(key=lambda r: (-r["typicality_rank"], r["name"]))
    return {
        "mode": "typicality_audit",
        "disclaimer": (
            "Measures how statistically unusual each card is relative to comparable lists — "
            "NOT whether it is weak. High-skill meta tech often appears under 'Least Typical / Spice'."
        ),
        "least_typical": rows[:15],
        "most_typical": list(reversed(rows[-10:])),
    }
