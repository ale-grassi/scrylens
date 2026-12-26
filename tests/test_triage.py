"""Offline tests for the versioned triage ledger and strict anti-drop audit rules."""
from __future__ import annotations

from pathlib import Path

import pytest

from scrylens import triage


def test_triage_missing_and_malformed_ledger(tmp_path: Path):
    missing = tmp_path / "does_not_exist.json"
    with pytest.raises(FileNotFoundError):
        triage.load_ledger(missing, must_exist=True)

    bad = tmp_path / "bad.json"
    bad.write_text("[1, 2, 3]", encoding="utf-8")
    with pytest.raises(ValueError, match="Malformed triage ledger"):
        triage.load_ledger(bad, must_exist=True)


def test_triage_extract_skips_errors_and_keeps_omitted_structured():
    extracted = triage.extract_candidate_names({
        "candidates": [
            {"name": "Ominous Seas"},
            {"name": "Not A Real Card", "error": "not found in local oracle-cards.json"},
        ]
    })
    assert [c["name"] for c in extracted] == ["Ominous Seas"]

    extracted_disc = triage.extract_candidate_names({
        "top": [{"name": "Gixian Puppeteer"}],
        "structured_omitted_from_top": [{"name": "Ominous Seas"}],
    })
    assert [c["name"] for c in extracted_disc] == ["Gixian Puppeteer", "Ominous Seas"]


def test_triage_unknown_pool_size_and_failed_sources_fail_audit():
    ledger = {"updated_at": None, "gaps": {}, "cards": {}}
    # 50 pending cards with pool_size=None (e.g. `screen --json`) MUST fail audit!
    triage.ingest_candidates(
        ledger,
        [{"name": f"Card {i}"} for i in range(50)],
        gap="screened",
        source="screen:cli",
        pool_size=None,
    )
    aud = triage.audit_ledger(ledger)
    assert aud["clean"] is False
    assert "screened" in aud["unknown_pool_pending"]

    # Recorded failed upstream fetch MUST fail audit until re-ingested cleanly
    ledger2 = {"updated_at": None, "gaps": {}, "cards": {}}
    triage.record_failed_source(ledger2, gap="draw", source="discover:edhrec:tags/draw", error="HTTP 503")
    aud2 = triage.audit_ledger(ledger2)
    assert aud2["clean"] is False
    assert "draw" in aud2["failed_sources"]

    # Re-ingesting that source clears the recorded failure
    triage.ingest_candidates(ledger2, [{"name": "Ominous Seas"}], gap="draw", source="discover:edhrec:tags/draw", pool_size=1)
    triage.set_decision(ledger2, "Ominous Seas", "keep", "2-MV draw payoff")
    assert triage.audit_ledger(ledger2)["clean"] is True


def test_triage_combined_partial_runs_and_dfc_rename_resolve_truncation(tmp_path: Path):
    lp = tmp_path / "triage.json"
    ledger = triage.load_ledger(lp)

    # Partial run 1 under short MDFC front-face name
    triage.ingest_candidates(ledger, [{"name": "Sink into Stupor"}], gap="rem", source="find:A", pool_size=2)
    assert not triage.audit_ledger(ledger)["clean"]

    # Partial run 2 adds the second card + canonicalizes DFC name -> combined coverage = 2/2 -> resolves truncation!
    triage.ingest_candidates(ledger, [{"name": "Witch Enchanter"}], gap="rem", source="find:A", pool_size=2)
    triage.ingest_candidates(
        ledger,
        [{"name": "Sink into Stupor // Soporific Springs"}],
        gap="rem",
        source="screen:B",
        pool_size=1,
    )
    triage.set_decision(ledger, "Sink into Stupor", "keep", "MDFC bounce spell")
    triage.set_decision(ledger, "Witch Enchanter", "keep", "MDFC disenchant creature")
    triage.save_ledger(lp, ledger)

    reloaded = triage.load_ledger(lp, must_exist=True)
    assert triage.audit_ledger(reloaded)["clean"] is True


def test_triage_run_scoped_large_pool_acknowledgement():
    ledger = {"updated_at": None, "gaps": {}, "cards": {}}
    triage.ingest_candidates(ledger, [{"name": "Card A"}], gap="broad", source="discover:concept", pool_size=120)
    triage.set_decision(ledger, "Card A", "keep", "Strong synergy")
    assert not triage.audit_ledger(ledger)["clean"]

    triage.acknowledge_large_pool(ledger, gap="broad", source="discover:concept", reason="Top 1 reviewed; tail irrelevant")
    assert triage.audit_ledger(ledger)["clean"] is True

    # A new Run 2 on the same (gap, source) MUST NOT be pre-approved
    triage.ingest_candidates(ledger, [{"name": "Card B"}], gap="broad", source="discover:concept", pool_size=140)
    triage.set_decision(ledger, "Card B", "reject", "Too slow at 6 MV")
    aud = triage.audit_ledger(ledger)
    assert not aud["clean"]
    assert "broad" in aud["unread_large_pools"]


def test_triage_boilerplate_and_markdown_escaping():
    ledger = {"updated_at": None, "gaps": {}, "cards": {}}
    triage.set_decision(ledger, "Card | A", "keep", "Line 1\nLine 2 | pipe", gap="g|1")
    md = triage.render_markdown(ledger)
    assert r"Card \| A" in md
    assert r"Line 1 Line 2 \| pipe" in md
    assert r"g\|1" in md

    for i in range(5):
        triage.set_decision(ledger, f"Card {i}", "reject", "too slow")
    aud = triage.audit_ledger(ledger)
    assert "too slow" in aud["boilerplate_reasons"]
