"""Tests for universal Commander decklist parsing and CR 702.124 commander pairing validation."""
from __future__ import annotations

from pathlib import Path

import pytest

from scrylens.decklist import parse_decklist, parse_decklist_text, validate_commander_pairing


def test_parse_archidekt_real_export_edge_cases():
    text = (
        "\ufeff"
        "1x Tymna the Weaver [Legends,Commander{top}] ^Have,#37d67a^\n"
        "1x Sakashima of a Thousand Faces [Commander{top}] ^Getting Soon,#f47373^\n"
        "1X Sol Ring [Ramp] #fast-mana\n"
        "2x Island [Land]\n"
        "1x Black Lotus [Maybeboard] ^Dont Have,#f47373^\n"
        "1x Ancestral Recall [Sideboard] ^Dont Have,#f47373^\n"
    )
    cmdrs, main = parse_decklist_text(text)
    assert cmdrs == ["Tymna the Weaver", "Sakashima of a Thousand Faces"]
    assert main == [("Sol Ring", "Ramp"), ("Island", "Land"), ("Island", "Land")]


def test_parse_moxfield_blank_line_after_commander_and_sb_lines():
    text = """
    Commander (1)
    1 Atraxa, Praetors' Voice (CMM)

    1 Sol Ring (CMM) 456 *F*
    1 Arcane Signet #ramp
    SB: 1 Swan Song
    """
    cmdrs, main = parse_decklist_text(text)
    assert cmdrs == ["Atraxa, Praetors' Voice"]
    assert [n for n, _ in main] == ["Sol Ring", "Arcane Signet"]


def test_parse_mtga_export_with_about_section():
    text = """
    About
    Name Esper Control

    Commander
    1 Tymna the Weaver (CMR) 123 *F*
    1 Thrasios, Triton Hero (CMR) 124

    Deck
    1 Sol Ring (CMM) 456
    1 Sink into Stupor // Soporific Springs (MH3) 241

    Sideboard
    1 Swan Song (THS) 65
    """
    cmdrs, main = parse_decklist_text(text)
    assert cmdrs == ["Tymna the Weaver", "Thrasios, Triton Hero"]
    assert [n for n, _ in main] == ["Sol Ring", "Sink into Stupor // Soporific Springs"]


def test_parse_inline_cmdr_and_bom_file(tmp_path: Path):
    p = tmp_path / "bom.txt"
    p.write_bytes("\ufeff1 Atraxa, Praetors' Voice *CMDR*\n1 Sol Ring\n".encode())
    cmdrs, main = parse_decklist(p)
    assert cmdrs == ["Atraxa, Praetors' Voice"]
    assert main == [("Sol Ring", "Main")]


def test_parse_forge_dck_including_foil_plus_marker():
    text = """
    [metadata]
    Name=Test Esper
    [Commander]
    1 Tymna the Weaver|C16
    1 Sakashima of a Thousand Faces+|CMR
    [Main]
    1 Sol Ring+|CMM
    2 Island|M21
    [Sideboard]
    1 Counterspell|CMM
    """
    cmdrs, main = parse_decklist_text(text)
    assert cmdrs == ["Tymna the Weaver", "Sakashima of a Thousand Faces"]
    assert main == [("Sol Ring", "Main"), ("Island", "Main"), ("Island", "Main")]


def test_parse_rejects_unparseable_line():
    with pytest.raises(ValueError, match="Unparseable decklist line"):
        parse_decklist_text("this is not a card line")


def test_validate_commander_pairing_cr702_124_and_variants():
    by_name = {
        "Doctor": {"name": "Doctor", "oracle_id": "o1", "type_line": "Legendary Creature — Time Lord Doctor", "keywords": [], "oracle_text": ""},
        "FakeDoc": {"name": "FakeDoc", "oracle_id": "o2", "type_line": "Legendary Creature — Human Time Lord Doctor", "keywords": [], "oracle_text": ""},
        "Companion": {"name": "Companion", "oracle_id": "o3", "type_line": "Legendary Creature — Human", "keywords": ["Doctor's companion"], "oracle_text": "Doctor's companion"},
        "PartnerA": {"name": "PartnerA", "oracle_id": "o4", "type_line": "Legendary Creature — Human", "keywords": ["Partner"], "oracle_text": "Flying, partner"},
        "PartnerB": {"name": "PartnerB", "oracle_id": "o5", "type_line": "Legendary Creature — Elf", "keywords": ["Partner"], "oracle_text": "Partner (You can have two commanders if both have partner.)"},
        "Survivor1": {"name": "Survivor1", "oracle_id": "o6", "type_line": "Legendary Creature — Human", "keywords": ["Partner"], "oracle_text": "Partner—Survivors (You can have two commanders if both have this ability.)"},
        "Survivor2": {"name": "Survivor2", "oracle_id": "o7", "type_line": "Legendary Creature — Human", "keywords": ["Partner"], "oracle_text": "Partner—Survivors"},
        "FatherSon": {"name": "FatherSon", "oracle_id": "o8", "type_line": "Legendary Creature — God", "keywords": ["Partner"], "oracle_text": "Partner—Father & son"},
        "FF_Errata": {"name": "FF_Errata", "oracle_id": "o9", "type_line": "Legendary Creature — Human", "keywords": ["Partner"], "oracle_text": "Partner—Friends forever"},
        "FF_Legacy": {"name": "FF_Legacy", "oracle_id": "o10", "type_line": "Legendary Creature — Human", "keywords": ["Friends forever"], "oracle_text": "Friends forever"},
        "PairX": {"name": "PairX", "oracle_id": "o11", "type_line": "Legendary Creature — Human", "keywords": ["Partner with"], "oracle_text": "Partner with PairY"},
        "PairY": {"name": "PairY", "oracle_id": "o12", "type_line": "Legendary Creature — Beast", "keywords": ["Partner with"], "oracle_text": "Partner with PairX"},
        "Chooser": {"name": "Chooser", "oracle_id": "o13", "type_line": "Legendary Creature — Dwarf", "keywords": ["Choose a Background"], "oracle_text": "Choose a Background"},
        "Bg": {"name": "Bg", "oracle_id": "o14", "type_line": "Legendary Enchantment — Background", "keywords": [], "oracle_text": ""},
        "PWCmdr": {"name": "PWCmdr", "oracle_id": "o15", "type_line": "Legendary Planeswalker — Teferi", "keywords": [], "oracle_text": "PWCmdr can be your commander."},
        "Grist, the Hunger Tide": {
            "name": "Grist, the Hunger Tide",
            "oracle_id": "o16",
            "type_line": "Legendary Planeswalker — Grist",
            "keywords": [],
            "oracle_text": "As long as Grist, the Hunger Tide isn't on the battlefield, it's a 1/1 Insect creature in addition to its other types.",
        },
        "PlainSpell": {"name": "PlainSpell", "oracle_id": "o17", "type_line": "Instant", "keywords": [], "oracle_text": "Draw a card."},
    }
    # Valid pairings
    assert validate_commander_pairing(["Doctor", "Companion"], by_name) == []
    assert validate_commander_pairing(["PartnerA", "PartnerB"], by_name) == []
    assert validate_commander_pairing(["Survivor1", "Survivor2"], by_name) == []
    assert validate_commander_pairing(["FF_Errata", "FF_Legacy"], by_name) == []
    assert validate_commander_pairing(["PairX", "PairY"], by_name) == []
    assert validate_commander_pairing(["Chooser", "Bg"], by_name) == []
    assert validate_commander_pairing(["PWCmdr"], by_name) == []
    assert validate_commander_pairing(["Grist, the Hunger Tide"], by_name) == []

    # Invalid pairings (must reject!)
    assert validate_commander_pairing(["FakeDoc", "Companion"], by_name) != []
    assert validate_commander_pairing(["PartnerA", "PartnerA"], by_name) == ["duplicate commander: PartnerA"]
    assert validate_commander_pairing(["PartnerA", "Survivor1"], by_name) != []
    assert validate_commander_pairing(["Survivor1", "FatherSon"], by_name) != []
    assert validate_commander_pairing(["PairX", "PartnerA"], by_name) != []
    assert validate_commander_pairing(["PlainSpell"], by_name) != []
    assert validate_commander_pairing([], by_name) == ["no commander found"]
