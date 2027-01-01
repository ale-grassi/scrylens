"""Multi-channel Reciprocal Rank Fusion (RRF) MTG card discovery orchestrator."""
from __future__ import annotations

import re
import sys
from pathlib import Path
from typing import Any

import numpy as np

from . import combos as combos_mod
from . import find as find_mod
from . import guardrails as guardrails_mod
from . import lexicon as lex_mod
from . import screen as scr
from .cards import base_name, card_oracle_text, parse_color_identity
from .deck_sources import Deck, resolve_deck
from .index import (
    CONCEPT_RRF_WEIGHTS,
    DEFAULT_POP_TIEBREAK_WEIGHT,
    DEFAULT_RRF_K,
    CardSearchIndex,
    rrf_fuse,
)

# Reranking/tiebreak-only channels that must never inflate independent `channel_groups` agreement counts
RERANK_ONLY_CHANNELS = frozenset({"playability_tiebreak", "bge_rerank", "same_ability_fit", "polarity_fit"})
_REMINDER_RE = re.compile(r"\([^)]*\)")

# CR 603.1 comma-bounded trigger clauses (`Whenever <trigger>, <effect>`) so effect-clause words
# never masquerade as trigger conditions.
_TRIGGER_TAG_REGEX: dict[str, str] = {
    "draw-matters": r"\b(?:whenever|when|if)\b[^,.\n]*\bdraws?\b",
    "second-draw-matters": r"\b(?:whenever|when)\b[^,.\n]*\bsecond\s+card\b",
    "draw-hate": r"\b(?:whenever|when|if)\b[^,.\n]*\b(?:opponent|player)\b[^,.\n]*\bdraws?\b|\bfor\s+each\s+opponent\s+who\s+drew\b",
    "death-trigger": r"\b(?:whenever|when)\b[^,.\n]*\b(?:dies?|is\s+put\s+into\s+a\s+graveyard)\b",
    "leaves-battlefield-trigger": r"\b(?:whenever|when)\b[^,.\n]*\bleaves?\s+the\s+battlefield\b",
    "sacrifice-outlet": r"\bsacrifice\b",
    "tokenfall": r"\b(?:whenever|when)\b[^,.\n]*\btoken\b",
    "etb-trigger": r"\b(?:whenever|when)\b[^,.\n]*\benters?\b",
    "attack-trigger": r"\b(?:whenever|when)\b[^,.\n]*\battacks?\b",
    "cast-trigger": r"\b(?:whenever|when)\b[^,.\n]*\bcast\b",
    "magecraft": r"\b(?:whenever|when)\b[^,.\n]*\b(?:cast|copy)\b",
    "lifegain-trigger": r"\b(?:whenever|when)\b[^,.\n]*\bgains?\s+life\b",
    "lifegain-matters": r"\b(?:whenever|when)\b[^,.\n]*\bgains?\s+life\b",
    "discard-matters": r"\b(?:whenever|when)\b[^,.\n]*\bdiscards?\b",
    "landfall": r"\b(?:whenever|when)\b[^,.\n]*\bland\b[^,.\n]*\benters?\b",
}
_OPP_LIFE_LOSS_RE = (
    r"(?:(?:each|target|an?|that|defending)\s+(?:opponent|player)|they|them|its\s+controller|that\s+player)"
    r"[^.\n]{0,55}\bloses?\s+(?:(?:\d+|x|that\s+much)\s+life|life\s+equal)\b"
    r"|\bdeals?\s+(?:\d+|x|that\s+much|damage\s+equal)[^.\n]{0,30}\bdamage\s+to\s+(?:each|target|an?|that|any)\s+(?:opponent|player|target)\b"
    r"|\bdeals?\s+(?:\d+|x|that\s+much)\s+damage\s+to\s+(?:him|her|them|that\s+player|each\s+opponent)\b"
)
_PAYOFF_TAG_REGEX: dict[str, str] = {
    "opponent-loses-life": _OPP_LIFE_LOSS_RE,
    "drain-life": _OPP_LIFE_LOSS_RE,
    "burn": r"\bdeals?\s+(?:\d+|x|that\s+much|damage\s+equal)[^.\n]{0,30}\bdamage\b",
    "burn-player": _OPP_LIFE_LOSS_RE,
    "repeatable-creature-tokens": (
        r"\b(?:create\s+(?:a|an|one|two|three|four|five|six|that\s+many|\d+|x)\b[^.\n]*\btokens?"
        r"|create\s+a\s+token\s+that's\s+a\s+copy"
        r"|put\s+(?:a|an|one|two|three|four|five|six|that\s+many|\d+|x)\s+(?:\+1/\+1|\+\d+/\+\d+|foreshadow|hoofprint)\s+counters?)\b"
    ),
    "repeatable-token-generator": r"\bcreate\s+(?:a|an|one|two|three|four|five|six|that\s+many|\d+|x)\b[^.\n]*\btokens?\b",
    "draw-engine": r"\bdraw\s+(?:a|an|one|two|three|\d+|x|that\s+many)\s+cards?\b",
    "repeatable-draw": r"\bdraw\s+(?:a|an|one|two|three|\d+|x|that\s+many)\s+cards?\b",
    "ramp": r"\b(?:add\s+\{|create\s+[^.\n]*treasure|search\s+your\s+library\s+for\s+[^.\n]*land)\b",
    "lifegain": r"\bgains?\s+(?:\d+|x|that\s+much)\s+life\b",
    "mill": r"\bmills?\b",
    "reanimate": r"\breturn\b[^.\n]*\bfrom\s+[^.\n]*graveyard\s+to\s+the\s+battlefield\b",
}


def _lookup_card_idx(sidx: CardSearchIndex, name: str) -> int | None:
    """Lookup card index without falling into Python's `0 or ...` falsy-zero pitfall."""
    idx = sidx.name_to_idx.get(name)
    if idx is not None:
        return idx
    bn = base_name(name)
    idx = sidx.name_to_idx.get(bn)
    if idx is not None:
        return idx
    return sidx.lower_name_to_idx.get(name.strip().lower())


def _collect_same_ability_pairs(
    *,
    ability_match_pairs: list[list[str]] | None,
    tags_all: list[str] | None,
    any_tag_groups: list[list[str]] | None,
    oracle_regexes: list[str] | None,
    trigger_subject: str | None,
    tag_idx,
) -> list[tuple[re.Pattern[str], re.Pattern[str]]]:
    """Build `(pattern_a, pattern_b)` pairs to score whether trigger & payoff occur in the SAME ability."""
    pairs: list[tuple[re.Pattern[str], re.Pattern[str]]] = []
    for grp in ability_match_pairs or []:
        if len(grp) >= 2:
            pairs.append((re.compile(grp[0], re.IGNORECASE), re.compile(grp[1], re.IGNORECASE)))
    if pairs:
        return pairs

    if oracle_regexes and len(oracle_regexes) >= 2:
        pairs.append((re.compile(oracle_regexes[0], re.IGNORECASE), re.compile(oracle_regexes[1], re.IGNORECASE)))
        return pairs

    all_tag_slugs: list[str] = []
    for t in tags_all or []:
        sl = tag_idx.resolve_slug(t) or t.strip().lower()
        all_tag_slugs.append(sl)
    for grp in any_tag_groups or []:
        for t in grp:
            sl = tag_idx.resolve_slug(t) or t.strip().lower()
            all_tag_slugs.append(sl)

    trig_pats: list[str] = []
    pay_pats: list[str] = []
    for sl in all_tag_slugs:
        if sl in _TRIGGER_TAG_REGEX and _TRIGGER_TAG_REGEX[sl] not in trig_pats:
            trig_pats.append(_TRIGGER_TAG_REGEX[sl])
        if sl in _PAYOFF_TAG_REGEX and _PAYOFF_TAG_REGEX[sl] not in pay_pats:
            pay_pats.append(_PAYOFF_TAG_REGEX[sl])
    subj_pat: str | None = None
    if trigger_subject == "you":
        subj_pat = (
            r"\b(?:whenever|when)\s+you\b"
            r"|\b(?:whenever|when)\s+(?![^,.\n]{0,60}\battacks\s+you\b)[^,.\n]{0,80}\b(?:(?<!planeswalker\s)you\s+control|under\s+your\s+control|your\s+graveyard)\b"
            r"|\bat\s+the\s+beginning\s+of\s+your\b"
        )
    elif trigger_subject == "opponent":
        subj_pat = (
            r"\b(?:whenever|when)\b[^,.\n]{0,80}\b(?:an?\s+opponent|each\s+opponent|another\s+player|each\s+player)\b"
            r"|\bat\s+the\s+beginning\s+of\s+(?:each|an)\s+(?:opponent|other\s+player|player)'s\b"
        )
    if oracle_regexes and len(oracle_regexes) == 1:
        if (trig_pats or subj_pat) and not pay_pats:
            pay_pats.append(oracle_regexes[0])
        elif pay_pats and not trig_pats and not subj_pat:
            trig_pats.append(oracle_regexes[0])

    if pay_pats:
        p_rx = re.compile("|".join(f"(?:{p})" for p in pay_pats), re.IGNORECASE)
        if trig_pats:
            t_rx = re.compile("|".join(f"(?:{p})" for p in trig_pats), re.IGNORECASE)
            pairs.append((t_rx, p_rx))
        if subj_pat:
            s_rx = re.compile(subj_pat, re.IGNORECASE)
            pairs.append((s_rx, p_rx))
    return pairs


def has_same_ability_fit(oracle_text: str, pairs: list[tuple[re.Pattern[str], re.Pattern[str]]]) -> bool:
    """True if at least one single ability paragraph matches all `(a, b)` regex pairs (reminder text stripped)."""
    if not pairs or not oracle_text:
        return False
    cleaned = _REMINDER_RE.sub("", oracle_text)
    abilities = [ln.strip() for ln in cleaned.splitlines() if ln.strip() and ln.strip() != "//"]
    return any(all(rx_a.search(ab) and rx_b.search(ab) for rx_a, rx_b in pairs) for ab in abilities)


def run_discovery(
    sidx: CardSearchIndex,
    *,
    # Hard constraints (applied to ALL channels)
    ci: str | None = None,
    no_gc: bool = False,
    max_gc: int | None = None,
    exclude_lands: bool = False,
    exclude_two_card_combos: bool = False,
    exclude_all_combos: bool = False,
    exclude_names: set[str] | None = None,
    previously_cut: set[str] | None = None,
    apply_deck_guardrails: bool = True,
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
    # Channel 1: Structured tag/oracle/trigger query
    tags_all: list[str] | None = None,
    any_tag_groups: list[list[str]] | None = None,
    tags_not: list[str] | None = None,
    oracle_regexes: list[str] | None = None,
    oracle_any_groups: list[list[str]] | None = None,
    not_oracle_regexes: list[str] | None = None,
    trigger_subject: str | None = None,
    strict_structured: bool = False,
    ability_match_pairs: list[list[str]] | None = None,
    # Channel 2: Free-text concept query
    concept: str | None = None,
    # Channel 3: Seed-card similarity (text + functional tags) or whole-deck seeding
    like_cards: list[str] | None = None,
    for_deck: Deck | str | Path | None = None,
    for_deck_staple_rank: int = 250,
    synergy_cfg_gamma: float = 0.0,
    refresh_deck: bool = False,
    # Channel 4: EDHREC pages
    edhrec_pages: list[str] | None = None,
    edhrec_sort: str = "synergy",
    edhrec_top: int = 60,
    use_edhrec_cache: bool = True,
    refresh_edhrec: bool = False,
    allow_partial_edhrec: bool = False,
    # Rerank / output controls
    use_bge: bool = False,
    pop_tiebreak_weight: float = DEFAULT_POP_TIEBREAK_WEIGHT,
    per_channel_k: int = 150,
    rrf_k: int = DEFAULT_RRF_K,
    top_k: int = 30,
    sort_by: str = "rrf",
    spellbook_deck: Deck | str | Path | None = None,
) -> dict[str, Any]:
    """Run multi-channel RRF card discovery and return structured results + exit status."""
    excl_all: set[str] = set(exclude_names or set())
    for cut_nm in previously_cut or set():
        if cut_nm and cut_nm.strip():
            excl_all.add(cut_nm.strip())
            excl_all.add(base_name(cut_nm.strip()))
    deck_seed_idxs: list[int] = []
    d_cmdr_idxs: list[int] = []
    d_nonlands: list[int] = []
    deck_all_idxs: set[int] = set()
    deck_cmdr_idxs: set[int] = set()
    unresolved_deck_cards: list[str] = []
    guardrail_profile: guardrails_mod.DeckGuardrailProfile | None = None
    if for_deck:
        resolved_d = resolve_deck(for_deck, cache_dir=sidx.cache_dir, refresh=refresh_deck)
        d_cmdrs, d_main = resolved_d.commanders, resolved_d.mainboard
        d_ci_set: set[str] = set()
        for nm in d_cmdrs:
            excl_all.add(nm)
            excl_all.add(base_name(nm))
            ci_i = _lookup_card_idx(sidx, nm)
            if ci_i is not None:
                d_cmdr_idxs.append(ci_i)
                deck_all_idxs.add(ci_i)
                deck_cmdr_idxs.add(ci_i)
                d_ci_set.update(sidx.cards[ci_i].get("color_identity") or [])
            else:
                unresolved_deck_cards.append(nm)
        if d_cmdr_idxs:
            if ci is None:
                ci = "".join(c for c in "WUBRG" if c in d_ci_set) or "C"
            else:
                # Intersect explicit CI filter with deck commander CI so --for-deck never recommends illegal off-color cards
                req_ci_set = parse_color_identity(ci)
                eff_ci_set = req_ci_set & d_ci_set
                ci = "".join(c for c in "WUBRG" if c in eff_ci_set) or "C"
        seen_d: set[int] = set(d_cmdr_idxs)
        for nm, _cat in d_main:
            excl_all.add(nm)
            excl_all.add(base_name(nm))
            ci_i = _lookup_card_idx(sidx, nm)
            if ci_i is None:
                unresolved_deck_cards.append(nm)
                continue
            deck_all_idxs.add(ci_i)
            if ci_i in seen_d:
                continue
            tl = (sidx.cards[ci_i].get("type_line") or "").split(" // ")[0]
            if "Land" in tl:
                continue
            seen_d.add(ci_i)
            d_nonlands.append(ci_i)
        if unresolved_deck_cards:
            uniq_unres = list(dict.fromkeys(unresolved_deck_cards))
            unresolved_deck_cards = uniq_unres
            print(
                f"[warn] Unresolved card(s) in --for-deck {resolved_d.source}: {', '.join(uniq_unres[:10])}"
                + (f" (+{len(uniq_unres) - 10} more)" if len(uniq_unres) > 10 else ""),
                file=sys.stderr,
            )
        non_staples = [
            i
            for i in d_nonlands
            if (sidx.cards[i].get("edhrec_rank") is None) or (sidx.cards[i].get("edhrec_rank") > for_deck_staple_rank)
        ]
        deck_seed_idxs = d_cmdr_idxs + (non_staples if len(non_staples) >= 5 else d_nonlands)
        if not (card_types and any(t.strip().lower() == "land" for t in card_types)):
            exclude_lands = True
        guardrail_profile = guardrails_mod.build_deck_guardrail_profile(
            [sidx.cards[i] for i in d_cmdr_idxs],
            [sidx.cards[i] for i in deck_all_idxs if i not in deck_cmdr_idxs],
            deck_ci=d_ci_set or (parse_color_identity(ci) if ci else None),
        )
        if max_gc is not None and guardrail_profile.deck_gc_count >= max_gc:
            no_gc = True

    vmask = sidx.build_valid_mask(
        ci=ci,
        no_gc=no_gc,
        exclude_lands=exclude_lands,
        exclude_names=excl_all or None,
        mv_min=mv_min,
        mv_max=mv_max,
        card_types=card_types,
        not_types=not_types,
        tags_not=tags_not,
        released_after=released_after,
        new_only=new_only,
    )

    # Local Spellbook 2-card combo exclusion (applied BEFORE ranking & truncation) and partner annotation
    two_card_partners: dict[int, list[str]] = {}
    combo_deck_src = for_deck or spellbook_deck
    if not deck_all_idxs and combo_deck_src:
        cd = resolve_deck(combo_deck_src, cache_dir=sidx.cache_dir, refresh=refresh_deck)
        for nm in cd.commanders:
            ci_i = _lookup_card_idx(sidx, nm)
            if ci_i is not None:
                deck_all_idxs.add(ci_i)
                deck_cmdr_idxs.add(ci_i)
        for nm, _ in cd.mainboard:
            ci_i = _lookup_card_idx(sidx, nm)
            if ci_i is not None:
                deck_all_idxs.add(ci_i)

    if deck_all_idxs:
        local_cidx = None
        try:
            local_cidx = combos_mod.load_local_combos(sidx.cards, cache_dir=sidx.cache_dir)
        except Exception as exc:
            if exclude_two_card_combos:
                raise RuntimeError(
                    f"Failed to load local Commander Spellbook combo cache ({exc}). "
                    "Re-download with: scrylens refresh --with-combos"
                ) from exc
            print(f"[warn] Skipping optional local combo badges (corrupt Spellbook cache: {exc})", file=sys.stderr)
        if exclude_two_card_combos and local_cidx is None:
            raise FileNotFoundError(
                "Local Commander Spellbook combo database not cached. Run: scrylens refresh --with-combos"
            )
        if local_cidx is not None:
            card_names = [c["name"] for c in sidx.cards]
            completers, pmap = local_cidx.two_card_completers_for_deck(deck_all_idxs, deck_cmdr_idxs, card_names)
            if exclude_all_combos:
                all_comp, _ = local_cidx.all_one_away_completers_for_deck(
                    deck_all_idxs, deck_cmdr_idxs, card_names, infinite_only=False
                )
                for ci_i in all_comp:
                    vmask[ci_i] = False
                    excl_all.add(card_names[ci_i])
            elif exclude_two_card_combos:
                for ci_i in completers:
                    vmask[ci_i] = False
                    excl_all.add(card_names[ci_i])
            else:
                two_card_partners = pmap
    elif exclude_two_card_combos or exclude_all_combos:
        raise ValueError("--no-two-card-combos / --no-combos requires --for-deck or --spellbook <decklist>.")

    neg_oracle_res = [re.compile(pat, re.IGNORECASE) for pat in (not_oracle_regexes or [])]
    if power_min is not None or power_max is not None or toughness_min is not None or keywords or neg_oracle_res:
        req_kws = {k.strip().lower() for k in (keywords or []) if k.strip()}
        for i in np.where(vmask)[0]:
            c = sidx.cards[int(i)]
            if power_min is not None or power_max is not None:
                pw = find_mod.front_stat(c, "power")
                if pw is None or (power_min is not None and pw < power_min) or (power_max is not None and pw > power_max):
                    vmask[i] = False
                    continue
            if toughness_min is not None:
                tg = find_mod.front_stat(c, "toughness")
                if tg is None or tg < toughness_min:
                    vmask[i] = False
                    continue
            if req_kws:
                ckws = {str(k).lower() for k in (c.get("keywords") or [])}
                if not req_kws.issubset(ckws):
                    vmask[i] = False
                    continue
            if neg_oracle_res:
                ot = card_oracle_text(c)
                if any(rx.search(ot) for rx in neg_oracle_res):
                    vmask[i] = False
                    continue

    seed_idxs = [sidx.resolve_card(nm) for nm in (like_cards or [])]
    seed_set = set(seed_idxs) | set(deck_seed_idxs)

    same_ab_pairs = _collect_same_ability_pairs(
        ability_match_pairs=ability_match_pairs,
        tags_all=tags_all,
        any_tag_groups=any_tag_groups,
        oracle_regexes=oracle_regexes,
        trigger_subject=trigger_subject,
        tag_idx=sidx.tag_idx,
    )

    has_structured = bool(tags_all or any_tag_groups or oracle_regexes or oracle_any_groups or trigger_subject)
    structured_idxs: list[int] = []
    structured_total = 0
    if has_structured:
        shits = find_mod.query_cards(
            sidx.cards,
            sidx.tag_idx,
            tags_all=tags_all,
            any_tag_groups=any_tag_groups,
            tags_not=tags_not,
            oracle_regexes=oracle_regexes,
            oracle_any_groups=oracle_any_groups,
            not_oracle_regexes=not_oracle_regexes,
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
            exclude_names=excl_all or None,
            sort_by="mv",
            cache_dir=sidx.cache_dir,
            sidx=sidx,
        )
        for r in shits:
            ci_i = sidx.name_to_idx.get(r["name"])
            if ci_i is not None and vmask[ci_i] and ci_i not in seed_set:
                structured_idxs.append(ci_i)
        structured_total = len(structured_idxs)
        if strict_structured:
            smask = np.zeros(sidx.n_cards, dtype=bool)
            for ci_i in structured_idxs:
                smask[ci_i] = True
            vmask = vmask & smask

    ranked_channels: dict[str, list[int]] = {}
    channel_weights: dict[str, float] = {}
    inferred_tags: list[str] = []
    rel_score = np.zeros(sidx.n_cards, dtype=np.float32)
    has_rel_score = False

    inferred_polarity: str | None = None
    if concept and concept.strip():
        qt = concept.strip()
        exp = lex_mod.expand_concept_query(
            qt,
            resolve_slug=sidx.tag_idx.resolve_slug,
            tag_descs=sidx._func_tag_descs,
        )
        if not trigger_subject:
            inferred_polarity = exp.polarity

        qt_bm = lex_mod.normalize_query_for_bm25(qt)
        s_bm25 = sidx.score_bm25(qt_bm)
        s_tf = sidx.score_tfidf_text(qt_bm)
        if exp.extra_terms:
            s_bm25 = s_bm25 + 0.45 * sidx.score_bm25(exp.extra_terms)
            s_tf = s_tf + 0.35 * sidx.score_tfidf_text(exp.extra_terms)
        s_pot = sidx.score_potion_text(qt)
        s_lex_tags = sidx.score_tag_query(exp.tag_weights)
        s_prf_tags, prf_tags = sidx.score_tag_prf(s_bm25, vmask, top_k_feedback=8)

        # Surface lexicon-matched tags first, then PRF tags (deduped)
        seen_inf: set[str] = set()
        for t in list(exp.tag_weights.keys()) + prf_tags:
            if t not in seen_inf:
                seen_inf.add(t)
                inferred_tags.append(t)
            if len(inferred_tags) >= 6:
                break

        bm_max = float(s_bm25[vmask].max()) if np.any(vmask) else 0.0
        if bm_max > 0:
            rel_score += 0.50 * np.maximum(0.0, s_bm25) / bm_max
        rel_score += (
            0.25 * np.maximum(0.0, s_tf)
            + 0.15 * np.maximum(0.0, s_pot)
            + 0.15 * np.maximum(0.0, s_lex_tags)
            + 0.10 * np.maximum(0.0, s_prf_tags)
        )
        has_rel_score = True

        for cname, arr, w in (
            ("concept_bm25", s_bm25, CONCEPT_RRF_WEIGHTS["bm25"]),
            ("concept_tag_lex", s_lex_tags, 0.95),
            ("concept_potion", s_pot, CONCEPT_RRF_WEIGHTS["potion"]),
            ("concept_tfidf", s_tf, CONCEPT_RRF_WEIGHTS["tfidf"]),
            ("concept_tag_prf", s_prf_tags, CONCEPT_RRF_WEIGHTS["tag_prf"]),
        ):
            top_c = sidx.top_indices(arr, vmask, limit=per_channel_k, exclude_idxs=seed_set)
            if top_c:
                ranked_channels[cname] = top_c
                channel_weights[cname] = w

    if seed_idxs:
        s_lblend = sidx.score_seed_blend(seed_idxs)
        rel_score += np.maximum(0.0, s_lblend)
        has_rel_score = True
        top_l = sidx.top_indices(s_lblend, vmask, limit=max(per_channel_k, 200), exclude_idxs=seed_set)
        if top_l:
            ranked_channels["like_blend"] = top_l
            channel_weights["like_blend"] = 2.2

    if deck_seed_idxs:
        s_dblend = sidx.score_seed_blend(deck_seed_idxs)
        top_d = sidx.top_indices(s_dblend, vmask, limit=max(per_channel_k, 200), exclude_idxs=seed_set)
        if sidx.emb_synergy is not None:
            s_syn = sidx.score_deck_synergy(
                d_cmdr_idxs, d_nonlands, valid_mask=vmask, cfg_gamma=synergy_cfg_gamma
            )
            d_max = max(1e-6, float(np.maximum(0.0, s_dblend[vmask]).max())) if np.any(vmask) else 1.0
            syn_max = max(1e-6, float(np.maximum(0.0, s_syn[vmask]).max())) if np.any(vmask) else 1.0
            rel_score += 0.35 * (np.maximum(0.0, s_dblend) / d_max) + 0.65 * (np.maximum(0.0, s_syn) / syn_max)
            has_rel_score = True
            if top_d:
                ranked_channels["deck_mech"] = top_d
                channel_weights["deck_mech"] = 0.9
            top_syn = sidx.top_indices(s_syn, vmask, limit=max(per_channel_k, 200), exclude_idxs=seed_set)
            if top_syn:
                ranked_channels["deck_collab"] = top_syn
                channel_weights["deck_collab"] = 2.0
        else:
            rel_score += np.maximum(0.0, s_dblend)
            has_rel_score = True
            if top_d:
                ranked_channels["deck_mech"] = top_d
                channel_weights["deck_mech"] = 2.2

    same_ab_cache: dict[int, bool] = {}

    def _get_same_ab(ci_i: int) -> bool:
        if not same_ab_pairs:
            return False
        if ci_i not in same_ab_cache:
            same_ab_cache[ci_i] = has_same_ability_fit(card_oracle_text(sidx.cards[ci_i]), same_ab_pairs)
        return same_ab_cache[ci_i]

    if has_structured and structured_idxs:
        if has_rel_score:
            ordered_struct = sorted(
                structured_idxs,
                key=lambda i: (0 if _get_same_ab(i) else 1, -float(rel_score[i]), sidx.cards[i]["name"]),
            )
        elif pop_tiebreak_weight > 0:
            q_ord = {ci_i: pos for pos, ci_i in enumerate(sidx.quality_tiebreak_order(structured_idxs))}
            ordered_struct = sorted(
                structured_idxs,
                key=lambda i: (0 if _get_same_ab(i) else 1, q_ord[i]),
            )
        else:
            ordered_struct = sorted(
                structured_idxs,
                key=lambda i: (0 if _get_same_ab(i) else 1, float(sidx.cards[i].get("cmc") or 0.0), sidx.cards[i]["name"]),
            )
        structured_cap: int | None = None
        cap_lim = max(per_channel_k, 200)
        if strict_structured or len(ordered_struct) <= max(80, cap_lim):
            ranked_channels["structured"] = ordered_struct
        else:
            structured_cap = cap_lim
            ranked_channels["structured"] = ordered_struct[:structured_cap]
        channel_weights["structured"] = 1.6
    else:
        structured_cap = None

    edhrec_errors: list[str] = []
    failed_edhrec_pages: list[dict[str, str]] = []
    edhrec_meta: dict[int, dict[str, Any]] = {}
    for page in edhrec_pages or []:
        try:
            erows = scr.fetch_edhrec_page(
                page,
                sort_by=edhrec_sort,
                cache_dir=sidx.cache_dir,
                use_cache=use_edhrec_cache,
                refresh=refresh_edhrec,
            )
            page_idxs: list[int] = []
            for er in erows:
                if edhrec_top > 0 and len(page_idxs) >= edhrec_top:
                    break
                nm = (er.get("name") or "").strip()
                ci_i = _lookup_card_idx(sidx, nm)
                if ci_i is None or not vmask[ci_i] or ci_i in seed_set:
                    continue
                page_idxs.append(ci_i)
                edhrec_meta.setdefault(
                    ci_i,
                    {
                        "edhrec_synergy": er.get("edhrec_synergy"),
                        "edhrec_num_decks": er.get("edhrec_num_decks"),
                        "edhrec_pages": [],
                    },
                )
                if page not in edhrec_meta[ci_i]["edhrec_pages"]:
                    edhrec_meta[ci_i]["edhrec_pages"].append(page)
            if page_idxs:
                ch_name = f"edhrec:{page}"
                ranked_channels[ch_name] = page_idxs
                channel_weights[ch_name] = 1.2
        except Exception as e:
            msg = f"EDHREC fetch failed for {page!r}: {e}"
            edhrec_errors.append(msg)
            failed_edhrec_pages.append({"page": page, "error": str(e)})
            print(f"[error] {msg}", file=sys.stderr)

    if use_bge and ranked_channels and (seed_idxs or deck_seed_idxs or (concept and concept.strip())):
        pre_fused = rrf_fuse(ranked_channels, weights=channel_weights, k=rrf_k)
        bge_pool = [ci_i for ci_i, _sc, _chs in pre_fused[:220]]
        bge_seeds = (seed_idxs + deck_seed_idxs) or None
        bge_scores = sidx.score_bge_candidates(bge_pool, seed_idxs=bge_seeds, query_text=concept)
        if bge_scores:
            bge_ranked = [ci_i for ci_i, _ in sorted(bge_scores.items(), key=lambda kv: -kv[1])]
            ranked_channels["bge_rerank"] = bge_ranked
            channel_weights["bge_rerank"] = 1.15

    if same_ab_pairs and ranked_channels:
        pre_ab = [ci_i for ci_i, _sc, _chs in rrf_fuse(ranked_channels, weights=channel_weights, k=rrf_k)[:220]]
        ab_hits = [ci_i for ci_i in pre_ab if _get_same_ab(ci_i)]
        if ab_hits:
            ranked_channels["same_ability_fit"] = ab_hits
            channel_weights["same_ability_fit"] = 0.85

    if inferred_polarity and ranked_channels:
        pre_pol = [ci_i for ci_i, _sc, _chs in rrf_fuse(ranked_channels, weights=channel_weights, k=rrf_k)[:220]]
        req_bit = 1 if inferred_polarity == "you" else 2
        pol_hits = [ci_i for ci_i in pre_pol if int(sidx._trig_bits[ci_i]) & req_bit]
        if pol_hits:
            ranked_channels["polarity_fit"] = pol_hits
            channel_weights["polarity_fit"] = 0.90

    structured_only = (set(ranked_channels.keys()) - RERANK_ONLY_CHANNELS) == {"structured"}
    if pop_tiebreak_weight > 0 and ranked_channels and not structured_only:
        pre_rel = [ci_i for ci_i, _sc, _chs in rrf_fuse(ranked_channels, weights=channel_weights, k=rrf_k)[:100]]
        if pre_rel:
            ranked_channels["playability_tiebreak"] = sidx.quality_tiebreak_order(pre_rel)
            channel_weights["playability_tiebreak"] = pop_tiebreak_weight

    fused = rrf_fuse(ranked_channels, weights=channel_weights, k=rrf_k)
    guardrail_warnings_map: dict[int, list[str]] = {}
    if apply_deck_guardrails and guardrail_profile is not None and fused:
        has_mv_filt = mv_min is not None or mv_max is not None
        adj_g: list[tuple[int, float, dict[str, int]]] = []
        for ci_i, sc, ch_ranks in fused:
            g_mult, g_warns = guardrails_mod.evaluate_card_guardrails(
                sidx.cards[ci_i],
                guardrail_profile,
                has_explicit_mv_filter=has_mv_filt,
            )
            if g_warns:
                guardrail_warnings_map[ci_i] = g_warns
            adj_g.append((ci_i, sc * g_mult, ch_ranks))
        adj_g.sort(key=lambda x: (-x[1], -len(x[2]), min(x[2].values()), x[0]))
        fused = adj_g
    if inferred_polarity:
        # Softly demote opposite-subject-ONLY trigger cards (never drops dual-trigger or static cards!)
        adj_fused: list[tuple[int, float, dict[str, int]]] = []
        for ci_i, sc, ch_ranks in fused:
            tb = int(sidx._trig_bits[ci_i])
            has_you = bool(tb & 1)
            has_opp = bool(tb & 2)
            has_any = bool(tb & 4)
            is_opp_only = has_opp and not has_you and not has_any
            is_you_only = has_you and not has_opp and not has_any
            if (inferred_polarity == "you" and is_opp_only) or (inferred_polarity == "opponent" and is_you_only):
                sc *= 0.55
            adj_fused.append((ci_i, sc, ch_ranks))
        adj_fused.sort(key=lambda x: (-x[1], -len(x[2]), min(x[2].values()), x[0]))
        fused = adj_fused

    def _group_of(ch: str) -> str:
        if ch == "structured":
            return "structured"
        if ch.startswith("concept_"):
            return "concept"
        if ch.startswith("like_"):
            return "like"
        if ch in ("deck_mech", "deck_collab", "deck_synergy"):
            return "for_deck"
        if ch.startswith("edhrec:"):
            return "edhrec"
        return ch

    real_groups_used = sorted({_group_of(ch) for ch in ranked_channels if ch not in RERANK_ONLY_CHANNELS})

    spellbook_res: dict[str, Any] | None = None
    spellbook_failed = False
    completes_map: dict[str, list[dict[str, Any]]] = {}
    if spellbook_deck:
        try:
            sb_by_name = {nm: sidx.cards[i] for nm, i in sidx.name_to_idx.items()}
            spellbook_res, completes_map = scr._query_spellbook_with_map(
                spellbook_deck, by_name=sb_by_name, cache_dir=sidx.cache_dir, refresh_deck=refresh_deck
            )
        except Exception as e:
            spellbook_failed = True
            spellbook_res = {"deck": str(spellbook_deck), "error": str(e)}
            print(f"[error] Commander Spellbook check failed: {e}", file=sys.stderr)

    rows: list[dict[str, Any]] = []
    for ci_i, rrf_sc, ch_ranks in fused:
        groups = sorted({_group_of(ch) for ch in ch_ranks if ch not in RERANK_ONLY_CHANNELS})
        extra: dict[str, Any] = {
            "rrf_score": round(float(rrf_sc), 5),
            "channel_ranks": ch_ranks,
            "channel_groups": groups,
            "channel_count": len(groups),
            "subchannel_count": sum(1 for ch in ch_ranks if ch not in RERANK_ONLY_CHANNELS),
            "same_ability_fit": _get_same_ab(ci_i) if same_ab_pairs else None,
        }
        if ci_i in edhrec_meta:
            extra.update(edhrec_meta[ci_i])
        if ci_i in two_card_partners:
            extra["two_card_combo_with"] = two_card_partners[ci_i]
        if ci_i in guardrail_warnings_map:
            extra["guardrail_warnings"] = guardrail_warnings_map[ci_i]
        row = sidx.format_card_row(ci_i, extra=extra, include_tags=True)
        cname = row["name"]
        bn = base_name(cname)
        if spellbook_failed or not spellbook_deck:
            row["completes_spellbook_combos"] = None
            row["combo_partners"] = None
        else:
            hits = completes_map.get(cname.lower()) or completes_map.get(bn.lower()) or []
            row["completes_spellbook_combos"] = len(hits)
            row["combo_partners"] = [h["cards"] for h in hits[:3]]
        rows.append(row)

    if sort_by == "sleeper":
        rows.sort(key=lambda r: (0 if r["is_sleeper"] else 1, -r["rrf_score"], r["name"]))
    elif sort_by == "newest":
        rows.sort(
            key=lambda r: (
                0 if r["is_new_release"] else 1,
                -int(re.sub(r"\D", "", r.get("released_at") or "") or 0),
                -r["rrf_score"],
                r["name"],
            )
        )
    elif sort_by == "agreement":
        rows.sort(key=lambda r: (-r["channel_count"], -r["rrf_score"], r["name"]))
    elif sort_by == "mv":
        rows.sort(key=lambda r: (r["cmc"], -r["rrf_score"], r["name"]))

    shown = rows if (top_k == 0 or len(rows) <= top_k) else rows[:top_k]
    shown_names = {r["name"] for r in shown}

    structured_omitted: list[dict[str, Any]] = []
    if has_structured and 0 < structured_total <= 80:
        row_by_name = {r["name"]: r for r in rows}
        for ci_i in structured_idxs:
            nm = sidx.cards[ci_i]["name"]
            if nm not in shown_names and nm in row_by_name:
                structured_omitted.append(row_by_name[nm])
        structured_omitted.sort(key=lambda r: (0 if r.get("same_ability_fit") else 1, -r["rrf_score"], r["name"]))

    sleeper_spotlight = [
        r
        for r in rows[: max(80, top_k * 2)]
        if r["is_new_release"] or (r["is_sleeper"] and r["channel_count"] >= 2)
    ][:8]

    group_unique_hits: dict[str, set[int]] = {}
    for ch, idxs in ranked_channels.items():
        if ch in RERANK_ONLY_CHANNELS:
            continue
        group_unique_hits.setdefault(_group_of(ch), set()).update(idxs)
    channel_pool_sizes: dict[str, int] = {grp: len(s) for grp, s in group_unique_hits.items()}
    if has_structured and "structured" in channel_pool_sizes:
        channel_pool_sizes["structured"] = structured_total

    upstream_ok = not (spellbook_failed or (edhrec_errors and not allow_partial_edhrec))
    total_matches = structured_total if (strict_structured and has_structured) else max(len(rows), structured_total if has_structured else 0)
    return {
        "upstream_ok": upstream_ok,
        "channels_used": sorted(ranked_channels.keys()),
        "channel_groups": real_groups_used,
        "channel_pool_sizes": channel_pool_sizes,
        "inferred_tags": inferred_tags,
        "unresolved_deck_cards": unresolved_deck_cards,
        "structured_total_matches": structured_total if has_structured else None,
        "structured_truncated_to": structured_cap,
        "structured_omitted_from_top": structured_omitted,
        "total_matches": total_matches,
        "fused_candidates": len(rows),
        "shown": len(shown),
        "spellbook": spellbook_res,
        "edhrec_errors": edhrec_errors,
        "failed_edhrec_pages": failed_edhrec_pages,
        "sleeper_spotlight": [
            {
                "name": r["name"],
                "mana_cost": r["mana_cost"],
                "stats": r.get("stats", ""),
                "released_at": r["released_at"],
                "edhrec_rank": r["edhrec_rank"],
                "rrf_score": r["rrf_score"],
                "channel_groups": r["channel_groups"],
            }
            for r in sleeper_spotlight
        ],
        "top": shown,
    }


def find_similar_cards(
    sidx: CardSearchIndex,
    seed_names: list[str],
    *,
    ci: str | None = None,
    no_gc: bool = False,
    exclude_lands: bool = False,
    exclude_names: set[str] | None = None,
    mv_min: float | None = None,
    mv_max: float | None = None,
    card_types: list[str] | None = None,
    not_types: list[str] | None = None,
    tags_not: list[str] | None = None,
    released_after: str | None = None,
    new_only: bool = False,
    use_bge: bool = False,
    top_k: int = 20,
) -> dict[str, Any]:
    """Find cards most similar to one or more seed cards across TF-IDF, Functional Tags, SVD, and Potion/BGE."""
    seed_idxs = [sidx.resolve_card(nm) for nm in seed_names]
    seed_set = set(seed_idxs)
    vmask = sidx.build_valid_mask(
        ci=ci,
        no_gc=no_gc,
        exclude_lands=exclude_lands,
        exclude_names=exclude_names,
        mv_min=mv_min,
        mv_max=mv_max,
        card_types=card_types,
        not_types=not_types,
        tags_not=tags_not,
        released_after=released_after,
        new_only=new_only,
    )
    scores = sidx.score_seed_blend(seed_idxs)
    s_tf = sidx.score_tfidf_seeds(seed_idxs)
    s_tag = sidx.score_tag_seeds(seed_idxs)
    s_svd = sidx.score_svd_seeds(seed_idxs)
    s_pot = sidx.score_potion_seeds(seed_idxs)

    pool_lim = max(top_k if top_k > 0 else 200, 150)
    cand_idxs = sidx.top_indices(scores, vmask, limit=pool_lim, exclude_idxs=seed_set)

    bge_scores: dict[int, float] = {}
    if use_bge and cand_idxs:
        bge_scores = sidx.score_bge_candidates(cand_idxs, seed_idxs=seed_idxs)
        cand_idxs = sorted(
            cand_idxs,
            key=lambda i: -(0.55 * float(scores[i]) + 0.45 * float(bge_scores.get(i, 0.0))),
        )

    shown_idxs = cand_idxs if top_k == 0 else cand_idxs[:top_k]
    rows: list[dict[str, Any]] = []
    for ci_i in shown_idxs:
        sim_val = (
            round(0.55 * float(scores[ci_i]) + 0.45 * float(bge_scores[ci_i]), 4)
            if ci_i in bge_scores
            else round(float(scores[ci_i]), 4)
        )
        extra: dict[str, Any] = {
            "sim": sim_val,
            "sim_breakdown": {
                "tfidf": round(float(s_tf[ci_i]), 4),
                "tag": round(float(s_tag[ci_i]), 4),
                "svd": round(float(s_svd[ci_i]), 4),
                "potion": round(float(s_pot[ci_i]), 4),
                **({"bge": round(float(bge_scores[ci_i]), 4)} if ci_i in bge_scores else {}),
            },
        }
        rows.append(sidx.format_card_row(ci_i, extra=extra, include_tags=True))

    return {
        "seeds": [sidx.cards[i]["name"] for i in seed_idxs],
        "total_matches": len(cand_idxs),
        "shown": len(rows),
        "top": rows,
    }
