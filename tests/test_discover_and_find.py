"""Offline tests for structured `find`, multi-channel RRF `discover`, and `similar`."""
from __future__ import annotations

from pathlib import Path

import pytest

from scrylens import discovery as discover_mod
from scrylens import find as find_mod
from scrylens import screen as screen_mod
from scrylens.cards import load_oracle
from scrylens.index import CardSearchIndex
from scrylens.tags import load_oracle_tags


def test_find_unknown_tag_errors_with_suggestion(sample_cache: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    tidx = load_oracle_tags(cache_dir=sample_cache)
    with pytest.raises(ValueError, match="Unknown Scryfall oracle tag"):
        find_mod.query_cards(cards, tidx, tags_all=["draw-materz"])


def test_find_sleeper_vs_newest_sorting_orthogonal(sample_cache: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    tidx = load_oracle_tags(cache_dir=sample_cache)

    by_sleeper = find_mod.query_cards(cards, tidx, tags_all=["second-draw-matters"], sort_by="sleeper")
    names_sl = [r["name"] for r in by_sleeper]
    assert names_sl[-1] == "Popular 2025 Staple"
    assert all(r["is_sleeper"] for r in by_sleeper[:-1])

    by_newest = find_mod.query_cards(cards, tidx, tags_all=["second-draw-matters"], sort_by="newest")
    names_nw = [r["name"] for r in by_newest]
    assert names_nw[:2] == ["Recent Draw Token Maker", "Popular 2025 Staple"]


def test_find_trigger_subject_ignores_reminder_text_and_effect_clauses(sample_cache: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    tidx = load_oracle_tags(cache_dir=sample_cache)

    opp_hits = find_mod.query_cards(cards, tidx, trigger_subject="opponent", ci="WUB")
    opp_names = {r["name"] for r in opp_hits}
    assert "Sheoldred, the Apocalypse" in opp_names
    assert "Smothering Tithe" in opp_names
    # Reminder Trap has Ward reminder text + "tap target creature an opponent controls" effect clause — MUST NOT match!
    assert "Reminder Trap" not in opp_names
    assert "Ominous Seas" not in opp_names

    big_creatures = find_mod.query_cards(cards, tidx, card_types=["creature"], power_min=4, ci="WUB")
    assert {r["name"] for r in big_creatures} == {"Gixian Puppeteer", "Sheoldred, the Apocalypse"}


def test_not_type_meta_types_consistent_across_find_discover_similar(sample_cache: Path):
    cards, _ = load_oracle(cache_dir=sample_cache)
    tidx = load_oracle_tags(cache_dir=sample_cache)
    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)

    f_hits = find_mod.query_cards(cards, tidx, not_types=["permanent"], ci="WUB", exclude_lands=True)
    assert all("Creature" not in r["type_line"].split(" // ")[0] and "Enchantment" not in r["type_line"] for r in f_hits)

    # Same `--not-type permanent` honored in `similar` too!
    sim = discover_mod.find_similar_cards(sidx, ["Toxic Deluge"], not_types=["permanent"], ci="WUB", exclude_lands=True, top_k=10)
    assert sim["top"]
    for row in sim["top"]:
        tl = row["type_line"].split(" // ")[0]
        assert not any(pt in tl for pt in ("Creature", "Artifact", "Enchantment", "Planeswalker", "Battle"))


def test_cr603_same_ability_fit_rejects_effect_clause_false_positive(sample_cache: Path):
    tidx = load_oracle_tags(cache_dir=sample_cache)
    pairs = discover_mod._collect_same_ability_pairs(
        ability_match_pairs=None,
        tags_all=["draw-matters"],
        any_tag_groups=[["opponent-loses-life"]],
        oracle_regexes=None,
        trigger_subject=None,
        tag_idx=tidx,
    )
    assert not discover_mod.has_same_ability_fit(
        "Flash\nWhenever you cast another spell with flash, you draw a card and each opponent loses 1 life.",
        pairs,
    )
    assert discover_mod.has_same_ability_fit(
        "Whenever you draw your second card each turn, each opponent loses 2 life and you gain 2 life.",
        pairs,
    )


def test_discover_multichannel_for_deck_and_no_private_keys(
    sample_cache: Path, sample_deck: Path, monkeypatch: pytest.MonkeyPatch
):
    monkeypatch.setattr(
        screen_mod,
        "fetch_edhrec_page",
        lambda page, **kw: [
            {"name": "Gixian Puppeteer", "edhrec_synergy": 42.0, "edhrec_lift": 3.1, "edhrec_num_decks": 120, "edhrec_potential": 300},
            {"name": "Recent Draw Token Maker", "edhrec_synergy": 35.0, "edhrec_lift": 2.5, "edhrec_num_decks": 40, "edhrec_potential": 300},
        ],
    )
    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    # Confirm Tymna the Weaver is index 0 (tests zero-index lookup safety in `for_deck`)
    assert sidx.name_to_idx["Tymna the Weaver"] == 0

    res = discover_mod.run_discovery(
        sidx,
        tags_all=["draw-matters"],
        any_tag_groups=[["opponent-loses-life", "repeatable-creature-tokens"]],
        concept="whenever you draw your second card each turn each opponent loses life",
        for_deck=sample_deck,
        edhrec_pages=["commanders/tymna-the-weaver-sakashima-of-a-thousand-faces"],
        no_gc=True,
        top_k=5,
    )
    assert res["upstream_ok"] is True
    assert not any(k.startswith("_") for k in res)
    top_names = [r["name"] for r in res["top"]]
    assert "Tymna the Weaver" not in top_names
    assert "Sakashima of a Thousand Faces" not in top_names
    assert "Lightning Bolt" not in top_names
    assert "Smothering Tithe" not in top_names
    assert "Gixian Puppeteer" in top_names
    assert res["structured_truncated_to"] is None
    for row in res["top"]:
        assert not (set(row["channel_groups"]) & discover_mod.RERANK_ONLY_CHANNELS)


def test_find_similar_cards(sample_cache: Path):
    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=True, quiet=True)
    res = discover_mod.find_similar_cards(sidx, ["Gixian Puppeteer"], ci="WUB", no_gc=True, top_k=5)
    assert res["seeds"] == ["Gixian Puppeteer"]
    names = [r["name"] for r in res["top"]]
    assert "Gixian Puppeteer" not in names
    assert "Deep Sleeper Draw Burn" in names or "Popular 2025 Staple" in names
    assert "sim_breakdown" in res["top"][0]


def test_for_deck_intersects_explicit_ci_preventing_illegal_cards(sample_cache: Path, sample_deck: Path):
    """Explicit `--ci WUBRG` with `--for-deck` must intersect with commander CI (WUB), never leaking off-color cards."""
    sidx = CardSearchIndex(cache_dir=sample_cache, load_dense=False, quiet=True)
    res_wide = discover_mod.run_discovery(
        sidx,
        for_deck=sample_deck,
        ci="WUBRG",
        top_k=25,
    )
    for row in res_wide["top"]:
        assert set(row["color_identity"]) <= {"W", "U", "B", "C"}, f"Illegal card leaked: {row['name']} ({row['color_identity']})"

    # Narrowing explicit CI inside deck CI (e.g. UB inside Esper WUB) works cleanly
    res_narrow = discover_mod.run_discovery(
        sidx,
        for_deck=sample_deck,
        ci="UB",
        top_k=25,
    )
    for row in res_narrow["top"]:
        assert set(row["color_identity"]) <= {"U", "B", "C"}
