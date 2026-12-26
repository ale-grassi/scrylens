"""Offline tests for deck gap analysis, EDHREC caching, and paginated Commander Spellbook screening."""
from __future__ import annotations

import json
import urllib.error
from pathlib import Path

import pytest

from scrylens import gaps as gaps_mod
from scrylens import screen as screen_mod
from scrylens.cards import load_oracle


def test_gaps_analysis_roles_effective_four_drops_and_legality(sample_cache: Path, sample_deck: Path):
    rep = gaps_mod.analyze_deck_gaps(sample_deck, cache_dir=sample_cache)
    assert rep["color_identity"] == "WUB"
    assert rep["legality_issues"] == []
    comp = rep["composition"]
    assert comp["total"] == 100
    assert comp["lands"] == 90
    assert comp["mdfc_lands"] == 2
    assert comp["curve"]["4"] == 2
    assert comp["effective_four_drops"] == 1
    assert comp["game_changers"] == ["Teferi's Protection"]
    assert "Toxic Deluge" in rep["roles"]["board_wipe"]
    assert "Sink into Stupor // Soporific Springs" in rep["roles"]["spot_removal"]
    cmds = [g["suggested_command"] for g in rep["gaps"] if g.get("suggested_command")]
    assert cmds and all(c.startswith("scrylens ") for c in cmds)


def test_gaps_case_insensitive_dedup_and_relentless_exemption(sample_cache: Path, tmp_path: Path):
    bad_deck = tmp_path / "bad.txt"
    bad_deck.write_text(
        "\n".join([
            "1x tymna the weaver [Commander{top}]",
            "1x sakashima of a thousand faces [Commander{top}]",
            "2x sol ring [Ramp]",
            "3x Relentless Rats [Creatures]",
            "2x Lightning Bolt [Red]",
            "1x Black Lotus [Banned]",
        ]) + "\n",
        encoding="utf-8",
    )
    rep = gaps_mod.analyze_deck_gaps(bad_deck, cache_dir=sample_cache)
    assert rep["missing_from_oracle"] == []
    issues = rep["legality_issues"]
    joined = " | ".join(issues)
    assert "Commander requires 100" in joined
    assert "duplicate non-basic card (2x): Sol Ring" in joined
    assert "Relentless Rats" not in joined
    # Lightning Bolt is repeated 2x, but out-of-CI issue must appear ONCE (deduplicated!)
    assert issues.count("outside commander color identity (WUB): Lightning Bolt") == 1
    assert "not Commander-legal: Black Lotus" in joined


def test_canonicalize_spellbook_name_expands_mdfc(sample_cache: Path):
    _, by_name = load_oracle(cache_dir=sample_cache)
    assert screen_mod.canonicalize_spellbook_name("Sink into Stupor", by_name) == "Sink into Stupor // Soporific Springs"
    assert screen_mod.canonicalize_spellbook_name("sink into stupor", by_name) == "Sink into Stupor // Soporific Springs"
    assert screen_mod.canonicalize_spellbook_name("Sol Ring", by_name) == "Sol Ring"


def test_edhrec_disk_cache_and_no_cache_flag(sample_cache: Path, monkeypatch: pytest.MonkeyPatch):
    calls = 0
    sample_resp = json.dumps({
        "container": {
            "json_dict": {
                "cardlists": [
                    {
                        "header": "High Synergy Cards",
                        "cardviews": [
                            {"name": "Ominous Seas", "synergy": 0.41, "lift": 2.9, "num_decks": 500, "potential_decks": 1000},
                        ],
                    }
                ]
            }
        }
    }).encode("utf-8")

    class _FakeResp:
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return sample_resp

    def fake_urlopen(req, timeout=20):
        nonlocal calls
        calls += 1
        return _FakeResp()

    monkeypatch.setattr(screen_mod.urllib.request, "urlopen", fake_urlopen)

    r1 = screen_mod.fetch_edhrec_page("tags/second-draw", cache_dir=sample_cache, use_cache=True)
    r2 = screen_mod.fetch_edhrec_page("tags/second-draw", cache_dir=sample_cache, use_cache=True)
    assert calls == 1
    assert r1 == r2 and r1[0]["name"] == "Ominous Seas"

    screen_mod.fetch_edhrec_page("tags/second-draw", cache_dir=sample_cache, use_cache=False)
    assert calls == 2


def test_screen_spellbook_two_page_pagination_and_fail_closed(
    sample_cache: Path, sample_deck: Path, monkeypatch: pytest.MonkeyPatch
):
    captured_urls: list[str] = []
    captured_payloads: list[dict] = []

    class _FakeResp:
        def __init__(self, body: bytes):
            self._body = body

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return self._body

    def fake_urlopen(req, timeout=25):
        captured_urls.append(req.full_url)
        captured_payloads.append(json.loads(req.data.decode("utf-8")))
        if "find-my-combos" in req.full_url and "offset=100" not in req.full_url:
            body = json.dumps({
                "next": "https://backend.commanderspellbook.com/find-my-combos?limit=100&offset=100",
                "results": {
                    "included": [
                        {
                            "id": "inc-1",
                            "bracketTag": "S",
                            "uses": [{"card": {"name": "Sol Ring"}}, {"card": {"name": "Counterspell"}}],
                            "produces": [{"feature": {"name": "Page 1 Combo"}}],
                        }
                    ],
                    "almostIncluded": [
                        {
                            "id": "almost-1",
                            "bracketTag": "S",
                            "uses": [{"card": {"name": "Sol Ring"}}, {"card": {"name": "Ominous Seas"}}],
                            "produces": [{"feature": {"name": "Infinite Krakens"}}],
                        }
                    ],
                },
            }).encode("utf-8")
            return _FakeResp(body)
        if "offset=100" in req.full_url:
            body = json.dumps({
                "next": None,
                "results": {
                    "included": [
                        {
                            "id": "inc-2",
                            "bracketTag": "S",
                            "uses": [{"card": {"name": "Sol Ring"}}, {"card": {"name": "Toxic Deluge"}}],
                            "produces": [{"feature": {"name": "Page 2 Combo"}}],
                        }
                    ],
                    "almostIncluded": [
                        {
                            "id": "almost-2",
                            "bracketTag": "S",
                            "uses": [{"card": {"name": "Sol Ring"}}, {"card": {"name": "Gixian Puppeteer"}}],
                            "produces": [{"feature": {"name": "Page 2 Drain"}}],
                        }
                    ],
                },
            }).encode("utf-8")
            return _FakeResp(body)
        body = json.dumps({"bracketTag": "B3", "cards": ["x"] * 11}).encode("utf-8")
        return _FakeResp(body)

    monkeypatch.setattr(screen_mod.urllib.request, "urlopen", fake_urlopen)

    res = screen_mod.screen_candidates(
        cards=["Ominous Seas", "Gixian Puppeteer"],
        spellbook_deck=sample_deck,
        cache_dir=sample_cache,
    )
    assert res["upstream_ok"] is True
    assert not any(k.startswith("_") for k in res)
    assert not any(k.startswith("_") for k in res["spellbook"])
    assert res["spellbook"]["pages_fetched"] == 2
    assert res["spellbook"]["included_combos_count"] == 2
    assert res["spellbook"]["almost_included_count"] == 2
    assert res["spellbook"]["distinct_submitted_cards"] == 11
    assert res["spellbook"]["recognized_cards"] == 11
    submitted_main = [x["card"] for x in captured_payloads[0]["main"]]
    assert "Sink into Stupor // Soporific Springs" in submitted_main

    by_nm = {c["name"]: c for c in res["candidates"]}
    # Page 1 almost-included AND Page 2 almost-included MUST both be flagged!
    assert by_nm["Ominous Seas"]["completes_spellbook_combos"] == 1
    assert by_nm["Gixian Puppeteer"]["completes_spellbook_combos"] == 1

    # Fail-closed on Spellbook outage
    def boom(req, timeout=25):
        raise urllib.error.URLError("offline")

    monkeypatch.setattr(screen_mod.urllib.request, "urlopen", boom)
    res_fail = screen_mod.screen_candidates(
        cards=["Ominous Seas"],
        spellbook_deck=sample_deck,
        cache_dir=sample_cache,
    )
    assert res_fail["upstream_ok"] is False
    assert res_fail["candidates"][0]["completes_spellbook_combos"] is None
