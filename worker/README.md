# ScryLens v4 Unified Edge Gateway (`https://scrylens.agras.si`)

Serves the **ScryLens Rust/WASM Web UI** (`/`), stateless **Streamable HTTP MCP (`2026-01-26` / `2025-03-26`) + MCP Apps (`io.modelcontextprotocol/ui`)** (`/mcp`), and **zero-auth public HTTP REST API** (`/llms.txt`, `/openapi.json`, `/api/*`) on a single clean domain powered by the compiled `scrylens_wasm.wasm` Rust engine.

- **Measured WASM linear memory:** **32.63 MiB** constant across every endpoint (`card`, `search`, `similar`, `gaps`, `combos`, `cuts`, `upgrade`, `skeleton`, `discover`, `deck`, all **11 MCP tools**, **5 guided prompts**, and **4 interactive MCP Apps widgets**) — uses a zero-build Pack-direct lexical + hierarchical Tag-IDF + **ScryLens v4** Set Transformer fast path plus canonical edge `caches.default` caching for `GET /api/*`, `/llms.txt`, and `/openapi.json`.
- **Daily fresh data:** Edge-caches the daily static Web UI, PWA assets, and packs (`manifest.json`, `pack-*.bin.gz`, `synergy-*.bin.gz`, `combos-*.bin.gz`) directly from GitHub Pages with automatic stale fallback and per-artifact retry.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | ScryLens interactive PWA Web UI (or JSON discovery doc when `Accept: application/json`) |
| `POST /mcp` | Streamable HTTP MCP + MCP Apps (`ui://scrylens/*`) for Antigravity, Claude, ChatGPT, Cursor, VS Code |
| `GET /llms.txt` | Plain-text agent guide so any web-capable AI chat can query ScryLens with one link |
| `GET /openapi.json` | OpenAPI 3.1 schema (with full `requestBody` schemas) for ChatGPT Custom GPT Actions |
| `GET /api/card?name=...` / `/api/cards?names=A;B` | Exact Scryfall oracle text, mana cost, CI, EDHREC rank, Game Changer, functional tags |
| `GET /api/search?q=...&tags=...&ci=...` | Multi-channel RRF card search (strictly enforces `tags`/`ci`/`mv_max` by default) |
| `GET /api/similar?cards=A;B` | Mechanical & tag cousins (semicolon-separated or repeated `?cards=` so commas in names work!) |
| `GET /api/deck?d=<#deck fragment>` | Decode & audit any ScryLens share link (`Cache-Control: private, no-store`) |
| `GET /api/import-deck?url=...` | SSRF-hardened deck importer for Archidekt, Scryfall Decks, MTGGoldfish, Deckstats, TappedOut, and ScryLens `#deck=` |
| `POST /api/gaps` / `/api/combos` / `/api/cuts` / `/api/upgrade` / `/api/discover` / `/api/skeleton` | Full deck audit (December 2026 Brackets + Mana Base), Spellbook combos, ScryLens v4 LOO cut audit & self-nonbos, 1-shot upgrade bundle, whole-deck discovery, and 100-card starter skeleton |
| `GET /health` (`?warm=1`) | Isolate health, loaded model dim/version, and measured WASM memory |
| `GET /gateway` | Interactive HTML/JSON AI gateway setup card with 1-click copy snippets |

## Deploy

### Option 1: One-command local deploy
```bash
cargo build --locked --release --target wasm32-unknown-unknown --manifest-path wasm/Cargo.toml
cd worker
npm ci
npx wrangler login   # one-time auth
npm run deploy
```

### Option 2: Automatic GitHub Actions deploy
1. In GitHub repo **Settings → Secrets and variables → Actions**:
   - **Secrets:** `CLOUDFLARE_API_TOKEN` (Workers Scripts Edit permission) and `CLOUDFLARE_ACCOUNT_ID`.
   - **Variables:** `DEPLOY_WORKER` = `true`, and `SCRYLENS_MCP_URL` = `https://scrylens.agras.si`.
2. Every push to `worker/` or `wasm/` tests & deploys your Worker automatically, and GitHub Pages builds pre-wire your live Worker URL into the **Ask AI** modal out of the box!

## Local Integration & Memory Budget Test (No Cloudflare Account Needed)
```bash
cd worker
npm run typecheck
npm test
```
