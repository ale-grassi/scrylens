"""Typed `Record(dict)` result models combining attribute access with 100% dict/JSON compatibility."""
from __future__ import annotations

from typing import Any, get_args, get_origin, get_type_hints

_DICT_ATTRS = frozenset(dir(dict))


class Record(dict[str, Any]):
    """Dictionary subclass exposing declared annotations as typed attributes.

    - `r.top` and `r["top"]` return the exact same object.
    - Declared fields absent from the underlying dict evaluate to `None` on attribute access.
    - `json.dumps(r)` and `copy.deepcopy(r)` work natively with zero extra serialization layer.
    """

    _declared_fields: frozenset[str] = frozenset()
    _field_types: dict[str, Any] = {}

    def __init_subclass__(cls, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        own_ann = cls.__dict__.get("__annotations__", {})
        for field_name in own_ann:
            if field_name in _DICT_ATTRS or field_name.startswith("_"):
                raise TypeError(
                    f"Record field {field_name!r} on {cls.__name__} collides with a dict method or private attribute."
                )
        merged: set[str] = set()
        for base in reversed(cls.__mro__):
            merged.update(base.__dict__.get("__annotations__", {}).keys())
        cls._declared_fields = frozenset(merged)
        cls._field_types = {}

    @classmethod
    def _resolved_field_types(cls) -> dict[str, Any]:
        if not cls._field_types and cls._declared_fields:
            try:
                cls._field_types = get_type_hints(cls)
            except Exception:
                cls._field_types = {}
        return cls._field_types

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Any:
        if isinstance(data, cls):
            return data
        ftypes = cls._resolved_field_types()
        wrapped: dict[str, Any] = {}
        for k, v in data.items():
            wrapped[k] = _wrap_annotation(v, ftypes.get(k))
        return cls(wrapped)

    def __getattr__(self, name: str) -> Any:
        if name in self:
            return self[name]
        if name in self._declared_fields:
            return None
        raise AttributeError(f"{type(self).__name__!r} object has no attribute {name!r}")

    def __setattr__(self, name: str, value: Any) -> None:
        if name in self._declared_fields:
            self[name] = value
            return
        super().__setattr__(name, value)


def _extract_record_cls(ann: Any) -> type[Record] | None:
    if isinstance(ann, type) and issubclass(ann, Record):
        return ann
    origin = get_origin(ann)
    if origin is not None:
        for arg in get_args(ann):
            if isinstance(arg, type) and issubclass(arg, Record):
                return arg
    return None


def _wrap_annotation(value: Any, ann: Any) -> Any:
    if value is None or ann is None:
        return value
    origin = get_origin(ann)
    if origin is list and isinstance(value, list):
        args = get_args(ann)
        item_cls = _extract_record_cls(args[0]) if args else None
        if item_cls is not None:
            return [item_cls.from_dict(x) if isinstance(x, dict) else x for x in value]
        return value
    if isinstance(value, dict):
        rec_cls = _extract_record_cls(ann)
        if rec_cls is not None:
            return rec_cls.from_dict(value)
    return value


class SimBreakdown(Record):
    tfidf: float
    tag: float
    svd: float
    potion: float
    bge: float | None


class CardHit(Record):
    id: str
    name: str
    oracle_id: str | None
    mana_cost: str
    cmc: float
    color_identity: str
    type_line: str
    layout: str
    layout_label: str
    stats: str
    power: str | None
    toughness: str | None
    loyalty: str | None
    set: str | None
    released_at: str
    reprint: bool | None
    is_new_release: bool
    is_sleeper: bool
    edhrec_rank: int | None
    game_changer: bool
    keywords: list[str] | None
    image_url: str | None
    back_image_url: str | None
    scryfall_url: str | None
    oracle: str
    tags: list[str] | None
    functional_tags: list[str] | None
    # Optional discovery / similarity / screening annotations
    relevance: float | None
    sim: float | None
    sim_breakdown: SimBreakdown | None
    rrf_score: float | None
    channel_ranks: dict[str, int] | None
    channel_groups: list[str] | None
    channel_count: int | None
    subchannel_count: int | None
    same_ability_fit: bool | None
    source: str | None
    edhrec_page: str | None
    edhrec_pages: list[str] | None
    edhrec_section: str | None
    edhrec_synergy: float | None
    edhrec_lift: float | None
    edhrec_num_decks: int | None
    edhrec_potential: int | None
    commander_legal: bool | None
    completes_spellbook_combos: int | None
    combo_partners: list[list[str]] | None
    two_card_combo_with: list[str] | None
    error: str | None


class SleeperSpotlightItem(Record):
    name: str
    mana_cost: str
    stats: str
    released_at: str
    edhrec_rank: int | None
    rrf_score: float
    channel_groups: list[str]


class SpellbookCombo(Record):
    id: str | None
    cards: list[str]
    bracketTag: str | None
    produces: list[str]


class SpellbookSummary(Record):
    deck: str
    extra_cards: list[str] | None
    submitted_cards: int | None
    distinct_submitted_cards: int | None
    pages_fetched: int | None
    included_combos_count: int | None
    included_combos: list[SpellbookCombo] | None
    almost_included_count: int | None
    bracket_tag: str | None
    recognized_cards: int | None
    bracket_error: str | None
    error: str | None


class DiscoveryResult(Record):
    upstream_ok: bool
    channels_used: list[str]
    channel_groups: list[str]
    channel_pool_sizes: dict[str, int]
    inferred_tags: list[str]
    unresolved_deck_cards: list[str]
    structured_total_matches: int | None
    structured_truncated_to: int | None
    structured_omitted_from_top: list[CardHit]
    total_matches: int
    fused_candidates: int
    shown: int
    spellbook: SpellbookSummary | None
    edhrec_errors: list[str]
    failed_edhrec_pages: list[dict[str, str]]
    sleeper_spotlight: list[SleeperSpotlightItem]
    top: list[CardHit]
    cache_stale: bool | None
    cache_age_days: float | None


class FindResult(Record):
    total_matches: int
    shown: int
    top: list[CardHit]
    cache_stale: bool | None
    cache_age_days: float | None


class SimilarResult(Record):
    seeds: list[str]
    total_matches: int
    shown: int
    top: list[CardHit]
    cache_stale: bool | None
    cache_age_days: float | None


class DeckComposition(Record):
    total: int
    resolved: int
    lands: int
    mdfc_lands: int
    creatures: int
    noncreatures: int
    effective_four_drops: int
    color_counts: dict[str, int]
    avg_mv_nonland: float
    curve: dict[str, int]
    game_changers_count: int
    game_changers: list[str]


class TagCount(Record):
    tag: str
    count: int


class GapItem(Record):
    id: str
    severity: str
    summary: str
    query: dict[str, Any] | None
    suggested_command: str | None


class BracketEstimate(Record):
    level: int
    label: str
    game_changers: list[str]
    fast_mana_game_changers: list[str]
    mass_land_denial: list[str]
    extra_turns: list[str]
    nonland_tutors: list[str]
    two_card_combos_count: int
    two_card_combos: list[str]
    combos_checked: bool
    reasons: list[str]


class GapReport(Record):
    deck: str
    title: str | None
    commanders: list[str]
    color_identity: str
    missing_from_oracle: list[str]
    legality_issues: list[str]
    bracket: BracketEstimate
    composition: DeckComposition
    role_counts: dict[str, int]
    roles: dict[str, list[str]]
    top_functional_tags: list[TagCount]
    gaps: list[GapItem]
    cache_stale: bool | None
    cache_age_days: float | None


class CheckResult(Record):
    deck: str
    title: str | None
    commanders: list[str]
    color_identity: str
    ok: bool
    upstream_ok: bool
    legality_issues: list[str]
    missing_from_oracle: list[str]
    game_changers_count: int
    game_changers: list[str]
    composition: DeckComposition
    gaps: GapReport
    spellbook: SpellbookSummary | None
    local_combos: dict[str, Any] | None
    cache_stale: bool | None
    cache_age_days: float | None


class UpgradeGap(Record):
    id: str
    severity: str
    summary: str
    candidates: list[CardHit]


class UpgradeResult(Record):
    deck: str
    title: str | None
    commanders: list[str]
    color_identity: str
    upstream_ok: bool
    legality_issues: list[str]
    gap_upgrades: list[UpgradeGap]
    synergy_picks: list[CardHit]
    sleeper_picks: list[CardHit]
    new_release_picks: list[CardHit]
    spellbook: SpellbookSummary | None
    cache_stale: bool | None
    cache_age_days: float | None


class ScreenResult(Record):
    upstream_ok: bool
    spellbook: SpellbookSummary | None
    edhrec_errors: list[str]
    candidates: list[CardHit]
    cache_stale: bool | None
    cache_age_days: float | None


class TagMatch(Record):
    slug: str
    cards: int
    description: str


class StatusResult(Record):
    version: str
    cache_dir: str
    freshness: dict[str, Any]
    files: dict[str, bool]
    counts: dict[str, Any]
    optional_backends: dict[str, bool]
