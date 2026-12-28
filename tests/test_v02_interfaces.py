"""Comprehensive offline tests for scrylens v0.2.0 interfaces: Engine, Models, SDK, Deck URLs, Render, CLI, MCP, and SLPK Pack."""
from __future__ import annotations

import asyncio
import copy
import json
import re
import subprocess
import sys
import urllib.error
from pathlib import Path
from typing import Any

import pytest

from scrylens import (
    CardHit,
    CheckResult,
    DiscoveryResult,
    FindResult,
    GapReport,
    Record,
    ScreenResult,
    Scrylens,
    ScrylensEngine,
    SimilarResult,
    StatusResult,
    TagMatch,
    UpgradeResult,
    decode_deck_fragment,
    encode_deck_fragment,
    is_deck_url,
    resolve_color_identity_alias,
    resolve_deck,
)
from scrylens import deck_sources as ds_mod
from scrylens import mcp_server as mcp_mod
from scrylens import render as render_mod
from scrylens.cli import main


# ------------------------------------------------------------------ Color identity aliases
def test_color_identity_aliases():
    assert resolve_color_identity_alias("esper") == "WUB"
    assert resolve_color_identity_alias("Dimir") == "UB"
    assert resolve_color_identity_alias("sultai") == "UBG"
    assert resolve_color_identity_alias("five-color") == "WUBRG"
    assert resolve_color_identity_alias("5c") == "WUBRG"
    assert resolve_color_identity_alias("colorless") == "C"
    assert resolve_color_identity_alias("wub") == "wub"


# ------------------------------------------------------------------ Record models & key-drift check
def test_record_model_semantics_and_collision_guard():
    class Sample(Record):
        name: str
        score: float | None

    rec = Sample.from_dict({"name": "Sol Ring"})
    assert rec.name == "Sol Ring"
    assert rec["name"] == "Sol Ring"
    assert rec.score is None
    rec.score = 0.75
    assert rec["score"] == 0.75
    assert json.loads(json.dumps(rec)) == {"name": "Sol Ring", "score": 0.75}
    assert copy.deepcopy(rec) == rec

    with pytest.raises(AttributeError):
        _ = rec.not_a_field

    with pytest.raises(TypeError, match="collides"):
        class BadRecord(Record):
            items: list[str]


def test_model_key_drift_against_all_client_outputs(sample_cache: Path, sample_deck: Path):
    """Every key emitted by Scrylens methods must be declared on its Record model (zero schema drift)."""
    client = Scrylens(cache_dir=sample_cache, load_dense=False)

    st = client.status()
    assert isinstance(st, StatusResult)
    assert set(st.keys()) <= StatusResult._declared_fields

    fn = client.find(tags=["draw-matters"], ci="esper")
    assert isinstance(fn, FindResult)
    assert set(fn.keys()) <= FindResult._declared_fields
    assert fn.top is fn["top"]
    assert len(fn.top) > 0
    for hit in fn.top:
        assert isinstance(hit, CardHit)
        assert set(hit.keys()) <= CardHit._declared_fields

    dc = client.ask("whenever you draw your second card each turn each opponent loses life", ci="esper")
    assert isinstance(dc, DiscoveryResult)
    assert set(dc.keys()) <= DiscoveryResult._declared_fields
    for hit in dc.top:
        assert isinstance(hit, CardHit)
        assert set(hit.keys()) <= CardHit._declared_fields

    sm = client.similar("Gixian Puppeteer", ci="esper", top=3)
    assert isinstance(sm, SimilarResult)
    assert set(sm.keys()) <= SimilarResult._declared_fields
    for hit in sm.top:
        assert isinstance(hit, CardHit)
        assert set(hit.keys()) <= CardHit._declared_fields

    gp = client.gaps(sample_deck)
    assert isinstance(gp, GapReport)
    assert set(gp.keys()) <= GapReport._declared_fields

    ck = client.check(sample_deck)
    assert isinstance(ck, CheckResult)
    assert set(ck.keys()) <= CheckResult._declared_fields
    assert ck.ok is True

    up = client.upgrade(sample_deck, per_gap=3, top_synergy=5)
    assert isinstance(up, UpgradeResult)
    assert set(up.keys()) <= UpgradeResult._declared_fields
    assert len(up.synergy_picks) > 0

    sc = client.screen(["Ominous Seas", "Black Lotus"])
    assert isinstance(sc, ScreenResult)
    assert set(sc.keys()) <= ScreenResult._declared_fields
    for hit in sc.candidates:
        assert isinstance(hit, CardHit)
        assert set(hit.keys()) <= CardHit._declared_fields

    tgs = client.tags("draw")
    assert all(isinstance(t, TagMatch) and set(t.keys()) <= TagMatch._declared_fields for t in tgs)
    exp = client.expand_tag("draw-matters")
    assert "second-draw-matters" in exp["descendants"]


# ------------------------------------------------------------------ Engine warmup, non-legal cards & auto-reload
def test_engine_warm_reuse_nonlegal_lookup_and_auto_reload(sample_cache: Path):
    eng = ScrylensEngine(cache_dir=sample_cache, load_dense=False)
    sidx1, by_name1, _ = eng.ensure_ready()
    sidx2, by_name2, _ = eng.ensure_ready()
    assert sidx1 is sidx2
    assert by_name1 is by_name2

    # Non-Commander-legal card (Black Lotus) is present in all_by_name, NOT treated as missing
    assert "Black Lotus" in by_name1
    assert by_name1["Black Lotus"]["legalities"]["commander"] == "banned"

    client = Scrylens(cache_dir=sample_cache, load_dense=False).warm()
    banned_deck = "Commander\n1 Tymna the Weaver\n1 Sakashima of a Thousand Faces\n\nDeck\n1 Black Lotus\n97 Island\n"
    chk = client.check(banned_deck)
    assert chk.ok is False
    assert chk.missing_from_oracle == []
    assert any("not Commander-legal" in iss and "Black Lotus" in iss for iss in chk.legality_issues)

    # Touch manifest.json with different size -> engine auto-reloads
    mp = sample_cache / "manifest.json"
    mp.write_text(mp.read_text(encoding="utf-8") + "\n   ", encoding="utf-8")
    sidx3, _, _ = eng.ensure_ready()
    assert sidx3 is not sidx1


def test_triage_handle_roundtrip(sample_cache: Path):
    client = Scrylens(cache_dir=sample_cache, load_dense=False)
    ledger = sample_cache / "sdk_triage.json"
    th = client.triage(ledger)

    res = client.find(tags=["second-draw-matters"], ci="esper")
    ing = th.ingest(res, gap="draw_payoff", source="find:second_draw")
    assert ing["added"] > 0
    pend = th.pending(gap="draw_payoff")
    assert len(pend) == ing["added"]

    dec = th.decide("Gixian Puppeteer", "keep", reason="Drain + recursion", gap="draw_payoff")
    assert dec["decision"] == "keep"
    aud = th.audit()
    assert "clean" in aud
    md = th.render()
    assert "Gixian Puppeteer" in md


# ------------------------------------------------------------------ Universal deck sources, SSRF, caching & fragments
def test_deck_url_validation_and_ssrf_guards():
    assert is_deck_url("https://archidekt.com/decks/12345/my-deck")
    assert is_deck_url("https://www.moxfield.com/decks/AbCdEf1234")
    assert not is_deck_url("decklist.txt")

    prov, did, api = ds_mod._parse_remote_deck_url("https://archidekt.com/decks/12345/some-slug")
    assert (prov, did, api) == ("archidekt", "12345", "https://archidekt.com/api/decks/12345/")

    prov2, did2, api2 = ds_mod._parse_remote_deck_url("https://www.moxfield.com/decks/AbCd_1234")
    assert (prov2, did2, api2) == ("moxfield", "AbCd_1234", "https://api2.moxfield.com/v3/decks/all/AbCd_1234")

    # Reject non-HTTPS, unknown hosts, bad paths
    with pytest.raises(ValueError, match="HTTPS"):
        ds_mod._parse_remote_deck_url("http://archidekt.com/decks/12345")
    with pytest.raises(ValueError, match="Unsupported deck URL host"):
        ds_mod._parse_remote_deck_url("https://169.254.169.254/latest/meta-data")
    with pytest.raises(ValueError, match="Unrecognized Archidekt"):
        ds_mod._parse_remote_deck_url("https://archidekt.com/users/12345")

    # Cross-host redirect refused
    handler = ds_mod._SameHostRedirectHandler("archidekt.com")
    with pytest.raises(ValueError, match="cross-host redirect"):
        handler.redirect_request(None, None, 302, "Found", {}, "https://evil.example/steal")


def test_archidekt_moxfield_parsing_cache_and_403(sample_cache: Path, monkeypatch: pytest.MonkeyPatch):
    arch_payload = {
        "name": "Esper Draw",
        "categories": [
            {"name": "Commander", "includedInDeck": True},
            {"name": "Maybeboard", "includedInDeck": False},
            {"name": "CustomCut", "includedInDeck": False},
        ],
        "cards": [
            {"quantity": 1, "categories": ["Commander"], "card": {"oracleCard": {"name": "Tymna the Weaver"}}},
            {"quantity": 1, "categories": ["Commander"], "card": {"oracleCard": {"name": "Sakashima of a Thousand Faces"}}},
            {"quantity": 1, "categories": ["Ramp"], "card": {"oracleCard": {"name": "Sol Ring"}}},
            {"quantity": 1, "categories": ["CustomCut"], "card": {"oracleCard": {"name": "Black Lotus"}}},
            {"quantity": 1, "deletedAt": "2026-01-01T00:00:00Z", "categories": ["Draw"], "card": {"oracleCard": {"name": "Ominous Seas"}}},
            {"quantity": 3, "categories": ["Land"], "card": {"oracleCard": {"name": "Island"}}},
        ],
    }
    calls = {"n": 0}

    def fake_fetch(url: str, *, provider: str) -> dict[str, Any]:
        calls["n"] += 1
        assert provider == "archidekt"
        return arch_payload

    monkeypatch.setattr(ds_mod, "_fetch_bounded_json", fake_fetch)
    ds_mod._DECK_MEMO.clear()

    d1 = resolve_deck("https://archidekt.com/decks/999001/esper", cache_dir=sample_cache)
    assert d1.title == "Esper Draw"
    assert d1.commanders == ["Tymna the Weaver", "Sakashima of a Thousand Faces"]
    assert len(d1.mainboard) == 4  # Sol Ring + 3 Islands (CustomCut & deletedAt excluded!)
    assert calls["n"] == 1

    # Second call hits cache (no extra network call)
    d2 = resolve_deck("https://archidekt.com/decks/999001/esper", cache_dir=sample_cache)
    assert d2.commanders == d1.commanders
    assert calls["n"] == 1

    # refresh=True bypasses cache
    _ = resolve_deck("https://archidekt.com/decks/999001/esper", cache_dir=sample_cache, refresh=True)
    assert calls["n"] == 2

    # Moxfield parser
    mox_payload = {
        "name": "Mox Esper",
        "boards": {
            "commanders": {"cards": {"a": {"quantity": 1, "card": {"name": "Tymna the Weaver"}}}},
            "mainboard": {"cards": {"b": {"quantity": 2, "card": {"name": "Island"}}}},
        },
    }
    dm = ds_mod._parse_moxfield_json(mox_payload, url="https://www.moxfield.com/decks/AbCdEf12")
    assert dm.commanders == ["Tymna the Weaver"]
    assert len(dm.mainboard) == 2


def test_fetch_bounded_json_403_and_size_cap(monkeypatch: pytest.MonkeyPatch):
    # Moxfield 403 gives friendly stdin fallback message
    class _FakeOpener:
        def open(self, req, timeout=15):
            raise urllib.error.HTTPError(req.full_url, 403, "Forbidden", {}, None)

    monkeypatch.setattr(ds_mod.urllib.request, "build_opener", lambda *a: _FakeOpener())
    with pytest.raises(RuntimeError, match="scrylens check -"):
        ds_mod._fetch_bounded_json("https://api2.moxfield.com/v3/decks/all/AbCdEf12", provider="moxfield")

    # >10 MB payload cap enforced
    class _HugeResp:
        def __init__(self):
            self.sent = 0
        def __enter__(self):
            return self
        def __exit__(self, *a):
            return False
        def read(self, n):
            if self.sent > ds_mod.MAX_REMOTE_DECK_BYTES + 1024:
                return b""
            self.sent += n
            return b"a" * n

    class _HugeOpener:
        def open(self, req, timeout=15):
            return _HugeResp()

    monkeypatch.setattr(ds_mod.urllib.request, "build_opener", lambda *a: _HugeOpener())
    with pytest.raises(RuntimeError, match="10 MB cap"):
        ds_mod._fetch_bounded_json("https://archidekt.com/api/decks/12345/", provider="archidekt")


def test_stdin_and_deck_fragment_roundtrip():
    txt = "Commander\n1 Tymna the Weaver\n\nDeck\n1 Sol Ring\n2 Island\n"
    d = resolve_deck("-", stdin_text=txt)
    assert d.source == "<stdin>"
    assert d.commanders == ["Tymna the Weaver"]
    assert len(d.mainboard) == 3

    frag = encode_deck_fragment(d)
    decoded = decode_deck_fragment(frag)
    d_back = resolve_deck(decoded)
    assert d_back.commanders == d.commanders
    assert d_back.mainboard == d.mainboard


def test_decklist_security_and_category_edge_cases(sample_cache: Path):
    # Excessive card quantity rejected immediately (no OOM/hang)
    with pytest.raises(ValueError, match="Invalid card quantity"):
        resolve_deck("Commander\n1 Tymna the Weaver\n\nDeck\n999999999 Sol Ring\n")
    with pytest.raises(ValueError, match="Invalid card quantity"):
        resolve_deck("Commander\n1 Tymna the Weaver\n\nDeck\n0 Sol Ring\n")

    # `[Commander Protection]` MUST NOT be treated as a Commander
    d = resolve_deck(
        "1x Tymna the Weaver [Commander{top}]\n"
        "1x Teferi's Protection [Commander Protection]\n"
        "1x Sol Ring [Ramp]\n"
    )
    assert d.commanders == ["Tymna the Weaver"]
    assert [nm for nm, _ in d.mainboard] == ["Teferi's Protection", "Sol Ring"]

    # Moxfield MTGO export (`SIDEBOARD:` + blank line + trailing commander), ManaBox `[CREATURES]`, Deckstats `#!Commander`
    dm = resolve_deck("1 Sol Ring\n1 Arcane Signet\n\nSIDEBOARD:\n1 The One Ring\n\n1 Kaalia of the Vast\n")
    assert dm.commanders == ["Kaalia of the Vast"]
    assert [nm for nm, _ in dm.mainboard] == ["Sol Ring", "Arcane Signet"]

    dmb = resolve_deck("[COMMANDER]\n1 Kaalia of the Vast (2X2) 235\n[CREATURES]\n1 Avacyn, Angel of Hope\n[ARTIFACTS]\n1 Sol Ring\n[SIDEBOARD]\n1 The One Ring\n")
    assert dmb.commanders == ["Kaalia of the Vast"]
    assert [nm for nm, _ in dmb.mainboard] == ["Avacyn, Angel of Hope", "Sol Ring"]

    dds = resolve_deck("1 Kaalia of the Vast #!Commander\n1 Sol Ring\n")
    assert dds.commanders == ["Kaalia of the Vast"]
    assert [nm for nm, _ in dds.mainboard] == ["Sol Ring"]

    # Archidekt JSON also does not treat "Commander Protection" as a commander
    arch = {
        "name": "Cat Test",
        "categories": [],
        "cards": [
            {"quantity": 1, "categories": ["Commander"], "card": {"oracleCard": {"name": "Tymna the Weaver"}}},
            {"quantity": 1, "categories": ["Commander Protection"], "card": {"oracleCard": {"name": "Teferi's Protection"}}},
        ],
    }
    da = ds_mod._parse_archidekt_json(arch, url="https://archidekt.com/decks/1")
    assert da.commanders == ["Tymna the Weaver"]
    assert [nm for nm, _ in da.mainboard] == ["Teferi's Protection"]

    # Pasted text deck omits `<text>` from suggested_command
    client = Scrylens(cache_dir=sample_cache, load_dense=False)
    gp = client.gaps("Commander\n1 Tymna the Weaver\n\nDeck\n99 Island\n")
    for g in gp.gaps:
        if g.get("suggested_command"):
            assert "<text>" not in g["suggested_command"]
            assert "<stdin>" not in g["suggested_command"]

    # `--per-gap 0` returns empty candidates rather than dumping entire card DB
    up = client.upgrade("Commander\n1 Tymna the Weaver\n\nDeck\n99 Island\n", per_gap=0, top_synergy=0)
    assert all(len(g["candidates"]) == 0 for g in up.gap_upgrades)
    assert up.synergy_picks == []
    assert up.sleeper_picks == []
    assert up.new_release_picks == []


# ------------------------------------------------------------------ Rich & Plain terminal rendering + new CLI commands
def test_render_modes_and_rich_markup_escaping(sample_cache: Path, sample_deck: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]):
    monkeypatch.delenv("NO_COLOR", raising=False)
    monkeypatch.setattr(sys.stdout, "isatty", lambda: False)
    assert render_mod.use_rich_output() is False

    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    assert render_mod.use_rich_output() is True
    assert render_mod.use_rich_output(force_plain=True) is False
    monkeypatch.setenv("NO_COLOR", "1")
    assert render_mod.use_rich_output() is False
    monkeypatch.delenv("NO_COLOR", raising=False)

    # Exercise rich renderers with [bracketed] text to verify markup escaping never crashes
    client = Scrylens(cache_dir=sample_cache, load_dense=False)
    fn = client.find(tags=["draw-matters"], ci="esper")
    rows = [dict(r) for r in fn.top]
    rows[0]["oracle"] = "Draw [a card] and [bold]don't crash[/bold]"
    render_mod.render_card_rows_rich("Test [title]", rows, mode="find", show_tags=True)
    render_mod.render_gaps_rich(dict(client.gaps(sample_deck)))
    render_mod.render_check(dict(client.check(sample_deck)), plain=False)
    render_mod.render_upgrade(dict(client.upgrade(sample_deck, per_gap=2, top_synergy=3)), plain=False)
    out = re.sub(r"\x1b\[[0-9;]*m", "", capsys.readouterr().out)
    assert "Test [title]" in out


def test_cli_v02_shortcuts_ask_check_upgrade_open(
    sample_cache: Path,
    sample_deck: Path,
    capsys: pytest.CaptureFixture[str],
):
    # ask with color alias 'esper'
    main(["ask", "second card each turn loses life", "--ci", "esper", "--cache-dir", str(sample_cache), "--json"])
    ask_out = json.loads(capsys.readouterr().out)
    assert ask_out["shown"] > 0

    # check passing deck (exit 0)
    main(["check", str(sample_deck), "--cache-dir", str(sample_cache), "--json"])
    chk_out = json.loads(capsys.readouterr().out)
    assert chk_out["ok"] is True

    # check banned deck (exit 1)
    bad_deck = sample_cache / "bad_deck.txt"
    bad_deck.write_text("Commander\n1 Tymna the Weaver\n\nDeck\n1 Black Lotus\n98 Island\n", encoding="utf-8")
    with pytest.raises(SystemExit) as exc:
        main(["check", str(bad_deck), "--cache-dir", str(sample_cache), "--json"])
    assert exc.value.code == 1
    bad_out = json.loads(capsys.readouterr().out)
    assert bad_out["ok"] is False

    # upgrade shortcut
    main(["upgrade", str(sample_deck), "--per-gap", "2", "--top", "4", "--cache-dir", str(sample_cache), "--json"])
    upg_out = json.loads(capsys.readouterr().out)
    assert upg_out["color_identity"] == "WUB"
    assert len(upg_out["synergy_picks"]) > 0

    # open --no-browser produces valid #deck= URL
    main(["open", str(sample_deck), "--no-browser", "--json"])
    op_out = json.loads(capsys.readouterr().out)
    assert "#deck=" in op_out["url"]
    frag = op_out["url"].split("#deck=", 1)[1]
    assert "Tymna the Weaver" in decode_deck_fragment(frag)


# ------------------------------------------------------------------ MCP Server tests
@pytest.mark.skipif(not mcp_mod.has_mcp(), reason="optional `mcp` extra not installed")
def test_mcp_server_tools_and_regex_guard(sample_cache: Path, sample_deck: Path):
    ledger = sample_cache / "mcp_ledger.json"
    server = mcp_mod.build_mcp_server(
        cache_dir=sample_cache,
        ledger_path=ledger,
        load_dense=False,
        warm_in_background=False,
    )

    async def _exercise():
        tools = await server.list_tools()
        names = {t.name for t in tools}
        expected = {
            "scrylens_status",
            "scrylens_tags",
            "scrylens_discover",
            "scrylens_find",
            "scrylens_similar",
            "scrylens_gaps",
            "scrylens_upgrade",
            "scrylens_screen",
            "scrylens_triage_read",
            "scrylens_triage_decide",
        }
        assert expected <= names

        def _extract(res: Any) -> dict[str, Any]:
            assert not getattr(res, "isError", False), f"Tool returned error: {res}"
            if getattr(res, "structuredContent", None) is not None:
                return res.structuredContent
            return json.loads(res.content[0].text)

        st = _extract(await server.call_tool("scrylens_status", {}))
        assert st["files"]["oracle_cards"] is True

        tg = _extract(await server.call_tool("scrylens_tags", {"query": "draw"}))
        assert any(t["slug"] == "draw-matters" for t in tg["tags"])

        dc = _extract(
            await server.call_tool(
                "scrylens_discover",
                {"concept": "whenever you draw your second card each turn", "ci": "esper", "top": 5},
            )
        )
        assert dc["shown"] > 0

        fn = _extract(await server.call_tool("scrylens_find", {"tags": ["draw-matters"], "ci": "esper", "top": 5}))
        assert fn["total_matches"] > 0

        sm = _extract(await server.call_tool("scrylens_similar", {"cards": ["Gixian Puppeteer"], "ci": "esper", "top": 3}))
        assert len(sm["top"]) == 3

        gp = _extract(await server.call_tool("scrylens_gaps", {"deck": sample_deck.read_text(encoding="utf-8")}))
        assert gp["color_identity"] == "WUB"

        dec = _extract(
            await server.call_tool(
                "scrylens_triage_decide",
                {"card": "Ominous Seas", "decision": "keep", "reason": "Kraken payoff"},
            )
        )
        assert dec["decision"] == "keep"

        # Safe regexes ending in quantified groups or unquantified alternations MUST succeed
        for safe_rx in (r"loses (\d+)", r"(create .*token)", r"(?:draw|discard) a card"):
            ok_fn = _extract(await server.call_tool("scrylens_find", {"oracle_regex": safe_rx, "ci": "esper", "top": 5}))
            assert "total_matches" in ok_fn

        # Regex >200 chars, nested quantifiers, AND quantified alternations blocked cleanly via ToolError
        for bad_rx, msg_frag in [
            ("a" * 201, "200-character"),
            (r"(\w+)+$", "Unsafe regex"),
            (r"(?:\w|\w)+!!", "Unsafe regex"),
        ]:
            try:
                bad = await server.call_tool("scrylens_find", {"oracle_regex": bad_rx})
                assert getattr(bad, "isError", False) is True
                assert msg_frag in bad.content[0].text
            except Exception as exc:  # noqa: BLE001
                assert msg_frag in str(exc)

        # Local file paths and '-' stdin MUST be blocked over MCP (never read host files!)
        secret_file = sample_cache / "secret.env"
        secret_file.write_text("API_KEY=super_secret_token_123\n", encoding="utf-8")
        for forbidden_deck in (str(secret_file), "-"):
            try:
                bad_d = await server.call_tool("scrylens_gaps", {"deck": forbidden_deck})
                assert getattr(bad_d, "isError", False) is True
                assert "super_secret_token_123" not in bad_d.content[0].text
            except Exception as exc:  # noqa: BLE001
                assert "super_secret_token_123" not in str(exc)

        # Invalid enum sort rejected by schema validation
        try:
            bad_sort = await server.call_tool("scrylens_discover", {"concept": "draw", "sort": "banana"})
            assert getattr(bad_sort, "isError", False) is True
        except Exception as exc:  # noqa: BLE001
            assert "banana" in str(exc) or "validation" in str(exc).lower() or "Error" in str(exc)

    asyncio.run(_exercise())


@pytest.mark.skipif(not mcp_mod.has_mcp(), reason="optional `mcp` extra not installed")
def test_mcp_stdio_stdout_purity(sample_cache: Path):
    """Real subprocess stdio JSON-RPC initialize check: stdout MUST contain pure JSON-RPC only."""
    proc = subprocess.Popen(
        [sys.executable, "-m", "scrylens", "mcp", "--cache-dir", str(sample_cache), "--no-dense"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdin is not None and proc.stdout is not None
    req = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-03-26",
            "capabilities": {},
            "clientInfo": {"name": "pytest", "version": "0.1"},
        },
    }
    try:
        proc.stdin.write(json.dumps(req) + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()

    resp = json.loads(line)
    assert resp["jsonrpc"] == "2.0"
    assert resp["id"] == 1
    assert resp["result"]["serverInfo"]["name"] == "scrylens"


# ------------------------------------------------------------------ Binary SLPK pack builder
def test_slpk_pack_builder_and_bundle(sample_cache: Path, tmp_path: Path):
    repo_root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(repo_root / "web"))
    try:
        import pack_builder  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)

    raw, meta = pack_builder.build_pack_bytes(cache_dir=sample_cache)
    assert raw[:4] == b"SLPK"
    assert meta["n_cards"] >= 15
    assert meta["n_tags"] >= 8
    assert meta["n_nonlegal"] >= 1  # Black Lotus is recorded in nonlegal list

    out_dir = tmp_path / "dist"
    out_dir.mkdir(parents=True, exist_ok=True)
    # Pre-existing Vite-built index.html must be preserved (never overwritten by pack_builder)
    sentinel_html = "<!doctype html><div id='root'>vite-built</div>\n"
    (out_dir / "index.html").write_text(sentinel_html, encoding="utf-8")

    manifest = pack_builder.build_site_bundle(out_dir, cache_dir=sample_cache, web_src_dir=repo_root / "web")
    assert (out_dir / manifest["pack_file"]).exists()
    assert (out_dir / "manifest.json").exists()
    assert (out_dir / "worker.js").exists()
    assert (out_dir / "sample-deck.txt").exists()
    assert (out_dir / "index.html").read_text(encoding="utf-8") == sentinel_html

    # Bundled sample deck must parse cleanly to exactly 100 cards
    sample_d = resolve_deck(repo_root / "web" / "public" / "sample-deck.txt")
    assert len(sample_d.commanders) == 2
    assert len(sample_d.all_card_names) == 100


def test_python_to_rust_wasm_golden_parity(sample_cache: Path, sample_deck: Path, tmp_path: Path):
    """If scrylens_wasm.wasm and node are present, verify Python SLPK -> Rust WASM round-trip parity."""
    import shutil

    repo_root = Path(__file__).resolve().parents[1]
    wasm_path = repo_root / "wasm" / "target" / "wasm32-unknown-unknown" / "release" / "scrylens_wasm.wasm"
    node_bin = shutil.which("node")
    if not wasm_path.exists() or not node_bin:
        pytest.skip("compiled scrylens_wasm.wasm or node not available in this environment")

    sys.path.insert(0, str(repo_root / "web"))
    try:
        import pack_builder  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)

    raw_pack, py_meta = pack_builder.build_pack_bytes(cache_dir=sample_cache)
    pack_file = tmp_path / "sample.slpk"
    pack_file.write_bytes(raw_pack)

    py_client = Scrylens(cache_dir=sample_cache, load_dense=False)
    py_disc = py_client.ask("whenever you draw your second card each turn each opponent loses life", ci="esper", top=5)
    py_gaps = py_client.gaps(sample_deck)

    # Save deterministic offline EDHREC pages into cache so Python & WASM run identical EDHREC inputs
    # Smuggler's Share is Commander-legal White (in the pack, filtered out by `ci="dimir"` BEFORE `edhrec_top=2`)
    edh_dir = sample_cache / "edhrec"
    edh_dir.mkdir(parents=True, exist_ok=True)
    edh_fixture = {
        "container": {
            "json_dict": {
                "cardlists": [
                    {
                        "header": "High Synergy Cards",
                        "cardviews": [
                            {"name": "Smuggler's Share", "synergy": 0.90, "lift": 4.0, "num_decks": 900},
                            {"name": "Gixian Puppeteer", "synergy": 0.42, "lift": 1.85, "num_decks": 1200},
                            {"name": "Ominous Seas", "synergy": 0.35, "lift": 1.50, "num_decks": 850},
                            {"name": "Slitherwisp", "synergy": 0.25, "lift": 1.20, "num_decks": 600},
                        ],
                    }
                ]
            }
        }
    }
    edh_fixture_2 = {
        "container": {
            "json_dict": {
                "cardlists": [
                    {
                        "header": "Theme Cards",
                        "cardviews": [
                            {"name": "Ominous Seas", "synergy": 0.55, "lift": 2.1, "num_decks": 1500},
                            {"name": "Slitherwisp", "synergy": 0.40, "lift": 1.6, "num_decks": 700},
                        ],
                    }
                ]
            }
        }
    }
    (edh_dir / "commanders__dimir-test.json").write_text(json.dumps(edh_fixture), encoding="utf-8")
    (edh_dir / "tags__draw-test.json").write_text(json.dumps(edh_fixture_2), encoding="utf-8")
    py_edh = py_client.discover(
        edhrec_pages=["commanders/dimir-test", "commanders/dimir-test"],  # duplicate page must not double weight
        ci="dimir",
        edhrec_top=2,
        pop_tiebreak_weight=0.0,
        top=5,
    )
    py_edh_multi = py_client.discover(
        edhrec_pages=["commanders/dimir-test", "tags/draw-test"],
        ci="dimir",
        edhrec_top=3,
        top=5,
    )
    py_filt = py_client.find(ci="esper", mv_min=2, mv_max=4, power_min=2, power_max=4, not_types=["land"], top=20)

    js_probe = r"""
const fs = require("fs");
(async () => {
  const wasmBytes = fs.readFileSync(process.argv[1]);
  const packBytes = fs.readFileSync(process.argv[2]);
  const deckText = fs.readFileSync(process.argv[3], "utf8");
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const w = instance.exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function callRaw(fnName, buf) {
    const ptr = w.alloc(buf.length);
    new Uint8Array(w.memory.buffer, ptr, buf.length).set(buf);
    const rc = w[fnName](ptr, buf.length);
    w.dealloc(ptr, buf.length);
    const out = new Uint8Array(w.memory.buffer, w.out_ptr(), w.out_len()).slice();
    return { rc, data: JSON.parse(dec.decode(out)) };
  }
  function callJson(fnName, obj) {
    return callRaw(fnName, enc.encode(JSON.stringify(obj)));
  }

  const meta = callRaw("load_pack", packBytes);
  const idxRc = w.build_index();
  const idx = JSON.parse(dec.decode(new Uint8Array(w.memory.buffer, w.out_ptr(), w.out_len()).slice()));
  const disc = callJson("discover", { concept: "whenever you draw your second card each turn each opponent loses life", ci: "esper", top: 5 });
  const sim = callJson("similar", { like: ["Gixian Puppeteer"], ci: "esper", top: 3 });
  const gaps = callJson("gaps", { deck: deckText });
  const bannedGaps = callJson("gaps", { deck: "Commander\n1 Tymna the Weaver\n\nDeck\n1 Black Lotus\n98 Island\n" });
  const accentedFoil = callJson("gaps", { deck: "Commander\n1 Tymna the Weaver\n\nDeck\n1 Nazgûl *F*\n1 Dandân *F*\n97 Island\n" });
  const edhPage1 = {
    page: "commanders/dimir-test",
    rows: [
      { name: "Smuggler's Share", synergy: 90.0, lift: 4.0, num_decks: 900 },
      { name: "Gixian Puppeteer", synergy: 42.0, lift: 1.85, num_decks: 1200 },
      { name: "Ominous Seas", synergy: 35.0, lift: 1.5, num_decks: 850 },
      { name: "Slitherwisp", synergy: 25.0, lift: 1.2, num_decks: 600 },
    ],
  };
  const edhPage2 = {
    page: "tags/draw-test",
    rows: [
      { name: "Ominous Seas", synergy: 55.0, lift: 2.1, num_decks: 1500 },
      { name: "Slitherwisp", synergy: 40.0, lift: 1.6, num_decks: 700 },
    ],
  };
  const edh = callJson("discover", {
    ci: "dimir",
    edhrec: [edhPage1, edhPage1],
    edhrec_top: 2,
    no_pop_tiebreak: true,
    top: 5,
  });
  const edhMulti = callJson("discover", {
    ci: "dimir",
    edhrec: [edhPage1, edhPage2],
    edhrec_top: 3,
    top: 5,
  });
  const filt = callJson("find", {
    ci: "esper",
    mv_min: 2,
    mv_max: 4,
    power_min: 2,
    power_max: 4,
    not_types: ["land"],
    top: 20,
  });
  const tags = callJson("tags", { query: "draw", limit: 20 });
  console.log(JSON.stringify({ meta, idxRc, idx, disc, sim, gaps, bannedGaps, accentedFoil, edh, edhMulti, filt, tags }));
})();
"""
    proc = subprocess.run(
        [node_bin, "-e", js_probe, str(wasm_path), str(pack_file), str(sample_deck)],
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    out = json.loads(proc.stdout)
    assert out["meta"]["rc"] == 0
    assert out["meta"]["data"]["n_cards"] == py_meta["n_cards"]
    assert out["meta"]["data"]["n_tags"] == py_meta["n_tags"]
    assert out["idxRc"] == 0
    assert out["disc"]["rc"] == 0
    wasm_top_names = [r["name"] for r in out["disc"]["data"]["top"]]
    py_top_names = [r.name for r in py_disc.top]
    assert "Gixian Puppeteer" in wasm_top_names[:3]
    assert set(wasm_top_names[:3]) & set(py_top_names[:3])

    assert out["sim"]["rc"] == 0
    assert len(out["sim"]["data"]["top"]) == 3

    assert out["gaps"]["rc"] == 0
    assert out["gaps"]["data"]["color_identity"] == py_gaps.color_identity
    assert out["gaps"]["data"]["legality_issues"] == []
    assert out["gaps"]["data"]["composition"]["mdfc_lands"] == py_gaps.composition.mdfc_lands
    # Gap ID parity between Python and Rust
    assert {g["id"] for g in out["gaps"]["data"]["gaps"]} == {g["id"] for g in py_gaps.gaps}

    assert out["bannedGaps"]["rc"] == 0
    assert out["bannedGaps"]["data"]["missing_from_oracle"] == []
    assert any("not Commander-legal" in s for s in out["bannedGaps"]["data"]["legality_issues"])

    # Accented foil names must NOT panic WASM!
    assert out["accentedFoil"]["rc"] == 0
    assert "Nazgûl" in out["accentedFoil"]["data"]["missing_from_oracle"]

    assert out["tags"]["rc"] == 0
    assert any(t["slug"] == "draw-matters" for t in out["tags"]["data"])

    # EDHREC RRF parity: legal off-color Smuggler's Share is masked BEFORE edhrec_top=2 cap, and duplicate pages are deduped
    assert out["edh"]["rc"] == 0
    assert "edhrec" in out["edh"]["data"]["channel_groups"]
    wasm_edh_names = [r["name"] for r in out["edh"]["data"]["top"]]
    py_edh_names = [r.name for r in py_edh.top]
    assert wasm_edh_names == py_edh_names == ["Gixian Puppeteer", "Ominous Seas"]
    assert out["edh"]["data"]["top"][0]["rrf_score"] == pytest.approx(py_edh.top[0].rrf_score, abs=1e-4)
    assert out["edh"]["data"]["top"][0]["edhrec_synergy"] == pytest.approx(42.0)
    assert out["edh"]["data"]["top"][0]["edhrec_num_decks"] == 1200
    assert out["edh"]["data"]["top"][0]["edhrec_pages"] == ["commanders/dimir-test"]

    # Multiple EDHREC pages + default playability tiebreak parity
    assert out["edhMulti"]["rc"] == 0
    assert [r["name"] for r in out["edhMulti"]["data"]["top"]] == [r.name for r in py_edh_multi.top]
    om_row = next(r for r in out["edhMulti"]["data"]["top"] if r["name"] == "Ominous Seas")
    assert om_row["edhrec_pages"] == ["commanders/dimir-test", "tags/draw-test"]

    # Remaining WASM filter parity (mv_min, power_min/max, not_types)
    assert out["filt"]["rc"] == 0
    assert {r["name"] for r in out["filt"]["data"]["top"]} == {r.name for r in py_filt.top}


def test_lexicon_polarity_and_same_ability_comma_boundary(sample_cache: Path):
    """Verify MTG slang lexicon, longest-span suppression, free-text polarity, score_tag_query, and CR 603.1."""
    from scrylens import discovery as disc_mod
    from scrylens import lexicon as lex_mod
    from scrylens.tags import OracleTagIndex

    assert lex_mod.infer_query_polarity("whenever you draw your second card each turn opponents lose life") == "you"
    assert lex_mod.infer_query_polarity("whenever a creature you control dies draw a card") == "you"
    assert lex_mod.infer_query_polarity("whenever an opponent draws a card they lose life") == "opponent"
    assert lex_mod.infer_query_polarity("whenever an opponent\u2019s creature dies") == "opponent"
    assert lex_mod.infer_query_polarity("opponents can\u2019t gain life") == "opponent"
    assert lex_mod.infer_query_polarity("punish opponents for having many cards in hand") == "opponent"
    assert lex_mod.infer_query_polarity("whenever you draw, whenever an opponent draws") is None
    assert lex_mod.infer_query_polarity("asymmetric board wipe") is None

    # Comma-boundary regression: effect-clause "you" must NEVER trigger a `trigger_subject="you"` match!
    tag_idx = OracleTagIndex([])
    pairs_you = disc_mod._collect_same_ability_pairs(
        ability_match_pairs=None,
        tags_all=["draw-matters"],
        any_tag_groups=[["lifegain"]],
        oracle_regexes=None,
        trigger_subject="you",
        tag_idx=tag_idx,
    )
    assert not disc_mod.has_same_ability_fit(
        "Whenever an opponent draws a card, you gain 1 life.",
        pairs_you,
    )
    assert disc_mod.has_same_ability_fit(
        "Whenever you draw a card, you gain 1 life.",
        pairs_you,
    )

    # Longest-span non-overlapping suppression + blocked unigram alias ("counter" -> not counterspell)
    tiny_tags = OracleTagIndex([
        {"id": "1", "slug": "flicker", "aliases": [], "description": "Exile and return", "oracle_ids": []},
        {"id": "2", "slug": "rule-of-law", "aliases": [], "description": "Limit spells", "oracle_ids": []},
        {"id": "3", "slug": "hate-lifegain", "aliases": [], "description": "Stop lifegain", "oracle_ids": []},
        {"id": "4", "slug": "lifegain", "aliases": [], "description": "Gain life", "oracle_ids": []},
        {"id": "5", "slug": "counterspell", "aliases": ["counter"], "description": "Counter spells", "oracle_ids": []},
    ])
    exp_blink = lex_mod.expand_concept_query("blink creature", resolve_slug=tiny_tags.resolve_slug)
    assert "flicker" in exp_blink.tag_weights
    assert "exile" in exp_blink.extra_terms.lower()
    exp_stax = lex_mod.expand_concept_query("stax piece", resolve_slug=tiny_tags.resolve_slug)
    assert "rule-of-law" in exp_stax.tag_weights
    # "lifegain hate" MUST NOT also fire opposite "lifegain"!
    exp_lg_hate = lex_mod.expand_concept_query("lifegain hate", resolve_slug=tiny_tags.resolve_slug)
    assert "hate-lifegain" in exp_lg_hate.tag_weights
    assert "lifegain" not in exp_lg_hate.tag_weights
    # Curly apostrophe handled identically to ASCII apostrophe
    exp_curly = lex_mod.expand_concept_query("opponents can\u2019t gain life", resolve_slug=tiny_tags.resolve_slug)
    assert "hate-lifegain" in exp_curly.tag_weights
    assert exp_curly.polarity == "opponent"
    # "+1/+1 counter" MUST NOT trigger "counterspell" alias!
    exp_cnt = lex_mod.expand_concept_query("put a +1/+1 counter on creature", resolve_slug=tiny_tags.resolve_slug)
    assert "counterspell" not in exp_cnt.tag_weights

    # Direct test of score_tag_query + polarity_fit & 0.55 opposite-only demotion
    client = Scrylens(cache_dir=sample_cache, load_dense=False).warm()
    sidx = client.engine.ensure_ready()[0]
    tscores = sidx.score_tag_query({"draw-matters": 1.0})
    assert float(tscores.max()) > 0.0
    res_you = client.discover(concept="whenever you draw a card", ci="esper", top=10)
    res_opp = client.discover(concept="whenever an opponent draws a card", ci="esper", top=10)
    names_you = [r.name for r in res_you.top]
    names_opp = [r.name for r in res_opp.top]
    # Smuggler's Share (opponent-only trigger) must rank higher on opponent-draw than on you-draw
    assert names_opp.index("Smuggler's Share") < names_you.index("Smuggler's Share") if "Smuggler's Share" in names_you else "Smuggler's Share" in names_opp


def test_dense_slmv_slpt_and_wasm_model_roundtrip(sample_cache: Path, tmp_path: Path):
    """Verify SLMV/SLPT binary quantization, card_keys_sha12 alignment, and Rust WASM async model loading."""
    import shutil

    import numpy as np

    from scrylens.refresh import rebuild_embeddings

    repo_root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(repo_root / "web"))
    try:
        import pack_builder  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)

    # Build aligned SVD embeddings into sample_cache (no HF network call needed)
    emb_res = rebuild_embeddings(cache_dir=sample_cache, force=True, potion_encoder=None)
    assert emb_res["rebuilt"] is True

    out_dir = tmp_path / "dist"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "index.html").write_text("<!doctype html>\n", encoding="utf-8")
    manifest = pack_builder.build_site_bundle(out_dir, cache_dir=sample_cache, web_src_dir=repo_root / "web")
    assert manifest["card_keys_sha12"]
    assert "svd" in manifest["models"]
    assert manifest["models"]["svd"]["card_keys_sha12"] == manifest["card_keys_sha12"]
    assert (out_dir / manifest["models"]["svd"]["file"]).exists()

    wasm_path = repo_root / "wasm" / "target" / "wasm32-unknown-unknown" / "release" / "scrylens_wasm.wasm"
    node_bin = shutil.which("node")
    if not wasm_path.exists() or not node_bin:
        pytest.skip("compiled scrylens_wasm.wasm or node not available in this environment")

    raw_pack, py_meta = pack_builder.build_pack_bytes(cache_dir=sample_cache)
    n_cards = int(py_meta["n_cards"])
    khash = str(py_meta["card_keys_sha12"])

    svd_mat = np.load(sample_cache / "emb_svd_192.npy")
    svd_bytes = pack_builder.pack_slmv_bytes(svd_mat, card_keys_sha12=khash)
    bad_svd_bytes = pack_builder.pack_slmv_bytes(svd_mat, card_keys_sha12="000000000000")

    # Synthetic 8-dim Potion vectors pointing token "kraken" straight at Ominous Seas
    sidx = Scrylens(cache_dir=sample_cache, load_dense=False).warm().engine.ensure_ready()[0]
    om_idx = sidx.name_to_idx["Ominous Seas"]
    pot_cards = np.full((n_cards, 8), 0.05, dtype=np.float32)
    pot_cards[om_idx] = np.array([1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], dtype=np.float32)
    pot_cards /= np.linalg.norm(pot_cards, axis=1, keepdims=True)
    vocab = ["[PAD]", "[UNK]", "kraken", "token"]
    tok_mat = np.array(
        [
            [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0],
            [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0],
            [35.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
            [12.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0],
        ],
        dtype=np.float32,
    )
    pot_c_bytes = pack_builder.pack_slmv_bytes(pot_cards, card_keys_sha12=khash)
    pot_t_bytes = pack_builder.pack_slpt_bytes(vocab, tok_mat, unk_id=1)

    p_file = tmp_path / "p.slpk"
    s_file = tmp_path / "s.slmv"
    bs_file = tmp_path / "bs.slmv"
    pc_file = tmp_path / "pc.slmv"
    pt_file = tmp_path / "pt.slpt"
    p_file.write_bytes(raw_pack)
    s_file.write_bytes(svd_bytes)
    bs_file.write_bytes(bad_svd_bytes)
    pc_file.write_bytes(pot_c_bytes)
    pt_file.write_bytes(pot_t_bytes)

    js_probe = r"""
const fs = require("fs");
(async () => {
  const wasmBytes = fs.readFileSync(process.argv[1]);
  const packBytes = fs.readFileSync(process.argv[2]);
  const svdBytes = fs.readFileSync(process.argv[3]);
  const badSvdBytes = fs.readFileSync(process.argv[4]);
  const pcBytes = fs.readFileSync(process.argv[5]);
  const ptBytes = fs.readFileSync(process.argv[6]);
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const w = instance.exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function readOut() {
    return JSON.parse(dec.decode(new Uint8Array(w.memory.buffer, w.out_ptr(), w.out_len()).slice()));
  }
  function callCopy(fn, buf) {
    const ptr = w.alloc(buf.length);
    new Uint8Array(w.memory.buffer, ptr, buf.length).set(buf);
    const rc = w[fn](ptr, buf.length);
    w.dealloc(ptr, buf.length);
    return { rc, data: readOut() };
  }
  function callOwned(fn, buf) {
    const ptr = w.alloc(buf.length);
    new Uint8Array(w.memory.buffer, ptr, buf.length).set(buf);
    const rc = w[fn](ptr, buf.length);
    return { rc, data: readOut() };
  }
  function callJson(fn, obj) { return callCopy(fn, enc.encode(JSON.stringify(obj))); }

  if (callCopy("load_pack", packBytes).rc !== 0) throw new Error("load_pack failed");
  if (w.build_index() !== 0) throw new Error("build_index failed");

  const badRes = callOwned("load_svd_owned", badSvdBytes);
  const svdRes = callOwned("load_svd_owned", svdBytes);
  const simSvd = callJson("similar", { like: ["Gixian Puppeteer"], ci: "esper", top: 3 });

  // Parse SLPT header and hand SLMV tail to load_potion_tokens_owned
  const dv = new DataView(ptBytes.buffer, ptBytes.byteOffset, ptBytes.byteLength);
  const vocabLen = dv.getUint32(20, true);
  const slmvOff = (24 + vocabLen + 3) & ~3;
  const vocabLines = dec.decode(ptBytes.subarray(24, 24 + vocabLen)).split("\n");
  const pcRes = callOwned("load_potion_cards_owned", pcBytes);
  const ptRes = callOwned("load_potion_tokens_owned", ptBytes.subarray(slmvOff));
  const discPot = callJson("discover", { concept: "kraken token", potion_token_ids: [2, 3], top: 5 });

  const unlSvd = callJson("unload_model", { model: "svd" });
  const unlAll = callJson("unload_model", { model: "all" });
  console.log(JSON.stringify({ badRes, svdRes, simSvd, vocabLines, pcRes, ptRes, discPot, unlSvd, unlAll }));
})();
"""
    proc = subprocess.run(
        [node_bin, "-e", js_probe, str(wasm_path), str(p_file), str(s_file), str(bs_file), str(pc_file), str(pt_file)],
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    res = json.loads(proc.stdout)
    assert res["badRes"]["rc"] == 1
    assert "mismatch" in res["badRes"]["data"]["error"].lower()
    assert res["svdRes"]["rc"] == 0
    assert res["svdRes"]["data"]["svd"] is True
    assert res["simSvd"]["rc"] == 0
    assert res["simSvd"]["data"]["active_models"] == ["svd"]
    assert res["vocabLines"] == vocab
    assert res["pcRes"]["rc"] == 0
    assert res["ptRes"]["rc"] == 0
    assert res["ptRes"]["data"]["potion"] is True
    assert res["discPot"]["rc"] == 0
    assert "potion" in res["discPot"]["data"]["active_models"]
    assert res["discPot"]["data"]["top"][0]["name"] == "Ominous Seas"
    assert res["unlSvd"]["data"]["svd"] is False
    assert res["unlSvd"]["data"]["potion"] is True
    assert res["unlAll"]["data"]["active"] == []


def test_tag_phrases_and_slcb_combos_python_wasm_parity(sample_cache: Path, sample_deck: Path, tmp_path: Path):
    """Verify Tag-Phrase expansion + SLCB v1 combo builder, CLI/SDK 2-card exclusion, and Rust WASM parity."""
    import gzip
    import shutil

    from scrylens import combos as combos_mod
    from scrylens import lexicon as lex_mod

    # 1. Tag-Phrase expansion bridges everyday paraphrases while skipping explicit rules triggers
    tp_hits = lex_mod.match_tag_phrases("force enemies to pay mana to swing at me")
    assert "tax-attack" in {sl for sl, _ in tp_hits}
    # Explicit rules trigger query must skip tag-phrase expansion to preserve polarity precision
    tp_skip = lex_mod.match_tag_phrases("whenever you draw a card opponents lose life")
    assert tp_skip == []

    # 2. Synthetic Spellbook variants.json.gz aligned to sample_cache cards
    oracle = json.loads((sample_cache / "oracle-cards.json").read_text(encoding="utf-8"))
    by_nm = {c["name"]: c for c in oracle}
    variants_payload = {
        "timestamp": "2026-12-27T12:00:00Z",
        "variants": [
            # Present 2-card exact combo in sample_deck (Tymna + Sol Ring)
            {
                "id": "101-102",
                "status": "OK",
                "legalities": {"commander": True},
                "bracketTag": "E",
                "popularity": 420,
                "salt": 1.8,
                "notablePrerequisites": "",
                "requires": [],
                "produces": [{"feature": {"name": "Infinite colored mana"}}],
                "uses": [
                    {"card": {"id": 101, "name": "Tymna the Weaver", "oracleId": by_nm["Tymna the Weaver"]["oracle_id"]}, "quantity": 1, "mustBeCommander": True},
                    {"card": {"id": 102, "name": "Sol Ring", "oracleId": by_nm["Sol Ring"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                ],
            },
            # 1-card-away 2-card exact combo (Tymna + Gixian Puppeteer — Gixian is NOT in sample_deck!)
            {
                "id": "101-103",
                "status": "OK",
                "legalities": {"commander": True},
                "bracketTag": "S",
                "popularity": 300,
                "notablePrerequisites": "Need 2 life",
                "requires": [],
                "produces": [{"feature": {"name": "Infinite lifeloss"}}],
                "uses": [
                    {"card": {"id": 101, "name": "Tymna the Weaver", "oracleId": by_nm["Tymna the Weaver"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                    {"card": {"id": 103, "name": "Gixian Puppeteer", "oracleId": by_nm["Gixian Puppeteer"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                ],
            },
            # Conditional (template-required) present combo (Tymna + Sol Ring + template #55)
            {
                "id": "101-102--55",
                "status": "OK",
                "legalities": {"commander": True},
                "bracketTag": "R",
                "popularity": 150,
                "notablePrerequisites": "",
                "requires": [{"template": {"id": 55, "name": "Any sacrifice outlet"}}],
                "produces": [{"feature": {"name": "Infinite death triggers"}}],
                "uses": [
                    {"card": {"id": 101, "name": "Tymna the Weaver", "oracleId": by_nm["Tymna the Weaver"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                    {"card": {"id": 102, "name": "Sol Ring", "oracleId": by_nm["Sol Ring"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                ],
            },
            # Off-color 1-card-away combo (Tymna + Red card) -> must be excluded from 1-card-away for Esper!
            {
                "id": "101-104",
                "status": "OK",
                "legalities": {"commander": True},
                "bracketTag": "E",
                "popularity": 90,
                "notablePrerequisites": "",
                "requires": [],
                "produces": [{"feature": {"name": "Infinite damage"}}],
                "uses": [
                    {"card": {"id": 101, "name": "Tymna the Weaver", "oracleId": by_nm["Tymna the Weaver"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                    {"card": {"id": 104, "name": "Lightning Bolt", "oracleId": by_nm["Lightning Bolt"]["oracle_id"]}, "quantity": 1, "mustBeCommander": False},
                ],
            },
        ],
    }
    gz_path = sample_cache / "spellbook-variants.json.gz"
    gz_path.write_bytes(gzip.compress(json.dumps(variants_payload).encode("utf-8")))

    client = Scrylens(cache_dir=sample_cache, load_dense=False).warm()
    assert client.status().files["spellbook_combos"] is True

    # Python local combos scan
    py_rep = client.combos(sample_deck)
    assert py_rep["present_count"] == 1
    assert py_rep["two_card_present_count"] == 1
    assert py_rep["conditional_count"] == 1
    assert py_rep["one_card_away_count"] == 1
    assert py_rep["present"][0]["id"] == "101-102"
    assert py_rep["present"][0]["salt"] == 1.8
    assert py_rep["present"][0]["url"] == "https://commanderspellbook.com/combo/101-102/"
    assert py_rep["conditional"][0]["id"] == "101-102--55"
    assert py_rep["conditional"][0]["salt"] is None
    assert py_rep["one_card_away"][0]["missing_card"] == "Gixian Puppeteer"

    # check(local_combos=True) succeeds cleanly with zero network calls
    chk = client.check(sample_deck, local_combos=True)
    assert chk.ok is True
    assert chk.local_combos is not None
    assert chk.local_combos["present_count"] == 1

    # Discover with exclude_two_card_combos=False annotates Gixian Puppeteer; True excludes it BEFORE top-K
    disc_with = client.discover(
        concept="second card each turn opponents lose life",
        for_deck=sample_deck,
        exclude_two_card_combos=False,
        top=10,
    )
    gix_hit = next(r for r in disc_with.top if r.name == "Gixian Puppeteer")
    assert gix_hit.two_card_combo_with == ["Tymna the Weaver"]

    disc_without = client.discover(
        concept="second card each turn opponents lose life",
        for_deck=sample_deck,
        exclude_two_card_combos=True,
        top=10,
    )
    assert all(r.name != "Gixian Puppeteer" for r in disc_without.top)

    # 3. Verify pack_builder exports combos-*.bin.gz and Rust WASM has 100% parity!
    repo_root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(repo_root / "web"))
    try:
        import pack_builder  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)

    out_dir = tmp_path / "dist_combos"
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "index.html").write_text("<!doctype html>\n", encoding="utf-8")
    manifest = pack_builder.build_site_bundle(out_dir, cache_dir=sample_cache, web_src_dir=repo_root / "web", include_models=False)
    assert "combos" in manifest
    assert manifest["combos"]["n_variants"] == 4
    assert (out_dir / manifest["combos"]["file"]).exists()

    wasm_path = repo_root / "wasm" / "target" / "wasm32-unknown-unknown" / "release" / "scrylens_wasm.wasm"
    node_bin = shutil.which("node")
    if not wasm_path.exists() or not node_bin:
        pytest.skip("compiled scrylens_wasm.wasm or node not available")

    slcb_raw, _ = combos_mod.build_slcb_bytes(cache_dir=sample_cache, card_keys_sha12=manifest["card_keys_sha12"])
    bad_slcb, _ = combos_mod.build_slcb_bytes(cache_dir=sample_cache, card_keys_sha12="000000000000")
    raw_pack, _ = pack_builder.build_pack_bytes(cache_dir=sample_cache)

    pf = tmp_path / "p.slpk"
    cf = tmp_path / "c.slcb"
    bcf = tmp_path / "bc.slcb"
    pf.write_bytes(raw_pack)
    cf.write_bytes(slcb_raw)
    bcf.write_bytes(bad_slcb)

    js_probe = r"""
const fs = require("fs");
(async () => {
  const w = (await WebAssembly.instantiate(fs.readFileSync(process.argv[1]), {})).instance.exports;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const readOut = () => JSON.parse(dec.decode(new Uint8Array(w.memory.buffer, w.out_ptr(), w.out_len()).slice()));
  const callCopy = (fn, buf) => { const p = w.alloc(buf.length); new Uint8Array(w.memory.buffer, p, buf.length).set(buf); const rc = w[fn](p, buf.length); w.dealloc(p, buf.length); return { rc, data: readOut() }; };
  const callOwned = (fn, buf) => { const p = w.alloc(buf.length); new Uint8Array(w.memory.buffer, p, buf.length).set(buf); const rc = w[fn](p, buf.length); return { rc, data: readOut() }; };
  const callJson = (fn, obj) => callCopy(fn, enc.encode(JSON.stringify(obj)));

  callCopy("load_pack", fs.readFileSync(process.argv[2]));
  w.build_index();
  const deckText = fs.readFileSync(process.argv[5], "utf8");
  const badLoad = callOwned("load_combos_owned", fs.readFileSync(process.argv[4]));
  const okLoad = callOwned("load_combos_owned", fs.readFileSync(process.argv[3]));
  const scan = callJson("check_combos", { deck: deckText, limit: 20 });
  const discExcl = callJson("discover", {
    concept: "second card each turn opponents lose life",
    for_deck_text: deckText,
    exclude_two_card_combos: true,
    top: 10,
  });
  const discBadge = callJson("discover", {
    concept: "second card each turn opponents lose life",
    for_deck_text: deckText,
    exclude_two_card_combos: false,
    top: 10,
  });
  console.log(JSON.stringify({ badLoad, okLoad, scan, discExcl, discBadge }));
})();
"""
    proc = subprocess.run(
        [node_bin, "-e", js_probe, str(wasm_path), str(pf), str(cf), str(bcf), str(sample_deck)],
        capture_output=True,
        text=True,
        check=True,
        timeout=15,
    )
    out = json.loads(proc.stdout)
    assert out["badLoad"]["rc"] == 1
    assert out["okLoad"]["rc"] == 0
    assert out["scan"]["rc"] == 0
    wrep = out["scan"]["data"]
    assert wrep["present_count"] == py_rep["present_count"] == 1
    assert wrep["two_card_present_count"] == py_rep["two_card_present_count"] == 1
    assert wrep["conditional_count"] == py_rep["conditional_count"] == 1
    assert wrep["one_card_away_count"] == py_rep["one_card_away_count"] == 1
    assert wrep["present"][0]["id"] == "101-102"
    assert wrep["present"][0]["salt"] == 1.8
    assert wrep["conditional"][0]["id"] == "101-102--55"
    assert "salt" not in wrep["conditional"][0]
    assert wrep["one_card_away"][0]["missing_card"] == "Gixian Puppeteer"
    assert all(r["name"] != "Gixian Puppeteer" for r in out["discExcl"]["data"]["top"])
    gix_w = next(r for r in out["discBadge"]["data"]["top"] if r["name"] == "Gixian Puppeteer")
    assert gix_w["two_card_combo_with"] == ["Tymna the Weaver"]

    # 4. Cache alignment & corrupt Spellbook hardening regressions (Opus 5.6 audit)
    sidx = client.engine.ensure_ready()[0]
    # Poison combos.slcb with wrong embedded card_keys_sha12 while leaving sidecar meta valid -> must rebuild cleanly!
    (sample_cache / "combos.slcb").write_bytes(bad_slcb)
    reloaded = combos_mod.load_local_combos(sidx.cards, cache_dir=sample_cache)
    assert reloaded is not None
    assert reloaded.card_keys_sha12 == manifest["card_keys_sha12"]

    # Corrupt spellbook-variants.json.gz -> optional badges gracefully skipped, explicit exclusion fails cleanly!
    (sample_cache / "combos.slcb").unlink(missing_ok=True)
    gz_path.write_bytes(b"corrupt-not-gzip")
    disc_ok = client.discover(concept="second card each turn", for_deck=sample_deck, exclude_two_card_combos=False, top=5)
    assert len(disc_ok.top) > 0
    with pytest.raises(RuntimeError, match="Failed to load local Commander Spellbook"):
        client.discover(concept="second card each turn", for_deck=sample_deck, exclude_two_card_combos=True, top=5)


