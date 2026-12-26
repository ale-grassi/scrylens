# Changelog

All notable changes to `scrylens` will be documented in this file.

## [0.1.0] - 2026-12-26

### Added
- Multi-view MTG Commander card retrieval index (`CardSearchIndex`) fusing MTG-aware Okapi BM25, Word 1–3 n-gram TF-IDF, Functional Scryfall Oracle-Tag IDF + Tag-PRF, TruncatedSVD-192 LSA, and optional neural views (`Potion-32M` via `scrylens[dense]`, Stage-2 `BGE-small-en-v1.5` via `scrylens[bge]`).
- Unified CLI (`scrylens`): `status`, `refresh`, `tags`, `discover`, `find`, `similar`, `gaps`, `screen`, and `triage` (`ingest`, `decide`, `pending`, `audit`, `acknowledge-pool`, `render`), with `--json` support across all commands.
- Universal Commander decklist parser supporting Archidekt, Moxfield, MTGO, MTGA, and Forge `.dck` formats, plus CR 702.124 commander pairing validation (Partner, Partner—X variants, Partner With, Friends Forever, Backgrounds, Doctor's Companion, and Grist-style off-battlefield creatures).
- Orthogonal `--sort sleeper` (low-rank / unranked gems) vs `--sort newest` (recent non-reprints), inline P/T/loyalty/defense and layout annotations, and CR 603.1 comma-bounded same-ability trigger/payoff scoring.
- Paginated live Commander Spellbook combo/bracket screening with automatic MDFC/DFC full-name canonicalization, plus 24-hour cached EDHREC synergy pages (`--no-cache` to bypass).
- Versioned triage ledgers with append-only ingest runs, run-scoped large-pool acknowledgements, failed-source tracking, and strict anti-drop auditing.
- Strict zero-pickle `.npz` / `.npy` caching, atomic symlink-preserving writes, and XDG cache directory resolution (`SCRYLENS_CACHE_DIR` / `~/.cache/scrylens`).
