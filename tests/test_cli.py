"""End-to-end offline CLI tests for `scrylens` subcommands, `--json`, and error handling."""
from __future__ import annotations

import datetime
import json
import urllib.error
from pathlib import Path

import pytest

from scrylens import refresh as refresh_mod
from scrylens.cli import main


def test_cli_status_and_tags_both_cache_dir_positions(sample_cache: Path, capsys: pytest.CaptureFixture[str]):
    main(["--cache-dir", str(sample_cache), "status", "--json"])
    st = json.loads(capsys.readouterr().out)
    assert st["freshness"]["stale"] is False
    assert st["files"]["oracle_cards"] is True

    main(["tags", "draw", "--cache-dir", str(sample_cache), "--json"])
    tlist = json.loads(capsys.readouterr().out)
    assert any(t["slug"] == "draw-matters" for t in tlist)

    main(["tags", "draw-matters", "--expand", "--cache-dir", str(sample_cache), "--json"])
    exp = json.loads(capsys.readouterr().out)
    assert "second-draw-matters" in exp["descendants"]


def test_cli_find_discover_similar_gaps_screen_and_triage_json(
    sample_cache: Path,
    sample_deck: Path,
    capsys: pytest.CaptureFixture[str],
):
    main(["find", "--cache-dir", str(sample_cache), "--tag", "draw-matters", "--ci", "WUB", "--json"])
    f_out = json.loads(capsys.readouterr().out)
    assert f_out["total_matches"] >= 4

    ledger_path = sample_cache / "ledger.json"
    main([
        "discover",
        "--cache-dir", str(sample_cache),
        "--tag", "second-draw-matters",
        "--concept", "whenever you draw your second card each turn each opponent loses life",
        "--for-deck", str(sample_deck),
        "--triage", str(ledger_path),
        "--gap", "draw_burn",
        "--json",
    ])
    d_out = json.loads(capsys.readouterr().out)
    assert d_out["shown"] > 0
    assert ledger_path.exists()

    main(["similar", "Gixian Puppeteer", "--cache-dir", str(sample_cache), "--ci", "WUB", "--top", "3", "--json"])
    sm_out = json.loads(capsys.readouterr().out)
    assert sm_out["seeds"] == ["Gixian Puppeteer"]
    assert len(sm_out["top"]) == 3

    main(["gaps", str(sample_deck), "--cache-dir", str(sample_cache), "--json"])
    gp_out = json.loads(capsys.readouterr().out)
    assert gp_out["color_identity"] == "WUB"
    assert gp_out["legality_issues"] == []

    main(["screen", "--cards", "Ominous Seas", "Black Lotus", "--cache-dir", str(sample_cache), "--json"])
    sc_out = json.loads(capsys.readouterr().out)
    by_nm = {c["name"]: c for c in sc_out["candidates"]}
    assert by_nm["Ominous Seas"]["commander_legal"] is True
    assert by_nm["Black Lotus"]["commander_legal"] is False

    # triage subcommands ALL accept --json, and --top 0 returns all pending
    main(["triage", "pending", str(ledger_path), "--top", "0", "--json"])
    pnd = json.loads(capsys.readouterr().out)
    assert len(pnd) > 0

    main([
        "triage", "decide", str(ledger_path), "Gixian Puppeteer", "keep",
        "--reason", "Drain + recursion", "--cache-dir", str(sample_cache), "--json",
    ])
    dec = json.loads(capsys.readouterr().out)
    assert dec["decision"] == "keep"

    main(["triage", "render", str(ledger_path), "--json"])
    ren = json.loads(capsys.readouterr().out)
    assert "Gixian Puppeteer" in ren["markdown"]

    with pytest.raises(SystemExit) as exc:
        main(["triage", "audit", str(ledger_path), "--strict", "--json"])
    assert exc.value.code == 1
    aud = json.loads(capsys.readouterr().out)
    assert aud["clean"] is False


def test_cli_json_reports_stale_cache(sample_cache: Path, capsys: pytest.CaptureFixture[str]):
    mp = sample_cache / "manifest.json"
    m = json.loads(mp.read_text(encoding="utf-8"))
    m["refreshed_at"] = (datetime.datetime.now(datetime.UTC) - datetime.timedelta(days=10)).isoformat()
    mp.write_text(json.dumps(m), encoding="utf-8")

    main(["find", "--cache-dir", str(sample_cache), "--tag", "ramp", "--json"])
    out = json.loads(capsys.readouterr().out)
    assert out["cache_stale"] is True


def test_cli_clean_errors_without_tracebacks(
    sample_cache: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
):
    # discover with no channels
    with pytest.raises(SystemExit) as exc:
        main(["discover", "--cache-dir", str(sample_cache), "--ci", "WUB"])
    assert exc.value.code == 1
    assert "error:" in capsys.readouterr().err

    # find with invalid regex
    with pytest.raises(SystemExit) as exc:
        main(["find", "--cache-dir", str(sample_cache), "--oracle", "[unclosed"])
    assert exc.value.code == 1
    assert "error:" in capsys.readouterr().err

    # invalid --ci and --released-after
    with pytest.raises(SystemExit) as exc:
        main(["find", "--cache-dir", str(sample_cache), "--ci", "notacolor"])
    assert exc.value.code == 1
    assert "Invalid color identity" in capsys.readouterr().err

    with pytest.raises(SystemExit) as exc:
        main(["find", "--cache-dir", str(sample_cache), "--released-after", "01/01/2025"])
    assert exc.value.code == 1
    assert "Invalid date" in capsys.readouterr().err

    # screen with no input and --test-add without --spellbook
    with pytest.raises(SystemExit) as exc:
        main(["screen", "--cache-dir", str(sample_cache)])
    assert exc.value.code == 1
    assert "error:" in capsys.readouterr().err

    with pytest.raises(SystemExit) as exc:
        main(["screen", "--cache-dir", str(sample_cache), "--cards", "Sol Ring", "--test-add", "Ominous Seas"])
    assert exc.value.code == 1
    assert "--test-add requires --spellbook" in capsys.readouterr().err

    # triage audit on missing ledger MUST fail (never false-clean exit 0!)
    with pytest.raises(SystemExit) as exc:
        main(["triage", "audit", str(sample_cache / "missing.json"), "--strict"])
    assert exc.value.code == 1
    assert "not found" in capsys.readouterr().err

    # gaps on a directory (IsADirectoryError -> OSError) -> clean error
    with pytest.raises(SystemExit) as exc:
        main(["gaps", str(sample_cache), "--cache-dir", str(sample_cache)])
    assert exc.value.code == 1
    assert "error:" in capsys.readouterr().err

    # offline refresh (URLError -> OSError) -> clean error
    monkeypatch.setattr(
        refresh_mod.urllib.request,
        "urlopen",
        lambda *a, **kw: (_ for _ in ()).throw(urllib.error.URLError("offline")),
    )
    with pytest.raises(SystemExit) as exc:
        main(["refresh", "--cache-dir", str(sample_cache)])
    assert exc.value.code == 1
    assert "error:" in capsys.readouterr().err

    # negative --top rejected by argparse (exit 2)
    with pytest.raises(SystemExit) as exc:
        main(["find", "--cache-dir", str(sample_cache), "--top", "-1"])
    assert exc.value.code == 2
    capsys.readouterr()
