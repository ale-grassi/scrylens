# ScryLens Unified Edge Gateway (`https://scrylens.agras.si`)

Serves the **ScryLens Rust/WASM Web UI** (`/`), stateless **Streamable HTTP MCP (`2025-03-26`)** (`/mcp`), and **zero-auth public HTTP REST API** (`/llms.txt`, `/openapi.json`, `/api/*`) on a single clean domain powered by the compiled `scrylens_wasm.wasm` Rust engine.

- **Measured WASM linear memory:** **30.75 MiB** constant across every endpoint (`card`, `search`, `similar`, `gaps`, `combos`, `discover`, `deck`, and all 8 MCP tools) — uses a zero-build Pack-direct lexical + hierarchical Tag-IDF + `Synergy-192 v3` (`B2_attn4`) fast path plus edge `caches.default` caching for `GET /api/*`. Note: cold loads and uncached text search exceed Cloudflare Workers Free's documented 10 ms CPU ceiling (tolerated in light bursts today, so **Workers Paid $5/mo** is recommended for heavy traffic).
- **Daily fresh data:** Edge-caches the daily static Web UI & packs (`manifest.json`, `pack-*.bin.gz`, `synergy-*.bin.gz`, `combos-*.bin.gz`) directly from GitHub Pages with automatic stale fallback and per-artifact retry.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | ScryLens interactive Web UI (or JSON discovery doc when `Accept: application/json`) |
| `POST /mcp` | Streamable HTTP MCP (`2025-03-26`) for Antigravity (AGY), Claude, ChatGPT, Cursor |
| `GET /llms.txt` | Plain-text agent guide so any web-capable AI chat can query ScryLens with one link |
| `GET /openapi.json` | OpenAPI 3.1 schema (with full `requestBody` schemas) for ChatGPT Custom GPT Actions |
| `GET /api/card?name=...` | Exact Scryfall oracle text, mana cost, CI, EDHREC rank, Game Changer, functional tags |
| `GET /api/search?q=...&tags=...&ci=...` | Multi-channel RRF card search (strictly enforces `tags`/`ci`/`mv_max` by default) |
| `GET /api/similar?cards=A;B` | Mechanical & tag cousins (semicolon-separated or repeated `?cards=` so commas in names work!) |
| `GET /api/deck?d=<#deck fragment>` | Decode & audit any ScryLens share link (`Cache-Control: private, no-store`) |
| `POST /api/gaps` / `/api/combos` / `/api/discover` | Full deck audit (December 2026 Brackets), Spellbook combos, and Synergy whole-deck discovery |
| `GET /health` (`?warm=1`) | Isolate health, loaded model dim/version, and measured WASM memory |
| `GET /gateway` | Compact HTML/JSON AI gateway setup card |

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
