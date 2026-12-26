"""scrylens — Multi-view MTG Commander card search, discovery, deck gap analysis, and screening."""
from __future__ import annotations

from ._version import __version__
from .cards import (
    base_name,
    build_card_search_texts,
    canonical_cid,
    card_cmc,
    card_colors,
    card_is_new_release,
    card_is_sleeper,
    card_layout_label,
    card_mana_cost,
    card_oracle_text,
    card_pt_loyalty,
    check_cache_freshness,
    load_oracle,
    parse_color_identity,
    validate_iso_date,
)
from .config import ENV_CACHE_DIR, CachePaths, default_cache_dir
from .decklist import parse_decklist, parse_decklist_text, validate_commander_pairing
from .discovery import RERANK_ONLY_CHANNELS, find_similar_cards, has_same_ability_fit, run_discovery
from .find import query_cards
from .gaps import analyze_deck_gaps
from .index import CardSearchIndex, rrf_fuse, tokenize_mtg
from .refresh import has_fastembed, has_model2vec, rebuild_embeddings, refresh_all
from .screen import (
    canonicalize_spellbook_name,
    fetch_edhrec_candidates,
    fetch_edhrec_page,
    query_spellbook,
    screen_candidates,
)
from .tags import OracleTagIndex, load_oracle_tags
from .triage import (
    VALID_DECISIONS,
    acknowledge_large_pool,
    audit_ledger,
    extract_candidate_names,
    ingest_candidates,
    load_ledger,
    pending_cards,
    record_failed_source,
    render_markdown,
    save_ledger,
    set_decision,
)

# Convenience aliases for Python library callers
discover = run_discovery
find_cards = query_cards

__all__ = [
    "__version__",
    "ENV_CACHE_DIR",
    "CachePaths",
    "default_cache_dir",
    "CardSearchIndex",
    "OracleTagIndex",
    "RERANK_ONLY_CHANNELS",
    "VALID_DECISIONS",
    "discover",
    "run_discovery",
    "find_cards",
    "query_cards",
    "find_similar_cards",
    "has_same_ability_fit",
    "analyze_deck_gaps",
    "screen_candidates",
    "fetch_edhrec_page",
    "fetch_edhrec_candidates",
    "query_spellbook",
    "canonicalize_spellbook_name",
    "parse_decklist",
    "parse_decklist_text",
    "validate_commander_pairing",
    "refresh_all",
    "rebuild_embeddings",
    "has_model2vec",
    "has_fastembed",
    "load_oracle",
    "load_oracle_tags",
    "check_cache_freshness",
    "parse_color_identity",
    "validate_iso_date",
    "rrf_fuse",
    "tokenize_mtg",
    "base_name",
    "canonical_cid",
    "card_cmc",
    "card_colors",
    "card_mana_cost",
    "card_oracle_text",
    "card_pt_loyalty",
    "card_layout_label",
    "card_is_new_release",
    "card_is_sleeper",
    "build_card_search_texts",
    "load_ledger",
    "save_ledger",
    "extract_candidate_names",
    "ingest_candidates",
    "record_failed_source",
    "set_decision",
    "acknowledge_large_pool",
    "audit_ledger",
    "pending_cards",
    "render_markdown",
]
