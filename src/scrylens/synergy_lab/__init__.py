"""Source-agnostic Commander synergy benchmarking & modeling lab (`synergy_lab`).

Supports any authorized decklist corpus (JSON/JSONL) plus a 100%-clean content-based
`MechanicalSynergyV0` baseline built solely from Scryfall Oracle Cards, Scryfall Functional
Tags, and Commander Spellbook mechanical combo links. Zero third-party decklists are shipped.
"""
from __future__ import annotations

from .models import (
    ELSA,
    ColdStartProjector,
    ConditionalPopularityModel,
    CorrectedPPMISVD,
    MechanicalSynergyV0,
    SparseEASE,
    build_card_content_features,
    pack_slmv_bytes,
)
from .splits import (
    DeckRecord,
    SplitResult,
    build_leak_free_splits,
    deduplicate_clone_families,
    evaluate_model_4quadrant,
    load_deck_records,
    paired_bootstrap_ci,
)

__all__ = [
    "ColdStartProjector",
    "ConditionalPopularityModel",
    "CorrectedPPMISVD",
    "DeckRecord",
    "ELSA",
    "MechanicalSynergyV0",
    "SparseEASE",
    "SplitResult",
    "build_card_content_features",
    "build_leak_free_splits",
    "deduplicate_clone_families",
    "evaluate_model_4quadrant",
    "load_deck_records",
    "pack_slmv_bytes",
    "paired_bootstrap_ci",
]
