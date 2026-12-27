# Changelog

All notable changes to `scrylens` will be documented in this file.

## [Unreleased]

### Added
- **Commander Synergy-128 v2 Transformer Cold-Start Projector (`synergy-v2` release):** Replaces the bag-of-words cold-start MLP with a 3-seed fine-tuned `BAAI/bge-large-en-v1.5` hybrid multimodal encoder (name-free MTG rules + auto-injected mechanic reminder glossary + 48-dim exact structured stats + gated oracle-tag residual + epistemic confidence gain calibration), keeping the warm collaborative matrix untouched and adding **0 extra bytes** to the 3.0 MB browser WASM `SLMV` pack. Ships via a compact **~527 KB** precomputed sidecar (`cold-synergy-v2.npz`, downloaded automatically by `scrylens refresh --with-synergy`, zero ML runtime dependencies) plus an optional per-channel INT8 ONNX encoder (`scrylens[cold]`, with a 2-layer persistent `h_text` cache used by daily GitHub Pages builds for newly spoiled sets) and automatic pure-NumPy ResMLP fallback.
- **Commander Synergy-128 Deck Recommendation Model (`SLMV` v1 `±31`, ~3.0 MB gz):** Single-matrix 128-dim debiased masked-deck InfoNCE model trained on public Commander decklists (`synergy-v1` release asset, `allow_pickle=False`, SHA-256 verified). Integrated across CLI (`scrylens refresh --with-synergy`, `scrylens discover --for-deck`, `scrylens upgrade` gap reranking), Python SDK, SIMD128 Rust WASM (`load_synergy_owned`), and opt-in browser Web UI (`Models` popover — 0 bytes on cold boot, 0 weight in `similar`).
- **Local Commander Spellbook Combo Engine (`SLCB` v1):** Compiles all ~130,260 Commander-legal Commander Spellbook variants into a ~650 KB gzipped binary index (~5 ms full-database scan in Rust WASM, 100% URL reconstruction). Integrated into CLI (`scrylens refresh --with-combos`, `scrylens check --local-combos`, `scrylens discover --no-two-card-combos`), Python SDK (`client.combos()`), and the static Web UI (lazy-loaded **Commander Spellbook Combos (Local)** panel in Deck Gaps, **"Hide known 2-card combo completions"** filter, and 2-card combo partner badges — 0 bytes downloaded on cold load).
- **Tag-Phrase Expansion Pack (`tag_phrases.json`):** Curated everyday player phrasing -> core Scryfall functional tag expansion shared identically between Python and Rust WASM (`+24%` Recall@20 on natural-language paraphrases with zero polarity regression).
- **Source-Agnostic Synergy Lab (`scrylens.synergy_lab`):** Leak-free evaluation and modeling framework with MinHash/Jaccard clone-family deduplication, author-grouped splits, true first-printing chronology builder (`scrylens refresh --with-chronology`), 4-quadrant full-catalog ranking benchmarks, `ConditionalPopularityModel`, clean zero-deck `MechanicalSynergyV0`, `CorrectedPPMISVD`, RAM-safe `SparseEASE`, `ELSA`, and centered damped-norm `ColdStartProjector` (with-tags & no-tags ablations).
- **Opt-In Browser Dense Models (`SLMV` v1 / `SLPT` v1):** On-demand async Web Worker loader for quantized `SVD-192` and `Potion-32M` (with pure-JS WordPiece tokenizer, SHA-256 verification, separate Cache API storage, and header `Models` popover).

### Fixed
- **Deck Color-Identity Intersection:** Passing an explicit `--ci` / `ci` wider than a deck's commander color identity (e.g. `ci=WUBRG` with an Esper commander) now intersects cleanly with the deck's commander CI in both Python and Rust WASM instead of leaking illegal off-color cards.

## [0.2.0] - 2026-12-27

### Added
- **Static Browser Web UI (Rust -> WebAssembly on GitHub Pages):** Zero-backend card explorer at `https://ale-grassi.github.io/scrylens/` powered by a compact `SLPK` v1 binary pack (~3 MB gzipped for all ~32,650 Commander-legal cards) + ~214 KB gzipped Rust WASM engine running in a Web Worker (`BM25 + TF-IDF + Functional Tag-IDF + Tag-PRF + JS RegExp`), complete with live Scryfall card images, MDFC/transform face flipping, interactive color-identity pips, visual Deck Gaps & curve analyzer, `#deck=` URL import, and `localStorage` triage drawer with JSON/Markdown export.
- **Official MCP Stdio Server (`scrylens mcp`, via `scrylens[mcp]`):** Warm-index Model Context Protocol server built on the official `mcp` SDK (`ToolAnnotations`, background index warmup, strict stdout JSON-RPC purity, 200-char regex guard, launch-bound `--ledger`).
- **Typed Python SDK (`Scrylens` facade + `Record(dict)` models):** One-object warm client (`client.ask()`, `client.find()`, `client.discover()`, `client.similar()`, `client.gaps()`, `client.check()`, `client.upgrade()`, `client.screen()`, `client.triage()`) returning dict-compatible `Record` models (`res.top is res["top"]`, native `json.dumps` & `deepcopy`).
- **Ergonomic CLI Shortcuts & Rich Terminal Formatting:** Added `scrylens ask`, `scrylens check`, `scrylens upgrade`, and `scrylens open` (compresses any file/URL/stdin deck into `#deck=` for the static web UI), lazy `rich` tables/mana coloring/OSC-8 Scryfall links (strictly bypassed on `--json`, pipes, `--plain`, or `NO_COLOR`), and MTG color-identity aliases (`esper`, `dimir`, `sultai`, `five-color`, `colorless`, etc.).
- **Universal Deck Sources (`deck_sources.py`):** Accepts local files, `-` (stdin), pasted multi-line text, and SSRF-hardened Archidekt/Moxfield HTTPS URLs with 10-minute caching (`--refresh-deck`).
- **Warm Engine & Performance Upgrades (`engine.py`, `index.py`):** Shared `ScrylensEngine` with manifest auto-reload and cached non-legal card lookup (~2.4k banned/non-legal cards), cached `X_bm25_csc` matrix, vectorized mask construction, deterministic tie-breaking in `top_indices`, and Scryfall `id` / `image_url` / `back_image_url` / `scryfall_url` on card hits (`SLIM_SCHEMA_VERSION = 4`).
- **Automated Daily GitHub Pages Deployment (`.github/workflows/pages.yml`):** Refreshes Scryfall Oracle Cards, Tags, and live Game Changers daily, compiles the Rust WASM binary, builds the content-addressed `SLPK` pack, and deploys to GitHub Pages.

## [0.1.0] - 2026-12-26

### Added
- Multi-view MTG Commander card retrieval index (`CardSearchIndex`) fusing MTG-aware Okapi BM25, Word 1–3 n-gram TF-IDF, Functional Scryfall Oracle-Tag IDF + Tag-PRF, TruncatedSVD-192 LSA, and optional neural views (`Potion-32M` via `scrylens[dense]`, Stage-2 `BGE-small-en-v1.5` via `scrylens[bge]`).
- Unified CLI (`scrylens`): `status`, `refresh`, `tags`, `discover`, `find`, `similar`, `gaps`, `screen`, and `triage` (`ingest`, `decide`, `pending`, `audit`, `acknowledge-pool`, `render`), with `--json` support across all commands.
- Universal Commander decklist parser supporting Archidekt, Moxfield, MTGO, MTGA, and Forge `.dck` formats, plus CR 702.124 commander pairing validation (Partner, Partner—X variants, Partner With, Friends Forever, Backgrounds, Doctor's Companion, and Grist-style off-battlefield creatures).
- Orthogonal `--sort sleeper` (low-rank / unranked gems) vs `--sort newest` (recent non-reprints), inline P/T/loyalty/defense and layout annotations, and CR 603.1 comma-bounded same-ability trigger/payoff scoring.
- Paginated live Commander Spellbook combo/bracket screening with automatic MDFC/DFC full-name canonicalization, plus 24-hour cached EDHREC synergy pages (`--no-cache` to bypass).
- Versioned triage ledgers with append-only ingest runs, run-scoped large-pool acknowledgements, failed-source tracking, and strict anti-drop auditing.
- Strict zero-pickle `.npz` / `.npy` caching, atomic symlink-preserving writes, and XDG cache directory resolution (`SCRYLENS_CACHE_DIR` / `~/.cache/scrylens`).
