/**
 * Zero-auth public HTTP REST API, `/llms.txt`, `/openapi.json`, and CSP-safe HTML landing page
 * so ANY AI chat, web-fetching agent, or Custom GPT can connect and interrogate ScryLens
 * with a single link and zero MCP configuration!
 */

import { DeckInputError, fetchDeckFromUrl, MAX_DECK_TEXT_BYTES, resolveDeckInput } from "./deckUrl.ts";
import { EngineError, type ScrylensWasmEngine } from "./engine.ts";
import {
  asStringArray,
  clampInt,
  DEFAULT_TOP,
  MAX_CONCEPT_CHARS,
  MAX_JSON_BODY_BYTES,
  MAX_SIMILAR_SEEDS,
  MAX_TOP,
  MCP_TOOLS,
  normalizeAnyTags,
  normalizeConcept,
  PUBLIC_CORS_HEADERS,
  readBoundedJsonBody,
  slimHit,
} from "./mcp.ts";

function jsonResp(data: unknown, status = 200, cacheControl = "no-store"): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...PUBLIC_CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseBool(v: string | null): boolean {
  if (!v) return false;
  const s = v.trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes";
}

function parseOptNum(v: string | null): number | undefined {
  if (!v || !v.trim()) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function parseCsv(v: string | null): string[] | undefined {
  if (!v) return undefined;
  const arr = v.split(",").map((s) => s.trim()).filter(Boolean);
  return arr.length > 0 ? arr : undefined;
}

async function decodeDeckFragment(b64url: string): Promise<string> {
  const clean = b64url.trim().replace(/^#?deck=/i, "");
  if (!clean) throw new EngineError("Missing `d` deck fragment parameter.", 400);
  if (clean.length > 48 * 1024) {
    throw new EngineError("Encoded deck fragment exceeds safety limit.", 413);
  }
  const pad = "=".repeat((4 - (clean.length % 4)) % 4);
  let binStr: string;
  try {
    binStr = atob(clean.replace(/-/g, "+").replace(/_/g, "/") + pad);
  } catch {
    throw new EngineError("Invalid base64url deck fragment.", 400);
  }
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  const ds = new DecompressionStream("deflate");
  const stream = new Response(bytes as unknown as BodyInit).body;
  if (!stream) throw new EngineError("Invalid compressed deck fragment.", 400);
  const reader = stream.pipeThrough(ds).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DECK_TEXT_BYTES) {
        await reader.cancel();
        throw new EngineError("Deck fragment exceeds 32 KiB safety limit.", 413);
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof EngineError) throw err;
    throw new EngineError("Failed to decompress deck fragment.", 400);
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export function renderLlmsTxt(origin: string): string {
  return `# ScryLens v4 — MTG Commander Search, Set Transformer AI & Spellbook Combos API

Interrogate ~32,650 Commander-legal Magic: The Gathering cards, 2,700+ Scryfall functional tags,
ScryLens v4 whole-deck Set Transformer AI upgrades & cut audits, December 2026 Commander Bracket estimates,
and 130,000+ Commander Spellbook combos directly from this server with ZERO authentication or installation.

## Option A: Native MCP + MCP Apps (Recommended for Antigravity / Claude / ChatGPT / Cursor / VS Code)
- Streamable HTTP MCP (2026-01-26 / 2025-03-26) endpoint: ${origin}/mcp
- Interactive MCP Apps widgets: ui://scrylens/cards.html, ui://scrylens/swaps.html, ui://scrylens/card.html, ui://scrylens/deck-audit.html
- Tools (${MCP_TOOLS.length}): ${MCP_TOOLS.map((t) => t.name).join(", ")}
- Guided Prompts (5): upgrade-deck, find-cuts, bracket-audit, combo-check, budget-swaps

## Option B: Direct HTTP REST Endpoints (Works from ANY chat or agent with web fetch)
- OpenAPI 3.1 schema: ${origin}/openapi.json
- Health & dataset counts: GET ${origin}/api/status
- Batch card lookup (RECOMMENDED — up to 40 cards in ONE call, semicolon-separated, avoids web-fetch rate limits!):
    GET ${origin}/api/cards?names=Orcish+Bowmasters;Archivist+of+Oghma;Mangara,+the+Diplomat
- Single card lookup (full oracle text, mana cost, CI, EDHREC rank, Game Changer, tags):
    GET ${origin}/api/card?name=Kaalia+of+the+Vast
- Multi-channel card discovery (concept + Scryfall tags + strict filters by default):
    GET ${origin}/api/search?q=whenever+you+draw+your+second+card+each+turn&ci=esper&mv_max=4&no_gc=true&top=15
    Params: q, tags (comma-sep), any_tags (comma-sep), not_tags (comma-sep), like (semicolon-sep),
            ci (e.g. WBR/mardu/esper/colorless), mv_min, mv_max, types (comma-sep), not_types,
            no_gc, exclude_lands, new_only, strict_structured (default true),
            sort (rrf|sleeper|newest|mv|agreement), top (1..50)
- Mechanically similar cards (semicolon-separated OR repeated ?cards=... params so commas in names like "Avacyn, Angel of Hope" stay intact!):
    GET ${origin}/api/similar?cards=Avacyn,+Angel+of+Hope;Gisela,+Blade+of+Goldnight&ci=mardu&top=15
- Search Scryfall functional Oracle Tags:
    GET ${origin}/api/tags?q=draw&limit=25
- Decode & audit ANY ScryLens share link (#deck=...) in ONE GET call (returns decklist + bracket + gaps + combos):
    GET ${origin}/api/deck?d=<base64url-fragment-from-#deck=...>
- Full deck analysis (POST JSON {"deck": "<decklist or Archidekt/Scryfall/MTGGoldfish/Deckstats/TappedOut/ScryLens URL>"}):
    POST ${origin}/api/gaps      (legality, Bracket, mana base & pips, roles, detected gaps)
    POST ${origin}/api/combos    (130k+ Commander Spellbook in-deck, conditional & 1-card-away combos)
    POST ${origin}/api/cuts      (ScryLens v4 LOO cut candidates + incumbent guardrail self-nonbo audit)
    POST ${origin}/api/upgrade   (1-shot bundle: gaps + fixes + cuts + top ScryLens v4 synergy/sleepers/newest)
    POST ${origin}/api/discover  (JSON body accepts deck/for_deck, concept, tags, any_tags, not_tags, like, ci, mv_min, mv_max, card_types, not_types, no_gc, max_gc, exclude_lands, exclude_two_card_combos, exclude_all_combos, previously_cut, tactical_steer, new_only, strict_structured, sort, top)
    POST ${origin}/api/skeleton  (Generate a 100-card Commander starter skeleton from 1–2 commanders)
`;
}

export function buildOpenApiSchema(origin: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "ScryLens v4 Commander Search & Deck Analysis API",
      version: "0.4.0",
      description:
        "Zero-auth MTG Commander search, ScryLens v4 whole-deck Set Transformer AI upgrades & cut audits, December 2026 Commander Bracket estimation, and Commander Spellbook combo scanning.",
    },
    servers: [{ url: origin }],
    paths: {
      "/api/status": {
        get: { operationId: "scrylensStatus", summary: "Dataset freshness, card/tag/combo counts, and Synergy model status", responses: { "200": { description: "OK" } } },
      },
      "/api/card": {
        get: {
          operationId: "scrylensCardDetail",
          summary: "Look up full oracle text, mana cost, color identity, EDHREC rank, and tags for a Commander card",
          parameters: [{ name: "name", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Card details" }, "404": { description: "Card not found" } },
        },
      },
      "/api/cards": {
        get: {
          operationId: "scrylensBatchCards",
          summary: "Batch lookup up to 40 Commander cards in ONE GET request (semicolon-separated or repeated ?names= params)",
          parameters: [
            {
              name: "names",
              in: "query",
              required: true,
              schema: { type: "string" },
              description: "Semicolon-separated card names (or repeat ?names= param; commas inside card names are preserved)",
            },
          ],
          responses: { "200": { description: "Batch card details" } },
        },
      },
      "/api/search": {
        get: {
          operationId: "scrylensSearch",
          summary: "Multi-channel RRF Commander card discovery (concept, Scryfall tags, seed cards, strict filters)",
          parameters: [
            { name: "q", in: "query", schema: { type: "string", maxLength: MAX_CONCEPT_CHARS }, description: "Natural-language mechanics concept" },
            { name: "tags", in: "query", schema: { type: "string" }, description: "Comma-separated required Scryfall tags (AND)" },
            { name: "any_tags", in: "query", schema: { type: "string" }, description: "Comma-separated optional Scryfall tags (OR)" },
            { name: "not_tags", in: "query", schema: { type: "string" }, description: "Comma-separated excluded Scryfall tags" },
            { name: "like", in: "query", schema: { type: "string" }, description: "Semicolon-separated seed card names" },
            { name: "name", in: "query", schema: { type: "string" }, description: "Case-insensitive card name substring" },
            { name: "ci", in: "query", schema: { type: "string" }, description: "Color identity (e.g. esper, mardu, WUB, colorless)" },
            { name: "mv_min", in: "query", schema: { type: "number" } },
            { name: "mv_max", in: "query", schema: { type: "number" } },
            { name: "types", in: "query", schema: { type: "string" }, description: "Comma-separated included card types" },
            { name: "not_types", in: "query", schema: { type: "string" }, description: "Comma-separated excluded card types" },
            { name: "no_gc", in: "query", schema: { type: "boolean" } },
            { name: "exclude_lands", in: "query", schema: { type: "boolean" } },
            { name: "new_only", in: "query", schema: { type: "boolean" } },
            { name: "strict_structured", in: "query", schema: { type: "boolean", default: true } },
            { name: "sort", in: "query", schema: { type: "string", enum: ["rrf", "sleeper", "newest", "mv", "agreement"] } },
            { name: "top", in: "query", schema: { type: "integer", default: DEFAULT_TOP, maximum: MAX_TOP } },
          ],
          responses: { "200": { description: "Search results" } },
        },
      },
      "/api/similar": {
        get: {
          operationId: "scrylensSimilar",
          summary: "Find mechanical & functional-tag cousins of seed cards",
          parameters: [
            { name: "cards", in: "query", required: true, schema: { type: "string" }, description: "Semicolon-separated seed card names (or repeat ?cards= param; commas inside card names are preserved)" },
            { name: "ci", in: "query", schema: { type: "string" } },
            { name: "mv_max", in: "query", schema: { type: "number" } },
            { name: "types", in: "query", schema: { type: "string" } },
            { name: "no_gc", in: "query", schema: { type: "boolean" } },
            { name: "top", in: "query", schema: { type: "integer", default: DEFAULT_TOP, maximum: MAX_TOP } },
          ],
          responses: { "200": { description: "Similar cards" } },
        },
      },
      "/api/tags": {
        get: {
          operationId: "scrylensTags",
          summary: "Search Scryfall functional Oracle Tag slugs",
          parameters: [
            { name: "q", in: "query", schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer", default: 25, maximum: 50 } },
          ],
          responses: { "200": { description: "Matching tags" } },
        },
      },
      "/api/deck": {
        get: {
          operationId: "scrylensInspectSharedDeck",
          summary: "Decode a ScryLens #deck= share fragment and return decklist, Commander Bracket estimate, gaps, and combos",
          parameters: [{ name: "d", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Decoded deck audit + combos" } },
        },
      },
      "/api/gaps": {
        post: {
          operationId: "scrylensGaps",
          summary: "Analyze a Commander decklist for legality, December 2026 Bracket estimate, curve, roles, and gaps",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["deck"],
                  properties: {
                    deck: { type: "string", description: "Multi-line Commander decklist or public Archidekt URL" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Gap report" } },
        },
      },
      "/api/combos": {
        post: {
          operationId: "scrylensCombos",
          summary: "Scan a Commander decklist against 130,000+ Commander Spellbook combos",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["deck"],
                  properties: {
                    deck: { type: "string", description: "Multi-line Commander decklist or public Archidekt URL" },
                    limit: { type: "integer", minimum: 1, maximum: 60, default: 25 },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Combo report" } },
        },
      },
      "/api/discover": {
        post: {
          operationId: "scrylensDiscoverPost",
          summary: "Full deck-aware Synergy card discovery via JSON body",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    deck: { type: "string", description: "Alias for for_deck (multi-line decklist or Archidekt URL)" },
                    for_deck: { type: "string", description: "Multi-line Commander decklist or Archidekt URL" },
                    concept: { type: "string", maxLength: MAX_CONCEPT_CHARS },
                    tags: { type: "array", items: { type: "string" } },
                    any_tags: { type: "array", items: { type: "string" } },
                    not_tags: { type: "array", items: { type: "string" } },
                    like: { type: "array", items: { type: "string" }, maxItems: MAX_SIMILAR_SEEDS },
                    ci: { type: "string" },
                    mv_min: { type: "number" },
                    mv_max: { type: "number" },
                    card_types: { type: "array", items: { type: "string" } },
                    not_types: { type: "array", items: { type: "string" } },
                    no_gc: { type: "boolean" },
                    exclude_lands: { type: "boolean" },
                    exclude_two_card_combos: { type: "boolean" },
                    new_only: { type: "boolean" },
                    tactical_steer: { type: "number", minimum: -0.35, maximum: 0.75, default: 0, description: "Commander-CFG tactical steering (-0.20 commander staples, 0 balanced, +0.25 your 99 first, +0.50 deep 99 tactical)" },
                    strict_structured: { type: "boolean", default: true },
                    sort: { type: "string", enum: ["rrf", "agreement", "sleeper", "newest", "mv"] },
                    top: { type: "integer", minimum: 1, maximum: MAX_TOP, default: DEFAULT_TOP },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Discovery results" } },
        },
      },
      "/api/cuts": {
        post: {
          operationId: "scrylensCuts",
          summary: "ScryLens v4 Leave-One-Out cut candidates and incumbent guardrail self-nonbo audit",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["deck"],
                  properties: {
                    deck: { type: "string", description: "Multi-line Commander decklist or supported public deck URL" },
                    limit: { type: "integer", minimum: 1, maximum: 40, default: 12 },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Cut audit report" } },
        },
      },
      "/api/upgrade": {
        post: {
          operationId: "scrylensUpgrade",
          summary: "One-shot Commander upgrade bundle: gaps, targeted gap fixes, cuts/self-nonbos, synergy, sleepers, and new releases",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["deck"],
                  properties: {
                    deck: { type: "string" },
                    per_gap: { type: "integer", minimum: 1, maximum: 10, default: 5 },
                    top: { type: "integer", minimum: 1, maximum: 25, default: 10 },
                    no_gc: { type: "boolean", default: false },
                    max_gc: { type: "integer", minimum: 0, maximum: 6 },
                    exclude_two_card_combos: { type: "boolean", default: false },
                    tactical_steer: { type: "number", minimum: -0.35, maximum: 0.75, default: 0 },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Upgrade report" } },
        },
      },
      "/api/skeleton": {
        post: {
          operationId: "scrylensSkeleton",
          summary: "Generate a 100-card Commander starter skeleton from 1-2 commanders using ScryLens v4",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["commanders"],
                  properties: {
                    commanders: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 2 },
                    theme: { type: "string" },
                    budget_eur: { type: "number" },
                    no_gc: { type: "boolean", default: true },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Generated 100-card decklist skeleton" } },
        },
      },
    },
  };
}

export function renderLandingHtml(origin: string): string {
  const safeOrigin = escapeHtml(origin);
  const mcpUrl = `${safeOrigin}/mcp`;
  const llmsUrl = `${safeOrigin}/llms.txt`;
  const oneLiner = `Connect to ScryLens (${mcpUrl} for MCP, or read ${llmsUrl} via HTTP) to search Commander cards, run ScryLens v4 deck upgrades & cut audits, estimate Commander Brackets, check Spellbook combos, and render visual Cut -> Add swap cards.`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>ScryLens v4 AI Gateway — MCP, MCP Apps &amp; HTTP API</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0b0d12; color: #e8ecf5; max-width: 820px; margin: 2.2rem auto; padding: 0 1.25rem 3rem; line-height: 1.55; }
  .top { display: flex; align-items: center; justify-content: space-between; gap: 1rem; flex-wrap: wrap; margin-bottom: .75rem; }
  h1 { margin: 0; font-size: 1.65rem; letter-spacing: -0.02em; }
  p.sub { color: #9aa4b8; margin-top: 0; }
  .pill { display: inline-flex; align-items: center; gap: .4rem; padding: .35rem .75rem; border-radius: 999px; background: rgba(52,211,153,0.12); border: 1px solid rgba(52,211,153,0.4); color: #34d399; font-size: .8rem; font-weight: 600; text-decoration: none; }
  .card { background: #141824; border: 1px solid #262e42; border-radius: 12px; padding: 1.1rem 1.25rem; margin: 1rem 0; }
  .card h2 { margin: 0 0 .5rem; font-size: 1rem; }
  code, pre { background: #0c0f17; border: 1px solid #232a3c; border-radius: 8px; font-family: ui-monospace, monospace; font-size: .83rem; }
  code { padding: .15rem .4rem; }
  pre { padding: .85rem; overflow-x: auto; white-space: pre-wrap; word-break: break-word; margin: .5rem 0 .75rem; }
  button { background: #4f7cff; color: #fff; border: 0; border-radius: 8px; padding: .45rem .85rem; font-weight: 600; cursor: pointer; font-size: .82rem; transition: background 120ms; }
  button:hover { background: #3f6bf0; }
  button.ok { background: #059669; }
  .row { display: flex; gap: .6rem; flex-wrap: wrap; align-items: center; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: .65rem; margin-top: .65rem; }
  .feat { background: #0e121b; border: 1px solid #232a3c; border-radius: 9px; padding: .7rem .85rem; font-size: .84rem; }
  .feat strong { display: block; margin-bottom: .2rem; color: #f3f6ff; }
  a { color: #7ea6ff; }
</style>
</head>
<body>
  <div class="top">
    <h1>ScryLens v4 Live AI Gateway</h1>
    <a class="pill" href="/">← Open ScryLens Deck Studio</a>
  </div>
  <p class="sub">Zero-install Rust/WASM gateway for 32,650+ Commander cards, ScryLens v4 Set Transformer AI upgrades &amp; LOO cut audits, December 2026 Bracket analysis, 130k+ Commander Spellbook combos, and interactive MCP Apps card widgets.</p>

  <div class="card">
    <h2>1. Paste this 1-line prompt into ANY AI chat or agent</h2>
    <pre id="oneliner">${oneLiner}</pre>
    <div class="row">
      <button type="button" data-copy-el="oneliner">Copy 1-Line Prompt</button>
      <button type="button" data-copy-val="${mcpUrl}">Copy MCP URL</button>
      <a href="/llms.txt">View /llms.txt</a>
      <a href="/openapi.json">OpenAPI 3.1 JSON</a>
      <a href="/health">Health</a>
    </div>
  </div>

  <div class="card">
    <h2>2. Native MCP &amp; MCP Apps Setup (Antigravity, Claude, ChatGPT, Cursor, VS Code)</h2>
    <p style="margin:.2rem 0 .4rem;color:#9aa4b8;font-size:.88rem;">Streamable HTTP MCP endpoint: <code>${mcpUrl}</code> · Supports <strong>${MCP_TOOLS.length} tools</strong>, <strong>5 guided prompts</strong>, and <strong>4 interactive MCP Apps card widgets</strong>.</p>
    <strong style="font-size:.84rem;">Antigravity / Cursor / Claude Desktop (<code>mcp_config.json</code>)</strong>
    <pre id="mcp-json">{
  "mcpServers": {
    "scrylens": { "serverUrl": "${mcpUrl}" }
  }
}</pre>
    <div class="row" style="margin-bottom:.75rem;">
      <button type="button" data-copy-el="mcp-json">Copy Antigravity JSON</button>
      <button type="button" data-copy-val='{"mcpServers":{"scrylens":{"url":"${mcpUrl}"}}}'>Copy Standard MCP JSON</button>
      <button type="button" data-copy-val="claude mcp add --transport http scrylens ${mcpUrl}">Copy Claude Code CLI</button>
    </div>
    <p style="margin:0;font-size:.84rem;color:#9aa4b8;">Claude Code 1-liner: <code>claude mcp add --transport http scrylens ${mcpUrl}</code></p>
  </div>

  <div class="card">
    <h2>3. Interactive MCP Apps Visual Widgets</h2>
    <div class="grid">
      <div class="feat"><strong>Cut → Add Swap Cards</strong>Side-by-side Scryfall art, MV/price deltas, oracle expand, Accept / Skip / Find Alternative actions.</div>
      <div class="feat"><strong>ScryLens v4 Card Grid</strong>Live Match Focus steering, Why ScryLens picked this deckmates, DFC flip &amp; Similar lookup.</div>
      <div class="feat"><strong>Deck Audit &amp; Cut Workbench</strong>Commander art, Bracket breakdown, mana curve, Self-Nonbos, LOO flex cuts &amp; Spellbook combos.</div>
    </div>
  </div>

  <script>
    function flash(btn) {
      const orig = btn.textContent;
      btn.classList.add("ok");
      btn.textContent = "Copied ✓";
      setTimeout(() => { btn.classList.remove("ok"); btn.textContent = orig; }, 1600);
    }
    document.querySelectorAll("[data-copy-el]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const txt = document.getElementById(btn.getAttribute("data-copy-el"))?.textContent || "";
        navigator.clipboard?.writeText(txt).then(() => flash(btn));
      });
    });
    document.querySelectorAll("[data-copy-val]").forEach((btn) => {
      btn.addEventListener("click", () => {
        navigator.clipboard?.writeText(btn.getAttribute("data-copy-val") || "").then(() => flash(btn));
      });
    });
  </script>
</body>
</html>`;
}

export async function handleHttpApiRequest(
  request: Request,
  url: URL,
  engine: ScrylensWasmEngine,
  waitUntil?: (p: Promise<unknown>) => void,
  opts: { moxfieldUserAgent?: string } = {}
): Promise<Response | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (path === "/llms.txt" && request.method === "GET") {
    return new Response(renderLlmsTxt(url.origin), {
      status: 200,
      headers: {
        ...PUBLIC_CORS_HEADERS,
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  if (path === "/openapi.json" && request.method === "GET") {
    return jsonResp(buildOpenApiSchema(url.origin), 200, "public, max-age=300");
  }

  if (!path.startsWith("/api/")) {
    return null;
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
  }

  try {
    if (path === "/api/status" && request.method === "GET") {
      await engine.ensureReady(waitUntil);
      return jsonResp(engine.getStatus(), 200, "public, max-age=60");
    }

    if (path === "/api/cards" && request.method === "GET") {
      const rawParams = [
        ...url.searchParams.getAll("names"),
        ...url.searchParams.getAll("name"),
        ...url.searchParams.getAll("cards"),
      ];
      const uniqueNames: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawParams) {
        for (const piece of raw.split(/[;|]/)) {
          const clean = piece.trim().slice(0, 140);
          if (!clean) continue;
          const k = clean.toLowerCase();
          if (!seen.has(k)) {
            seen.add(k);
            uniqueNames.push(clean);
            if (uniqueNames.length >= 40) break;
          }
        }
        if (uniqueNames.length >= 40) break;
      }
      if (uniqueNames.length === 0) {
        return jsonResp({ error: "Provide ?names=Card+A;Card+B;Card+C (up to 40 semicolon-separated card names)" }, 400);
      }
      await engine.ensureReady(waitUntil);
      const cards: Record<string, unknown>[] = [];
      const missing: string[] = [];
      for (const nm of uniqueNames) {
        try {
          const raw = await engine.cardDetail(nm, waitUntil);
          cards.push(slimHit(raw, true));
        } catch {
          missing.push(nm);
        }
      }
      return jsonResp(
        { requested: uniqueNames.length, found: cards.length, missing, cards },
        200,
        "public, max-age=300"
      );
    }

    if (path === "/api/card" && request.method === "GET") {
      const rawName = (url.searchParams.get("name") || url.searchParams.get("card") || "").trim();
      if (!rawName) return jsonResp({ error: "Provide ?name=<card name>" }, 400);
      // Gracefully support semicolon-separated multi-card lookups on /api/card too
      if (rawName.includes(";") || rawName.includes("|")) {
        const names = rawName
          .split(/[;|]/)
          .map((s) => s.trim().slice(0, 140))
          .filter(Boolean)
          .slice(0, 40);
        await engine.ensureReady(waitUntil);
        const cards: Record<string, unknown>[] = [];
        const missing: string[] = [];
        for (const nm of names) {
          try {
            cards.push(slimHit(await engine.cardDetail(nm, waitUntil), true));
          } catch {
            missing.push(nm);
          }
        }
        return jsonResp(
          { requested: names.length, found: cards.length, missing, cards },
          200,
          "public, max-age=300"
        );
      }
      const name = rawName.slice(0, 140);
      const raw = await engine.cardDetail(name, waitUntil);
      return jsonResp(slimHit(raw, true), 200, "public, max-age=300");
    }

    if (path === "/api/tags" && request.method === "GET") {
      const q = (url.searchParams.get("q") || url.searchParams.get("query") || "").slice(0, 100);
      const limit = clampInt(Number(url.searchParams.get("limit") || 25), 25, 1, 50);
      const tags = await engine.tags(q, limit, waitUntil);
      return jsonResp({ query: q, tags }, 200, "public, max-age=300");
    }

    if (path === "/api/similar" && request.method === "GET") {
      // Support repeated ?cards=A&cards=B AND semicolon-separated ?cards=A;B (NEVER split on commas! 1.6/M6)
      const allCardParams = [...url.searchParams.getAll("cards"), ...url.searchParams.getAll("like")];
      const cards = allCardParams
        .flatMap((v) => v.split(";"))
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, MAX_SIMILAR_SEEDS);
      if (cards.length === 0) {
        return jsonResp({ error: "Provide ?cards=Card+A;Card+B (semicolon-separated or repeated params)" }, 400);
      }
      const top = clampInt(Number(url.searchParams.get("top") || DEFAULT_TOP), DEFAULT_TOP, 1, MAX_TOP);
      const res = await engine.similar(
        {
          like: cards,
          ci: url.searchParams.get("ci") || undefined,
          mv_max: parseOptNum(url.searchParams.get("mv_max")),
          card_types: parseCsv(url.searchParams.get("types")),
          no_gc: parseBool(url.searchParams.get("no_gc")),
          top,
        },
        waitUntil
      );
      const topArr = Array.isArray(res.top) ? (res.top as Record<string, unknown>[]) : [];
      return jsonResp(
        { seeds: cards, shown: topArr.length, top: topArr.map((h) => slimHit(h, false)) },
        200,
        "public, max-age=300"
      );
    }

    if (path === "/api/search" && request.method === "GET") {
      const qRaw = (url.searchParams.get("q") || url.searchParams.get("concept") || "").trim();
      const q = normalizeConcept(qRaw);
      const tags = parseCsv(url.searchParams.get("tags"));
      const anyTags = parseCsv(url.searchParams.get("any_tags"));
      const notTags = parseCsv(url.searchParams.get("not_tags"));
      const likeRaw = url.searchParams.get("like") || "";
      const like = likeRaw
        .split(";")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, MAX_SIMILAR_SEEDS);
      const top = clampInt(Number(url.searchParams.get("top") || DEFAULT_TOP), DEFAULT_TOP, 1, MAX_TOP);
      const strictStructured = url.searchParams.has("strict_structured")
        ? parseBool(url.searchParams.get("strict_structured"))
        : true;
      const hasRank = Boolean(q || like.length > 0);
      const payload = {
        concept: q,
        tags,
        any_tags: anyTags ? [anyTags] : undefined,
        not_tags: notTags,
        like: like.length > 0 ? like : undefined,
        name_contains: (url.searchParams.get("name") || "").slice(0, 100) || undefined,
        ci: url.searchParams.get("ci") || undefined,
        mv_min: parseOptNum(url.searchParams.get("mv_min")),
        mv_max: parseOptNum(url.searchParams.get("mv_max")),
        card_types: parseCsv(url.searchParams.get("types")),
        not_types: parseCsv(url.searchParams.get("not_types")),
        no_gc: parseBool(url.searchParams.get("no_gc")),
        exclude_lands: url.searchParams.has("exclude_lands") ? parseBool(url.searchParams.get("exclude_lands")) : undefined,
        new_only: parseBool(url.searchParams.get("new_only")),
        strict_structured: strictStructured,
        sort: url.searchParams.get("sort") || (hasRank ? "rrf" : "edhrec"),
        top,
      };
      const res = hasRank ? await engine.discover(payload, waitUntil) : await engine.find(payload, waitUntil);
      const topArr = Array.isArray(res.top) ? (res.top as Record<string, unknown>[]) : [];
      return jsonResp(
        {
          total_matches: res.total_matches,
          shown: topArr.length,
          channel_groups: res.channel_groups,
          inferred_tags: res.inferred_tags,
          active_models: res.active_models,
          top: topArr.map((h) => slimHit(h, false)),
        },
        200,
        "public, max-age=300"
      );
    }

    if (path === "/api/combo-detail" && request.method === "GET") {
      const id = (url.searchParams.get("id") || "").trim();
      if (!/^[0-9]+(?:--?[0-9]+)*$/.test(id) || id.length > 64) {
        return jsonResp({ error: "Provide a valid Commander Spellbook variant ?id=<digits-with-dashes>" }, 400);
      }
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 10_000);
      try {
        const up = await fetch(`https://backend.commanderspellbook.com/variants/${encodeURIComponent(id)}/`, {
          headers: { Accept: "application/json", "User-Agent": "scrylens-worker/0.4 (+https://scrylens.agras.si)" },
          signal: ctrl.signal,
        });
        if (!up.ok) {
          if (up.status === 404) {
            return jsonResp({ error: "Commander Spellbook variant not found" }, 404, "public, max-age=3600");
          }
          return jsonResp({ error: `Commander Spellbook returned HTTP ${up.status}` }, 502);
        }
        const raw = (await up.json()) as Record<string, unknown>;
        const splitLines = (v: unknown): string[] =>
          typeof v === "string"
            ? v
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        const steps = splitLines(raw.description);
        const prerequisites = [
          ...splitLines(raw.notablePrerequisites),
          ...splitLines(raw.easyPrerequisites),
          ...splitLines(raw.otherPrerequisites),
        ];
        const produces = Array.isArray(raw.produces)
          ? raw.produces
              .map((p) => {
                const feat = (p as Record<string, unknown>)?.feature as Record<string, unknown> | undefined;
                return feat && typeof feat.name === "string" ? feat.name : "";
              })
              .filter(Boolean)
          : [];
        return jsonResp(
          {
            id,
            steps,
            prerequisites,
            mana_needed: typeof raw.manaNeeded === "string" ? raw.manaNeeded.trim() : "",
            produces,
          },
          200,
          "public, max-age=86400"
        );
      } catch (err) {
        const isTimeout = err instanceof Error && err.name === "AbortError";
        return jsonResp(
          { error: isTimeout ? "Commander Spellbook variant lookup timed out" : "Commander Spellbook upstream request failed" },
          isTimeout ? 504 : 502
        );
      } finally {
        clearTimeout(timer);
      }
    }

    if (path === "/api/import-deck" && request.method === "GET") {
      const targetUrl = url.searchParams.get("url") || "";
      const imported = await fetchDeckFromUrl(targetUrl, { moxfieldUserAgent: opts.moxfieldUserAgent });
      return jsonResp(imported, 200, "private, no-store");
    }

    if (path === "/api/deck" && request.method === "GET") {
      const frag = url.searchParams.get("d") || url.searchParams.get("deck") || "";
      const deckText = await decodeDeckFragment(frag);
      const [gaps, combos] = await Promise.all([
        engine.gaps(deckText, waitUntil),
        engine.checkCombos(deckText, 25, waitUntil).catch(() => null),
      ]);
      // Deck contents are user-private -> never cache at CDN or shared proxy (M7)
      return jsonResp({ decklist: deckText, gaps, combos }, 200, "private, no-store");
    }

    const deckOpts = opts.moxfieldUserAgent ? { moxfieldUserAgent: opts.moxfieldUserAgent } : undefined;

    if (path === "/api/gaps" && request.method === "POST") {
      const raw = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const deckText = await resolveDeckInput(String(body.deck || ""), "deck", deckOpts);
      return jsonResp(await engine.gaps(deckText, waitUntil), 200, "private, no-store");
    }

    if (path === "/api/combos" && request.method === "POST") {
      const raw = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const deckText = await resolveDeckInput(String(body.deck || ""), "deck", deckOpts);
      const limit = clampInt(Number(body.limit || 25), 25, 1, 60);
      return jsonResp(await engine.checkCombos(deckText, limit, waitUntil), 200, "private, no-store");
    }

    if (path === "/api/cuts" && request.method === "POST") {
      const raw = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const deckText = await resolveDeckInput(String(body.deck || ""), "deck", deckOpts);
      const limit = clampInt(Number(body.limit || 12), 12, 1, 40);
      return jsonResp(await engine.deckCuts(deckText, limit, waitUntil), 200, "private, no-store");
    }

    if (path === "/api/skeleton" && request.method === "POST") {
      const raw = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const commanders = asStringArray(body.commanders, 2);
      if (!commanders || commanders.length === 0) {
        return jsonResp({ error: "Provide `commanders`: array of 1-2 commander card names." }, 400);
      }
      const res = await engine.buildSkeleton(
        {
          commanders,
          theme: typeof body.theme === "string" ? body.theme.slice(0, 120) : undefined,
          budget_eur: typeof body.budget_eur === "number" && Number.isFinite(body.budget_eur) ? body.budget_eur : undefined,
          budget_usd: typeof body.budget_usd === "number" && Number.isFinite(body.budget_usd) ? body.budget_usd : undefined,
          no_gc: body.no_gc === undefined ? true : Boolean(body.no_gc),
        },
        waitUntil
      );
      return jsonResp(res, 200, "private, no-store");
    }

    if (path === "/api/upgrade" && request.method === "POST") {
      const raw = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const deckText = await resolveDeckInput(String(body.deck || ""), "deck", deckOpts);
      const perGap = clampInt(Number(body.per_gap || 5), 5, 1, 10);
      const topN = clampInt(Number(body.top || 10), 10, 1, 25);
      const noGc = Boolean(body.no_gc);
      const maxGc = typeof body.max_gc === "number" && Number.isFinite(body.max_gc) ? Math.max(0, Math.floor(body.max_gc)) : undefined;
      const exclTwoCard = Boolean(body.exclude_two_card_combos);
      const steerVal =
        typeof body.tactical_steer === "number" && Number.isFinite(body.tactical_steer)
          ? Math.max(-0.35, Math.min(0.75, body.tactical_steer))
          : 0;
      const [gapsRes, cutsRes, synRes, sleeperRes, newestRes] = await Promise.all([
        engine.gaps(deckText, waitUntil),
        engine.deckCuts(deckText, 10, waitUntil),
        engine.discover(
          {
            for_deck_text: deckText,
            no_gc: noGc,
            max_gc: maxGc,
            exclude_lands: true,
            exclude_two_card_combos: exclTwoCard,
            apply_deck_guardrails: true,
            synergy_cfg_gamma: steerVal,
            sort: "rrf",
            top: topN,
          },
          waitUntil
        ),
        engine.discover(
          {
            for_deck_text: deckText,
            no_gc: noGc,
            max_gc: maxGc,
            exclude_lands: true,
            exclude_two_card_combos: exclTwoCard,
            apply_deck_guardrails: true,
            synergy_cfg_gamma: steerVal,
            sort: "sleeper",
            top: Math.min(perGap, 6),
          },
          waitUntil
        ),
        engine.discover(
          {
            for_deck_text: deckText,
            no_gc: noGc,
            max_gc: maxGc,
            exclude_lands: true,
            exclude_two_card_combos: exclTwoCard,
            apply_deck_guardrails: true,
            synergy_cfg_gamma: steerVal,
            new_only: true,
            sort: "newest",
            top: Math.min(perGap, 6),
          },
          waitUntil
        ),
      ]);
      const rawGaps = Array.isArray(gapsRes.gaps) ? (gapsRes.gaps as Record<string, unknown>[]) : [];
      const gapUpgrades: Array<Record<string, unknown>> = [];
      for (const g of rawGaps.slice(0, 4)) {
        const q = g.query && typeof g.query === "object" ? (g.query as Record<string, unknown>) : null;
        if (!q) continue;
        try {
          const gRes = await engine.discover(
            {
              for_deck_text: deckText,
              tags: asStringArray(q.tags_all),
              any_tags: normalizeAnyTags(q.any_tag_groups),
              card_types: asStringArray(q.card_types),
              mv_max: typeof q.mv_max === "number" ? q.mv_max : undefined,
              no_gc: noGc,
              max_gc: maxGc,
              exclude_lands: Boolean(q.exclude_lands),
              exclude_two_card_combos: exclTwoCard,
              apply_deck_guardrails: true,
              strict_structured: true,
              synergy_cfg_gamma: steerVal,
              sort: "rrf",
              top: perGap,
            },
            waitUntil
          );
          const gTop = Array.isArray(gRes.top) ? (gRes.top as Record<string, unknown>[]) : [];
          gapUpgrades.push({
            id: g.id,
            severity: g.severity,
            summary: g.summary,
            candidates: gTop.map((h) => slimHit(h, false)),
          });
        } catch {
          // ignore
        }
      }
      const synTop = Array.isArray(synRes.top) ? (synRes.top as Record<string, unknown>[]) : [];
      const slTop = Array.isArray(sleeperRes.top) ? (sleeperRes.top as Record<string, unknown>[]) : [];
      const newTop = Array.isArray(newestRes.top) ? (newestRes.top as Record<string, unknown>[]) : [];
      return jsonResp(
        {
          commanders: gapsRes.commanders,
          color_identity: gapsRes.color_identity,
          bracket: gapsRes.bracket,
          legality_issues: gapsRes.legality_issues,
          composition: gapsRes.composition,
          self_nonbos: cutsRes.self_nonbos,
          top_cuts: cutsRes.top_cuts,
          gap_upgrades: gapUpgrades,
          synergy_picks: synTop.map((h) => slimHit(h, false)),
          sleeper_picks: slTop.map((h) => slimHit(h, false)),
          new_release_picks: newTop.map((h) => slimHit(h, false)),
        },
        200,
        "private, no-store"
      );
    }

    if (path === "/api/discover" && request.method === "POST") {
      const raw = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return jsonResp({ error: "POST /api/discover body must be a JSON object." }, 400);
      }
      const body = raw as Record<string, unknown>;
      // Explicit allowlisted fields (no raw ...body passthrough! H6/M6) + accept both `for_deck` and `deck`
      const forDeckRaw =
        typeof body.for_deck === "string"
          ? body.for_deck
          : typeof body.deck === "string"
            ? body.deck
            : undefined;
      const forDeckText = forDeckRaw ? await resolveDeckInput(forDeckRaw, "for_deck", deckOpts) : undefined;
      const top = clampInt(Number(body.top || DEFAULT_TOP), DEFAULT_TOP, 1, MAX_TOP);
      const res = await engine.discover(
        {
          concept: normalizeConcept(body.concept),
          tags: asStringArray(body.tags),
          any_tags: normalizeAnyTags(body.any_tags),
          not_tags: asStringArray(body.not_tags),
          like: asStringArray(body.like, MAX_SIMILAR_SEEDS),
          for_deck_text: forDeckText,
          oracle_regex: typeof body.oracle_regex === "string" ? body.oracle_regex : undefined,
          ci: typeof body.ci === "string" ? body.ci : undefined,
          mv_min: typeof body.mv_min === "number" && Number.isFinite(body.mv_min) ? body.mv_min : undefined,
          mv_max: typeof body.mv_max === "number" && Number.isFinite(body.mv_max) ? body.mv_max : undefined,
          card_types: asStringArray(body.card_types),
          not_types: asStringArray(body.not_types),
          type_terms: asStringArray(body.type_terms, 24),
          not_type_terms: asStringArray(body.not_type_terms, 24),
          any_type_terms: normalizeAnyTags(body.any_type_terms),
          any_oracle_contains: normalizeAnyTags(body.any_oracle_contains),
          not_oracle_contains: asStringArray(body.not_oracle_contains, 24),
          keywords: asStringArray(body.keywords, 16),
          not_keywords: asStringArray(body.not_keywords, 16),
          sets: asStringArray(body.sets, 24),
          not_sets: asStringArray(body.not_sets, 24),
          commander_only: body.commander_only === undefined ? undefined : Boolean(body.commander_only),
          is_commander: typeof body.is_commander === "boolean" ? body.is_commander : undefined,
          is_partner: typeof body.is_partner === "boolean" ? body.is_partner : undefined,
          is_mdfc: typeof body.is_mdfc === "boolean" ? body.is_mdfc : undefined,
          is_dfc: typeof body.is_dfc === "boolean" ? body.is_dfc : undefined,
          is_transform: typeof body.is_transform === "boolean" ? body.is_transform : undefined,
          is_reprint: typeof body.is_reprint === "boolean" ? body.is_reprint : undefined,
          no_gc: Boolean(body.no_gc),
          max_gc: typeof body.max_gc === "number" && Number.isFinite(body.max_gc) ? Math.max(0, Math.floor(body.max_gc)) : undefined,
          exclude_lands: body.exclude_lands === undefined ? undefined : Boolean(body.exclude_lands),
          exclude_two_card_combos: Boolean(body.exclude_two_card_combos),
          exclude_all_combos: Boolean(body.exclude_all_combos),
          previously_cut: asStringArray(body.previously_cut, 200),
          apply_deck_guardrails: body.apply_deck_guardrails === undefined ? true : Boolean(body.apply_deck_guardrails),
          synergy_cfg_gamma:
            typeof body.tactical_steer === "number" && Number.isFinite(body.tactical_steer)
              ? Math.max(-0.35, Math.min(0.75, body.tactical_steer))
              : typeof body.synergy_cfg_gamma === "number" && Number.isFinite(body.synergy_cfg_gamma)
                ? Math.max(-0.35, Math.min(0.75, body.synergy_cfg_gamma))
                : undefined,
          new_only: Boolean(body.new_only),
          sleeper_only: Boolean(body.sleeper_only),
          strict_structured: body.strict_structured === undefined ? true : Boolean(body.strict_structured),
          sort: typeof body.sort === "string" ? body.sort : "rrf",
          top,
        },
        waitUntil
      );
      const topArr = Array.isArray(res.top) ? (res.top as Record<string, unknown>[]) : [];
      return jsonResp(
        {
          total_matches: res.total_matches,
          shown: topArr.length,
          channel_groups: res.channel_groups,
          inferred_tags: res.inferred_tags,
          active_models: res.active_models,
          top: topArr.map((h) => slimHit(h, false)),
        },
        200,
        "private, no-store"
      );
    }

    return jsonResp({ error: `Not Found: ${request.method} ${path}. See ${url.origin}/llms.txt` }, 404);
  } catch (err) {
    if (err instanceof EngineError || err instanceof DeckInputError) {
      return jsonResp({ error: err.message }, err.status);
    }
    return jsonResp({ error: String((err as Error)?.message || err) }, 400);
  }
}
