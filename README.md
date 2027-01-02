# scrylens

**Multi-view Magic: The Gathering Commander card search, discovery, deck gap analysis, and combo screening.**

**[Try the live zero-install Web UI & AI MCP Gateway at `https://scrylens.agras.si/`](https://scrylens.agras.si/)** — searches all ~32,650 Commander-legal cards locally in your browser with Scryfall card art, MDFC flipping, color-identity pips, Deck Gaps analysis, local triage, and live Streamable HTTP MCP (`https://scrylens.agras.si/mcp`).

`scrylens` fuses exact Scryfall Oracle Tags, MTG-aware BM25, Word 1–3 n-gram TF-IDF, Functional Oracle-Tag IDF, TruncatedSVD LSA, our custom **ScryLens v4** whole-deck Set Transformer model (192d collaborative embeddings + 2-layer Set Transformer with Partner/Background attention, Commander-CFG Match Focus steering, amortized Leave-One-Out cut auditing, and a 2-family cold-start Transformer ensemble), optional neural embeddings (`Potion-32M` and `BAAI/bge-small-en-v1.5`), cached EDHREC synergy pages, and Commander Spellbook combo checks across five interfaces:

- **Static Browser Web UI (`https://scrylens.agras.si/`):** Offline-capable PWA running 100% client-side in Rust WebAssembly (~3 MB gzipped binary card pack cached in your browser, refreshed daily via GitHub Actions) with built-in **ScryLens v4** whole-deck upgrades, **Leave-One-Out Cut Candidates & Self-Nonbo Audit**, side-by-side **Swap Workbench**, **"Why ScryLens v4 picked this"** deckmate attribution, **Build Around a Commander** 100-card starter generator, **Explore Cards** standalone search, **Mana Base & Hypergeometric Odds** diagnostics, interactive **Goldfish Playtest Table**, **3×3 Printable Proxy PDF Sheets**, direct URL imports (Archidekt, Scryfall Decks, MTGGoldfish, Deckstats, TappedOut, ScryLens `#deck=`), lazy-loaded local **Commander Spellbook** combos (~650 KB gz for ~130k variants), and 1-click **Ask AI** launcher. Launch any CLI/URL deck straight into the browser with `scrylens open <deck-or-url>`.
- **Zero-Install Remote MCP, MCP Apps & HTTP API (`https://scrylens.agras.si/mcp`, `/llms.txt`, `/openapi.json`, `/gateway`):** Runs the compiled Rust WASM engine directly on Cloudflare Workers (`32.63 MiB` constant memory) as a Streamable HTTP MCP (`2026-01-26` / `2025-03-26`) endpoint with **11 MCP tools**, **5 guided prompts**, **4 interactive MCP Apps visual card widgets** (`ui://scrylens/*`), a packaged **Antigravity Plugin** (`plugin/scrylens/`), and public REST API so Antigravity (`agy`), Claude, ChatGPT, Cursor, and VS Code connect with a single URL and zero `pip install`. See [worker/README.md](worker/README.md).
- **Ergonomic CLI (`scrylens`):** Quick shortcuts (`ask`, `check`, `upgrade`, `cuts`, `open`), power-user discovery (`discover --tactical-steer`, `find`, `similar`, `gaps`, `screen`, `tags`, `triage`), rich colored terminal output (auto-bypassed for pipes, `--json`, `--plain`, and `NO_COLOR`), MTG color names (`--ci esper`, `sultai`, `five-color`, `colorless`), and direct Archidekt/Moxfield URL or `-` stdin decklists.
- **Typed Python SDK (`Scrylens`):** Single warm-index client (`client.ask()`, `client.check()`, `client.upgrade()`, `client.cuts()`, `client.card_detail()`, `client.discover()`, `client.find()`, `client.similar()`, `client.gaps()`, `client.combos()`, `client.screen()`, `client.triage()`) returning dict-compatible `Record` models (`res.top is res["top"]`).
- **Local MCP Stdio Server (`scrylens mcp`):** Warm-index Model Context Protocol stdio server (`scrylens[mcp]`) with full tool parity (`scrylens_discover`, `scrylens_find`, `scrylens_similar`, `scrylens_gaps`, `scrylens_combos`, `scrylens_cuts`, `scrylens_upgrade`, `scrylens_card_detail`, `scrylens_show_swaps`, `scrylens_screen`, `scrylens_tags`, `scrylens_status`) for Claude Desktop, Claude Code, Cursor, and other local MCP clients.

---

## Installation

```bash
pip install scrylens
```

Optional extras:

```bash
pip install "scrylens[mcp]"     # Official MCP stdio server (`scrylens mcp`)
pip install "scrylens[dense]"   # Adds minishlab/potion-retrieval-32M (~32M params, CPU)
pip install "scrylens[cold]"    # Adds local ONNX INT8 cold encoder (~362 MB download on `--with-synergy`) for newly spoiled cards
pip install "scrylens[bge]"     # Adds Stage-2 BAAI/bge-small-en-v1.5 reranking via fastembed
pip install "scrylens[all]"     # MCP + all optional neural & cold-start ONNX backends
```

Requires Python 3.11+.

---

## Quickstart

1. **Download Scryfall Oracle Cards, Oracle Tags, live Game Changers, and build local indices** (stored in `~/.cache/scrylens`, override with `SCRYLENS_CACHE_DIR` or `--cache-dir`):

```bash
scrylens refresh
```

2. **Ask in plain English** (accepts MTG guild/shard/wedge names like `esper`, `sultai`, `dimir`, `colorless`):

```bash
scrylens ask "whenever you draw your second card each turn each opponent loses life" --ci esper --no-gc
```

3. **Check legality, CR 702.124 pairing, Game Changers, and optional combos** (from a file, Archidekt/Moxfield URL, or `-` stdin):

```bash
scrylens check my_deck.txt --combos
scrylens check https://archidekt.com/decks/123456/my-commander-deck
pbpaste | scrylens check -
```

4. **One-command deck upgrade report** (gap fixes + whole-deck synergy + sleepers + recent releases):

```bash
scrylens upgrade my_deck.txt --per-gap 5 --top 10
```

5. **Open any local file or Archidekt/Moxfield deck visually in the static WASM Web UI:**

```bash
scrylens open my_deck.txt
```

---

## CLI Reference

| Command | Purpose |
|---|---|
| `scrylens ask "<concept>"` | Quick natural-language concept search (shortcut for `discover --concept`). |
| `scrylens check <deck\|url\|->` | Deck legality, CR 702.124 commander pairing, Game Changers, optional `--local-combos` (instant offline `SLCB`), and live `--combos` Spellbook check (exits `1` on legality issues). |
| `scrylens upgrade <deck\|url\|->` | End-to-end gap analysis + targeted gap fixes + whole-deck ScryLens v4 synergy, sleeper, and new-release picks. |
| `scrylens cuts <deck\|url\|->` | ScryLens v4 Leave-One-Out typicality & incumbent guardrail self-nonbo audit to identify flex cuts. |
| `scrylens open <deck\|url\|->` | Compress any deck into `#deck=...` and open it in the live ScryLens WASM Web UI (`--no-browser` prints the URL). |
| `scrylens mcp` | Run the warm-index Model Context Protocol (MCP) stdio server (requires `scrylens[mcp]`). |
| `scrylens status` | Check cache freshness, card/tag counts, built indices, and installed optional extras. |
| `scrylens refresh` | Atomically download Scryfall `oracle_cards`, `oracle_tags`, live `is:gamechanger`, optional `--with-synergy` (ScryLens v4), `--with-combos` (Commander Spellbook bulk) & `--with-chronology` (true first printings), and build local SVD + sparse indices. |
| `scrylens tags <query>` | Search Scryfall Oracle Tags (`--expand` inspects ancestors & child tags for an exact slug). |
| `scrylens discover` | Multi-channel Reciprocal Rank Fusion over structured tags/regexes, concepts, seed cards (`--like`), whole decks (`--for-deck`), `--no-two-card-combos`, and EDHREC pages. |
| `scrylens find` | Deterministic structured search over tags (with child expansion), oracle regexes, trigger subject (`you`/`opponent`/`any`), stats (`--mv-max`, `--power-min`), and optional BM25/TF-IDF `--concept` sorting. |
| `scrylens similar <card...>` | Multi-view similarity search (`TF-IDF + Functional Tag-IDF + SVD-192 + optional Potion/BGE`) for one or more seed cards. |
| `scrylens gaps <deck\|url\|->` | Commander legality & CR 702.124 pairing checks, curve + effective sorcery-speed 4-drops, role coverage, top functional tags, and actionable `scrylens` queries. |
| `scrylens screen` | Screen explicit cards, piped `--from-query-json`, or EDHREC pages against Scryfall Oracle and paginated live Commander Spellbook combo/bracket checks. |
| `scrylens triage` | Versioned candidate triage ledger (`ingest`, `decide`, `pending`, `audit --strict`, `acknowledge-pool`, `render`). |

All query and analysis commands support `--json` for scripting and `--cache-dir <path>` (or `SCRYLENS_CACHE_DIR`) to target custom cache directories; rich TTY formatting (`ask`, `discover`, `find`, `similar`, `gaps`, `check`, `upgrade`, `screen`) can be disabled with `--plain` or `NO_COLOR=1` (`scrylens mcp` speaks JSON-RPC over stdio).

### Power-User Examples

```bash
# Multi-channel discovery combining tags + concept + whole-deck synergy + Spellbook check
scrylens discover \
  --tag draw-matters --any-tag opponent-loses-life repeatable-creature-tokens \
  --concept "whenever you draw your second card each turn each opponent loses life or create creature token" \
  --for-deck my_deck.txt --type permanent --mv-max 4 --no-gc --spellbook my_deck.txt --top 20

# Surface low-popularity sleepers vs newly released non-reprints
scrylens discover --for-deck my_deck.txt --no-gc --sort sleeper --top 25
scrylens discover --for-deck my_deck.txt --released-after 2025-01-01 --new-only --sort newest --top 25

# Deterministic structured search with trigger-subject disambiguation
scrylens find --tag draw-matters --trigger-subject opponent --ci esper --mv-max 4 --no-gc

# Pipe discovery directly into a triage ledger and audit strictly
scrylens discover --tag sweeper --ci esper --mv-max 5 --no-gc --triage triage.json --gap board_wipes
scrylens triage pending triage.json
scrylens triage decide triage.json "Toxic Deluge" keep --reason "3-MV -X/-X wipe bypasses indestructible"
scrylens triage audit triage.json --strict
```

---

## Python SDK

```python
from scrylens import Scrylens

# Warm local runtime (~2s initial load, <50ms subsequent queries across ~32,650 cards)
lens = Scrylens().warm()

# Natural-language discovery with attribute + dict access (`hits.top is hits["top"]`)
hits = lens.ask("whenever you draw your second card each turn each opponent loses life", ci="esper", no_gc=True)
for card in hits.top[:5]:
    print(f"{card.name} ({card.mana_cost}) — RRF {card.rrf_score:.4f} · {card.scryfall_url}")

# Deck legality, gaps, and upgrade suggestions (accepts file path, Archidekt/Moxfield URL, or raw text)
check = lens.check("my_deck.txt", combos=False)
upgrades = lens.upgrade("my_deck.txt", per_gap=5, top_synergy=10)
print("Legality OK:", check.ok, "| Synergy #1:", upgrades.synergy_picks[0].name)

# Card-to-card similarity & versioned triage ledger
sim = lens.similar(["Smuggler's Share", "Trouble in Pairs"], ci="esper", top=10)
ledger = lens.triage("triage.json")
ledger.ingest(hits, gap="draw_payoff", source="ask:second_draw")
```

The lower-level functional API (`CardSearchIndex`, `discover`, `find_similar_cards`, `query_cards`, `analyze_deck_gaps`, `screen_candidates`) remains 100% supported and backward compatible.

---

## MCP Server (Claude Desktop, Claude Code, Cursor)

Install with the `mcp` extra and make sure you have run `scrylens refresh` once:

```bash
pip install "scrylens[mcp]"
scrylens refresh
```

Add `scrylens` to your MCP client configuration (e.g. `claude_desktop_config.json`, `.mcp.json`, or Cursor MCP settings):

```json
{
  "mcpServers": {
    "scrylens": {
      "command": "scrylens",
      "args": ["mcp"]
    }
  }
}
```

Pass `"args": ["mcp", "--ledger", "/path/to/triage.json"]` to also expose `scrylens_triage_read` and `scrylens_triage_decide` bound to a specific triage file. Available tools: `scrylens_status`, `scrylens_tags`, `scrylens_discover`, `scrylens_find`, `scrylens_similar`, `scrylens_gaps`, `scrylens_combos`, `scrylens_cuts`, `scrylens_upgrade`, `scrylens_card_detail`, `scrylens_show_swaps`, `scrylens_screen` (+ optional triage tools).

For zero-install remote MCP + interactive MCP Apps widgets, install the packaged Antigravity plugin (`plugin/scrylens/`) or point any Streamable HTTP MCP client directly to `https://scrylens.agras.si/mcp`.

---

## Static Web UI & Local WASM Build

The static web UI in `web/` (React + TypeScript + Tailwind CSS v4 + [shadcn/ui](https://ui.shadcn.com/)) + `wasm/` (Rust -> WebAssembly) deploys automatically to GitHub Pages via `.github/workflows/pages.yml` (refreshed daily with fresh Scryfall Oracle Cards, Oracle Tags, and Game Changers). To build locally:

```bash
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown --manifest-path wasm/Cargo.toml
(cd web && npm ci && npm run build)
python web/pack_builder.py --out web/dist
python -m http.server 4312 --bind 127.0.0.1 --directory web/dist
```

> **Note:** Running `npm run dev` in `web/` serves only the React UI — for live Vite HMR against local data, run `python web/pack_builder.py --out web/public` once so `manifest.json`, `pack-*.bin.gz`, and `scrylens-*.wasm` are available in `web/public/`.

---

## How Retrieval Works

`scrylens` combines five complementary signals so exact templating, community taxonomy, and rules paraphrases reinforce each other:

1. **MTG-Aware Okapi BM25:** Preserves mana symbols (`{2}{B}`), P/T modifiers (`+1/+1`), exact verb/number inflection (`draws` vs `draw`), word bigrams, and functional tag phrases.
2. **Word 1–3 n-gram TF-IDF:** Captures multi-word rules clauses with unified self-name normalization (`CARDNAME`) across all faces.
3. **Functional Scryfall Oracle-Tag IDF + Tag-Phrase Expansion:** Weights direct functional tags (`1.0`) and ancestor tags (`0.5`) while stripping non-gameplay trivia/cycle/errata subtrees (`cycle-*`, `card-names`, `un-design`, etc.), bridges everyday player phrasings to core functional tags via a curated Tag-Phrase Expansion Pack, and adds automatic Tag Pseudo-Relevance Feedback (Tag-PRF) for free-text queries.
4. **TruncatedSVD-192 LSA (+ `ScryLens v4`, `Potion-32M` & Stage-2 `BGE-small-en-v1.5`):** Captures dense semantic similarity across rules paraphrases (`SVD-192`/`Potion-32M`) and real Commander deck co-occurrence synergy (**ScryLens v4**: 192d Set Transformer with Partner/Background attention, Commander-CFG Match Focus steering, amortized LOO cut auditing, and 2-family cold-start Transformer ensemble for brand-new Scryfall releases, used exclusively for deck recommendations and upgrade reranking — never altering `similar`). Degrades cleanly when optional models aren't installed.
5. **Same-Ability Fit & Protected Tiebreaking:** Uses CR 603.1 comma-bounded trigger matching (`Whenever <trigger>, <effect>`) to boost cards where trigger and payoff occur in the same ability paragraph, plus a relevance-gated playability tiebreaker with smooth protection for newly released non-reprints.

---

## Data Attribution & Fan Content Policy

- Card metadata, oracle text, card images, and oracle tags are sourced from **[Scryfall](https://scryfall.com/)** (`oracle_cards`, `oracle_tags`, `cards.scryfall.io`). Please respect Scryfall's bulk-data guidelines and refresh at most daily/weekly rather than polling on every query.
- Optional synergy pulls use **[EDHREC](https://edhrec.com/)** JSON pages (cached locally for 24 hours by default; pass `--no-cache` to disable disk caching).
- Local and live combo checks use **[Commander Spellbook](https://commanderspellbook.com/)**; the static web app distributes a compact derived variant index (`SLCB` v1, linking directly to Commander Spellbook for full combo steps and prerequisites).
- `scrylens` is unofficial Fan Content permitted under the Wizards of the Coast Fan Content Policy. Not approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.

---

## License

MIT — see [LICENSE](LICENSE).
