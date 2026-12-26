"""Terminal rendering with optional lazy `rich` formatting (strictly bypassed on non-TTY / NO_COLOR)."""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path
from typing import Any

_MANA_RE = re.compile(r"\{([^}]+)\}")


def use_rich_output(*, force_plain: bool = False) -> bool:
    """True only when writing to an interactive TTY with color enabled and `rich` installed."""
    if force_plain or os.environ.get("NO_COLOR") is not None:
        return False
    return sys.stdout.isatty()


def _rich_mana(mana_cost: str) -> str:
    if not mana_cost:
        return ""

    def _sub(m: re.Match[str]) -> str:
        sym = m.group(1).upper()
        tok = f"{{{sym}}}"
        if sym == "W":
            return f"[bold bright_yellow]{tok}[/]"
        if sym == "U":
            return f"[bold cyan]{tok}[/]"
        if sym == "B":
            return f"[bold magenta]{tok}[/]"
        if sym == "R":
            return f"[bold red]{tok}[/]"
        if sym == "G":
            return f"[bold green]{tok}[/]"
        return f"[dim]{tok}[/]"

    return _MANA_RE.sub(_sub, mana_cost)


def _rich_badges(flags: list[str]) -> str:
    if not flags:
        return ""
    out: list[str] = []
    for f in flags:
        if f in ("GC", "ILLEGAL") or f.startswith("COMBO"):
            out.append(f"[bold red]{f}[/]")
        elif f.startswith("NEW-"):
            out.append(f"[bold green]{f}[/]")
        elif f == "SLEEPER":
            out.append(f"[bold cyan]{f}[/]")
        elif f == "SAME-AB":
            out.append(f"[bold yellow]{f}[/]")
        else:
            out.append(f"[dim]{f}[/]")
    return " ".join(out)


def _fmt_flags(row: dict[str, Any], *, spellbook_enabled: bool = False) -> list[str]:
    flags: list[str] = []
    if row.get("commander_legal") is False:
        flags.append("ILLEGAL")
    if row.get("game_changer"):
        flags.append("GC")
    if row.get("is_new_release"):
        flags.append(f"NEW-{str(row.get('released_at') or '')[:4]}")
    if row.get("is_sleeper"):
        flags.append("SLEEPER")
    if row.get("same_ability_fit") is True:
        flags.append("SAME-AB")
    if spellbook_enabled:
        combos = row.get("completes_spellbook_combos")
        if combos is None:
            flags.append("COMBO:UNKNOWN")
        elif combos:
            flags.append(f"COMBOx{combos}")
    return flags


def _fmt_meta_suffix(row: dict[str, Any]) -> str:
    bits: list[str] = []
    if row.get("stats"):
        bits.append(str(row["stats"]))
    if row.get("layout_label"):
        bits.append(f"[{row['layout_label']}]")
    return (" | " + " ".join(bits)) if bits else ""


def _fmt_spellbook_rec(sb: dict[str, Any]) -> str:
    rec = sb.get("recognized_cards")
    if rec is None:
        return ""
    distinct = sb.get("distinct_submitted_cards")
    total = sb.get("submitted_cards")
    if distinct is not None and distinct != total:
        return f" | Recognized: {rec}/{distinct} distinct ({total} total)"
    return f" | Recognized: {rec}/{total}"


def _esc(text: str) -> str:
    from rich.markup import escape

    return escape(text)


def _card_link(row: dict[str, Any]) -> str:
    nm = _esc(str(row.get("name") or ""))
    url = row.get("scryfall_url")
    if url:
        return f"[bold link={url}]{nm}[/]"
    return f"[bold]{nm}[/]"


def render_card_rows_rich(
    title: str,
    rows: list[dict[str, Any]],
    *,
    mode: str = "find",
    compact: bool = False,
    show_tags: bool = False,
    spellbook_enabled: bool = False,
    subtitle: str | None = None,
) -> None:
    from rich.console import Console
    from rich.table import Table

    console = Console()
    console.print(f"\n[bold cyan]{_esc(title)}[/]")
    if subtitle:
        console.print(f"  [dim]{_esc(subtitle)}[/]")

    table = Table(show_header=True, header_style="bold dim", box=None, pad_edge=False)
    table.add_column("#", justify="right", style="dim", width=3)
    table.add_column("Card", no_wrap=False)
    table.add_column("Mana", no_wrap=True)
    table.add_column("CI", no_wrap=True)
    table.add_column("Stats/Type", no_wrap=False)
    table.add_column("Rank", justify="right", no_wrap=True)
    table.add_column("Signals", no_wrap=False)

    for i, r in enumerate(rows, 1):
        if "error" in r:
            table.add_row(str(i), f"[red]{_esc(r['name'])}[/]", "", "", f"[red]ERROR: {_esc(str(r['error']))}[/]", "", "")
            continue
        rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "unranked"
        flags = _fmt_flags(r, spellbook_enabled=spellbook_enabled)
        sigs: list[str] = []
        if mode == "discover" and r.get("rrf_score") is not None:
            ch_s = "+".join(r.get("channel_groups") or [])
            sigs.append(f"rrf={r['rrf_score']:.4f} ({ch_s})")
        elif mode == "similar" and r.get("sim") is not None:
            bd = r.get("sim_breakdown") or {}
            sigs.append(f"sim={r['sim']:.3f} (tf={bd.get('tfidf', 0):.2f} tag={bd.get('tag', 0):.2f})")
        elif r.get("relevance") is not None:
            sigs.append(f"rel={r['relevance']:.3f}")
        if r.get("edhrec_synergy") is not None:
            sigs.append(f"syn={r['edhrec_synergy']:+.0f}%")
        if flags:
            sigs.append(_rich_badges(flags))

        st_bits = [b for b in (r.get("stats"), f"[{r['layout_label']}]" if r.get("layout_label") else "") if b]
        t_short = (r.get("type_line") or "").split(" — ")[0][:24]
        st_col = _esc(" ".join(st_bits) if st_bits else t_short)

        card_cell = _card_link(r)
        if not compact and r.get("oracle"):
            ot_one = _esc(str(r["oracle"]).replace("\n", " / "))
            card_cell += f"\n[dim]{ot_one}[/]"
        if show_tags and r.get("functional_tags"):
            card_cell += f"\n[dim italic]tags: {_esc(', '.join(r['functional_tags'][:12]))}[/]"
        if r.get("combo_partners"):
            card_cell += f"\n[bold magenta]-> completes combo(s): {_esc(str(r['combo_partners']))}[/]"

        table.add_row(
            str(i),
            card_cell,
            _rich_mana(r.get("mana_cost") or ""),
            _esc(r.get("color_identity") or "C"),
            st_col,
            rk,
            " ".join(sigs),
        )
    console.print(table)


def render_gaps_plain(rep: dict[str, Any]) -> None:
    comp = rep["composition"]
    cmdr_lbl = " // ".join(rep["commanders"]) or "none"
    label = rep.get("title") or Path(rep["deck"]).name
    print(f"=== Deck Gap Analysis: {label} ({cmdr_lbl}, {rep['color_identity']}) ===")
    mdfc_s = f" (+{comp['mdfc_lands']} MDFC)" if comp.get("mdfc_lands") else ""
    print(
        f"  Mainboard: {comp['lands']} lands{mdfc_s} | {comp['creatures']} creatures | "
        f"{comp['noncreatures']} noncreatures | avg MV {comp['avg_mv_nonland']} | "
        f"GCs ({comp['game_changers_count']}): {', '.join(comp['game_changers']) or 'none'}"
    )
    print(f"  Curve: {comp['curve']} (effective sorcery-speed 4-drops: {comp['effective_four_drops']})")
    colors_s = " ".join(f"{k}={v}" for k, v in comp["color_counts"].items() if v > 0) or "colorless"
    print(f"  Spell colors: {colors_s}")
    if rep["missing_from_oracle"]:
        print(f"  [!] Missing from oracle: {', '.join(rep['missing_from_oracle'])}")
    if rep["legality_issues"]:
        print("  [!] Legality checks:")
        for issue in rep["legality_issues"]:
            print(f"      - {issue}")

    print("\n--- Role Coverage ---")
    for role, cnt in rep["role_counts"].items():
        sample = ", ".join(rep["roles"][role][:6]) + (" ..." if cnt > 6 else "")
        print(f"  {role:24s}: {cnt:2d}  ({sample})")

    print("\n--- Top Functional Scryfall Tags ---")
    print("  " + ", ".join(f"{x['tag']} ({x['count']})" for x in rep.get("top_functional_tags", [])))

    print(f"\n--- Detected Gaps ({len(rep['gaps'])}) ---")
    for g in rep["gaps"]:
        print(f"  [{g['severity'].upper():6s}] {g['id']}: {g['summary']}")
        if g.get("suggested_command"):
            print(f"           -> {g['suggested_command']}")


def render_gaps_rich(rep: dict[str, Any]) -> None:
    from rich.console import Console
    from rich.panel import Panel
    from rich.table import Table

    console = Console()
    comp = rep["composition"]
    cmdr_lbl = " // ".join(rep["commanders"]) or "none"
    label = rep.get("title") or Path(rep["deck"]).name
    mdfc_s = f" (+{comp['mdfc_lands']} MDFC)" if comp.get("mdfc_lands") else ""
    curve_bars = "  ".join(f"[bold]{k}[/]:{v}" for k, v in comp["curve"].items())
    summary = (
        f"[bold]{_esc(cmdr_lbl)}[/] ([cyan]{rep['color_identity']}[/])\n"
        f"Lands: {comp['lands']}{mdfc_s} | Creatures: {comp['creatures']} | Noncreatures: {comp['noncreatures']} | "
        f"Avg MV: [bold]{comp['avg_mv_nonland']}[/]\n"
        f"Curve: {curve_bars}  [dim](effective sorcery-speed 4-drops: {comp['effective_four_drops']})[/]\n"
        f"Game Changers ({comp['game_changers_count']}): {_esc(', '.join(comp['game_changers']) or 'none')}"
    )
    console.print(Panel(summary, title=f"Deck Analysis — {_esc(label)}", border_style="cyan"))

    if rep["missing_from_oracle"]:
        console.print(f"[bold red]Missing from oracle:[/] {_esc(', '.join(rep['missing_from_oracle']))}")
    if rep["legality_issues"]:
        console.print("[bold red]Legality issues:[/]")
        for issue in rep["legality_issues"]:
            console.print(f"  [red]- {_esc(issue)}[/]")

    t = Table(title="Role Coverage", show_header=True, header_style="bold dim", box=None)
    t.add_column("Role", style="bold")
    t.add_column("Count", justify="right")
    t.add_column("Cards", style="dim")
    for role, cnt in rep["role_counts"].items():
        sample = ", ".join(rep["roles"][role][:6]) + (" ..." if cnt > 6 else "")
        t.add_row(role, str(cnt), _esc(sample))
    console.print(t)

    if rep.get("top_functional_tags"):
        tags_s = ", ".join(f"{x['tag']} ({x['count']})" for x in rep["top_functional_tags"])
        console.print(f"\n[bold]Top Functional Tags:[/] [dim]{_esc(tags_s)}[/]")

    if rep["gaps"]:
        console.print(f"\n[bold yellow]Detected Gaps ({len(rep['gaps'])}):[/]")
        for g in rep["gaps"]:
            sev = g["severity"].upper()
            sev_col = "red" if sev == "HIGH" else ("yellow" if sev == "MEDIUM" else "cyan")
            console.print(f"  [{sev_col}][{sev:6s}][/] [bold]{_esc(g['id'])}[/]: {_esc(g['summary'])}")
            if g.get("suggested_command"):
                console.print(f"           [dim]-> {_esc(g['suggested_command'])}[/]")


def render_check(res: dict[str, Any], *, plain: bool = False) -> None:
    if use_rich_output(force_plain=plain):
        from rich.console import Console
        from rich.panel import Panel

        console = Console()
        status_s = "[bold green]PASS[/]" if res["ok"] else "[bold red]ISSUES FOUND[/]"
        cmdr_lbl = " // ".join(res["commanders"]) or "none"
        label = res.get("title") or Path(res["deck"]).name
        lines = [
            f"Status: {status_s}  |  Commanders: [bold]{_esc(cmdr_lbl)}[/] ([cyan]{res['color_identity']}[/])",
            f"Cards: {res['composition']['total']}  |  Lands: {res['composition']['lands']} (+{res['composition']['mdfc_lands']} MDFC)  |  "
            f"Game Changers: {res['game_changers_count']} ({_esc(', '.join(res['game_changers']) or 'none')})",
        ]
        if res.get("spellbook"):
            sb = res["spellbook"]
            if "error" in sb:
                lines.append(f"Spellbook: [bold red]FAILED[/] ({_esc(sb['error'])})")
            else:
                lines.append(
                    f"Spellbook: bracket=[bold]{sb.get('bracket_tag')}[/]{_fmt_spellbook_rec(sb)} | "
                    f"included combos=[bold]{sb['included_combos_count']}[/] | 1-away={sb['almost_included_count']}"
                )
        console.print(Panel("\n".join(lines), title=f"Deck Check — {_esc(label)}", border_style="green" if res["ok"] else "red"))
        if res["legality_issues"]:
            for iss in res["legality_issues"]:
                console.print(f"  [red]- {_esc(iss)}[/]")
        if res["missing_from_oracle"]:
            console.print(f"  [red]- Missing from oracle: {_esc(', '.join(res['missing_from_oracle']))}[/]")
        sb = res.get("spellbook")
        if sb and sb.get("included_combos"):
            console.print("\n[bold magenta]Included Spellbook Combos:[/]")
            for ic in sb["included_combos"]:
                console.print(f"  - [{ic.get('bracketTag')}] {_esc(' + '.join(ic['cards']))} -> {_esc(', '.join(ic['produces']))}")
        return

    cmdr_lbl = " // ".join(res["commanders"]) or "none"
    label = res.get("title") or Path(res["deck"]).name
    verdict = "PASS" if res["ok"] else "ISSUES"
    print(f"=== Deck Check [{verdict}]: {label} ({cmdr_lbl}, {res['color_identity']}) ===")
    print(
        f"  Total: {res['composition']['total']} | Lands: {res['composition']['lands']} (+{res['composition']['mdfc_lands']} MDFC) | "
        f"GCs ({res['game_changers_count']}): {', '.join(res['game_changers']) or 'none'}"
    )
    for iss in res["legality_issues"]:
        print(f"  [!] {iss}")
    if res["missing_from_oracle"]:
        print(f"  [!] Missing from oracle: {', '.join(res['missing_from_oracle'])}")
    sb = res.get("spellbook")
    if sb:
        if "error" in sb:
            print(f"  [spellbook FAILED] {sb['error']}")
        else:
            print(
                f"  [spellbook] bracket={sb.get('bracket_tag')}{_fmt_spellbook_rec(sb)} | "
                f"included={sb['included_combos_count']} | 1-away={sb['almost_included_count']}"
            )
            for ic in sb.get("included_combos") or []:
                print(f"    [INCLUDED {ic.get('bracketTag')}] {' + '.join(ic['cards'])} -> {', '.join(ic['produces'])}")


def render_upgrade(res: dict[str, Any], *, compact: bool = False, plain: bool = False) -> None:
    label = res.get("title") or Path(res["deck"]).name
    cmdr_lbl = " // ".join(res["commanders"]) or "none"
    sb = res.get("spellbook")

    if use_rich_output(force_plain=plain):
        from rich.console import Console

        console = Console()
        console.print(f"\n[bold cyan]=== Upgrade Report: {_esc(label)} ({_esc(cmdr_lbl)}, {res['color_identity']}) ===[/]")
        if res["legality_issues"]:
            for iss in res["legality_issues"]:
                console.print(f"  [red]! {_esc(iss)}[/]")
        if sb:
            if "error" in sb:
                console.print(f"  [bold red]Spellbook FAILED:[/] {_esc(str(sb['error']))}")
            else:
                console.print(
                    f"  [dim]Spellbook: bracket={sb.get('bracket_tag')}{_fmt_spellbook_rec(sb)} | "
                    f"included={sb['included_combos_count']} | 1-away={sb['almost_included_count']}[/]"
                )
        for gu in res["gap_upgrades"]:
            if gu["candidates"]:
                render_card_rows_rich(
                    f"Gap [{gu['severity'].upper()}]: {gu['id']}",
                    gu["candidates"],
                    mode="discover",
                    compact=compact,
                    subtitle=gu["summary"],
                )
        if res["synergy_picks"]:
            render_card_rows_rich(
                "Top Whole-Deck Synergy Picks",
                res["synergy_picks"],
                mode="discover",
                compact=compact,
                spellbook_enabled=bool(sb),
            )
        if res["sleeper_picks"]:
            render_card_rows_rich("Sleeper Picks", res["sleeper_picks"], mode="discover", compact=compact)
        if res["new_release_picks"]:
            render_card_rows_rich("New-Release Picks", res["new_release_picks"], mode="discover", compact=compact)
        return

    print(f"=== Upgrade Report: {label} ({cmdr_lbl}, {res['color_identity']}) ===")
    for iss in res["legality_issues"]:
        print(f"  [!] {iss}")
    if sb:
        if "error" in sb:
            print(f"  [spellbook FAILED] {sb['error']}")
        else:
            print(
                f"  [spellbook] bracket={sb.get('bracket_tag')}{_fmt_spellbook_rec(sb)} | "
                f"included={sb['included_combos_count']} | 1-away={sb['almost_included_count']}"
            )
    for gu in res["gap_upgrades"]:
        print(f"\n--- Gap [{gu['severity'].upper()}] {gu['id']}: {gu['summary']} ---")
        for i, r in enumerate(gu["candidates"], 1):
            rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "unranked"
            print(f"  {i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s}{_fmt_meta_suffix(r)} | {rk}")
            if not compact and r.get("oracle"):
                print(f"      {r['oracle'].replace(chr(10), ' / ')}")
    if res["synergy_picks"]:
        print(f"\n--- Top Whole-Deck Synergy Picks ({len(res['synergy_picks'])}) ---")
        for i, r in enumerate(res["synergy_picks"], 1):
            rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "unranked"
            flags = _fmt_flags(r, spellbook_enabled=bool(sb))
            f_s = f" [{' '.join(flags)}]" if flags else ""
            print(f"  {i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s}{_fmt_meta_suffix(r)} | {rk}{f_s}")
    if res["sleeper_picks"]:
        print(f"\n--- Sleeper Picks ({len(res['sleeper_picks'])}) ---")
        for i, r in enumerate(res["sleeper_picks"], 1):
            rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "unranked"
            print(f"  {i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {rk}")
    if res["new_release_picks"]:
        print(f"\n--- New-Release Picks ({len(res['new_release_picks'])}) ---")
        for i, r in enumerate(res["new_release_picks"], 1):
            rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "unranked"
            print(f"  {i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {str(r.get('released_at') or '')[:10]} | {rk}")
