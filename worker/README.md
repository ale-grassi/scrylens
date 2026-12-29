# ScryLens Remote AI Gateway (Cloudflare Worker)

Stateless **Streamable HTTP MCP (`2025-03-26`)** + **zero-auth public HTTP REST API** (`/llms.txt`, `/openapi.json`, `/api/*`) powered by the compiled `scrylens_wasm.wasm` Rust engine.

- **Measured WASM linear memory:** ~25.5 MiB for pack + 130k Spellbook combos (`card`, `gaps`, `combos`, `tags` run without building the search index), and ~70–76 MiB with the full lazy Apriori TF-IDF/BM25/Tag-IDF index + Synergy-192 v3 loaded — comfortably inside Cloudflare Workers' 128 MB isolate budget.
- **Plan note:** Cold initialization of the full ranked search index takes ~2–3s of CPU on the first search request in a fresh isolate, so **Cloudflare Workers Paid ($5/mo, up to 30s CPU)** is recommended for reliable ranked discovery (Workers Free has a 10 ms CPU cap).
- **Daily fresh data:** Fetches the daily static pack (`manifest.json`, `pack-*.bin.gz`, `synergy-*.bin.gz`, `combos-*.bin.gz`) directly from your GitHub Pages deployment with automatic stale fallback and per-artifact retry.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `POST /mcp` | Streamable HTTP MCP (`2025-03-26`) for Antigravity (AGY), Claude, ChatGPT, Cursor |
| `GET /llms.txt` | Plain-text agent guide so any web-capable AI chat can query ScryLens with one link |
| `GET /openapi.json` | OpenAPI 3.1 schema (with full `requestBody` schemas) for ChatGPT Custom GPT Actions |
| `GET /api/card?name=...` | Exact Scryfall oracle text, mana cost, CI, EDHREC rank, Game Changer, functional tags |
| `GET /api/search?q=...&tags=...&ci=...` | Multi-channel RRF card search (strictly enforces `tags`/`ci`/`mv_max` by default) |
| `GET /api/similar?cards=A;B` | Mechanical & tag cousins (semicolon-separated or repeated `?cards=` so commas in names work!) |
| `GET /api/deck?d=<#deck fragment>` | Decode & audit any ScryLens share link (`Cache-Control: private, no-store`) |
| `POST /api/gaps` / `/api/combos` / `/api/discover` | Full deck audit (December 2026 Brackets), Spellbook combos, and Synergy whole-deck discovery |
| `GET /health` (`?warm=1`) | Isolate health, loaded model dim/version, and measured WASM memory |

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
   - **Variables:** `DEPLOY_WORKER` = `true`, and `SCRYLENS_MCP_URL` = `https://scrylens-mcp.<your-subdomain>.workers.dev`.
2. Every push to `worker/` or `wasm/` tests & deploys your Worker automatically, and GitHub Pages builds pre-wire your live Worker URL into the **Ask AI** modal out of the box!

## Local Integration & Memory Budget Test (No Cloudflare Account Needed)
```bash
cd worker
npm run typecheck
npm test
```
