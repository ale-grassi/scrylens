"""Universal Commander decklist parser and CR 702.124 commander pairing validator.

Supports the four most common plain-text Commander decklist export formats automatically:
  1. Archidekt:        `1x Sol Ring [Ramp] ^Have,#37d67a^`, `1x Card [Legends,Commander{top}]`
  2. Moxfield / MTGO:  `1 Sol Ring` (with `Commander` / `// Commander` / `Commander (1)` or `*CMDR*`)
  3. MTGA / Arena:     `About`, `Commander`, `Deck`, `1 Sol Ring (CMM) 123 *F*`
  4. Forge `.dck`:     `[Metadata]` / `[Commander]` / `[Main]` with `1 Card Name|SET` or `1 Card Name+|SET`
"""
from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from .cards import base_name, card_oracle_text

_SECTION_BRACKET_RE = re.compile(r"^\[([^\]]+)\]$")
_SECTION_HEADER_RE = re.compile(
    r"^(?://\s*)?(about|commander|commanders|deck|main|mainboard|maindeck|sideboard|maybeboard|considering|tokens|companion|metadata)"
    r"(?:\s*\(\d+\))?\s*:?\s*$",
    re.IGNORECASE,
)
_MAIN_BRACKET_SECTIONS = frozenset({
    "main", "mainboard", "deck", "creatures", "creature", "artifacts", "artifact",
    "enchantments", "enchantment", "instants", "instant", "sorceries", "sorcery",
    "planeswalkers", "planeswalker", "lands", "land", "battles", "battle", "spells",
})
_ARCHIDEKT_LINE_RE = re.compile(r"^(\d+)[xX]?\s+(.+?)\s+\[([^\]]+)\](?:\s+\^[^^]+\^)?(?:\s+#.*)?\s*$")
_PLAIN_CARD_LINE_RE = re.compile(r"^(\d+)[xX]?\s+(.+)$")
_SB_PREFIX_RE = re.compile(r"^(?:sb|sideboard)\s*:\s*", re.IGNORECASE)
_TRAILING_HASH_RE = re.compile(r"\s+#.*$")
_MTGA_SUFFIX_RE = re.compile(
    r"\s+\([A-Za-z0-9]{2,6}\)(?:\s+[A-Za-z0-9★†-]+)?(?:\s+\*[A-Za-z]+\*)*$"
)
_FOIL_TAG_RE = re.compile(r"\s+\*[A-Za-z]+\*$")
_CMDR_INLINE_RE = re.compile(r"\s+\*CMDR\*$", re.IGNORECASE)
_GRIST_RE = re.compile(
    r"isn't on the battlefield,\s+it's\s+a\s+[^.\n]*\bcreature\b",
    re.IGNORECASE,
)
_PARTNER_WITH_RE = re.compile(r"^partner\s+with\s+([^\n(]+)", re.IGNORECASE)
_PARTNER_DASH_RE = re.compile(r"^partner\s*[—–-]\s*([^\n(]+)", re.IGNORECASE)


def _clean_card_name(raw: str) -> tuple[str, bool]:
    """Strip MTGA set/collector suffixes, Forge `+|SET`/`|SET`, foil flags, `#tags`, and detect `*CMDR*` / `#!Commander`."""
    raw_stripped = raw.strip()
    is_cmdr = bool(re.search(r"#!\s*commander\b", raw_stripped, re.IGNORECASE))
    s = _TRAILING_HASH_RE.sub("", raw_stripped).strip()
    if _CMDR_INLINE_RE.search(s):
        is_cmdr = True
    s = _CMDR_INLINE_RE.sub("", s).strip()
    if "|" in s:
        s = s.split("|", 1)[0].strip()
        if s.endswith("+"):
            s = s[:-1].strip()
    s = _MTGA_SUFFIX_RE.sub("", s).strip()
    s = _FOIL_TAG_RE.sub("", s).strip()
    return s, is_cmdr


def parse_decklist_text(text: str, *, source_label: str = "<string>") -> tuple[list[str], list[tuple[str, str]]]:
    """Parse Commander decklist text into `(commanders, [(card_name, category), ...])`.

    Automatically skips `About`, `Maybeboard`, `Sideboard`, `Considering`, and `SB:` entries and handles
    UTF-8 BOM, blank-line separation after `Commander`, Moxfield trailing commander blocks,
    ManaBox `[COMMANDER]`/`[CREATURES]` headers, Deckstats `#!Commander`, and multi-tag Archidekt brackets.
    """
    cleaned_text = text.lstrip("\ufeff")
    commanders: list[str] = []
    mainboard: list[tuple[str, str]] = []
    section = "main"
    saw_forge_sections = False
    cmdr_in_current_section = False
    skipped_in_current_section = False
    post_skip_cards: list[str] = []
    saw_blank_in_main = False
    main_block_start = 0

    for raw_line in cleaned_text.splitlines():
        line = raw_line.strip()
        if not line:
            # In plain/Moxfield/MTGA exports, a blank line AFTER commander card(s) ends the Commander block
            if section == "commander" and cmdr_in_current_section and not saw_forge_sections:
                section = "main"
                cmdr_in_current_section = False
            elif section == "skip" and skipped_in_current_section and not saw_forge_sections:
                # Moxfield MTGO export puts Commander(s) in a 1-2 line block AFTER `SIDEBOARD:` + blank line
                section = "post_skip"
                skipped_in_current_section = False
                post_skip_cards = []
            elif section == "post_skip" and post_skip_cards:
                post_skip_cards = []
            elif section == "main" and mainboard and not saw_forge_sections:
                saw_blank_in_main = True
                main_block_start = len(mainboard)
            continue
        if line.startswith("#"):
            continue

        # Forge / ManaBox `[Commander]` / `[Main]` / `[Creatures]` / `[Metadata]` sections
        m_br = _SECTION_BRACKET_RE.match(line)
        if m_br:
            sec = m_br.group(1).strip().lower()
            saw_forge_sections = True
            cmdr_in_current_section = False
            skipped_in_current_section = False
            post_skip_cards = []
            if sec in ("commander", "commanders"):
                section = "commander"
            elif sec in _MAIN_BRACKET_SECTIONS:
                section = "main"
            else:
                section = "skip"
            continue

        # Plain / Moxfield / MTGO / MTGA section headers (`About`, `Commander (1)`, `// Commander`, `Deck`, `Sideboard:`)
        m_hd = _SECTION_HEADER_RE.match(line)
        if m_hd:
            sec = m_hd.group(1).strip().lower()
            cmdr_in_current_section = False
            skipped_in_current_section = False
            post_skip_cards = []
            if sec in ("commander", "commanders"):
                section = "commander"
            elif sec in ("deck", "main", "mainboard", "maindeck"):
                section = "main"
            else:
                section = "skip"
            continue

        if line.startswith("//"):
            continue

        if section == "skip":
            skipped_in_current_section = True
            continue

        if _SB_PREFIX_RE.match(line):
            continue

        if saw_forge_sections and "=" in line and not re.match(r"^\d+\s+", line):
            continue

        # Moxfield post-sideboard trailing commander candidate block (1-2 cards after blank line following SIDEBOARD:)
        if section == "post_skip":
            m_ps = _PLAIN_CARD_LINE_RE.match(line)
            if m_ps:
                qty = int(m_ps.group(1))
                if 1 <= qty <= 100:
                    name, _ = _clean_card_name(m_ps.group(2))
                    for _ in range(qty):
                        post_skip_cards.append(name)
            continue

        # Archidekt `1x Card Name [Category,Commander{top}] ^Dont Have,#f47373^`
        m_arch = _ARCHIDEKT_LINE_RE.match(line)
        if m_arch:
            qty = int(m_arch.group(1))
            if qty <= 0 or qty > 100:
                raise ValueError(f"Invalid card quantity {qty} in {source_label} (must be between 1 and 100)")
            name, inline_cmdr = _clean_card_name(m_arch.group(2))
            cat = m_arch.group(3).strip()
            cat_parts = [p.strip().lower() for p in cat.split(",") if p.strip()]
            is_cmdr_cat = any(p in ("commander", "commanders") or p.startswith("commander{") for p in cat_parts)
            is_skip_cat = any(("maybeboard" in p or "sideboard" in p) for p in cat_parts)
            if is_skip_cat and not is_cmdr_cat:
                continue
            for _ in range(qty):
                if inline_cmdr or is_cmdr_cat or section == "commander":
                    commanders.append(name)
                    if section == "commander":
                        cmdr_in_current_section = True
                else:
                    mainboard.append((name, cat))
            continue

        # Moxfield / MTGO / MTGA / Forge `1 Card Name` / `1X Card Name`
        m_plain = _PLAIN_CARD_LINE_RE.match(line)
        if m_plain:
            qty = int(m_plain.group(1))
            if qty <= 0 or qty > 100:
                raise ValueError(f"Invalid card quantity {qty} in {source_label} (must be between 1 and 100)")
            name, inline_cmdr = _clean_card_name(m_plain.group(2))
            for _ in range(qty):
                if inline_cmdr or section == "commander":
                    commanders.append(name)
                    if section == "commander":
                        cmdr_in_current_section = True
                else:
                    mainboard.append((name, "Main"))
            continue

        raise ValueError(f"Unparseable decklist line in {source_label}: {line!r}")

    # Moxfield fallback: promote trailing 1-2 card commander block if no explicit Commander header was present
    if not commanders and mainboard:
        if 1 <= len(post_skip_cards) <= 2 and len(set(post_skip_cards)) == len(post_skip_cards):
            commanders.extend(post_skip_cards)
        elif saw_blank_in_main and len(mainboard) >= 50:
            tail = mainboard[main_block_start:]
            tail_names = [nm for nm, _ in tail]
            if 1 <= len(tail_names) <= 2 and len(set(tail_names)) == len(tail_names):
                commanders.extend(tail_names)
                del mainboard[main_block_start:]

    return commanders, mainboard


def parse_decklist(path: Path | str) -> tuple[list[str], list[tuple[str, str]]]:
    """Read and parse any supported Commander decklist file."""
    p = Path(path)
    return parse_decklist_text(p.read_text(encoding="utf-8-sig", errors="replace"), source_label=str(p))


def _can_be_single_commander(card: dict[str, Any]) -> bool:
    front_type = (card.get("type_line") or "").split(" // ")[0]
    ot = card_oracle_text(card)
    ot_low = ot.lower()
    if "can be your commander" in ot_low:
        return True
    if "Legendary" in front_type and _GRIST_RE.search(ot):
        return True
    return "Legendary" in front_type and (
        "Creature" in front_type or "Vehicle" in front_type or "Spacecraft" in front_type
    )


def _is_the_doctor(card: dict[str, Any]) -> bool:
    """CR 702.124m: Doctor's companion pairs with a legendary Time Lord Doctor with no other creature types."""
    front_type = (card.get("type_line") or "").split(" // ")[0]
    if "Legendary" not in front_type or "Creature" not in front_type or "—" not in front_type:
        return False
    subtypes_str = front_type.split("—", 1)[1].strip()
    cleaned = re.sub(r"\bTime Lord\b", "TimeLord", subtypes_str)
    return set(cleaned.split()) == {"TimeLord", "Doctor"}


def _partner_profile(card: dict[str, Any]) -> dict[str, Any]:
    """Parse exact CR 702.124 partner abilities from oracle text + keywords (distinguishing Partner—X variants)."""
    ot = card_oracle_text(card)
    kws = {str(k).lower() for k in (card.get("keywords") or [])}
    generic_partner = False
    scoped_variants: set[str] = set()
    partner_with: set[str] = set()

    for raw_ln in ot.splitlines():
        ln = re.sub(r"\([^)]*\)", "", raw_ln).strip()
        if not ln:
            continue
        # Handle comma-separated keyword lines like "Flying, partner" or "First strike, partner—Survivors"
        for seg in (p.strip() for p in ln.split(",")):
            low = seg.lower()
            if low == "partner":
                generic_partner = True
                continue
            if low == "friends forever":
                scoped_variants.add("friends forever")
                continue
            m_with = _PARTNER_WITH_RE.match(seg)
            if m_with:
                partner_with.add(m_with.group(1).strip().rstrip(".").lower())
                continue
            m_dash = _PARTNER_DASH_RE.match(seg)
            if m_dash:
                variant = re.sub(r"\s+", " ", m_dash.group(1).strip().rstrip(".")).lower()
                if variant:
                    scoped_variants.add(variant)

    # Fallback ONLY for synthetic/minimal test fixtures where oracle_text omits keyword lines
    if not generic_partner and not scoped_variants and not partner_with:
        if "friends forever" in kws:
            scoped_variants.add("friends forever")
        elif "partner" in kws and not re.search(r"(?i)\bpartner\s*(?:with|[—–-])", ot):
            generic_partner = True

    return {
        "generic": generic_partner,
        "variants": scoped_variants,
        "partner_with": partner_with,
        "choose_background": "choose a background" in kws or "choose a background" in ot.lower(),
        "doctors_companion": "doctor's companion" in kws or "doctor's companion" in ot.lower(),
    }


def validate_commander_pairing(cmdrs: list[str], by_name: dict[str, dict[str, Any]]) -> list[str]:
    """Validate commander count, individual eligibility, uniqueness, and CR 702.124 pairing rules."""
    problems: list[str] = []
    if len(cmdrs) == 0:
        return ["no commander found"]
    if len(cmdrs) > 2:
        return [f"too many commanders ({len(cmdrs)})"]

    by_lower = {k.lower(): v for k, v in by_name.items()}
    cards: list[dict[str, Any]] = []
    for nm in cmdrs:
        c = by_name.get(nm) or by_name.get(base_name(nm)) or by_lower.get(nm.lower())
        if not c:
            problems.append(f"unknown commander: {nm}")
            continue
        cards.append(c)
    if problems:
        return problems

    if len(cards) == 1:
        if not _can_be_single_commander(cards[0]):
            problems.append(f"ineligible commander: {cards[0]['name']}")
        return problems

    c1, c2 = cards
    if c1["name"].lower() == c2["name"].lower() or (
        c1.get("oracle_id") and c1.get("oracle_id") == c2.get("oracle_id")
    ):
        return [f"duplicate commander: {c1['name']}"]

    p1 = _partner_profile(c1)
    p2 = _partner_profile(c2)
    e1 = _can_be_single_commander(c1)
    e2 = _can_be_single_commander(c2)
    t1 = (c1.get("type_line") or "").split(" // ")[0]
    t2 = (c2.get("type_line") or "").split(" // ")[0]

    # 1. Generic Partner + Generic Partner
    if e1 and e2 and p1["generic"] and p2["generic"]:
        return []

    # 2. Matching Partner—<Variant> (including Friends forever / Survivors / Character select / Father & son / etc.)
    if e1 and e2 and (p1["variants"] & p2["variants"]):
        return []

    # 3. Mutual Partner with <Exact Card Name>
    if (
        e1
        and e2
        and c2["name"].lower() in p1["partner_with"]
        and c1["name"].lower() in p2["partner_with"]
    ):
        return []

    # 4. Choose a Background + Legendary Background
    if (p1["choose_background"] and e1 and "Legendary" in t2 and "Background" in t2) or (
        p2["choose_background"] and e2 and "Legendary" in t1 and "Background" in t1
    ):
        return []

    # 5. Doctor's Companion + Legendary Time Lord Doctor (no other creature types)
    if (p1["doctors_companion"] and e1 and _is_the_doctor(c2)) or (
        p2["doctors_companion"] and e2 and _is_the_doctor(c1)
    ):
        return []

    problems.append(f"invalid commander pairing: {c1['name']} + {c2['name']}")
    return problems
