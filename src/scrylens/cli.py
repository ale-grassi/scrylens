"""Unified command-line interface for scrylens."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import webbrowser
from pathlib import Path
from typing import Any

from . import discovery as discover_mod
from . import find as find_mod
from . import mcp_server as mcp_mod
from . import refresh as refresh_mod
from . import render as render_mod
from . import screen as screen_mod
from . import triage as triage_mod
from ._version import __version__
from .cards import base_name, check_cache_freshness, load_oracle
from .client import Scrylens
from .config import CachePaths
from .deck_sources import encode_deck_fragment, resolve_deck
from .index import DEFAULT_POP_TIEBREAK_WEIGHT, CardSearchIndex
from .tags import load_oracle_tags

DEFAULT_PAGES_URL = "https://scrylens.agras.si/"


def _non_negative_int(value: str) -> int:
    try:
        iv = int(value)
    except ValueError as e:
        raise argparse.ArgumentTypeError(f"invalid integer value: {value!r}") from e
    if iv < 0:
        raise argparse.ArgumentTypeError(f"must be >= 0 (got {iv})")
    return iv


def _flatten(groups: list[list[str]]) -> list[str]:
    return [item for grp in groups for item in grp]


def _deck_exclude_set(
    deck_source: str | None,
    *,
    cache_dir: str | None = None,
    refresh_deck: bool = False,
    known_names_lower: set[str] | None = None,
) -> set[str]:
    excl: set[str] = set()
    if not deck_source:
        return excl
    deck = resolve_deck(deck_source, cache_dir=cache_dir, refresh=refresh_deck)
    unresolved: list[str] = []
    for nm in deck.all_card_names:
        excl.add(nm)
        excl.add(base_name(nm))
        if known_names_lower is not None and nm.lower() not in known_names_lower and base_name(nm).lower() not in known_names_lower:
            unresolved.append(nm)
    if unresolved:
        uniq = list(dict.fromkeys(unresolved))
        print(
            f"[warn] Unresolved card(s) in --exclude-deck {deck.source}: {', '.join(uniq[:10])}"
            + (f" (+{len(uniq) - 10} more)" if len(uniq) > 10 else ""),
            file=sys.stderr,
        )
    return excl


def _attach_stale_meta(payload: dict[str, Any], fresh: dict[str, Any]) -> None:
    if fresh.get("stale"):
        payload["cache_stale"] = True
        payload["cache_age_days"] = fresh.get("age_days")


# ------------------------------------------------------------------ subcommands
def _cmd_status(args: argparse.Namespace) -> int:
    paths = CachePaths.from_dir(args.cache_dir)
    fresh = check_cache_freshness(warn=False, cache_dir=paths.root)
    manifest: dict[str, Any] = {}
    if paths.manifest_json.exists():
        try:
            manifest = json.loads(paths.manifest_json.read_text(encoding="utf-8"))
        except Exception:
            manifest = {}

    status = {
        "version": __version__,
        "cache_dir": str(paths.root),
        "freshness": fresh,
        "files": {
            "oracle_cards": paths.oracle_json.exists(),
            "oracle_tags": paths.oracle_tags_json.exists(),
            "manifest": paths.manifest_json.exists(),
            "sparse_index": paths.index_meta_json.exists(),
            "svd_192": paths.svd_cache.exists(),
            "potion_32m": paths.potion_cache.exists(),
            "synergy_128": paths.synergy_cache.exists(),
            "bge_cache": paths.bge_cache.exists(),
            "spellbook_combos": paths.spellbook_variants_gz.exists(),
        },
        "counts": {
            "oracle_cards": manifest.get("oracle_cards_count"),
            "commander_legal": manifest.get("commander_legal_count"),
            "oracle_tags": manifest.get("oracle_tags_count"),
            "game_changers": manifest.get("game_changers_count"),
        },
        "optional_backends": {
            "model2vec": refresh_mod.has_model2vec(),
            "fastembed": refresh_mod.has_fastembed(),
            "mcp": mcp_mod.has_mcp(),
        },
    }
    if args.json:
        print(json.dumps(status, indent=2, ensure_ascii=False))
        return 0

    print(f"scrylens {__version__}")
    print(f"  Cache dir:         {status['cache_dir']}")
    if fresh.get("error"):
        print(f"  Cache status:      MISSING / STALE ({fresh['error']})")
    else:
        age = f"{fresh['age_days']}d old" if fresh.get("age_days") is not None else "unknown age"
        state = "STALE" if fresh["stale"] else "FRESH"
        print(f"  Cache status:      {state} ({age}, refreshed_at={fresh.get('refreshed_at')})")
    counts = status["counts"]
    if counts.get("commander_legal") is not None:
        print(
            f"  Scryfall corpus:   {counts['commander_legal']:,} Commander-legal cards "
            f"({counts['oracle_cards']:,} total) | {counts['oracle_tags']:,} tags | "
            f"{counts['game_changers']} Game Changers"
        )
    files = status["files"]
    built = [k for k, v in files.items() if v]
    missing = [k for k, v in files.items() if not v]
    print(f"  Cached artifacts:  {', '.join(built) or 'none'}")
    if missing:
        print(f"  Not yet built:     {', '.join(missing)}")
    opt = status["optional_backends"]
    print(
        f"  Optional extras:   model2vec={'installed' if opt['model2vec'] else 'not installed'} | "
        f"fastembed={'installed' if opt['fastembed'] else 'not installed'} | "
        f"mcp={'installed' if opt['mcp'] else 'not installed'}"
    )
    if not files["oracle_cards"] or not files["oracle_tags"]:
        print("\nRun `scrylens refresh` to download local Scryfall Oracle Cards & Tags.")
    return 0


def _cmd_refresh(args: argparse.Namespace) -> int:
    if args.embeddings_only:
        res = refresh_mod.rebuild_embeddings(cache_dir=args.cache_dir, force=True)
        paths = CachePaths.from_dir(args.cache_dir)
        if args.with_synergy or paths.synergy_model_npz.exists():
            from .synergy_model import build_synergy_cache, download_synergy_model

            try:
                if args.with_synergy:
                    download_synergy_model(cache_dir=paths.root)
                if paths.synergy_model_npz.exists():
                    res["synergy_128"] = build_synergy_cache(cache_dir=paths.root, force=True)
            except Exception as exc:
                if args.with_synergy:
                    raise
                print(f"[warn] Skipping stale or invalid cached ScryLens v4 artifact ({exc}).", file=sys.stderr)
        if args.json:
            print(json.dumps(res, indent=2, ensure_ascii=False))
        else:
            syn_s = f", ScryLens v4={'yes' if res.get('synergy_128') else 'no'}" if (args.with_synergy or res.get("synergy_128")) else ""
            print(
                f"Rebuilt embeddings for {res['n_cards']:,} cards in {res.get('elapsed_s', 0)}s "
                f"(SVD={res.get('svd_shape')}, Potion={'yes' if res.get('has_potion') else 'no'}{syn_s})."
            )
        return 0

    manifest = refresh_mod.refresh_all(
        cache_dir=args.cache_dir,
        skip_embeddings=args.skip_embeddings,
        force_embeddings=args.force_embeddings,
        with_combos=args.with_combos,
        with_chronology=args.with_chronology,
        with_synergy=args.with_synergy,
    )
    if args.json:
        print(json.dumps(manifest, indent=2, ensure_ascii=False))
        return 0

    print(f"\n=== Scryfall Cache Refreshed ({manifest['refreshed_at']}) ===")
    print(f"  Cache dir:      {CachePaths.from_dir(args.cache_dir).root}")
    print(f"  Oracle cards:   {manifest['oracle_cards_count']:,} ({manifest['commander_legal_count']:,} Commander-legal)")
    print(f"  Oracle tags:    {manifest['oracle_tags_count']:,}")
    print(f"  Game Changers:  {manifest['game_changers_count']} (live synced)")
    if manifest["gc_added_vs_previous_cache"] or manifest["gc_removed_vs_previous_cache"]:
        print(f"    + Added GCs:   {manifest['gc_added_vs_previous_cache']}")
        print(f"    - Removed GCs: {manifest['gc_removed_vs_previous_cache']}")
    emb = manifest["embeddings"]
    if emb.get("skipped"):
        print("  Embeddings:     skipped")
    elif emb.get("rebuilt"):
        print(
            f"  Embeddings:     rebuilt ({emb['n_cards']:,} cards, SVD={emb.get('svd_shape')}, "
            f"Potion={'yes' if emb.get('has_potion') else 'no'}, {emb.get('elapsed_s')}s)"
        )
    else:
        print(f"  Embeddings:     already up to date ({emb['n_cards']:,} cards)")
    return 0


def _cmd_tags(args: argparse.Namespace) -> int:
    tag_idx = load_oracle_tags(cache_dir=args.cache_dir)
    if args.expand:
        slug = tag_idx.resolve_slug(args.query)
        if not slug:
            raise ValueError(f"Unknown Scryfall oracle tag: {args.query!r}")
        desc = (tag_idx.by_slug.get(slug) or {}).get("description") or ""
        children = sorted(tag_idx.expand_tag(slug, include_children=True) - {slug})
        ancestors = sorted(tag_idx.ancestors_of_tag(slug))
        payload = {
            "slug": slug,
            "description": desc,
            "direct_cards": len(tag_idx.oids_for_tag(slug, include_children=False)),
            "expanded_cards": len(tag_idx.oids_for_tag(slug, include_children=True)),
            "ancestors": ancestors,
            "descendants": children,
        }
        if args.json:
            print(json.dumps(payload, indent=2, ensure_ascii=False))
            return 0
        print(f"=== Tag: {slug} ({payload['direct_cards']} direct / {payload['expanded_cards']} expanded) ===")
        if desc:
            print(f"  Description: {desc}")
        if ancestors:
            print(f"  Ancestors:   {', '.join(ancestors)}")
        print(f"  Descendants ({len(children)}): {', '.join(children) or 'none'}")
        return 0

    limit = args.limit if args.limit > 0 else len(tag_idx.by_slug)
    hits = tag_idx.search_tags(args.query, limit=limit)
    if args.json:
        print(
            json.dumps(
                [{"slug": s, "cards": cnt, "description": desc} for s, cnt, desc in hits],
                indent=2,
                ensure_ascii=False,
            )
        )
        return 0
    print(f"=== Scryfall Oracle Tags matching {args.query!r} ({len(hits)} shown) ===")
    for slug, cnt, desc in hits:
        print(f"  {slug:34s} | {cnt:5d} cards | {desc[:90]}")
    return 0


def _cmd_find(args: argparse.Namespace) -> int:
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    cards, by_name = load_oracle(cache_dir=args.cache_dir)
    tag_idx = load_oracle_tags(cache_dir=args.cache_dir)
    excl = _deck_exclude_set(
        args.exclude_deck,
        cache_dir=args.cache_dir,
        refresh_deck=args.refresh_deck,
        known_names_lower={k.lower() for k in by_name},
    )

    hits = find_mod.query_cards(
        cards,
        tag_idx,
        tags_all=_flatten(args.tag) or None,
        any_tag_groups=args.any_tag or None,
        tags_not=_flatten(args.not_tag) or None,
        expand_children=not args.no_expand,
        oracle_regexes=args.oracle or None,
        oracle_any_groups=args.oracle_any or None,
        not_oracle_regexes=args.not_oracle or None,
        trigger_subject=args.trigger_subject,
        mv_min=args.mv_min,
        mv_max=args.mv_max,
        power_min=args.power_min,
        power_max=args.power_max,
        toughness_min=args.toughness_min,
        card_types=_flatten(args.card_types) or None,
        not_types=_flatten(args.not_type) or None,
        keywords=_flatten(args.keyword) or None,
        released_after=args.released_after,
        new_only=args.new_only,
        ci=args.ci,
        no_gc=args.no_gc,
        exclude_lands=args.exclude_lands,
        exclude_names=excl or None,
        concept=args.concept,
        sort_by=args.sort,
        cache_dir=args.cache_dir,
    )

    eff_top = args.top if args.top is not None else (0 if args.json else 50)
    shown = hits if (eff_top == 0 or len(hits) <= eff_top) else hits[:eff_top]
    payload: dict[str, Any] = {"total_matches": len(hits), "shown": len(shown), "top": shown}
    _attach_stale_meta(payload, fresh)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0

    if render_mod.use_rich_output(force_plain=args.plain):
        render_mod.render_card_rows_rich(
            f"find: {len(hits)} matches (showing {len(shown)})",
            shown,
            mode="find",
            compact=args.compact,
            show_tags=args.show_tags,
        )
        return 0

    print(f"=== find: {len(hits)} matches (showing {len(shown)}) ===")
    for i, r in enumerate(shown, 1):
        rk = f"#{r['edhrec_rank']:,}" if r["edhrec_rank"] is not None else "unranked"
        flags = render_mod._fmt_flags(r)
        rel_str = f" | rel={r['relevance']:.3f}" if "relevance" in r else ""
        flag_str = f" [{' '.join(flags)}]" if flags else ""
        meta = render_mod._fmt_meta_suffix(r)
        print(
            f"{i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s} | "
            f"{r['type_line'][:28]:28s}{meta} | {rk:9s}{rel_str}{flag_str}"
        )
        if not args.compact and r.get("oracle"):
            print(f"      {r['oracle'].replace(chr(10), ' / ')}")
        if args.show_tags and r.get("functional_tags"):
            print(f"      tags: {', '.join(r['functional_tags'][:15])}")
    return 0


def _cmd_discover(args: argparse.Namespace) -> int:
    if args.triage and not args.gap:
        raise ValueError("--triage requires --gap <gap_id>")

    tags_all = _flatten(args.tag) or None
    edhrec_pages = ([f"commanders/{args.edhrec}"] if args.edhrec else []) + list(args.edhrec_page)
    has_any_channel = any([
        tags_all,
        args.any_tag,
        args.oracle,
        args.oracle_any,
        args.trigger_subject,
        args.concept and args.concept.strip(),
        args.like,
        args.for_deck,
        edhrec_pages,
    ])
    if not has_any_channel:
        raise ValueError(
            "Provide at least one discovery channel: --tag, --any-tag, --oracle, --concept, --like, --for-deck, --edhrec, or --edhrec-page."
        )

    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    need_dense = bool(args.concept or args.like or args.for_deck or args.bge)
    sidx = CardSearchIndex(cache_dir=args.cache_dir, load_dense=need_dense, quiet=args.json)
    excl = _deck_exclude_set(
        args.exclude_deck,
        cache_dir=args.cache_dir,
        refresh_deck=args.refresh_deck,
        known_names_lower=set(sidx.lower_name_to_idx.keys()),
    )
    prev_cut: set[str] = set()
    for raw_cut in getattr(args, "previously_cut", None) or []:
        for part in str(raw_cut).split(","):
            if part.strip():
                prev_cut.add(part.strip())
    if getattr(args, "previously_cut_file", None):
        prev_cut.update(
            _deck_exclude_set(
                args.previously_cut_file,
                cache_dir=args.cache_dir,
                refresh_deck=args.refresh_deck,
                known_names_lower=set(sidx.lower_name_to_idx.keys()),
            )
        )
    eff_top = args.top if args.top is not None else (0 if args.json else 30)

    payload = discover_mod.run_discovery(
        sidx,
        ci=args.ci,
        no_gc=args.no_gc,
        max_gc=getattr(args, "max_gc", None),
        exclude_lands=args.exclude_lands,
        exclude_two_card_combos=args.no_two_card_combos,
        exclude_all_combos=getattr(args, "no_combos", False),
        exclude_names=excl or None,
        previously_cut=prev_cut or None,
        apply_deck_guardrails=not getattr(args, "no_guardrails", False),
        synergy_cfg_gamma=float(getattr(args, "tactical_steer", 0.0) or 0.0),
        mv_min=args.mv_min,
        mv_max=args.mv_max,
        power_min=args.power_min,
        power_max=args.power_max,
        toughness_min=args.toughness_min,
        card_types=_flatten(args.card_types) or None,
        not_types=_flatten(args.not_type) or None,
        keywords=_flatten(args.keyword) or None,
        released_after=args.released_after,
        new_only=args.new_only,
        tags_all=tags_all,
        any_tag_groups=args.any_tag or None,
        tags_not=_flatten(args.not_tag) or None,
        oracle_regexes=args.oracle or None,
        oracle_any_groups=args.oracle_any or None,
        not_oracle_regexes=args.not_oracle or None,
        trigger_subject=args.trigger_subject,
        strict_structured=args.strict_structured,
        ability_match_pairs=args.ability_match or None,
        concept=args.concept,
        like_cards=args.like or None,
        for_deck=args.for_deck,
        refresh_deck=args.refresh_deck,
        edhrec_pages=edhrec_pages or None,
        edhrec_sort=args.edhrec_sort,
        edhrec_top=args.edhrec_top,
        use_edhrec_cache=not args.no_cache,
        refresh_edhrec=args.refresh_edhrec,
        allow_partial_edhrec=args.allow_partial_edhrec,
        use_bge=args.bge,
        pop_tiebreak_weight=0.0 if args.no_pop_tiebreak else DEFAULT_POP_TIEBREAK_WEIGHT,
        top_k=eff_top,
        sort_by=args.sort,
        spellbook_deck=args.spellbook,
    )
    _attach_stale_meta(payload, fresh)
    exit_code = 0 if payload.get("upstream_ok", True) else 2

    if args.triage:
        ledger = triage_mod.load_ledger(args.triage)
        ingest_rows: list[dict[str, Any]] = []
        seen_ing: set[str] = set()
        for bucket in (payload["top"], payload.get("structured_omitted_from_top") or []):
            for row in bucket:
                if row["name"] not in seen_ing:
                    seen_ing.add(row["name"])
                    ingest_rows.append(row)
        by_group: dict[str, list[dict[str, Any]]] = {}
        for row in ingest_rows:
            for grp in row.get("channel_groups") or ["discover"]:
                by_group.setdefault(grp, []).append(row)
        cpools = payload.get("channel_pool_sizes") or {}
        for grp, grows in by_group.items():
            triage_mod.ingest_candidates(
                ledger,
                grows,
                gap=args.gap,
                source=f"discover:{grp}",
                pool_size=cpools.get(grp, len(grows)),
            )
        for fp in payload.get("failed_edhrec_pages") or []:
            triage_mod.record_failed_source(
                ledger,
                gap=args.gap,
                source=f"discover:edhrec:{fp['page']}",
                error=fp["error"],
            )
        triage_mod.save_ledger(args.triage, ledger)

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_code

    if render_mod.use_rich_output(force_plain=args.plain):
        sub_bits = [f"channels={payload['channel_groups']} ({len(payload['channels_used'])} views)"]
        if payload["inferred_tags"]:
            sub_bits.append(f"tag-PRF: {', '.join(payload['inferred_tags'])}")
        render_mod.render_card_rows_rich(
            f"discover (RRF): {payload['total_matches']} matches (showing {payload['shown']})",
            payload["top"],
            mode="discover",
            compact=args.compact,
            show_tags=args.show_tags,
            spellbook_enabled=bool(args.spellbook),
            subtitle=" | ".join(sub_bits),
        )
        return exit_code

    print(
        f"=== discover (RRF): {payload['total_matches']} matches (showing {payload['shown']}) | "
        f"channels={payload['channel_groups']} ({len(payload['channels_used'])} sub-views) ==="
    )
    if payload.get("structured_total_matches") is not None:
        trunc_note = (
            f" (non-strict channel capped at {payload['structured_truncated_to']}; pass --strict-structured --top 0 for all)"
            if payload.get("structured_truncated_to")
            else ""
        )
        print(f"  [structured pool] {payload['structured_total_matches']} exact tag/oracle matches{trunc_note}")
    if payload["inferred_tags"]:
        print(f"  [tag-PRF centroid] {', '.join(payload['inferred_tags'])}")
    if payload["spellbook"]:
        sb = payload["spellbook"]
        if "error" in sb:
            print(f"  [spellbook FAILED] {sb['error']}")
        else:
            rec_s = render_mod._fmt_spellbook_rec(sb)
            print(
                f"  [spellbook] bracket={sb.get('bracket_tag')}{rec_s} | "
                f"included={sb['included_combos_count']} | 1-away={sb['almost_included_count']}"
            )

    for i, r in enumerate(payload["top"], 1):
        rk = f"#{r['edhrec_rank']:,}" if r["edhrec_rank"] is not None else "unranked"
        flags = render_mod._fmt_flags(r, spellbook_enabled=bool(args.spellbook))
        ch_str = "+".join(r["channel_groups"])
        syn_str = f" syn={r['edhrec_synergy']:+.0f}%" if "edhrec_synergy" in r and r["edhrec_synergy"] is not None else ""
        flag_str = f" [{' '.join(flags)}]" if flags else ""
        meta = render_mod._fmt_meta_suffix(r)
        print(
            f"{i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s}{meta} | {rk:9s} | "
            f"rrf={r['rrf_score']:.4f} | ch({r['channel_count']}):{ch_str}{syn_str}{flag_str}"
        )
        if not args.compact and r.get("oracle"):
            print(f"      {r['oracle'].replace(chr(10), ' / ')}")
        if args.show_tags and r.get("functional_tags"):
            print(f"      tags: {', '.join(r['functional_tags'])}")
        if r.get("combo_partners"):
            print(f"      -> completes combo(s): {r['combo_partners']}")

    if payload.get("structured_omitted_from_top"):
        om = payload["structured_omitted_from_top"]
        print(f"\n--- Remaining exact structured matches outside top-{payload['shown']} ({len(om)}) ---")
        for r in om:
            rk = f"#{r['edhrec_rank']:,}" if r["edhrec_rank"] is not None else "unranked"
            flags = render_mod._fmt_flags(r)
            flag_str = f" [{' '.join(flags)}]" if flags else ""
            meta = render_mod._fmt_meta_suffix(r)
            print(f"  + {r['name']:34s} | {r['mana_cost']:9s}{meta} | {rk:9s}{flag_str}")
            if not args.compact and r.get("oracle"):
                print(f"      {r['oracle'].replace(chr(10), ' / ')}")

    if payload["sleeper_spotlight"]:
        print("\n--- Sleeper / New-Release Spotlight ---")
        for s in payload["sleeper_spotlight"]:
            rk = f"#{s['edhrec_rank']:,}" if s["edhrec_rank"] is not None else "unranked"
            st = f" | {s['stats']}" if s.get("stats") else ""
            print(
                f"  * {s['name']:34s} | {s['mana_cost']:9s}{st} | {str(s['released_at'])[:10]} | {rk:9s} | "
                f"ch={','.join(s['channel_groups'])}"
            )
    return exit_code


def _cmd_ask(args: argparse.Namespace) -> int:
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    client = Scrylens(cache_dir=args.cache_dir, load_dense=True, quiet=args.json)
    res = client.ask(
        args.concept,
        ci=args.ci,
        mv_min=args.mv_min,
        mv_max=args.mv_max,
        card_types=_flatten(args.card_types) or None,
        not_types=_flatten(args.not_type) or None,
        not_tags=_flatten(args.not_tag) or None,
        released_after=args.released_after,
        new_only=args.new_only,
        no_gc=args.no_gc,
        exclude_lands=args.exclude_lands,
        exclude_deck=args.exclude_deck,
        refresh_deck=args.refresh_deck,
        sort_by=args.sort,
        top=args.top,
    )
    payload = dict(res)
    _attach_stale_meta(payload, fresh)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0
    if render_mod.use_rich_output(force_plain=args.plain):
        sub = f"tag-PRF: {', '.join(res.inferred_tags)}" if res.inferred_tags else None
        render_mod.render_card_rows_rich(
            f"ask: {args.concept!r} ({res.shown} shown)",
            list(res.top),
            mode="discover",
            compact=args.compact,
            show_tags=args.show_tags,
            subtitle=sub,
        )
        return 0
    print(f"=== ask: {args.concept!r} ({res.shown} shown) ===")
    if res.inferred_tags:
        print(f"  [tag-PRF] {', '.join(res.inferred_tags)}")
    for i, r in enumerate(res.top, 1):
        rk = f"#{r['edhrec_rank']:,}" if r["edhrec_rank"] is not None else "unranked"
        flags = render_mod._fmt_flags(r)
        flag_str = f" [{' '.join(flags)}]" if flags else ""
        meta = render_mod._fmt_meta_suffix(r)
        print(f"{i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s}{meta} | {rk:9s} | rrf={r['rrf_score']:.4f}{flag_str}")
        if not args.compact and r.get("oracle"):
            print(f"      {r['oracle'].replace(chr(10), ' / ')}")
    return 0


def _cmd_similar(args: argparse.Namespace) -> int:
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    sidx = CardSearchIndex(cache_dir=args.cache_dir, load_dense=True, quiet=args.json)
    excl = _deck_exclude_set(
        args.exclude_deck,
        cache_dir=args.cache_dir,
        refresh_deck=args.refresh_deck,
        known_names_lower=set(sidx.lower_name_to_idx.keys()),
    )
    payload = discover_mod.find_similar_cards(
        sidx,
        args.cards,
        ci=args.ci,
        no_gc=args.no_gc,
        exclude_lands=args.exclude_lands,
        exclude_names=excl or None,
        mv_min=args.mv_min,
        mv_max=args.mv_max,
        card_types=_flatten(args.card_types) or None,
        not_types=_flatten(args.not_type) or None,
        tags_not=_flatten(args.not_tag) or None,
        released_after=args.released_after,
        new_only=args.new_only,
        use_bge=args.bge,
        top_k=args.top,
    )
    _attach_stale_meta(payload, fresh)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return 0

    if render_mod.use_rich_output(force_plain=args.plain):
        render_mod.render_card_rows_rich(
            f"similar to {', '.join(payload['seeds'])} ({payload['shown']} shown)",
            payload["top"],
            mode="similar",
            compact=args.compact,
            show_tags=args.show_tags,
        )
        return 0

    print(f"=== similar to {', '.join(payload['seeds'])} ({payload['shown']} shown) ===")
    for i, r in enumerate(payload["top"], 1):
        rk = f"#{r['edhrec_rank']:,}" if r["edhrec_rank"] is not None else "unranked"
        flags = render_mod._fmt_flags(r)
        flag_str = f" [{' '.join(flags)}]" if flags else ""
        meta = render_mod._fmt_meta_suffix(r)
        bd = r["sim_breakdown"]
        bd_s = f"tf={bd['tfidf']:.2f} tag={bd['tag']:.2f} svd={bd['svd']:.2f}" + (
            f" bge={bd['bge']:.2f}" if "bge" in bd else ""
        )
        print(
            f"{i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s}{meta} | "
            f"{rk:9s} | sim={r['sim']:.3f} ({bd_s}){flag_str}"
        )
        if not args.compact and r.get("oracle"):
            print(f"      {r['oracle'].replace(chr(10), ' / ')}")
        if args.show_tags and r.get("functional_tags"):
            print(f"      tags: {', '.join(r['functional_tags'])}")
    return 0


def _cmd_gaps(args: argparse.Namespace) -> int:
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    client = Scrylens(cache_dir=args.cache_dir, load_dense=False, quiet=args.json)
    rep = dict(client.gaps(args.deck, refresh_deck=args.refresh_deck))
    _attach_stale_meta(rep, fresh)
    if args.json:
        print(json.dumps(rep, indent=2, ensure_ascii=False))
        return 0
    if render_mod.use_rich_output(force_plain=args.plain):
        render_mod.render_gaps_rich(rep)
    else:
        render_mod.render_gaps_plain(rep)
    return 0


def _cmd_cuts(args: argparse.Namespace) -> int:
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    client = Scrylens(cache_dir=args.cache_dir, load_dense=True, quiet=args.json)
    rep = client.cuts(args.deck, limit=args.limit, refresh_deck=args.refresh_deck)
    _attach_stale_meta(rep, fresh)
    if args.json:
        print(json.dumps(rep, indent=2, ensure_ascii=False))
        return 0
    cmdr_s = " + ".join(rep.get("commanders") or ["Deck"])
    print(f"=== ScryLens v4 Cut & Typicality Audit: {cmdr_s} ({rep.get('color_identity')}) ===")
    if rep.get("self_nonbos"):
        print(f"\n[Self-Nonbos ({len(rep['self_nonbos'])})]")
        for item in rep["self_nonbos"]:
            print(f"  ! {item['name']:32s} | {'; '.join(item.get('self_warnings') or [])}")
    print(f"\n[Least Typical / Flex Cut Candidates ({len(rep.get('least_typical') or [])})]")
    for i, item in enumerate(rep.get("least_typical") or [], 1):
        print(
            f"  {i:2d}. {item['name']:32s} | rank #{item['typicality_rank']:<4d} | "
            f"{item['typicality_label']:21s} | {item['note']}"
        )
    return 0


def _cmd_check(args: argparse.Namespace) -> int:
    if args.test_add and not args.combos:
        raise ValueError("--test-add requires --combos")
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    client = Scrylens(cache_dir=args.cache_dir, load_dense=False, quiet=args.json)
    res = client.check(
        args.deck,
        combos=args.combos,
        local_combos=args.local_combos,
        test_add=args.test_add or None,
        refresh_deck=args.refresh_deck,
    )
    payload = dict(res)
    _attach_stale_meta(payload, fresh)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        render_mod.render_check(payload, plain=args.plain)
        lc = payload.get("local_combos")
        if isinstance(lc, dict):
            print(
                f"\n=== Local Commander Spellbook Combos ({lc.get('snapshot_date') or 'cached'}, "
                f"{lc.get('n_variants_indexed', 0):,} variants) ==="
            )
            print(
                f"  Present: {lc.get('present_count', 0)} ({lc.get('two_card_present_count', 0)} 2-card) | "
                f"Conditional: {lc.get('conditional_count', 0)} | "
                f"1-card-away: {lc.get('one_card_away_count', 0)} ({lc.get('two_card_completer_count', 0)} 2-card completers)"
            )
            for item in (lc.get("present") or [])[:10]:
                bt = f"[{item['bracket_tag']}] " if item.get("bracket_tag") else ""
                print(f"    + {bt}{' + '.join(item['cards'])} -> {item['result']} ({item['url']})")
    if not res.upstream_ok:
        return 2
    return 0 if res.ok else 1


def _cmd_upgrade(args: argparse.Namespace) -> int:
    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)
    client = Scrylens(cache_dir=args.cache_dir, load_dense=True, quiet=args.json)
    res = client.upgrade(
        args.deck,
        per_gap=args.per_gap,
        top_synergy=args.top,
        no_gc=not args.allow_gc,
        combos=args.combos,
        refresh_deck=args.refresh_deck,
    )
    payload = dict(res)
    _attach_stale_meta(payload, fresh)
    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        render_mod.render_upgrade(payload, compact=args.compact, plain=args.plain)
    return 0 if res.upstream_ok else 2


def _cmd_open(args: argparse.Namespace) -> int:
    base_url = args.url.rstrip("/") + "/"
    deck = resolve_deck(args.deck, cache_dir=args.cache_dir, refresh=args.refresh_deck)
    frag = encode_deck_fragment(deck)
    full_url = f"{base_url}#deck={frag}"
    if args.json:
        print(json.dumps({"url": full_url, "cards": len(deck.all_card_names), "commanders": deck.commanders}))
    else:
        print(full_url)
    if not args.no_browser:
        webbrowser.open(full_url)
    return 0


def _cmd_mcp(args: argparse.Namespace) -> int:
    mcp_mod.run_mcp_server(
        cache_dir=args.cache_dir,
        ledger_path=args.ledger,
        load_dense=not args.no_dense,
    )
    return 0


def _cmd_screen(args: argparse.Namespace) -> int:
    if args.test_add and not args.spellbook:
        raise ValueError("--test-add requires --spellbook <decklist>")

    edhrec_pages = ([f"commanders/{args.edhrec}"] if args.edhrec else []) + list(args.edhrec_page)
    if not any([args.cards, args.from_query_json, edhrec_pages, args.spellbook]):
        raise ValueError(
            "Provide at least one input for `screen`: --cards, --from-query-json, --edhrec, --edhrec-page, or --spellbook."
        )

    fresh = check_cache_freshness(strict=args.strict_freshness, warn=not args.json, cache_dir=args.cache_dir)

    query_rows: list[dict[str, Any]] | None = None
    if args.from_query_json:
        raw_txt = sys.stdin.read() if args.from_query_json == "-" else Path(args.from_query_json).read_text(encoding="utf-8")
        qdata = json.loads(raw_txt)
        if isinstance(qdata, list):
            query_rows = [{"name": x} if isinstance(x, str) else x for x in qdata]
        elif isinstance(qdata, dict):
            rows_raw = qdata.get("top") if isinstance(qdata.get("top"), list) else qdata.get("candidates")
            if not isinstance(rows_raw, list):
                raise ValueError("Unsupported JSON format for --from-query-json: expected 'top' or 'candidates' list.")
            query_rows = list(rows_raw)
        else:
            raise ValueError("Unsupported JSON format for --from-query-json")

    payload = screen_mod.screen_candidates(
        cards=args.cards or None,
        query_rows=query_rows,
        edhrec_pages=edhrec_pages or None,
        edhrec_sort=args.edhrec_sort,
        edhrec_top=args.edhrec_top,
        use_edhrec_cache=not args.no_cache,
        refresh_edhrec=args.refresh_edhrec,
        allow_partial_edhrec=args.allow_partial_edhrec,
        ci=args.ci,
        no_gc=args.no_gc,
        exclude_lands=args.exclude_lands,
        exclude_deck=args.exclude_deck,
        refresh_deck=args.refresh_deck,
        tags_all=args.tag or None,
        oracle_regexes=args.oracle or None,
        spellbook_deck=args.spellbook,
        test_add=args.test_add or None,
        cache_dir=args.cache_dir,
    )
    _attach_stale_meta(payload, fresh)
    exit_code = 0 if payload.get("upstream_ok", True) else 2

    if args.json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_code

    sb = payload["spellbook"]
    if sb:
        if "error" in sb:
            print(f"=== Commander Spellbook FAILED ({Path(sb['deck']).name}): {sb['error']} ===")
        else:
            extra_s = f" + {sb['extra_cards']}" if sb["extra_cards"] else ""
            print(f"=== Commander Spellbook ({Path(sb['deck']).name}{extra_s}) ===")
            rec_s = render_mod._fmt_spellbook_rec(sb)
            print(
                f"  Bracket tag: {sb.get('bracket_tag')}{rec_s} | "
                f"Included combos: {sb['included_combos_count']} | "
                f"1-card-away combos: {sb['almost_included_count']}"
            )
            for ic in sb["included_combos"]:
                print(f"    [INCLUDED {ic['bracketTag']}] {' + '.join(ic['cards'])} -> {', '.join(ic['produces'])}")

    screened = payload["candidates"]
    if screened:
        if render_mod.use_rich_output(force_plain=args.plain):
            render_mod.render_card_rows_rich(
                f"Screened Candidates ({len(screened)})",
                screened,
                mode="screen",
                compact=args.compact,
                spellbook_enabled=bool(args.spellbook),
            )
            return exit_code
        print(f"\n=== Screened Candidates ({len(screened)}) ===")
        for i, r in enumerate(screened, 1):
            if "error" in r:
                print(f"{i:2d}. {r['name']:34s} | ERROR: {r['error']}")
                continue
            rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "unranked"
            flags = render_mod._fmt_flags(r, spellbook_enabled=bool(args.spellbook))
            meta_bits = []
            if r.get("stats"):
                meta_bits.append(str(r["stats"]))
            if r.get("layout_label"):
                meta_bits.append(f"[{r['layout_label']}]")
            if r.get("sim") is not None:
                meta_bits.append(f"sim={r['sim']:.3f}")
            if r.get("rrf_score") is not None:
                meta_bits.append(f"rrf={r['rrf_score']:.4f}")
            if r.get("edhrec_synergy") is not None:
                meta_bits.append(f"syn={r['edhrec_synergy']:+.0f}% ({r['edhrec_num_decks']}d)")
            meta_str = (" | " + " ".join(meta_bits)) if meta_bits else ""
            flag_str = f" [{' '.join(flags)}]" if flags else ""
            print(f"{i:2d}. {r['name']:34s} | {r['mana_cost']:9s} | {r['color_identity']:3s} | {rk:9s}{meta_str}{flag_str}")
            if not args.compact and r.get("oracle"):
                print(f"      {r['oracle']}")
            if r.get("combo_partners"):
                print(f"      -> completes combo(s): {r['combo_partners']}")
    return exit_code


def _cmd_triage(args: argparse.Namespace) -> int:
    tcmd = args.triage_cmd
    must_exist = tcmd != "ingest" and not (tcmd == "decide" and getattr(args, "create", False))
    ledger = triage_mod.load_ledger(args.ledger, must_exist=must_exist)

    if tcmd == "ingest":
        raw = sys.stdin.read() if args.from_json == "-" else Path(args.from_json).read_text(encoding="utf-8")
        payload = json.loads(raw)
        cands = triage_mod.extract_candidate_names(payload)
        psize = args.pool_size
        if psize is None and isinstance(payload, dict):
            candidates_totals = [
                int(payload[k])
                for k in ("total_matches", "structured_total_matches")
                if payload.get(k) is not None
            ]
            if candidates_totals:
                psize = max(candidates_totals)
        res = triage_mod.ingest_candidates(ledger, cands, gap=args.gap, source=args.source, pool_size=psize)
        triage_mod.save_ledger(args.ledger, ledger)
        print(json.dumps(res))
        return 0
    if tcmd == "decide":
        is_new = triage_mod.set_decision(ledger, args.card, args.decision, args.reason, gap=args.gap)
        triage_mod.save_ledger(args.ledger, ledger)
        if is_new:
            hint = triage_mod.spellcheck_card_hint(args.card, cache_dir=args.cache_dir)
            print(f"[warn] {args.card!r} was not previously in ledger — created new manual entry.{hint}", file=sys.stderr)
        if args.json:
            print(json.dumps({"card": args.card, "decision": args.decision, "reason": args.reason, "created": is_new}))
        else:
            print(f"Recorded {args.card}: {args.decision}")
        return 0
    if tcmd == "audit":
        res = triage_mod.audit_ledger(
            ledger,
            pool_max=args.pool_max,
            allow_sampled_large_pools=args.allow_sampled_large_pools,
        )
        print(json.dumps(res, indent=2, ensure_ascii=False))
        return 1 if (args.strict and not res["clean"]) else 0
    if tcmd == "acknowledge-pool":
        triage_mod.acknowledge_large_pool(ledger, gap=args.gap, source=args.source, reason=args.reason)
        triage_mod.save_ledger(args.ledger, ledger)
        if args.json:
            print(json.dumps({"gap": args.gap, "source": args.source, "reason": args.reason, "acknowledged": True}))
        else:
            print(f"Acknowledged sampled large pool for gap={args.gap!r} source={args.source!r}")
        return 0
    if tcmd == "render":
        md = triage_mod.render_markdown(ledger)
        if args.out:
            args.out.write_text(md, encoding="utf-8")
            if args.json:
                print(json.dumps({"out": str(args.out), "cards": len(ledger.get("cards") or {})}))
        elif args.json:
            print(json.dumps({"markdown": md, "cards": len(ledger.get("cards") or {})}, ensure_ascii=False))
        else:
            print(md, end="")
        return 0
    if tcmd == "pending":
        recs = triage_mod.pending_cards(ledger, gap=args.gap)
        shown = recs if args.top == 0 else recs[: args.top]
        if args.json:
            print(json.dumps(shown, indent=2, ensure_ascii=False))
            return 0
        print(f"=== Pending Triage Cards ({len(recs)} total, showing {len(shown)}) ===")
        for i, r in enumerate(shown, 1):
            rk = f"#{r['edhrec_rank']:,}" if r.get("edhrec_rank") is not None else "n/a"
            srcs = ",".join(r.get("sources") or [])
            gaps = ",".join(r.get("gaps") or [])
            print(
                f"  {i:2d}. {r['name']:34s} | {r.get('mana_cost', ''):9s} | rk={rk:8s} | "
                f"srcs={len(r.get('sources') or [])} ({srcs}) | gaps={gaps}"
            )
        return 0
    raise ValueError(f"Unknown triage subcommand: {tcmd!r}")


# ------------------------------------------------------------------ parser tree
def _add_shared_cache_arg(parser: argparse.ArgumentParser, *, is_root: bool = False) -> None:
    kwargs: dict[str, Any] = {
        "help": "Override local cache directory (defaults to SCRYLENS_CACHE_DIR or ~/.cache/scrylens).",
    }
    if is_root:
        kwargs["default"] = None
    else:
        kwargs["default"] = argparse.SUPPRESS
    parser.add_argument("--cache-dir", **kwargs)


def _add_common_filters(p: argparse.ArgumentParser) -> None:
    p.add_argument("--ci", default=None, help="Color identity subset (WUB, BG, C) or MTG name (esper, sultai, five-color, colorless).")
    p.add_argument("--mv-min", type=float, default=None, help="Minimum mana value.")
    p.add_argument("--mv-max", type=float, default=None, help="Maximum mana value.")
    p.add_argument("--type", dest="card_types", nargs="+", action="append", default=[], help="Type filter (OR): creature, instant, permanent, noncreature, nonland, etc.")
    p.add_argument("--not-type", nargs="+", action="append", default=[], help="Exclude cards matching type(s), including permanent/noncreature/nonland.")
    p.add_argument("--not-tag", nargs="+", action="append", default=[], help="Exclude cards with Scryfall oracle tag(s).")
    p.add_argument("--released-after", default=None, help="Latest Scryfall printing release date floor (YYYY-MM-DD); combine with --new-only for first printings.")
    p.add_argument("--new-only", action="store_true", help="Exclude reprints (first printings only).")
    p.add_argument("--no-gc", action="store_true", help="Exclude Commander Game Changers.")
    p.add_argument("--exclude-lands", action="store_true", help="Exclude front-face land cards.")
    p.add_argument("--exclude-deck", default=None, help="Exclude cards present in this decklist file, Archidekt/Moxfield URL, or '-' for stdin.")
    p.add_argument("--refresh-deck", action="store_true", help="Bypass 10-minute cache when fetching a remote deck URL.")


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="scrylens",
        description="Multi-view MTG Commander card search, discovery, deck gap analysis, and combo screening.",
    )
    ap.add_argument("--version", action="version", version=f"scrylens {__version__}")
    _add_shared_cache_arg(ap, is_root=True)
    sub = ap.add_subparsers(dest="command", required=True)

    # status
    p_st = sub.add_parser("status", help="Inspect local cache health, corpus counts, and installed optional extras.")
    _add_shared_cache_arg(p_st)
    p_st.add_argument("--json", action="store_true", help="Output JSON.")
    p_st.set_defaults(func=_cmd_status)

    # refresh
    p_rf = sub.add_parser("refresh", help="Download Scryfall Oracle Cards, Oracle Tags, live Game Changers, and build local indices.")
    _add_shared_cache_arg(p_rf)
    p_rf.add_argument("--skip-embeddings", action="store_true", help="Download Scryfall data without building embeddings or sparse index.")
    p_rf.add_argument("--force-embeddings", action="store_true", help="Force embedding rebuild even if cache aligns.")
    p_rf.add_argument("--embeddings-only", action="store_true", help="Rebuild local embeddings without re-downloading Scryfall bulk data.")
    p_rf.add_argument("--with-combos", action="store_true", help="Also download Commander Spellbook bulk variants for instant offline combo screening.")
    p_rf.add_argument("--with-chronology", action="store_true", help="Also build true first-printing chronology table (first_printings.json) from Scryfall default_cards.")
    p_rf.add_argument("--with-synergy", action="store_true", help="Also download & align ScryLens v4 deck recommendation model.")
    p_rf.add_argument("--json", action="store_true", help="Output JSON manifest.")
    p_rf.set_defaults(func=_cmd_refresh)

    # tags
    p_tg = sub.add_parser("tags", help="Search Scryfall Oracle Tags or inspect a tag's hierarchy.")
    _add_shared_cache_arg(p_tg)
    p_tg.add_argument("query", help="Substring to search for, or exact tag slug with --expand.")
    p_tg.add_argument("--expand", action="store_true", help="Show ancestors and expanded descendant slugs for an exact tag.")
    p_tg.add_argument("--limit", type=_non_negative_int, default=30, help="Max tags to show (default 30, 0=unlimited).")
    p_tg.add_argument("--json", action="store_true", help="Output JSON.")
    p_tg.set_defaults(func=_cmd_tags)

    # ask (shortcut for concept discovery)
    p_ask = sub.add_parser("ask", help="Quick natural-language card search (shortcut for `discover --concept`).")
    _add_shared_cache_arg(p_ask)
    p_ask.add_argument("concept", help="Natural-language MTG rules/effect query.")
    _add_common_filters(p_ask)
    p_ask.add_argument("--sort", choices=("rrf", "agreement", "sleeper", "newest", "mv"), default="rrf")
    p_ask.add_argument("--top", type=_non_negative_int, default=15, help="Max results (default 15, 0=all).")
    p_ask.add_argument("--show-tags", action="store_true")
    p_ask.add_argument("--compact", action="store_true")
    p_ask.add_argument("--plain", action="store_true", help="Disable rich formatting even in a TTY.")
    p_ask.add_argument("--strict-freshness", action="store_true")
    p_ask.add_argument("--json", action="store_true")
    p_ask.set_defaults(func=_cmd_ask)

    # check (shortcut for legality + optional Spellbook combo check)
    p_chk = sub.add_parser("check", help="Check deck legality, CR 702.124 commander pairing, Game Changers, and optional combos.")
    _add_shared_cache_arg(p_chk)
    p_chk.add_argument("deck", help="Decklist file path, Archidekt/Moxfield URL, or '-' for stdin.")
    p_chk.add_argument("--combos", action="store_true", help="Also run live Commander Spellbook combo & bracket check.")
    p_chk.add_argument("--local-combos", action="store_true", help="Run instant offline Commander Spellbook combo scan using cached bulk variants.")
    p_chk.add_argument("--test-add", nargs="*", default=[], help="With --combos, test adding card(s) to the deck.")
    p_chk.add_argument("--refresh-deck", action="store_true")
    p_chk.add_argument("--plain", action="store_true")
    p_chk.add_argument("--strict-freshness", action="store_true")
    p_chk.add_argument("--json", action="store_true")
    p_chk.set_defaults(func=_cmd_check)

    # upgrade (shortcut combining gaps + targeted picks + synergy + sleepers + newest)
    p_upg = sub.add_parser("upgrade", help="Analyze deck gaps and suggest targeted upgrades, synergy picks, sleepers, and new cards.")
    _add_shared_cache_arg(p_upg)
    p_upg.add_argument("deck", help="Decklist file path, Archidekt/Moxfield URL, or '-' for stdin.")
    p_upg.add_argument("--per-gap", type=_non_negative_int, default=5, help="Candidates per detected gap (default 5).")
    p_upg.add_argument("--top", type=_non_negative_int, default=10, help="Top whole-deck synergy picks (default 10).")
    p_upg.add_argument("--allow-gc", action="store_true", help="Allow Commander Game Changers in upgrade picks.")
    p_upg.add_argument("--combos", action="store_true", help="Check suggested cards against live Commander Spellbook combos.")
    p_upg.add_argument("--refresh-deck", action="store_true")
    p_upg.add_argument("--compact", action="store_true")
    p_upg.add_argument("--plain", action="store_true")
    p_upg.add_argument("--strict-freshness", action="store_true")
    p_upg.add_argument("--json", action="store_true")
    p_upg.set_defaults(func=_cmd_upgrade)

    # open (bridge CLI/URL decks directly into static GitHub Pages WASM UI via #deck= fragment)
    p_op = sub.add_parser("open", help="Open a decklist (file, Archidekt/Moxfield URL, or '-') in the static scrylens web UI.")
    _add_shared_cache_arg(p_op)
    p_op.add_argument("deck", help="Decklist file path, Archidekt/Moxfield URL, or '-' for stdin.")
    p_op.add_argument("--url", default=DEFAULT_PAGES_URL, help=f"Base URL of the scrylens web UI (default {DEFAULT_PAGES_URL}).")
    p_op.add_argument("--no-browser", action="store_true", help="Print the URL without launching a browser.")
    p_op.add_argument("--refresh-deck", action="store_true")
    p_op.add_argument("--json", action="store_true")
    p_op.set_defaults(func=_cmd_open)

    # mcp (official MCP stdio server)
    p_mcp = sub.add_parser("mcp", help="Run the warm-index Model Context Protocol (MCP) stdio server (requires scrylens[mcp]).")
    _add_shared_cache_arg(p_mcp)
    p_mcp.add_argument("--ledger", type=Path, default=None, help="Optional triage ledger file exposed to MCP triage tools.")
    p_mcp.add_argument("--no-dense", action="store_true", help="Run without loading SVD/Potion dense arrays.")
    p_mcp.set_defaults(func=_cmd_mcp)

    # discover
    p_dc = sub.add_parser("discover", help="Multi-channel RRF discovery (tags + concept BM25/dense + seed/deck similarity + EDHREC).")
    _add_shared_cache_arg(p_dc)
    p_dc.add_argument("--tag", nargs="+", action="append", default=[], help="Required Scryfall tag(s) (AND, expands children).")
    p_dc.add_argument("--any-tag", nargs="+", action="append", default=[], help="OR group of Scryfall tags (repeatable).")
    p_dc.add_argument("--oracle", action="append", default=[], help="Required case-insensitive oracle regex (AND).")
    p_dc.add_argument("--oracle-any", nargs="+", action="append", default=[], help="OR group of oracle regexes.")
    p_dc.add_argument("--not-oracle", action="append", default=[], help="Excluded oracle regex (applied to all channels).")
    p_dc.add_argument(
        "--trigger-subject",
        choices=("you", "opponent", "any"),
        default=None,
        help="Filter triggered abilities by subject: 'you', 'opponent', or 'any' ('a player' / 'each player').",
    )
    p_dc.add_argument("--strict-structured", action="store_true", help="Make structured tag/oracle filters a hard gate across all channels.")
    p_dc.add_argument("--ability-match", nargs=2, action="append", metavar=("TRIGGER_RE", "PAYOFF_RE"), default=[], help="Boost cards where both regexes occur in the SAME ability paragraph.")
    p_dc.add_argument("--concept", default=None, help="Free-text MTG rules/concept query (BM25 + TF-IDF + Potion + tag-PRF).")
    p_dc.add_argument("--like", nargs="+", default=[], help="Seed card name(s) for multi-view similarity.")
    p_dc.add_argument("--for-deck", default=None, help="Seed whole-deck synergy discovery from a file, Archidekt/Moxfield URL, or '-' for stdin.")
    p_dc.add_argument(
        "--tactical-steer",
        type=float,
        default=0.0,
        help="ScryLens v4 Match Focus (-0.20 commander staples, 0 balanced, +0.25 your 99 first, +0.50 deep 99 synergy).",
    )
    p_dc.add_argument(
        "--no-guardrails",
        action="store_true",
        help="Disable deterministic mechanical prerequisite & trigger-semantics guardrails.",
    )
    p_dc.add_argument("--bge", action="store_true", help="Add Stage-2 BGE-small-en-v1.5 contextual reranking (requires scrylens[bge]).")
    p_dc.add_argument("--no-pop-tiebreak", action="store_true", help="Disable the new-release-protected playability tiebreaker.")
    p_dc.add_argument("--edhrec", default=None, help="EDHREC commander slug (e.g. atraxa-praetors-voice).")
    p_dc.add_argument("--edhrec-page", action="append", default=[], help="EDHREC page path (e.g. tags/second-draw; repeatable).")
    p_dc.add_argument("--edhrec-sort", choices=("synergy", "lift", "decks"), default="synergy")
    p_dc.add_argument("--edhrec-top", type=_non_negative_int, default=60)
    p_dc.add_argument("--no-cache", action="store_true", help="Do not read or write the 24h local EDHREC disk cache.")
    p_dc.add_argument("--refresh-edhrec", action="store_true", help="Force refresh of cached EDHREC pages.")
    p_dc.add_argument("--allow-partial-edhrec", action="store_true", help="Do not exit 2 if one of multiple EDHREC pages fails.")
    _add_common_filters(p_dc)
    p_dc.add_argument("--power-min", type=float, default=None)
    p_dc.add_argument("--power-max", type=float, default=None)
    p_dc.add_argument("--toughness-min", type=float, default=None)
    p_dc.add_argument("--keyword", nargs="+", action="append", default=[])
    p_dc.add_argument("--spellbook", default=None, help="Check live Commander Spellbook combos against this decklist/URL.")
    p_dc.add_argument(
        "--no-two-card-combos",
        action="store_true",
        help="Hide known 2-card Commander Spellbook combo completions for --for-deck / --spellbook (uses local SLCB index).",
    )
    p_dc.add_argument(
        "--no-combos",
        action="store_true",
        help="Hide ALL 1-card-away exact Commander Spellbook combo completions (2+ cards) before top-K truncation.",
    )
    p_dc.add_argument(
        "--max-gc",
        type=int,
        default=None,
        help="Automatically enforce --no-gc when --for-deck already meets or exceeds this Game Changer cap (e.g. 3 for Bracket 3).",
    )
    p_dc.add_argument(
        "--previously-cut",
        action="append",
        default=[],
        help="Comma-separated card name(s) previously cut/dismissed from this deck (excluded before top-K).",
    )
    p_dc.add_argument(
        "--previously-cut-file",
        default=None,
        help="Text file listing previously cut/ignored cards to suppress before top-K.",
    )
    p_dc.add_argument("--triage", type=Path, default=None, help="Ingest candidates directly into this triage.json ledger.")
    p_dc.add_argument("--gap", default=None, help="Gap ID when using --triage.")
    p_dc.add_argument("--sort", choices=("rrf", "agreement", "sleeper", "newest", "mv"), default="rrf")
    p_dc.add_argument("--top", type=_non_negative_int, default=None, help="Max results (default 30 terminal, 0=unlimited with --json).")
    p_dc.add_argument("--show-tags", action="store_true", help="Display top functional Scryfall tags per card.")
    p_dc.add_argument("--compact", action="store_true", help="Hide full oracle text.")
    p_dc.add_argument("--plain", action="store_true", help="Disable rich formatting even in a TTY.")
    p_dc.add_argument("--strict-freshness", action="store_true", help="Fail if local Scryfall cache is >7 days old.")
    p_dc.add_argument("--json", action="store_true", help="Output JSON.")
    p_dc.set_defaults(func=_cmd_discover)

    # find
    p_fn = sub.add_parser("find", help="Deterministic structured search over Scryfall tags, oracle regexes, triggers, and stats.")
    _add_shared_cache_arg(p_fn)
    p_fn.add_argument("--tag", nargs="+", action="append", default=[], help="Required Scryfall tag(s) (AND).")
    p_fn.add_argument("--any-tag", nargs="+", action="append", default=[], help="OR group of Scryfall tags.")
    p_fn.add_argument("--no-expand", action="store_true", help="Disable child-tag expansion.")
    p_fn.add_argument("--oracle", action="append", default=[], help="Required oracle regex (AND).")
    p_fn.add_argument("--oracle-any", nargs="+", action="append", default=[], help="OR group of oracle regexes.")
    p_fn.add_argument("--not-oracle", action="append", default=[], help="Excluded oracle regex.")
    p_fn.add_argument(
        "--trigger-subject",
        choices=("you", "opponent", "any"),
        default=None,
        help="Filter triggered abilities by subject: 'you', 'opponent', or 'any' ('a player' / 'each player').",
    )
    p_fn.add_argument("--concept", default=None, help="Optional free-text query to rank structured matches by BM25 + TF-IDF.")
    _add_common_filters(p_fn)
    p_fn.add_argument("--power-min", type=float, default=None)
    p_fn.add_argument("--power-max", type=float, default=None)
    p_fn.add_argument("--toughness-min", type=float, default=None)
    p_fn.add_argument("--keyword", nargs="+", action="append", default=[])
    p_fn.add_argument("--sort", choices=("edhrec", "relevance", "sleeper", "newest", "mv", "name"), default=None)
    p_fn.add_argument("--top", type=_non_negative_int, default=None, help="Max results (default 50 terminal, 0=unlimited with --json).")
    p_fn.add_argument("--show-tags", action="store_true")
    p_fn.add_argument("--compact", action="store_true")
    p_fn.add_argument("--plain", action="store_true")
    p_fn.add_argument("--strict-freshness", action="store_true")
    p_fn.add_argument("--json", action="store_true")
    p_fn.set_defaults(func=_cmd_find)

    # similar
    p_sm = sub.add_parser("similar", help="Find cards most similar to one or more seed cards (text + functional tags + SVD/dense).")
    _add_shared_cache_arg(p_sm)
    p_sm.add_argument("cards", nargs="+", help="One or more seed card names.")
    _add_common_filters(p_sm)
    p_sm.add_argument("--bge", action="store_true", help="Blend Stage-2 BGE-small-en-v1.5 similarity (requires scrylens[bge]).")
    p_sm.add_argument("--top", type=_non_negative_int, default=20, help="Max results (default 20, 0=all shortlisted).")
    p_sm.add_argument("--show-tags", action="store_true")
    p_sm.add_argument("--compact", action="store_true")
    p_sm.add_argument("--plain", action="store_true")
    p_sm.add_argument("--strict-freshness", action="store_true")
    p_sm.add_argument("--json", action="store_true")
    p_sm.set_defaults(func=_cmd_similar)

    # gaps
    p_gp = sub.add_parser("gaps", help="Analyze Commander deck legality, curve, functional roles, and upgrade gaps.")
    _add_shared_cache_arg(p_gp)
    p_gp.add_argument("deck", help="Decklist file path, Archidekt/Moxfield URL, or '-' for stdin.")
    p_gp.add_argument("--refresh-deck", action="store_true")
    p_gp.add_argument("--plain", action="store_true")
    p_gp.add_argument("--strict-freshness", action="store_true")
    p_gp.add_argument("--json", action="store_true")
    p_gp.set_defaults(func=_cmd_gaps)

    # cuts
    p_ct = sub.add_parser("cuts", help="Run ScryLens v4 Leave-One-Out typicality & self-nonbo audit to identify flex cuts.")
    _add_shared_cache_arg(p_ct)
    p_ct.add_argument("deck", help="Decklist file path, Archidekt/Moxfield URL, or '-' for stdin.")
    p_ct.add_argument("--limit", type=_non_negative_int, default=15, help="Max cut/least-typical candidates to show (default 15).")
    p_ct.add_argument("--refresh-deck", action="store_true")
    p_ct.add_argument("--strict-freshness", action="store_true")
    p_ct.add_argument("--json", action="store_true")
    p_ct.set_defaults(func=_cmd_cuts)

    # screen
    p_sc = sub.add_parser("screen", help="Screen candidate cards across Scryfall Oracle, EDHREC pages, and Commander Spellbook.")
    _add_shared_cache_arg(p_sc)
    p_sc.add_argument("--cards", nargs="*", default=[], help="Explicit candidate card names.")
    p_sc.add_argument("--edhrec", default=None, help="EDHREC commander slug.")
    p_sc.add_argument("--edhrec-page", action="append", default=[], help="EDHREC page path (e.g. tags/second-draw; repeatable).")
    p_sc.add_argument("--edhrec-top", type=_non_negative_int, default=40, help="Max EDHREC cards per page after filtering (0=unlimited).")
    p_sc.add_argument("--edhrec-sort", choices=("synergy", "lift", "decks"), default="synergy")
    p_sc.add_argument("--no-cache", action="store_true", help="Bypass reading/writing the 24h local EDHREC cache.")
    p_sc.add_argument("--refresh-edhrec", action="store_true", help="Force re-fetch of cached EDHREC pages.")
    p_sc.add_argument("--allow-partial-edhrec", action="store_true")
    p_sc.add_argument("--from-query-json", default=None, help="Read candidate list from JSON file or '-' for stdin.")
    p_sc.add_argument("--ci", default=None, help="Color identity subset (WUB, BG, C) or MTG name (esper, sultai, colorless).")
    p_sc.add_argument("--no-gc", action="store_true")
    p_sc.add_argument("--exclude-lands", action="store_true")
    p_sc.add_argument("--exclude-deck", default=None)
    p_sc.add_argument("--refresh-deck", action="store_true")
    p_sc.add_argument("--tag", action="append", default=[])
    p_sc.add_argument("--oracle", action="append", default=[])
    p_sc.add_argument("--spellbook", default=None, help="Run live Commander Spellbook combo & bracket check on this decklist/URL.")
    p_sc.add_argument("--test-add", nargs="*", default=[], help="With --spellbook, also evaluate adding these card(s).")
    p_sc.add_argument("--compact", action="store_true")
    p_sc.add_argument("--plain", action="store_true")
    p_sc.add_argument("--strict-freshness", action="store_true")
    p_sc.add_argument("--json", action="store_true")
    p_sc.set_defaults(func=_cmd_screen)

    # triage
    p_tr = sub.add_parser("triage", help="Manage versioned candidate triage ledgers with anti-drop auditing.")
    _add_shared_cache_arg(p_tr)
    tsub = p_tr.add_subparsers(dest="triage_cmd", required=True)

    pt_ing = tsub.add_parser("ingest", help="Ingest candidates from JSON into a triage ledger.")
    _add_shared_cache_arg(pt_ing)
    pt_ing.add_argument("ledger", type=Path)
    pt_ing.add_argument("--gap", required=True)
    pt_ing.add_argument("--source", required=True)
    pt_ing.add_argument("--from-json", required=True, help="JSON path or '-' for stdin.")
    pt_ing.add_argument("--pool-size", type=_non_negative_int, default=None)
    pt_ing.add_argument("--json", action="store_true", help="Output JSON (always JSON for ingest).")
    pt_ing.set_defaults(func=_cmd_triage)

    pt_dec = tsub.add_parser("decide", help="Record a decision (keep/reject/spare/pending) and reason.")
    _add_shared_cache_arg(pt_dec)
    pt_dec.add_argument("ledger", type=Path)
    pt_dec.add_argument("card")
    pt_dec.add_argument("decision", choices=triage_mod.VALID_DECISIONS)
    pt_dec.add_argument("--reason", required=True)
    pt_dec.add_argument("--gap", default=None)
    pt_dec.add_argument("--create", action="store_true", help="Create a new ledger file if it does not yet exist.")
    pt_dec.add_argument("--json", action="store_true", help="Output JSON.")
    pt_dec.set_defaults(func=_cmd_triage)

    pt_aud = tsub.add_parser("audit", help="Audit ledger for unreviewed multi-source, small-pool, unknown-pool, or large-pool cards.")
    _add_shared_cache_arg(pt_aud)
    pt_aud.add_argument("ledger", type=Path)
    pt_aud.add_argument("--pool-max", type=_non_negative_int, default=40)
    pt_aud.add_argument("--allow-sampled-large-pools", action="store_true")
    pt_aud.add_argument("--strict", action="store_true", help="Exit 1 if any audit issues exist.")
    pt_aud.add_argument("--json", action="store_true", help="Output JSON (always JSON for audit).")
    pt_aud.set_defaults(func=_cmd_triage)

    pt_ack = tsub.add_parser("acknowledge-pool", help="Record explicit rationale for sampling a large (>pool-max) pool.")
    _add_shared_cache_arg(pt_ack)
    pt_ack.add_argument("ledger", type=Path)
    pt_ack.add_argument("--gap", required=True)
    pt_ack.add_argument("--source", required=True)
    pt_ack.add_argument("--reason", required=True)
    pt_ack.add_argument("--json", action="store_true", help="Output JSON.")
    pt_ack.set_defaults(func=_cmd_triage)

    pt_ren = tsub.add_parser("render", help="Render triage ledger as Markdown.")
    _add_shared_cache_arg(pt_ren)
    pt_ren.add_argument("ledger", type=Path)
    pt_ren.add_argument("--out", type=Path, default=None)
    pt_ren.add_argument("--json", action="store_true", help="Output JSON.")
    pt_ren.set_defaults(func=_cmd_triage)

    pt_pnd = tsub.add_parser("pending", help="List pending cards prioritized by multi-source agreement and EDHREC rank.")
    _add_shared_cache_arg(pt_pnd)
    pt_pnd.add_argument("ledger", type=Path)
    pt_pnd.add_argument("--gap", default=None)
    pt_pnd.add_argument("--top", type=_non_negative_int, default=30, help="Max cards to show (default 30, 0=unlimited).")
    pt_pnd.add_argument("--json", action="store_true", help="Output JSON.")
    pt_pnd.set_defaults(func=_cmd_triage)

    return ap


def main(argv: list[str] | None = None) -> None:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        rc = int(args.func(args))
    except BrokenPipeError:
        devnull = os.open(os.devnull, os.O_WRONLY)
        os.dup2(devnull, sys.stdout.fileno())
        os.close(devnull)
        sys.exit(0)
    except (FileNotFoundError, ValueError, RuntimeError, re.error, OSError) as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
    if rc:
        sys.exit(rc)
