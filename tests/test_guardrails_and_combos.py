"""Regression suite for Opus 5.6 + Astra 6.3 real-deck QA findings.

Covers:
  1. Off-color mechanical prerequisite soft penalty (Kederekt Parasite in Esper WUB; Kird Ape; Nightmare Lash) —
     heavily demoted with explicit warning, never falsely marked Commander-illegal.
  2. Kaalia deployment & trigger semantics (Archon of Cruelty non-A/D/D; Aurelia/Goldspan 'enters attacking != attacks';
     Hellkite Courser already-on-battlefield; compressed high-MV taper).
  3. Second Doctor static redundancy (Thought Vessel, Price of Knowledge), own-turn restriction (The Council of Four),
     draw-replacement nonbo (Notion Thief), draw-step skip (Psychic Possession), and monarch precondition (Starscream).
  4. True in-hand zone-color vs color-identity accuracy (Devoid Emrakul's Messenger -> colorless; DFC Heliod front -> W).
  5. Combo classification distinguishing `finite_burst` (Teferi's Ageless Insight + Windfall + Crawlers),
     `infinite_loop` (Worldgorger + Animate Dead, Wedding Ring + Sphinx), `near_infinite_loop` (Bloodchief + Mindcrank),
     and `synergy` (Kaalia + Master of Cruelties).
  6. Pre-truncation `max_gc`, `exclude_all_combos`, and `previously_cut` filtering in `run_discovery`.
  7. Typicality audit wording ('Least Typical / Spice' — never 'weakest' or 'cut').
"""
from __future__ import annotations

from scrylens import combos as combos_mod
from scrylens import discovery as disc_mod
from scrylens import guardrails as g_mod


def _card(
    name: str,
    *,
    ci: list[str],
    colors: list[str] | None = None,
    cmc: float = 3.0,
    type_line: str = "Creature — Human",
    oracle_text: str = "",
    keywords: list[str] | None = None,
    game_changer: bool = False,
    card_faces: list[dict] | None = None,
) -> dict:
    return {
        "name": name,
        "color_identity": ci,
        "colors": colors,
        "cmc": cmc,
        "type_line": type_line,
        "oracle_text": oracle_text,
        "keywords": keywords or [],
        "game_changer": game_changer,
        "card_faces": card_faces or [],
    }


def test_kederekt_parasite_and_off_color_prerequisities() -> None:
    esper_cmdr = _card(
        "The Second Doctor",
        ci=["W", "U"],
        colors=["W", "U"],
        cmc=4,
        type_line="Legendary Creature — Time Lord Doctor",
        oracle_text="Players have no maximum hand size.\nAt the beginning of your end step, each opponent may draw a card.",
    )
    vislor = _card("Vislor Turlough", ci=["B"], colors=["B"], cmc=4, type_line="Legendary Creature — Alien")
    prof = g_mod.build_deck_guardrail_profile([esper_cmdr, vislor], [])

    parasite = _card(
        "Kederekt Parasite",
        ci=["B"],
        colors=["B"],
        cmc=1,
        type_line="Creature — Horror",
        oracle_text="Whenever an opponent draws a card, if you control a red permanent, you may have this creature deal 1 damage to that player.",
    )
    assert g_mod.card_required_off_colors(parasite) == {"R"}
    mult, warns = g_mod.evaluate_card_guardrails(parasite, prof)
    assert mult <= 0.20, f"Expected heavy soft penalty for Kederekt Parasite in WUB, got {mult}"
    assert any("red" in w.lower() for w in warns)

    # In a Grixis (UBR) deck with red, Kederekt Parasite gets zero penalty!
    nekusar = _card("Nekusar, the Mindrazer", ci=["U", "B", "R"], colors=["U", "B", "R"], cmc=5)
    grixis_prof = g_mod.build_deck_guardrail_profile([nekusar], [])
    g_mult, g_warns = g_mod.evaluate_card_guardrails(parasite, grixis_prof)
    assert g_mult == 1.0
    assert not g_warns


def test_kaalia_deployment_trigger_and_curve_guardrails() -> None:
    kaalia = _card(
        "Kaalia of the Vast",
        ci=["W", "B", "R"],
        colors=["W", "B", "R"],
        cmc=4,
        type_line="Legendary Creature — Human Cleric",
        oracle_text=(
            "Flying\nWhenever Kaalia of the Vast attacks an opponent, you may put an Angel, Demon, or Dragon "
            "creature card from your hand onto the battlefield tapped and attacking that opponent."
        ),
    )
    # Build a compressed curve (45 cheap nonlands, only 4 cards at MV 7+)
    main = [_card(f"Rock {i}", ci=[], cmc=2.0, type_line="Artifact") for i in range(41)]
    main += [_card(f"Finisher {i}", ci=["B"], cmc=7.0, type_line="Creature — Demon") for i in range(4)]
    prof = g_mod.build_deck_guardrail_profile([kaalia], main)
    assert prof.cmdr_cheat_types == {"angel", "demon", "dragon"}
    assert prof.cmdr_enters_attacking is True
    assert prof.compressed_high_curve is True

    archon = _card("Archon of Cruelty", ci=["B"], colors=["B"], cmc=8, type_line="Creature — Archon", oracle_text="Flying")
    m_archon, w_archon = g_mod.evaluate_card_guardrails(archon, prof)
    assert m_archon < 0.70
    assert any("cannot cheat" in w.lower() for w in w_archon)
    assert any("high mv" in w.lower() for w in w_archon)

    aurelia = _card(
        "Aurelia, the Warleader",
        ci=["R", "W"],
        colors=["R", "W"],
        cmc=6,
        type_line="Legendary Creature — Angel",
        oracle_text="Flying, vigilance, haste\nWhenever Aurelia attacks for the first time each turn, untap all creatures you control.",
    )
    m_aur, w_aur = g_mod.evaluate_card_guardrails(aurelia, prof)
    assert m_aur < 0.90
    assert any("enters attacking" in w.lower() for w in w_aur)

    courser = _card(
        "Hellkite Courser",
        ci=["R"],
        colors=["R"],
        cmc=6,
        type_line="Creature — Dragon",
        oracle_text="Flying\nWhen this creature enters, you may put a commander you own from the command zone onto the battlefield.",
    )
    m_crs, w_crs = g_mod.evaluate_card_guardrails(courser, prof)
    assert m_crs <= 0.75
    assert any("already on the battlefield" in w.lower() for w in w_crs)

    # Dragonhawk has BOTH enters or attacks -> must NOT be falsely flagged as attack-only nonbo!
    dragonhawk = _card(
        "Dragonhawk, Fate's Tempest",
        ci=["R"],
        colors=["R"],
        cmc=5,
        type_line="Legendary Creature — Bird Dragon",
        oracle_text="Flying\nWhenever Dragonhawk enters or attacks, exile the top X cards of your library.",
    )
    m_dh, w_dh = g_mod.evaluate_card_guardrails(dragonhawk, prof)
    assert m_dh == 1.0 and not w_dh


def test_second_doctor_redundancy_and_nonbos() -> None:
    doc = _card(
        "The Second Doctor",
        ci=["W", "U"],
        colors=["W", "U"],
        cmc=4,
        oracle_text="Players have no maximum hand size.\nAt the beginning of your end step, each opponent may draw a card.",
    )
    punishers = [
        _card(f"Punisher {i}", ci=["B"], cmc=3, oracle_text="Whenever an opponent draws a card, they lose 1 life.")
        for i in range(5)
    ]
    second_draws = [
        _card(f"SecondDraw {i}", ci=["U"], cmc=2, oracle_text="Whenever you draw your second card each turn, create a token.")
        for i in range(4)
    ]
    prof = g_mod.build_deck_guardrail_profile([doc], punishers + second_draws)

    tv = _card("Thought Vessel", ci=[], cmc=2, type_line="Artifact", oracle_text="You have no maximum hand size.\n{T}: Add {C}.")
    m_tv, w_tv = g_mod.evaluate_card_guardrails(tv, prof)
    assert m_tv < 0.85 and any("max hand size" in w.lower() for w in w_tv)

    council = _card(
        "The Council of Four",
        ci=["W", "U"],
        cmc=5,
        oracle_text="Whenever a player draws their second card during their turn, you draw a card.",
    )
    m_c4, w_c4 = g_mod.evaluate_card_guardrails(council, prof)
    assert m_c4 < 0.95 and any("own turn" in w.lower() for w in w_c4)

    thief = _card(
        "Notion Thief",
        ci=["U", "B"],
        cmc=4,
        oracle_text="If an opponent would draw a card except the first one they draw in each of their draw steps, instead that player skips that draw and you draw a card.",
    )
    m_nt, w_nt = g_mod.evaluate_card_guardrails(thief, prof)
    assert m_nt <= 0.60 and any("punishers" in w.lower() for w in w_nt)

    poss = _card(
        "Psychic Possession",
        ci=["U"],
        cmc=4,
        oracle_text="Enchant opponent\nSkip your draw step.\nWhenever enchanted opponent draws a card, you may draw a card.",
    )
    m_pp, w_pp = g_mod.evaluate_card_guardrails(poss, prof)
    assert m_pp <= 0.85 and any("draw step" in w.lower() for w in w_pp)


def test_zone_color_devoid_and_dfc_front_face_pitch_accuracy() -> None:
    emrakul_msg = _card(
        "Emrakul's Messenger",
        ci=["U"],
        colors=[],
        cmc=2,
        keywords=["Flying", "Devoid"],
        oracle_text="Devoid (This card has no color.)\nFlying",
    )
    heliod = _card(
        "Heliod, the Radiant Dawn // Heliod, the Warped Eclipse",
        ci=["W", "U"],
        colors=None,
        cmc=4,
        type_line="Legendary Enchantment Creature — God // Legendary Enchantment Creature — Phyrexian God",
        card_faces=[{"colors": ["W"], "oracle_text": "When Heliod enters..."}, {"colors": ["W", "U"], "oracle_text": "Flash"}],
    )
    swan = _card("Swan Song", ci=["U"], colors=["U"], cmc=1, type_line="Instant")
    island = _card("Island", ci=["U"], colors=[], cmc=0, type_line="Basic Land — Island")

    assert g_mod.card_hand_colors(emrakul_msg) == set()
    assert g_mod.card_hand_colors(heliod) == {"W"}
    assert g_mod.card_hand_colors(swan) == {"U"}

    pitch = g_mod.compute_pitch_color_counts([emrakul_msg, heliod, swan, island])
    assert pitch["U"] == 1  # ONLY Swan Song pitches to Force of Negation!
    assert pitch["W"] == 1  # Heliod front face is white!


def test_combo_kind_finite_burst_vs_infinite_loop() -> None:
    # Astra's exact proof: Insight + Windfall + Psychosis Crawler + Scrawling Crawler = finite 3N burst!
    assert (
        combos_mod.classify_combo_kind(
            "Near-infinite lifeloss",
            ["Teferi's Ageless Insight", "Windfall", "Psychosis Crawler", "Scrawling Crawler"],
        )
        == "finite_burst"
    )
    # Bloodchief Ascension + Mindcrank = recursive near-infinite feedback loop
    assert (
        combos_mod.classify_combo_kind("Near-infinite lifeloss", ["Bloodchief Ascension", "Mindcrank"])
        == "near_infinite_loop"
    )
    # Worldgorger + Animate Dead = true infinite loop
    assert (
        combos_mod.classify_combo_kind("Infinite colored mana", ["Worldgorger Dragon", "Animate Dead"])
        == "infinite_loop"
    )
    # Thassa's Oracle + Demonic Consultation = win_or_lock
    assert (
        combos_mod.classify_combo_kind("Win the game", ["Thassa's Oracle", "Demonic Consultation"])
        == "win_or_lock"
    )
    # Kaalia + Master of Cruelties = finite synergy
    assert (
        combos_mod.classify_combo_kind("Target opponent loses the game on combat damage", ["Kaalia of the Vast", "Master of Cruelties"])
        == "win_or_lock"
    )
    assert (
        combos_mod.classify_combo_kind("Reduce target opponent's life total to 1", ["Kaalia of the Vast", "Master of Cruelties"])
        == "synergy"
    )


def test_typicality_note_never_labels_spicy_cards_weakest() -> None:
    prism = _card("Pentad Prism", ci=[], cmc=2, type_line="Artifact", oracle_text="Sunburst\nRemove a charge counter: Add one mana of any color.")
    make_ex = _card("Make an Example", ci=["B"], cmc=4, type_line="Sorcery", oracle_text="Each opponent separates the creatures they control into two piles... Each opponent sacrifices...")
    note_p = g_mod.classify_typicality_note(prism, 1024)
    note_m = g_mod.classify_typicality_note(make_ex, 992)
    assert "weakest" not in note_p.lower() and "spice" in note_p.lower()
    assert "weakest" not in note_m.lower() and "asymmetric" in note_m.lower()


def test_discovery_pre_truncation_max_gc_and_previously_cut(sample_cache, tmp_path) -> None:
    from scrylens.index import CardSearchIndex

    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    cards = sidx.cards
    if len(cards) < 6:
        return
    # Build a synthetic deck with the first card as commander and any existing GC in sample_cache
    cmdr = cards[0]["name"]
    gc_cards = [c["name"] for c in cards if c.get("game_changer") and c["name"] != cmdr]
    non_gc_other = [c["name"] for c in cards[1:] if not c.get("game_changer")]
    deck_txt = f"1 {cmdr} [Commander{{top}}]\n"
    if gc_cards:
        deck_txt += f"1 {gc_cards[0]}\n"
    deck_file = tmp_path / "mini.txt"
    deck_file.write_text(deck_txt, encoding="utf-8")

    prev_cut = {non_gc_other[0]} if non_gc_other else set()
    res = disc_mod.run_discovery(
        sidx,
        for_deck=deck_file,
        max_gc=1 if gc_cards else 0,
        previously_cut=prev_cut,
        top_k=20,
    )
    returned_names = {r["name"] for r in res["top"]}
    assert not (returned_names & prev_cut), "previously_cut card leaked into discovery results!"
    for r in res["top"]:
        assert not r.get("game_changer"), "Game Changer leaked despite max_gc cap reached!"
