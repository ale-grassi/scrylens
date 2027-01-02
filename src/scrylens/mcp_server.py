"""Warm-index Model Context Protocol (MCP) stdio server for AI assistants (`scrylens[mcp]`)."""
from __future__ import annotations

import functools
import importlib.util
import re
from pathlib import Path
from typing import Any, Literal

from ._version import __version__
from .client import Scrylens
from .deck_sources import is_deck_url

MAX_MCP_TOP = 50
DEFAULT_MCP_TOP = 15
MAX_REGEX_LEN = 200
_BACKREF_OR_LOOKAROUND_RE = re.compile(r"\\[1-9]|\(\?(?:P=|[=!<])")


def has_mcp() -> bool:
    return importlib.util.find_spec("mcp") is not None


def _clamp_top(top: int) -> int:
    return max(1, min(int(top), MAX_MCP_TOP))


def _has_nested_quantifier(pattern: str) -> bool:
    """Reject ReDoS-prone regexes where a group containing a quantifier or alternation is itself repeated."""
    stack: list[list[bool]] = []  # [has_inner_quant, has_inner_alt]
    in_class = False
    i = 0
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "\\" and i + 1 < n:
            i += 2
            continue
        if in_class:
            if ch == "]":
                in_class = False
            i += 1
            continue
        if ch == "[":
            in_class = True
            i += 1
            continue
        if ch == "(":
            stack.append([False, False])
            i += 1
            continue
        if ch == ")":
            had_inner_q, had_inner_alt = stack.pop() if stack else [False, False]
            nxt = pattern[i + 1] if i + 1 < n else ""
            is_quant = bool(nxt) and nxt in "*+{"
            if is_quant and (had_inner_q or had_inner_alt):
                return True
            if stack and (had_inner_q or is_quant):
                stack[-1][0] = True
            i += 1
            continue
        if ch in "*+{" and stack:
            stack[-1][0] = True
        elif ch == "|" and stack:
            stack[-1][1] = True
        i += 1
    return False


def _check_regex(pattern: str | None) -> list[str] | None:
    if not pattern:
        return None
    if len(pattern) > MAX_REGEX_LEN:
        raise ValueError(f"Regex pattern exceeds {MAX_REGEX_LEN}-character safety limit; prefer Scryfall tags instead.")
    if _BACKREF_OR_LOOKAROUND_RE.search(pattern) or _has_nested_quantifier(pattern):
        raise ValueError(
            "Unsafe regex pattern (nested quantifiers, lookarounds, or backreferences are disallowed to prevent ReDoS); "
            "use simpler oracle fragments or Scryfall tags instead."
        )
    return [pattern]


def _validate_mcp_deck(raw: str | None, *, param_name: str = "deck") -> str | None:
    """Restrict MCP deck arguments to pasted multi-line decklists or HTTPS Archidekt/Moxfield URLs (never local files or stdin)."""
    if raw is None:
        return None
    stripped = raw.strip()
    if not stripped:
        raise ValueError(f"`{param_name}` cannot be empty; pass a pasted multi-line decklist or an Archidekt/Moxfield HTTPS URL.")
    if stripped == "-":
        raise ValueError(f"`{param_name}` cannot be '-' (stdin) over MCP; paste the decklist text or pass an Archidekt/Moxfield HTTPS URL.")
    if is_deck_url(stripped):
        return stripped
    if "\n" not in raw:
        raise ValueError(
            f"`{param_name}` must be a pasted multi-line decklist or an Archidekt/Moxfield HTTPS URL (local file paths are disabled over MCP)."
        )
    return raw


def _slim_hit(r: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {
        "name": r.get("name"),
        "mana_cost": r.get("mana_cost"),
        "cmc": r.get("cmc"),
        "color_identity": r.get("color_identity"),
        "type_line": r.get("type_line"),
        "stats": r.get("stats"),
        "layout_label": r.get("layout_label"),
        "edhrec_rank": r.get("edhrec_rank"),
        "game_changer": r.get("game_changer"),
        "is_new_release": r.get("is_new_release"),
        "is_sleeper": r.get("is_sleeper"),
        "released_at": r.get("released_at"),
        "oracle": r.get("oracle"),
        "scryfall_url": r.get("scryfall_url"),
    }
    for k in (
        "rrf_score",
        "sim",
        "relevance",
        "channel_groups",
        "same_ability_fit",
        "commander_legal",
        "completes_spellbook_combos",
        "combo_partners",
        "edhrec_synergy",
        "error",
    ):
        if r.get(k) is not None:
            out[k] = r[k]
    if r.get("functional_tags"):
        out["functional_tags"] = list(r["functional_tags"])[:8]
    return out


def build_mcp_server(
    *,
    cache_dir: Path | str | None = None,
    ledger_path: Path | str | None = None,
    load_dense: bool = True,
    warm_in_background: bool = True,
):
    """Build a configured `MCPServer` wrapping a warm `Scrylens` runtime."""
    if not has_mcp():
        raise RuntimeError(
            "`scrylens mcp` requires optional dependency `mcp`. Install with: pip install 'scrylens[mcp]'"
        )
    try:
        from mcp.server import MCPServer
        from mcp.server.mcpserver.exceptions import ToolError
        from mcp.types import ToolAnnotations
    except ImportError as exc:
        raise RuntimeError(
            "`scrylens mcp` requires `mcp>=2.4,<3`. Upgrade with: pip install -U 'scrylens[mcp]'"
        ) from exc

    def _safe_tool(fn):
        @functools.wraps(fn)
        def _wrapped(*args, **kwargs):
            try:
                return fn(*args, **kwargs)
            except (ValueError, FileNotFoundError, RuntimeError, re.error, OSError) as exc:
                raise ToolError(str(exc)) from exc

        return _wrapped

    client = Scrylens(cache_dir=cache_dir, load_dense=load_dense, quiet=True)
    if warm_in_background and client.engine.paths.oracle_json.exists():
        client.engine.start_background_warmup()

    server = MCPServer(
        name="scrylens",
        title="scrylens — MTG Commander Card Search & Deck Analysis",
        version=__version__,
        instructions=(
            "Local multi-view Magic: The Gathering Commander search engine over Scryfall Oracle Cards & Tags. "
            "Prefer Scryfall tags (via scrylens_tags) and natural-language concepts (via scrylens_discover) over complex regexes. "
            "Supports color-identity names like 'esper', 'sultai', 'dimir', 'five-color', and 'colorless'."
        ),
        log_level="WARNING",
    )

    ro_local = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=True, openWorldHint=False)
    ro_net = ToolAnnotations(readOnlyHint=True, destructiveHint=False, idempotentHint=False, openWorldHint=True)
    rw_local = ToolAnnotations(readOnlyHint=False, destructiveHint=False, idempotentHint=False, openWorldHint=False)

    @server.tool(name="scrylens_status", description="Check local Scryfall cache freshness, card/tag counts, and optional extras.", annotations=ro_local)
    @_safe_tool
    def scrylens_status() -> dict[str, Any]:
        return dict(client.status())

    @server.tool(
        name="scrylens_tags",
        description="Search Scryfall Oracle Tags by keyword or expand a specific tag's parent/child hierarchy.",
        annotations=ro_local,
    )
    @_safe_tool
    def scrylens_tags(query: str, expand: bool = False, limit: int = 20) -> dict[str, Any]:
        if expand:
            return client.expand_tag(query)
        matches = client.tags(query, limit=_clamp_top(limit))
        return {"query": query, "tags": [dict(m) for m in matches]}

    @server.tool(
        name="scrylens_discover",
        description=(
            "Multi-channel RRF Commander card discovery fusing free-text concepts, Scryfall tags, seed cards, "
            "and whole-deck ScryLens v4 synergy. Use sort='sleeper' for low-rank gems or sort='newest' for recent printings."
        ),
        annotations=ro_net,
    )
    @_safe_tool
    def scrylens_discover(
        concept: str | None = None,
        tags: list[str] | None = None,
        any_tags: list[str] | None = None,
        not_tags: list[str] | None = None,
        like: list[str] | None = None,
        for_deck: str | None = None,
        ci: str | None = None,
        mv_min: float | None = None,
        mv_max: float | None = None,
        card_types: list[str] | None = None,
        not_types: list[str] | None = None,
        no_gc: bool = False,
        max_gc: int | None = None,
        exclude_lands: bool = False,
        exclude_two_card_combos: bool = False,
        exclude_all_combos: bool = False,
        previously_cut: list[str] | None = None,
        apply_deck_guardrails: bool = True,
        tactical_steer: float = 0.0,
        new_only: bool = False,
        strict_structured: bool = False,
        sort: Literal["rrf", "agreement", "sleeper", "newest", "mv"] = "rrf",
        top: int = DEFAULT_MCP_TOP,
    ) -> dict[str, Any]:
        safe_deck = _validate_mcp_deck(for_deck, param_name="for_deck")
        steer = max(-0.35, min(0.75, float(tactical_steer)))
        res = client.discover(
            concept=concept,
            tags=tags,
            any_tags=[any_tags] if any_tags else None,
            not_tags=not_tags,
            like=like,
            for_deck=safe_deck,
            ci=ci,
            mv_min=mv_min,
            mv_max=mv_max,
            card_types=card_types,
            not_types=not_types,
            no_gc=no_gc,
            max_gc=max_gc,
            exclude_lands=exclude_lands,
            exclude_two_card_combos=exclude_two_card_combos,
            exclude_all_combos=exclude_all_combos,
            previously_cut=previously_cut,
            apply_deck_guardrails=apply_deck_guardrails,
            synergy_cfg_gamma=steer,
            new_only=new_only,
            strict_structured=strict_structured,
            sort_by=sort,
            top=_clamp_top(top),
        )
        return {
            "total_matches": res.total_matches,
            "shown": res.shown,
            "channel_groups": res.channel_groups,
            "inferred_tags": res.inferred_tags,
            "top": [_slim_hit(r) for r in res.top],
        }

    @server.tool(
        name="scrylens_find",
        description=(
            "Deterministic structured search over Scryfall Oracle Tags, trigger subjects ('you', 'opponent', 'any'), "
            "short oracle regexes, mana value, and card types."
        ),
        annotations=ro_local,
    )
    @_safe_tool
    def scrylens_find(
        tags: list[str] | None = None,
        any_tags: list[str] | None = None,
        oracle_regex: str | None = None,
        trigger_subject: Literal["you", "opponent", "any"] | None = None,
        concept: str | None = None,
        ci: str | None = None,
        mv_max: float | None = None,
        card_types: list[str] | None = None,
        no_gc: bool = False,
        sort: Literal["edhrec", "relevance", "sleeper", "newest", "mv", "name"] = "edhrec",
        top: int = DEFAULT_MCP_TOP,
    ) -> dict[str, Any]:
        res = client.find(
            tags=tags,
            any_tags=[any_tags] if any_tags else None,
            oracle=_check_regex(oracle_regex),
            trigger_subject=trigger_subject,
            concept=concept,
            ci=ci,
            mv_max=mv_max,
            card_types=card_types,
            no_gc=no_gc,
            sort_by=sort,
            top=_clamp_top(top),
        )
        return {
            "total_matches": res.total_matches,
            "shown": res.shown,
            "top": [_slim_hit(r) for r in res.top],
        }

    @server.tool(
        name="scrylens_similar",
        description="Find mechanical and functional-tag cousins of one or more seed cards.",
        annotations=ro_local,
    )
    @_safe_tool
    def scrylens_similar(
        cards: list[str],
        ci: str | None = None,
        mv_max: float | None = None,
        card_types: list[str] | None = None,
        no_gc: bool = False,
        top: int = DEFAULT_MCP_TOP,
    ) -> dict[str, Any]:
        res = client.similar(
            cards,
            ci=ci,
            mv_max=mv_max,
            card_types=card_types,
            no_gc=no_gc,
            top=_clamp_top(top),
        )
        return {
            "seeds": res.seeds,
            "shown": res.shown,
            "top": [_slim_hit(r) for r in res.top],
        }

    @server.tool(
        name="scrylens_gaps",
        description=(
            "Analyze a Commander decklist (pasted text or Archidekt/Moxfield URL) for CR 702.124 legality, "
            "curve, effective 4-drops, Game Changers, functional roles, and detected gaps."
        ),
        annotations=ro_net,
    )
    @_safe_tool
    def scrylens_gaps(deck: str) -> dict[str, Any]:
        safe_deck = _validate_mcp_deck(deck, param_name="deck")
        assert safe_deck is not None
        rep = client.gaps(safe_deck)
        return dict(rep)

    @server.tool(
        name="scrylens_combos",
        description=(
            "Scan a Commander decklist against local Commander Spellbook combos (in-deck, conditional, and 1-card-away lines)."
        ),
        annotations=ro_net,
    )
    @_safe_tool
    def scrylens_combos(deck: str, limit: int = 25) -> dict[str, Any]:
        safe_deck = _validate_mcp_deck(deck, param_name="deck")
        assert safe_deck is not None
        return client.combos(safe_deck, limit=max(1, min(int(limit), 60)))

    @server.tool(
        name="scrylens_cuts",
        description=(
            "Run ScryLens v4 Leave-One-Out typicality & incumbent guardrail self-nonbo audit to identify flex cut candidates."
        ),
        annotations=ro_net,
    )
    @_safe_tool
    def scrylens_cuts(deck: str, limit: int = 15) -> dict[str, Any]:
        safe_deck = _validate_mcp_deck(deck, param_name="deck")
        assert safe_deck is not None
        return client.cuts(safe_deck, limit=max(1, min(int(limit), 40)))

    @server.tool(
        name="scrylens_card_detail",
        description="Verify full Scryfall oracle text, mana cost, color identity, stats, EDHREC rank, Game Changer flag, and tags for a Commander-legal card.",
        annotations=ro_local,
    )
    @_safe_tool
    def scrylens_card_detail(card: str) -> dict[str, Any]:
        return _slim_hit(client.card_detail(card))

    @server.tool(
        name="scrylens_show_swaps",
        description=(
            "Resolve and format concrete Cut -> Add Commander deck swaps with verified Scryfall card metadata and mana deltas."
        ),
        annotations=ro_local,
    )
    @_safe_tool
    def scrylens_show_swaps(
        swaps: list[dict[str, str]],
        title: str = "Recommended Commander Deck Swaps",
    ) -> dict[str, Any]:
        if not swaps or len(swaps) > 12:
            raise ValueError("`swaps` must contain between 1 and 12 {cut, add, reason} entries.")
        resolved: list[dict[str, Any]] = []
        for item in swaps:
            cut_nm = str(item.get("cut") or "").strip()
            add_nm = str(item.get("add") or "").strip()
            reason = str(item.get("reason") or "").strip()
            if not cut_nm or not add_nm or not reason:
                raise ValueError("Each swap entry requires non-empty `cut`, `add`, and `reason`.")
            try:
                cut_meta = _slim_hit(client.card_detail(cut_nm))
            except Exception:
                cut_meta = {"name": cut_nm, "unresolved": True}
            try:
                add_meta = _slim_hit(client.card_detail(add_nm))
            except Exception:
                add_meta = {"name": add_nm, "unresolved": True}
            entry: dict[str, Any] = {"cut": cut_meta, "add": add_meta, "reason": reason}
            if item.get("category"):
                entry["category"] = str(item["category"]).strip()
            resolved.append(entry)
        return {"title": title, "swap_count": len(resolved), "swaps": resolved}

    @server.tool(
        name="scrylens_upgrade",
        description=(
            "End-to-end Commander deck upgrade suggestions: analyzes gaps and returns concrete picks per gap "
            "plus top whole-deck synergy, sleeper, and recent-release picks."
        ),
        annotations=ro_net,
    )
    @_safe_tool
    def scrylens_upgrade(
        deck: str,
        per_gap: int = 5,
        no_gc: bool = True,
        combos: bool = False,
    ) -> dict[str, Any]:
        safe_deck = _validate_mcp_deck(deck, param_name="deck")
        assert safe_deck is not None
        res = client.upgrade(safe_deck, per_gap=max(1, min(per_gap, 10)), top_synergy=10, no_gc=no_gc, combos=combos)
        return {
            "commanders": res.commanders,
            "color_identity": res.color_identity,
            "legality_issues": res.legality_issues,
            "spellbook": dict(res.spellbook) if res.spellbook else None,
            "gap_upgrades": [
                {
                    "id": g["id"],
                    "severity": g["severity"],
                    "summary": g["summary"],
                    "candidates": [_slim_hit(c) for c in g["candidates"]],
                }
                for g in res.gap_upgrades
            ],
            "synergy_picks": [_slim_hit(c) for c in res.synergy_picks],
            "sleeper_picks": [_slim_hit(c) for c in res.sleeper_picks],
            "new_release_picks": [_slim_hit(c) for c in res.new_release_picks],
        }

    @server.tool(
        name="scrylens_screen",
        description=(
            "Screen explicit candidate cards against local Scryfall legality/CI/GC rules and optional live "
            "Commander Spellbook combo/bracket checks for a pasted decklist or deck URL."
        ),
        annotations=ro_net,
    )
    @_safe_tool
    def scrylens_screen(
        cards: list[str] | None = None,
        spellbook_deck: str | None = None,
        test_add: list[str] | None = None,
        ci: str | None = None,
        no_gc: bool = False,
    ) -> dict[str, Any]:
        safe_deck = _validate_mcp_deck(spellbook_deck, param_name="spellbook_deck")
        res = client.screen(
            cards=cards,
            spellbook_deck=safe_deck,
            test_add=test_add,
            ci=ci,
            no_gc=no_gc,
        )
        return {
            "upstream_ok": res.upstream_ok,
            "spellbook": dict(res.spellbook) if res.spellbook else None,
            "candidates": [_slim_hit(c) for c in res.candidates],
        }

    if ledger_path is not None:
        handle = client.triage(ledger_path)

        @server.tool(
            name="scrylens_triage_read",
            description="Inspect pending cards or run an anti-drop audit on the configured triage ledger.",
            annotations=ro_local,
        )
        @_safe_tool
        def scrylens_triage_read(
            action: Literal["pending", "audit"] = "pending",
            gap: str | None = None,
            top: int = 20,
        ) -> dict[str, Any]:
            if action == "audit":
                return handle.audit()
            return {"pending": handle.pending(gap=gap, top=_clamp_top(top))}

        @server.tool(
            name="scrylens_triage_decide",
            description="Record a triage decision ('keep', 'reject', 'spare', or 'pending') with a 1-line reason.",
            annotations=rw_local,
        )
        @_safe_tool
        def scrylens_triage_decide(
            card: str,
            decision: Literal["keep", "reject", "spare", "pending"],
            reason: str,
            gap: str | None = None,
        ) -> dict[str, Any]:
            return handle.decide(card, decision, reason=reason, gap=gap, create=True)

    return server


def run_mcp_server(
    *,
    cache_dir: Path | str | None = None,
    ledger_path: Path | str | None = None,
    load_dense: bool = True,
) -> None:
    """Launch the stdio MCP server (strictly zero stdout output before protocol start)."""
    server = build_mcp_server(
        cache_dir=cache_dir,
        ledger_path=ledger_path,
        load_dense=load_dense,
        warm_in_background=True,
    )
    server.run(transport="stdio")
