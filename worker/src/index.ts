/**
 * Cloudflare Worker entrypoint for ScryLens (unified Web UI + Streamable HTTP MCP + REST API).
 *
 * Routes:
 *   GET  / (+ static assets) — Edge-cached ScryLens Rust/WASM Web UI (JSON gateway info if Accept: application/json)
 *   POST /mcp                — Streamable HTTP MCP (2025-03-26) endpoint for AGY, Claude, ChatGPT, Cursor
 *   GET  /llms.txt           — Concise agent guide for any web-capable AI chat (zero MCP setup needed!)
 *   GET  /openapi.json       — OpenAPI 3.1 schema for ChatGPT Custom GPT Actions
 *   GET  /api/*              — Direct zero-auth JSON endpoints (/api/card, /api/search, /api/similar, /api/tags, /api/deck?d=...)
 *   POST /api/*              — Full deck audit & Synergy discovery (/api/gaps, /api/combos, /api/discover)
 *   GET  /health             — Health / warm status JSON (returns 503 if warm fails)
 *   GET  /gateway            — Clean 1-click copy gateway setup card (HTML or JSON)
 */

import wasmModule from "./scrylens_wasm.wasm";
import { createHttpFetcher, EngineError, ScrylensWasmEngine } from "./engine.ts";
import { handleHttpApiRequest, renderLandingHtml } from "./httpApi.ts";
import { handleMcpRequest, MCP_TOOLS, PUBLIC_CORS_HEADERS } from "./mcp.ts";

export interface Env {
  PAGES_BASE_URL?: string;
  CACHE_TTL_SECONDS?: string;
  ALLOWED_ORIGINS?: string;
}

const DEFAULT_PAGES_BASE_URL = "https://ale-grassi.github.io/scrylens";

// Strict allowlist of static Web UI + pack paths proxied from GitHub Pages (blocks path traversal / open proxy)
const STATIC_WEB_PATH_RE =
  /^\/(?:$|(?:index\.html|manifest\.json|worker\.js|favicon\.[a-z0-9]+|(?:pack|synergy|combos|svd|potion)-[a-f0-9]+\.bin\.gz|scrylens-[a-f0-9]+\.wasm|assets\/[A-Za-z0-9._-]+))$/;
const IMMUTABLE_ASSET_RE =
  /^\/(?:assets\/|(?:pack|synergy|combos|svd|potion)-[a-f0-9]+\.bin\.gz$|scrylens-[a-f0-9]+\.wasm$)/;

let cachedEngine: ScrylensWasmEngine | null = null;
let cachedKey = "";

function getEngine(env: Env): ScrylensWasmEngine {
  const baseUrl = (env.PAGES_BASE_URL || DEFAULT_PAGES_BASE_URL).trim();
  const ttlSec = Math.max(60, Number.parseInt(env.CACHE_TTL_SECONDS || "21600", 10) || 21600);
  const key = `${baseUrl}|${ttlSec}`;
  if (!cachedEngine || cachedKey !== key) {
    cachedEngine = new ScrylensWasmEngine(wasmModule, createHttpFetcher(baseUrl), ttlSec * 1000);
    cachedKey = key;
  }
  return cachedEngine;
}

async function proxyStaticWebAsset(request: Request, pathname: string, pagesBase: string): Promise<Response> {
  const cleanBase = pagesBase.replace(/\/+$/, "");
  const upstreamUrl = `${cleanBase}${pathname}`;
  const isImmutable = IMMUTABLE_ASSET_RE.test(pathname);
  const edgeTtl = isImmutable ? 86400 * 30 : 300;
  const upstream = await fetch(upstreamUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: { "User-Agent": "scrylens-worker/0.3 (+https://scrylens.agras.si)" },
    cf: {
      cacheEverything: true,
      cacheTtlByStatus: { "200-299": edgeTtl, "404": 60 },
    },
  } as RequestInit);

  const headers = new Headers();
  for (const h of ["content-type", "etag", "last-modified", "content-length", "content-encoding"]) {
    const val = upstream.headers.get(h);
    if (val) headers.set(h, val);
  }
  headers.set(
    "Cache-Control",
    isImmutable ? "public, max-age=31536000, immutable" : "public, max-age=300"
  );
  if (pathname === "/" || pathname === "/index.html") {
    headers.set("Vary", "Accept");
  }
  return new Response(request.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

function gatewayInfoJson(origin: string, pagesSource: string, engine: ScrylensWasmEngine): Response {
  const mcpUrl = `${origin}/mcp`;
  const payload = {
    name: "ScryLens AI Gateway",
    transport: "Streamable HTTP MCP (2025-03-26) + Public HTTP REST",
    web_ui: `${origin}/`,
    mcp_endpoint: mcpUrl,
    llms_txt: `${origin}/llms.txt`,
    openapi: `${origin}/openapi.json`,
    tools: MCP_TOOLS.map((t) => t.name),
    connect: {
      mcpServers: {
        scrylens: { url: mcpUrl },
      },
    },
    pages_source: pagesSource,
    status: engine.getStatus(),
  };
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...PUBLIC_CORS_HEADERS,
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=300",
      Vary: "Accept",
    },
  });
}

export default {
  async fetch(request: Request, env: Env, ctx?: { waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> {
    const url = new URL(request.url);
    const pagesBase = (env.PAGES_BASE_URL || DEFAULT_PAGES_BASE_URL).trim();
    const engine = getEngine(env);
    const waitUntil = ctx?.waitUntil ? ctx.waitUntil.bind(ctx) : undefined;

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      return handleMcpRequest(request, engine, { allowedOrigins: env.ALLOWED_ORIGINS, waitUntil });
    }

    const apiResp = await handleHttpApiRequest(request, url, engine, waitUntil);
    if (apiResp !== null) {
      return apiResp;
    }

    if (url.pathname === "/health") {
      if (url.searchParams.get("warm") === "1") {
        try {
          await engine.ensureReady(waitUntil);
        } catch (err) {
          const status = err instanceof EngineError ? err.status : 503;
          return new Response(
            JSON.stringify({ ok: false, error: String((err as Error)?.message || err), ...engine.getStatus() }),
            {
              status,
              headers: { ...PUBLIC_CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
            }
          );
        }
      }
      return new Response(JSON.stringify({ ok: true, ...engine.getStatus() }), {
        status: 200,
        headers: { ...PUBLIC_CORS_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    if (url.pathname === "/gateway" && request.method === "GET") {
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("text/html")) {
        return new Response(renderLandingHtml(url.origin), {
          status: 200,
          headers: {
            ...PUBLIC_CORS_HEADERS,
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "public, max-age=300",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
            Vary: "Accept",
          },
        });
      }
      return gatewayInfoJson(url.origin, pagesBase, engine);
    }

    if (url.pathname === "/" && request.method === "GET") {
      const accept = request.headers.get("Accept") || "";
      if (accept.includes("application/json") && !accept.includes("text/html")) {
        return gatewayInfoJson(url.origin, pagesBase, engine);
      }
    }

    if ((request.method === "GET" || request.method === "HEAD") && STATIC_WEB_PATH_RE.test(url.pathname)) {
      return proxyStaticWebAsset(request, url.pathname, pagesBase);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: PUBLIC_CORS_HEADERS });
    }

    return new Response(JSON.stringify({ error: "Not Found — use /, POST /mcp, or read GET /llms.txt" }), {
      status: 404,
      headers: { ...PUBLIC_CORS_HEADERS, "Content-Type": "application/json" },
    });
  },
};
