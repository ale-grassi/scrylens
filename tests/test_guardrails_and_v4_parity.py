"""Cross-layer parity & regression tests for guardrails, Game Changers, ScryLens v4 cuts, and CLI/MCP surfaces."""
from __future__ import annotations

import re
import subprocess
from pathlib import Path

import pytest

from scrylens.cli import build_parser
from scrylens.gaps import PERMANENT_FAST_MANA_GCS
from scrylens.guardrails import (
    _has_self_only_attack_trigger,
    build_deck_guardrail_profile,
    evaluate_card_guardrails,
)

REPO_ROOT = Path(__file__).resolve().parent.parent


def _card(name: str, type_line: str, oracle_text: str, *, ci: list[str] | None = None, gc: bool = False, cmc: float = 5.0) -> dict:
    return {
        "name": name,
        "type_line": type_line,
        "oracle_text": oracle_text,
        "color_identity": ci or [],
        "game_changer": gc,
        "cmc": cmc,
    }


def test_self_only_attack_trigger_matches_legendary_names_and_ignores_defensive_global() -> None:
    assert _has_self_only_attack_trigger(
        "Flying, vigilance, haste\nWhenever Aurelia, the Warleader attacks for the first time each turn, untap all creatures you control.",
    )
    assert _has_self_only_attack_trigger(
        "Flying, haste\nWhenever Balefire Dragon attacks, it deals 6 damage to defending player.",
    )
    # Master of Cruelties ("attacks a player and isn't blocked") triggers at declare-blockers, NOT declare-attackers,
    # so it DOES work when cheated by Kaalia of the Vast and must NOT be flagged!
    assert not _has_self_only_attack_trigger(
        "First strike, deathtouch\nWhenever Master of Cruelties attacks a player and isn't blocked, that player's life total becomes 1.",
    )
    assert not _has_self_only_attack_trigger(
        "Flying, vigilance, haste\nWhenever a player attacks with three or more creatures, you draw a card.",
    )
    assert not _has_self_only_attack_trigger(
        "Flying\nWhenever a player attacks one of your opponents, if that opponent has more life than another of your opponents, that attacking player draws a card.",
    )
    assert not _has_self_only_attack_trigger(
        "Flying\nCreatures can't attack you unless their controller pays {2} for each creature they control that's attacking you.",
    )


def test_deck_gc_count_includes_fast_mana_lands_and_fast_mana_gcs() -> None:
    cmdr = _card(
        "Kaalia of the Vast",
        "Legendary Creature — Human Cleric",
        "Whenever Kaalia of the Vast attacks an opponent, you may put an Angel, Demon, or Dragon creature card from your hand onto the battlefield tapped and attacking that opponent.",
        ci=["W", "B", "R"],
    )
    tomb = _card("Ancient Tomb", "Land", "{T}: Add {C}{C}. Ancient Tomb deals 2 damage to you.", gc=False)
    cradle = _card("Gaea's Cradle", "Legendary Land", "{T}: Add {G} for each creature you control.", ci=["G"], gc=False)
    sol = _card("Sol Ring", "Artifact", "{T}: Add {C}{C}.", gc=False)
    assert "ancient tomb" in PERMANENT_FAST_MANA_GCS
    assert "gaea's cradle" in PERMANENT_FAST_MANA_GCS
    profile = build_deck_guardrail_profile([cmdr], [tomb, cradle, sol], deck_ci={"W", "B", "R", "G"})
    assert profile.deck_gc_count == 2


def test_incumbent_guardrail_catches_kaalia_attack_nonbo_without_false_positive() -> None:
    kaalia = _card(
        "Kaalia of the Vast",
        "Legendary Creature — Human Cleric",
        "Flying\nWhenever Kaalia of the Vast attacks an opponent, you may put an Angel, Demon, or Dragon creature card from your hand onto the battlefield tapped and attacking that opponent.",
        ci=["W", "B", "R"],
    )
    aurelia_war = _card(
        "Aurelia, the Warleader",
        "Legendary Creature — Angel",
        "Flying, vigilance, haste\nWhenever Aurelia, the Warleader attacks for the first time each turn, untap all creatures you control. After this phase, there is an additional combat phase.",
        ci=["W", "R"],
    )
    aurelia_law = _card(
        "Aurelia, the Law Above",
        "Legendary Creature — Angel",
        "Flying, vigilance, haste\nWhenever a player attacks with three or more creatures, you draw a card.",
        ci=["W", "R"],
    )
    profile = build_deck_guardrail_profile([kaalia], [aurelia_war, aurelia_law], deck_ci={"W", "B", "R"})
    mult_war, warns_war = evaluate_card_guardrails(aurelia_war, profile)
    mult_law, warns_law = evaluate_card_guardrails(aurelia_law, profile)
    assert mult_war < 1.0 and warns_war, "Aurelia, the Warleader should warn on Kaalia tapped-and-attacking cheat"
    assert mult_law == 1.0 and not warns_law, f"Aurelia, the Law Above must NOT warn: {warns_law}"


def test_rust_and_python_fast_mana_gc_lists_are_in_sync() -> None:
    rust_src = (REPO_ROOT / "wasm" / "src" / "gaps.rs").read_text(encoding="utf-8")
    m = re.search(r"pub fn is_permanent_fast_mana_gc\([^)]*\)\s*->\s*bool\s*\{(.*?)\n\}", rust_src, re.DOTALL)
    assert m, "Could not locate is_permanent_fast_mana_gc in wasm/src/gaps.rs"
    rust_gcs = {s.lower() for s in re.findall(r'"([^"]+)"', m.group(1))}
    assert rust_gcs == set(PERMANENT_FAST_MANA_GCS), (
        f"Drift between Rust and Python PERMANENT_FAST_MANA_GCS: "
        f"rust-only={rust_gcs - set(PERMANENT_FAST_MANA_GCS)}, py-only={set(PERMANENT_FAST_MANA_GCS) - rust_gcs}"
    )


def test_cli_parser_supports_cuts_and_tactical_steer() -> None:
    parser = build_parser()
    args_disc = parser.parse_args(["discover", "--for-deck", "deck.txt", "--tactical-steer", "0.25", "--no-guardrails"])
    assert args_disc.tactical_steer == pytest.approx(0.25)
    assert args_disc.no_guardrails is True
    args_cuts = parser.parse_args(["cuts", "deck.txt", "--limit", "10", "--json"])
    assert args_cuts.command == "cuts"
    assert args_cuts.limit == 10
    assert args_cuts.json is True


def test_rust_cargo_unit_tests_cover_guardrails_and_v4() -> None:
    cargo_toml = REPO_ROOT / "wasm" / "Cargo.toml"
    if not cargo_toml.exists():
        pytest.skip("wasm/Cargo.toml missing")
    res = subprocess.run(
        ["cargo", "test", "--manifest-path", str(cargo_toml), "guardrails::tests"],
        capture_output=True,
        text=True,
        check=False,
    )
    if res.returncode == 127:
        pytest.skip("cargo not installed")
    assert res.returncode == 0, res.stdout + res.stderr
