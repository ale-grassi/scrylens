"""High-level typed `Scrylens` Python client facade backed by a warm `ScrylensEngine`."""
from __future__ import annotations

import datetime
import importlib.util
import json
from pathlib import Path
from typing import Any

from . import combos as combos_mod
from . import discovery as discover_mod
from . import find as find_mod
from . import gaps as gaps_mod
from . import guardrails as guardrails_mod
from . import refresh as refresh_mod
from . import screen as screen_mod
from . import triage as triage_mod
from ._version import __version__
from .cards import base_name, check_cache_freshness
from .deck_sources import Deck, resolve_deck
from .engine import ScrylensEngine
from .index import DEFAULT_POP_TIEBREAK_WEIGHT
from .models import (
    CheckResult,
    DiscoveryResult,
    FindResult,
    GapReport,
    ScreenResult,
    SimilarResult,
    StatusResult,
    TagMatch,
    UpgradeResult,
)


class TriageHandle:
    """Thread-safe handle for a single versioned triage ledger file."""

    def __init__(self, path: Path | str, engine: ScrylensEngine) -> None:
        self.path = Path(path)
        self._engine = engine

    def ingest(
        self,
        payload: Any,
        *,
        gap: str,
        source: str,
        pool_size: int | None = None,
    ) -> dict[str, int]:
        with self._engine.ledger_lock:
            ledger = triage_mod.load_ledger(self.path)
            cands = triage_mod.extract_candidate_names(payload)
            psize = pool_size
            if psize is None and isinstance(payload, dict):
                totals = [
                    int(payload[k])
                    for k in ("total_matches", "structured_total_matches")
                    if payload.get(k) is not None
                ]
                if totals:
                    psize = max(totals)
            res = triage_mod.ingest_candidates(ledger, cands, gap=gap, source=source, pool_size=psize)
            triage_mod.save_ledger(self.path, ledger)
            return res

    def decide(
        self,
        card: str,
        decision: str,
        *,
        reason: str,
        gap: str | None = None,
        create: bool = False,
    ) -> dict[str, Any]:
        with self._engine.ledger_lock:
            ledger = triage_mod.load_ledger(self.path, must_exist=not create)
            created = triage_mod.set_decision(ledger, card, decision, reason, gap=gap)
            triage_mod.save_ledger(self.path, ledger)
            return {"card": card, "decision": decision, "reason": reason, "created": created}

    def pending(self, *, gap: str | None = None, top: int = 30) -> list[dict[str, Any]]:
        with self._engine.ledger_lock:
            ledger = triage_mod.load_ledger(self.path, must_exist=True)
            recs = triage_mod.pending_cards(ledger, gap=gap)
            return recs if top == 0 else recs[:top]

    def audit(
        self,
        *,
        pool_max: int = 40,
        allow_sampled_large_pools: bool = False,
    ) -> dict[str, Any]:
        with self._engine.ledger_lock:
            ledger = triage_mod.load_ledger(self.path, must_exist=True)
            return triage_mod.audit_ledger(
                ledger,
                pool_max=pool_max,
                allow_sampled_large_pools=allow_sampled_large_pools,
            )

    def acknowledge_pool(self, *, gap: str, source: str, reason: str) -> None:
        with self._engine.ledger_lock:
            ledger = triage_mod.load_ledger(self.path, must_exist=True)
            triage_mod.acknowledge_large_pool(ledger, gap=gap, source=source, reason=reason)
            triage_mod.save_ledger(self.path, ledger)

    def render(self) -> str:
        with self._engine.ledger_lock:
            ledger = triage_mod.load_ledger(self.path, must_exist=True)
            return triage_mod.render_markdown(ledger)


class Scrylens:
    """High-level typed Python client for MTG Commander search, discovery, gaps, and screening."""

    def __init__(
        self,
        cache_dir: Path | str | None = None,
        *,
        load_dense: bool = True,
        quiet: bool = True,
    ) -> None:
        self.engine = ScrylensEngine(cache_dir=cache_dir, load_dense=load_dense, quiet=quiet)

    @property
    def cache_dir(self) -> Path:
        return self.engine.paths.root

    def warm(self) -> Scrylens:
        """Preload the local Scryfall search index into memory."""
        self.engine.ensure_ready()
        return self

    def status(self) -> StatusResult:
        paths = self.engine.paths
        fresh = check_cache_freshness(warn=False, cache_dir=paths.root)
        manifest: dict[str, Any] = {}
        if paths.manifest_json.exists():
            try:
                manifest = json.loads(paths.manifest_json.read_text(encoding="utf-8"))
            except Exception:
                manifest = {}
        return StatusResult.from_dict({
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
                "mcp": importlib.util.find_spec("mcp") is not None,
            },
        })

    def tags(self, query: str, *, limit: int = 30) -> list[TagMatch]:
        _, _, tag_idx = self.engine.ensure_ready()
        lim = limit if limit > 0 else len(tag_idx.by_slug)
        return [
            TagMatch.from_dict({"slug": s, "cards": cnt, "description": desc})
            for s, cnt, desc in tag_idx.search_tags(query, limit=lim)
        ]

    def expand_tag(self, slug_or_alias: str) -> dict[str, Any]:
        _, _, tag_idx = self.engine.ensure_ready()
        slug = tag_idx.resolve_slug(slug_or_alias)
        if not slug:
            raise ValueError(f"Unknown Scryfall oracle tag: {slug_or_alias!r}")
        desc = (tag_idx.by_slug.get(slug) or {}).get("description") or ""
        return {
            "slug": slug,
            "description": desc,
            "direct_cards": len(tag_idx.oids_for_tag(slug, include_children=False)),
            "expanded_cards": len(tag_idx.oids_for_tag(slug, include_children=True)),
            "ancestors": sorted(tag_idx.ancestors_of_tag(slug)),
            "descendants": sorted(tag_idx.expand_tag(slug, include_children=True) - {slug}),
        }

    def find(
        self,
        *,
        tags: list[str] | None = None,
        any_tags: list[list[str]] | None = None,
        not_tags: list[str] | None = None,
        expand_children: bool = True,
        oracle: list[str] | None = None,
        oracle_any: list[list[str]] | None = None,
        not_oracle: list[str] | None = None,
        trigger_subject: str | None = None,
        concept: str | None = None,
        ci: str | None = None,
        mv_min: float | None = None,
        mv_max: float | None = None,
        power_min: float | None = None,
        power_max: float | None = None,
        toughness_min: float | None = None,
        card_types: list[str] | None = None,
        not_types: list[str] | None = None,
        keywords: list[str] | None = None,
        released_after: str | None = None,
        new_only: bool = False,
        no_gc: bool = False,
        exclude_lands: bool = False,
        exclude_deck: Deck | Path | str | None = None,
        exclude_names: set[str] | None = None,
        refresh_deck: bool = False,
        sort_by: str | None = None,
        top: int = 50,
    ) -> FindResult:
        sidx, _, tag_idx = self.engine.ensure_ready()
        excl: set[str] = set(exclude_names or set())
        if exclude_deck is not None:
            d = resolve_deck(exclude_deck, cache_dir=self.cache_dir, refresh=refresh_deck)
            for nm in d.all_card_names:
                excl.add(nm)
                excl.add(base_name(nm))

        hits = find_mod.query_cards(
            sidx.cards,
            tag_idx,
            tags_all=tags,
            any_tag_groups=any_tags,
            tags_not=not_tags,
            expand_children=expand_children,
            oracle_regexes=oracle,
            oracle_any_groups=oracle_any,
            not_oracle_regexes=not_oracle,
            trigger_subject=trigger_subject,
            mv_min=mv_min,
            mv_max=mv_max,
            power_min=power_min,
            power_max=power_max,
            toughness_min=toughness_min,
            card_types=card_types,
            not_types=not_types,
            keywords=keywords,
            released_after=released_after,
            new_only=new_only,
            ci=ci,
            no_gc=no_gc,
            exclude_lands=exclude_lands,
            exclude_names=excl or None,
            concept=concept,
            sort_by=sort_by,
            cache_dir=self.cache_dir,
            sidx=sidx,
        )
        shown = hits if (top == 0 or len(hits) <= top) else hits[:top]
        return FindResult.from_dict({"total_matches": len(hits), "shown": len(shown), "top": shown})

    def discover(
        self,
        concept: str | None = None,
        *,
        tags: list[str] | None = None,
        any_tags: list[list[str]] | None = None,
        not_tags: list[str] | None = None,
        oracle: list[str] | None = None,
        oracle_any: list[list[str]] | None = None,
        not_oracle: list[str] | None = None,
        trigger_subject: str | None = None,
        strict_structured: bool = False,
        ability_match_pairs: list[list[str]] | None = None,
        like: list[str] | None = None,
        for_deck: Deck | Path | str | None = None,
        refresh_deck: bool = False,
        edhrec_pages: list[str] | None = None,
        edhrec_sort: str = "synergy",
        edhrec_top: int = 60,
        use_edhrec_cache: bool = True,
        refresh_edhrec: bool = False,
        allow_partial_edhrec: bool = False,
        ci: str | None = None,
        mv_min: float | None = None,
        mv_max: float | None = None,
        power_min: float | None = None,
        power_max: float | None = None,
        toughness_min: float | None = None,
        card_types: list[str] | None = None,
        not_types: list[str] | None = None,
        keywords: list[str] | None = None,
        released_after: str | None = None,
        new_only: bool = False,
        no_gc: bool = False,
        max_gc: int | None = None,
        exclude_lands: bool = False,
        exclude_two_card_combos: bool = False,
        exclude_all_combos: bool = False,
        exclude_deck: Deck | Path | str | None = None,
        exclude_names: set[str] | None = None,
        previously_cut: set[str] | list[str] | None = None,
        apply_deck_guardrails: bool = True,
        synergy_cfg_gamma: float = 0.0,
        use_bge: bool = False,
        pop_tiebreak_weight: float = DEFAULT_POP_TIEBREAK_WEIGHT,
        top: int = 30,
        sort_by: str = "rrf",
        spellbook_deck: Deck | Path | str | None = None,
    ) -> DiscoveryResult:
        sidx, _, _ = self.engine.ensure_ready()
        excl: set[str] = set(exclude_names or set())
        if exclude_deck is not None:
            d = resolve_deck(exclude_deck, cache_dir=self.cache_dir, refresh=refresh_deck)
            for nm in d.all_card_names:
                excl.add(nm)
                excl.add(base_name(nm))

        raw = discover_mod.run_discovery(
            sidx,
            ci=ci,
            no_gc=no_gc,
            max_gc=max_gc,
            exclude_lands=exclude_lands,
            exclude_two_card_combos=exclude_two_card_combos,
            exclude_all_combos=exclude_all_combos,
            exclude_names=excl or None,
            previously_cut=set(previously_cut) if previously_cut else None,
            apply_deck_guardrails=apply_deck_guardrails,
            synergy_cfg_gamma=synergy_cfg_gamma,
            mv_min=mv_min,
            mv_max=mv_max,
            power_min=power_min,
            power_max=power_max,
            toughness_min=toughness_min,
            card_types=card_types,
            not_types=not_types,
            keywords=keywords,
            released_after=released_after,
            new_only=new_only,
            tags_all=tags,
            any_tag_groups=any_tags,
            tags_not=not_tags,
            oracle_regexes=oracle,
            oracle_any_groups=oracle_any,
            not_oracle_regexes=not_oracle,
            trigger_subject=trigger_subject,
            strict_structured=strict_structured,
            ability_match_pairs=ability_match_pairs,
            concept=concept,
            like_cards=like,
            for_deck=for_deck,
            refresh_deck=refresh_deck,
            edhrec_pages=edhrec_pages,
            edhrec_sort=edhrec_sort,
            edhrec_top=edhrec_top,
            use_edhrec_cache=use_edhrec_cache,
            refresh_edhrec=refresh_edhrec,
            allow_partial_edhrec=allow_partial_edhrec,
            use_bge=use_bge,
            pop_tiebreak_weight=pop_tiebreak_weight,
            top_k=top,
            sort_by=sort_by,
            spellbook_deck=spellbook_deck,
        )
        return DiscoveryResult.from_dict(raw)

    def ask(self, concept: str, **kwargs: Any) -> DiscoveryResult:
        """Natural-language concept search shortcut over `discover(concept=...)`."""
        return self.discover(concept=concept, **kwargs)

    def similar(
        self,
        cards: str | list[str],
        *,
        ci: str | None = None,
        mv_min: float | None = None,
        mv_max: float | None = None,
        card_types: list[str] | None = None,
        not_types: list[str] | None = None,
        not_tags: list[str] | None = None,
        released_after: str | None = None,
        new_only: bool = False,
        no_gc: bool = False,
        exclude_lands: bool = False,
        exclude_deck: Deck | Path | str | None = None,
        exclude_names: set[str] | None = None,
        refresh_deck: bool = False,
        use_bge: bool = False,
        top: int = 20,
    ) -> SimilarResult:
        sidx, _, _ = self.engine.ensure_ready()
        seeds = [cards] if isinstance(cards, str) else list(cards)
        excl: set[str] = set(exclude_names or set())
        if exclude_deck is not None:
            d = resolve_deck(exclude_deck, cache_dir=self.cache_dir, refresh=refresh_deck)
            for nm in d.all_card_names:
                excl.add(nm)
                excl.add(base_name(nm))

        raw = discover_mod.find_similar_cards(
            sidx,
            seeds,
            ci=ci,
            no_gc=no_gc,
            exclude_lands=exclude_lands,
            exclude_names=excl or None,
            mv_min=mv_min,
            mv_max=mv_max,
            card_types=card_types,
            not_types=not_types,
            tags_not=not_tags,
            released_after=released_after,
            new_only=new_only,
            use_bge=use_bge,
            top_k=top,
        )
        return SimilarResult.from_dict(raw)

    def gaps(
        self,
        deck: Deck | Path | str,
        *,
        refresh_deck: bool = False,
    ) -> GapReport:
        sidx, all_by_name, tag_idx = self.engine.ensure_ready()
        resolved = resolve_deck(deck, cache_dir=self.cache_dir, refresh=refresh_deck)
        combo_summary: dict[str, Any] | None = None
        cidx = combos_mod.load_local_combos(sidx.cards, cache_dir=self.cache_dir)
        if cidx is not None:
            deck_idxs: set[int] = set()
            cmdr_idxs: set[int] = set()
            deck_ci: set[str] = set()
            for nm in resolved.commanders:
                i = discover_mod._lookup_card_idx(sidx, nm)
                if i is not None:
                    deck_idxs.add(i)
                    cmdr_idxs.add(i)
                    deck_ci.update(sidx.cards[i].get("color_identity") or [])
            for nm, _ in resolved.mainboard:
                i = discover_mod._lookup_card_idx(sidx, nm)
                if i is not None:
                    deck_idxs.add(i)
            card_names = [c["name"] for c in sidx.cards]
            scan = cidx.scan_deck(deck_idxs, cmdr_idxs, card_names, deck_ci=deck_ci or None, limit=25)
            two_card_labels = [
                f"{' + '.join(h['cards'])} ({h['result']})" if h.get("result") else " + ".join(h["cards"])
                for h in scan.get("present", [])
                if h.get("n_cards") == 2
            ][:4]
            combo_summary = {
                "two_card_present_count": int(scan.get("two_card_present_count", 0)),
                "two_card_combos": two_card_labels,
            }
        raw = gaps_mod.analyze_deck_gaps(
            resolved,
            cache_dir=self.cache_dir,
            by_name=all_by_name,
            tag_idx=tag_idx,
            combo_summary=combo_summary,
            refresh_deck=False,
        )
        return GapReport.from_dict(raw)

    def card_detail(self, name: str) -> dict[str, Any]:
        """Look up full normalized Scryfall card metadata & tags for a single Commander card."""
        sidx, _, tag_idx = self.engine.ensure_ready()
        idx = discover_mod._lookup_card_idx(sidx, name)
        if idx is None:
            raise ValueError(f"Card not found in Commander index: {name!r}")
        card = sidx.cards[idx]
        rec = find_mod.format_card_row(card, tag_idx)
        return dict(rec)

    def cuts(
        self,
        deck: Deck | Path | str,
        *,
        limit: int = 15,
        refresh_deck: bool = False,
    ) -> dict[str, Any]:
        """Run ScryLens v4 Leave-One-Out typicality + incumbent guardrail self-nonbo audit."""
        sidx, _, _ = self.engine.ensure_ready()
        resolved = resolve_deck(deck, cache_dir=self.cache_dir, refresh=refresh_deck)
        cmdr_idxs: list[int] = []
        all_main_idxs: list[int] = []
        nonland_idxs: list[int] = []
        ci_set: set[str] = set()
        seen_nl: set[int] = set()
        for nm in resolved.commanders:
            i = discover_mod._lookup_card_idx(sidx, nm)
            if i is not None:
                cmdr_idxs.append(i)
                seen_nl.add(i)
                ci_set.update(sidx.cards[i].get("color_identity") or [])
        for nm, _ in resolved.mainboard:
            i = discover_mod._lookup_card_idx(sidx, nm)
            if i is None:
                continue
            all_main_idxs.append(i)
            if not cmdr_idxs:
                ci_set.update(sidx.cards[i].get("color_identity") or [])
            tl = (sidx.cards[i].get("type_line") or "").split(" // ")[0]
            if "Land" not in tl and i not in seen_nl:
                seen_nl.add(i)
                nonland_idxs.append(i)

        cmdr_cards = [sidx.cards[i] for i in cmdr_idxs]
        main_cards = [sidx.cards[i] for i in all_main_idxs]
        profile = guardrails_mod.build_deck_guardrail_profile(cmdr_cards, main_cards, deck_ci=ci_set)

        self_nonbos: list[dict[str, Any]] = []
        for i in nonland_idxs:
            card = sidx.cards[i]
            mult, warns = guardrails_mod.evaluate_card_guardrails(card, profile)
            if mult < 0.999 and warns:
                self_nonbos.append({
                    "name": card["name"],
                    "mana_cost": card.get("mana_cost") or "",
                    "cmc": card.get("cmc") or 0,
                    "self_warnings": warns,
                    "multiplier": round(mult, 3),
                })

        valid_mask = sidx.valid_mask(ci="".join(sorted(ci_set)) or "C", exclude_lands=True)
        audit = guardrails_mod.deck_typicality_audit(sidx, cmdr_idxs, nonland_idxs, valid_mask)
        audit["commanders"] = resolved.commanders
        audit["color_identity"] = "".join(c for c in "WUBRG" if c in ci_set) or "C"
        audit["self_nonbo_count"] = len(self_nonbos)
        audit["self_nonbos"] = self_nonbos
        if limit > 0:
            audit["least_typical"] = (audit.get("least_typical") or [])[:limit]
        return audit

    def combos(
        self,
        deck: Deck | Path | str,
        *,
        limit: int = 30,
        refresh_deck: bool = False,
    ) -> dict[str, Any]:
        """Instant offline Commander Spellbook combo scan using the local `SLCB` v1 index."""
        sidx, _, _ = self.engine.ensure_ready()
        cidx = combos_mod.load_local_combos(sidx.cards, cache_dir=self.cache_dir)
        if cidx is None:
            raise FileNotFoundError(
                "Local Commander Spellbook combo database not cached. Run: scrylens refresh --with-combos"
            )
        resolved = resolve_deck(deck, cache_dir=self.cache_dir, refresh=refresh_deck)
        deck_idxs: set[int] = set()
        cmdr_idxs: set[int] = set()
        deck_ci: set[str] = set()
        for nm in resolved.commanders:
            i = discover_mod._lookup_card_idx(sidx, nm)
            if i is not None:
                deck_idxs.add(i)
                cmdr_idxs.add(i)
                deck_ci.update(sidx.cards[i].get("color_identity") or [])
        for nm, _ in resolved.mainboard:
            i = discover_mod._lookup_card_idx(sidx, nm)
            if i is not None:
                deck_idxs.add(i)
        card_names = [c["name"] for c in sidx.cards]
        card_cis = [set(c.get("color_identity") or []) for c in sidx.cards]
        return cidx.scan_deck(
            deck_idxs,
            cmdr_idxs,
            card_names,
            deck_ci=deck_ci if cmdr_idxs else None,
            card_cis=card_cis,
            limit=limit,
        )

    def check(
        self,
        deck: Deck | Path | str,
        *,
        combos: bool = False,
        local_combos: bool = False,
        test_add: list[str] | None = None,
        refresh_deck: bool = False,
    ) -> CheckResult:
        """One-shot deck legality, CR 702.124 pairing, Game Changers, and optional Spellbook combo check."""
        resolved = resolve_deck(deck, cache_dir=self.cache_dir, refresh=refresh_deck)
        gap_rep = self.gaps(resolved)
        sb_res: dict[str, Any] | None = None
        local_res: dict[str, Any] | None = None
        upstream_ok = True
        if local_combos:
            local_res = self.combos(resolved)
        if combos:
            _, all_by_name, _ = self.engine.ensure_ready()
            try:
                sb_res = screen_mod.query_spellbook(
                    resolved,
                    extra_cards=test_add,
                    by_name=all_by_name,
                    cache_dir=self.cache_dir,
                )
            except Exception as e:
                upstream_ok = False
                sb_res = {"deck": resolved.source, "error": str(e)}

        ok = (not gap_rep.legality_issues) and (not gap_rep.missing_from_oracle) and upstream_ok
        return CheckResult.from_dict({
            "deck": gap_rep.deck,
            "title": gap_rep.title,
            "commanders": gap_rep.commanders,
            "color_identity": gap_rep.color_identity,
            "ok": ok,
            "upstream_ok": upstream_ok,
            "legality_issues": gap_rep.legality_issues,
            "missing_from_oracle": gap_rep.missing_from_oracle,
            "game_changers_count": gap_rep.composition.game_changers_count,
            "game_changers": gap_rep.composition.game_changers,
            "composition": gap_rep.composition,
            "gaps": gap_rep,
            "spellbook": sb_res,
            "local_combos": local_res,
        })

    def upgrade(
        self,
        deck: Deck | Path | str,
        *,
        per_gap: int = 5,
        top_synergy: int = 10,
        no_gc: bool = True,
        combos: bool = False,
        refresh_deck: bool = False,
    ) -> UpgradeResult:
        """Analyze deck gaps and return concrete upgrade picks per gap + synergy, sleeper, and new-release picks."""
        resolved = resolve_deck(deck, cache_dir=self.cache_dir, refresh=refresh_deck)
        gap_rep = self.gaps(resolved)
        sidx, _, tag_idx = self.engine.ensure_ready()
        excl = set(resolved.all_card_names) | {base_name(n) for n in resolved.all_card_names}

        u_syn_scores = None
        if sidx.emb_synergy is not None:
            u_cmdrs = [
                i for nm in resolved.commanders if (i := discover_mod._lookup_card_idx(sidx, nm)) is not None
            ]
            u_seen = set(u_cmdrs)
            u_nonlands: list[int] = []
            for nm, _ in resolved.mainboard:
                ci_i = discover_mod._lookup_card_idx(sidx, nm)
                if ci_i is None or ci_i in u_seen:
                    continue
                tl = (sidx.cards[ci_i].get("type_line") or "").split(" // ")[0]
                if "Land" in tl:
                    continue
                u_seen.add(ci_i)
                u_nonlands.append(ci_i)
            u_syn_scores = sidx.score_deck_synergy(u_cmdrs, u_nonlands)

        gap_upgrades: list[dict[str, Any]] = []
        for g in gap_rep.gaps:
            q = g.get("query")
            if not isinstance(q, dict):
                continue
            if per_gap <= 0:
                gap_upgrades.append({
                    "id": g["id"],
                    "severity": g["severity"],
                    "summary": g["summary"],
                    "candidates": [],
                })
                continue
            tags_all = [t for t in (q.get("tags_all") or []) if tag_idx.resolve_slug(t)]
            if q.get("tags_all") and not tags_all:
                gap_upgrades.append({
                    "id": g["id"],
                    "severity": g["severity"],
                    "summary": g["summary"],
                    "candidates": [],
                })
                continue
            any_groups: list[list[str]] = []
            for grp in q.get("any_tag_groups") or []:
                valid_grp = [t for t in grp if tag_idx.resolve_slug(t)]
                if valid_grp:
                    any_groups.append(valid_grp)
            if q.get("any_tag_groups") and not any_groups:
                gap_upgrades.append({
                    "id": g["id"],
                    "severity": g["severity"],
                    "summary": g["summary"],
                    "candidates": [],
                })
                continue

            mode = q.get("mode", "find")
            if mode == "discover":
                res = discover_mod.run_discovery(
                    sidx,
                    tags_all=tags_all or None,
                    any_tag_groups=any_groups or None,
                    card_types=q.get("card_types"),
                    mv_max=q.get("mv_max"),
                    ci=q.get("ci") or gap_rep.color_identity,
                    no_gc=no_gc if q.get("no_gc", True) else False,
                    exclude_lands=bool(q.get("exclude_lands", False)),
                    exclude_names=excl,
                    for_deck=resolved if q.get("for_deck") else None,
                    strict_structured=bool(tags_all or any_groups),
                    top_k=per_gap,
                )
                cands = res["top"]
            else:
                fetch_n = max(per_gap, 50) if u_syn_scores is not None else per_gap
                res_f = self.find(
                    tags=tags_all or None,
                    any_tags=any_groups or None,
                    card_types=q.get("card_types"),
                    mv_max=q.get("mv_max"),
                    ci=q.get("ci") or gap_rep.color_identity,
                    no_gc=no_gc if q.get("no_gc", True) else False,
                    exclude_lands=bool(q.get("exclude_lands", False)),
                    exclude_names=excl,
                    top=fetch_n,
                )
                cands = list(res_f.top)
                if u_syn_scores is not None and cands:
                    cands.sort(
                        key=lambda r: (
                            -float(u_syn_scores[idx])
                            if (idx := discover_mod._lookup_card_idx(sidx, r["name"])) is not None
                            else 0.0,
                            r.get("edhrec_rank") or 999999,
                            r["name"],
                        )
                    )
                    cands = cands[:per_gap]
            gap_upgrades.append({
                "id": g["id"],
                "severity": g["severity"],
                "summary": g["summary"],
                "candidates": cands,
            })

        syn_res = discover_mod.run_discovery(
            sidx,
            for_deck=resolved,
            ci=gap_rep.color_identity,
            no_gc=no_gc,
            top_k=max(top_synergy, 25),
            spellbook_deck=resolved if combos else None,
        )
        all_syn = syn_res["top"]
        synergy_picks = all_syn[:top_synergy] if top_synergy > 0 else []
        sleeper_picks = [r for r in all_syn if r.get("is_sleeper")][:per_gap] if per_gap > 0 else []
        if per_gap > 0 and len(sleeper_picks) < per_gap:
            sl_res = discover_mod.run_discovery(
                sidx,
                for_deck=resolved,
                ci=gap_rep.color_identity,
                no_gc=no_gc,
                sort_by="sleeper",
                top_k=per_gap,
            )
            seen_sl = {r["name"] for r in sleeper_picks}
            for r in sl_res["top"]:
                if r.get("is_sleeper") and r["name"] not in seen_sl:
                    sleeper_picks.append(r)
                    seen_sl.add(r["name"])
                    if len(sleeper_picks) >= per_gap:
                        break
        new_picks: list[dict[str, Any]] = []
        if per_gap > 0:
            cutoff_year = f"{datetime.datetime.now(datetime.UTC).year - 1}-01-01"
            new_res = discover_mod.run_discovery(
                sidx,
                for_deck=resolved,
                ci=gap_rep.color_identity,
                no_gc=no_gc,
                released_after=cutoff_year,
                new_only=True,
                sort_by="newest",
                top_k=per_gap,
            )
            new_picks = new_res["top"]

        return UpgradeResult.from_dict({
            "deck": gap_rep.deck,
            "title": gap_rep.title,
            "commanders": gap_rep.commanders,
            "color_identity": gap_rep.color_identity,
            "upstream_ok": syn_res["upstream_ok"],
            "legality_issues": gap_rep.legality_issues,
            "gap_upgrades": gap_upgrades,
            "synergy_picks": synergy_picks,
            "sleeper_picks": sleeper_picks,
            "new_release_picks": new_picks,
            "spellbook": syn_res["spellbook"],
        })

    def screen(
        self,
        cards: list[str] | None = None,
        *,
        query_rows: list[dict[str, Any]] | None = None,
        edhrec_pages: list[str] | None = None,
        edhrec_sort: str = "synergy",
        edhrec_top: int = 40,
        use_edhrec_cache: bool = True,
        refresh_edhrec: bool = False,
        allow_partial_edhrec: bool = False,
        ci: str | None = None,
        no_gc: bool = False,
        exclude_lands: bool = False,
        exclude_deck: Deck | Path | str | None = None,
        refresh_deck: bool = False,
        tags: list[str] | None = None,
        oracle: list[str] | None = None,
        spellbook_deck: Deck | Path | str | None = None,
        test_add: list[str] | None = None,
    ) -> ScreenResult:
        _, all_by_name, tag_idx = self.engine.ensure_ready()
        raw = screen_mod.screen_candidates(
            cards=cards,
            query_rows=query_rows,
            edhrec_pages=edhrec_pages,
            edhrec_sort=edhrec_sort,
            edhrec_top=edhrec_top,
            use_edhrec_cache=use_edhrec_cache,
            refresh_edhrec=refresh_edhrec,
            allow_partial_edhrec=allow_partial_edhrec,
            ci=ci,
            no_gc=no_gc,
            exclude_lands=exclude_lands,
            exclude_deck=exclude_deck,
            refresh_deck=refresh_deck,
            tags_all=tags,
            oracle_regexes=oracle,
            spellbook_deck=spellbook_deck,
            test_add=test_add,
            cache_dir=self.cache_dir,
            by_name=all_by_name,
            tag_idx=tag_idx,
        )
        return ScreenResult.from_dict(raw)

    def triage(self, ledger_path: Path | str) -> TriageHandle:
        return TriageHandle(ledger_path, self.engine)
