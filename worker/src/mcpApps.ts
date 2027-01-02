/**
 * Self-contained MCP Apps (`io.modelcontextprotocol/ui`, MIME `text/html;profile=mcp-app`)
 * interactive MTG card widgets served by the ScryLens Cloudflare Worker via `resources/read`.
 *
 * Widgets:
 *   1. `ui://scrylens/cards.html`      — Interactive MTG Card Grid (`scrylens_discover`, `scrylens_find`, `scrylens_similar`)
 *   2. `ui://scrylens/swaps.html`      — Side-by-side Cut -> Add Replacement Cards (`scrylens_show_swaps`)
 *   3. `ui://scrylens/card.html`       — Single Card Spotlight (`scrylens_card_detail`)
 *   4. `ui://scrylens/deck-audit.html` — Commander Bracket, Mana Curve, Gaps & Combos (`scrylens_gaps`, `scrylens_combos`)
 *
 * Design guarantees:
 *   - Zero external JS/CSS CDN dependencies (CSP allows ONLY `https://cards.scryfall.io` for card art).
 *   - Full `io.modelcontextprotocol/ui` JSON-RPC 2.0 `postMessage` bridge (`ui/initialize`,
 *     `ui/notifications/initialized`, `ui/notifications/tool-input`, `ui/notifications/tool-result`,
 *     `ui/notifications/host-context-changed`, `ui/notifications/size-changed`, `ui/message`,
 *     `ui/open-link`, `tools/call`).
 *   - Strict HTML escaping & URL allowlisting against untrusted deck/card input.
 *   - Automatic dark/light theme sync with host (`hostContext.theme` or `prefers-color-scheme`).
 */

export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const MCP_UI_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const ANTIGRAVITY_UI_EXTENSION_ID = "com.google.antigravity/ui";

export const UI_URI_CARDS = "ui://scrylens/cards.html";
export const UI_URI_SWAPS = "ui://scrylens/swaps.html";
export const UI_URI_CARD = "ui://scrylens/card.html";
export const UI_URI_DECK_AUDIT = "ui://scrylens/deck-audit.html";

export interface McpUiResourceSpec {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  _meta: {
    ui: {
      csp: {
        resourceDomains: string[];
      };
      prefersBorder: boolean;
    };
  };
}

const DEFAULT_UI_META = {
  ui: {
    csp: {
      resourceDomains: ["https://cards.scryfall.io"],
    },
    prefersBorder: true,
  },
};

export const MCP_UI_RESOURCES: readonly McpUiResourceSpec[] = [
  {
    uri: UI_URI_CARDS,
    name: "ScryLens Card Grid",
    description:
      "Interactive Magic: The Gathering card gallery with Scryfall artwork, double-faced card flip, badges, Match Focus steering, and Find Similar / Ask AI actions.",
    mimeType: MCP_APP_MIME,
    _meta: DEFAULT_UI_META,
  },
  {
    uri: UI_URI_SWAPS,
    name: "ScryLens Cut -> Add Swap Comparison",
    description:
      "Visual side-by-side MTG card replacement widget comparing Cut vs. Add cards with art, mana-cost/price deltas, tactical rationale, and Keep / Find Alternative actions.",
    mimeType: MCP_APP_MIME,
    _meta: DEFAULT_UI_META,
  },
  {
    uri: UI_URI_CARD,
    name: "ScryLens Card Spotlight",
    description:
      "High-resolution single MTG card inspector with 3D flip, formatted oracle text, price, EDHREC rank, clickable Scryfall functional tags, and Find Similar.",
    mimeType: MCP_APP_MIME,
    _meta: DEFAULT_UI_META,
  },
  {
    uri: UI_URI_DECK_AUDIT,
    name: "ScryLens Deck Audit & Combos",
    description:
      "Interactive Commander deck audit showing commander artwork, Bracket estimate, mana curve, role gaps, and Commander Spellbook combos.",
    mimeType: MCP_APP_MIME,
    _meta: DEFAULT_UI_META,
  },
] as const;

export function uiToolMeta(
  resourceUri: string,
  opts?: { auxPaneTitle?: string; tabKey?: "resourceUri" }
): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    ui: {
      resourceUri,
      visibility: ["model", "app"],
    },
    "ui/resourceUri": resourceUri,
  };
  if (opts?.auxPaneTitle) {
    meta[ANTIGRAVITY_UI_EXTENSION_ID] = {
      entrypoints: [
        {
          type: "aux_pane",
          title: opts.auxPaneTitle,
          ...(opts.tabKey ? { tabKey: opts.tabKey } : {}),
        },
      ],
    };
  }
  return meta;
}

// ---------------------------------------------------------------------------
// Shared theme CSS + MCP Apps JSON-RPC postMessage runtime (inlined per HTML)
// ---------------------------------------------------------------------------

const SHARED_CSS = `
:root {
  color-scheme: dark light;
  --bg: #0c0d10;
  --card: #14161b;
  --card-2: #1b1e25;
  --border: rgba(255,255,255,0.11);
  --border-strong: rgba(255,255,255,0.20);
  --fg: #f3f4f6;
  --muted: #9ca3af;
  --accent: #34d399;
  --accent-bg: rgba(16,185,129,0.14);
  --accent-border: rgba(52,211,153,0.45);
  --rose: #fb7185;
  --rose-bg: rgba(244,63,94,0.13);
  --rose-border: rgba(251,113,133,0.45);
  --sky: #38bdf8;
  --sky-bg: rgba(14,165,233,0.14);
  --sky-border: rgba(56,189,248,0.42);
  --amber: #fbbf24;
  --amber-bg: rgba(245,158,11,0.15);
  --amber-border: rgba(251,191,36,0.45);
  --violet: #c084fc;
  --violet-bg: rgba(168,85,247,0.15);
  --violet-border: rgba(192,132,252,0.45);
  --fuchsia: #e879f9;
  --fuchsia-bg: rgba(217,70,239,0.15);
  --fuchsia-border: rgba(232,121,249,0.42);
  --orange: #fb923c;
  --orange-bg: rgba(249,115,22,0.15);
  --orange-border: rgba(251,146,60,0.45);
  --shadow: 0 6px 20px rgba(0,0,0,0.35);
}
[data-theme="light"] {
  --bg: #f8f9fb;
  --card: #ffffff;
  --card-2: #f1f3f7;
  --border: rgba(15,23,42,0.11);
  --border-strong: rgba(15,23,42,0.22);
  --fg: #111827;
  --muted: #525866;
  --accent: #047857;
  --accent-bg: rgba(16,185,129,0.12);
  --accent-border: rgba(5,150,105,0.42);
  --rose: #be123c;
  --rose-bg: rgba(244,63,94,0.10);
  --rose-border: rgba(225,29,72,0.38);
  --sky: #0369a1;
  --sky-bg: rgba(14,165,233,0.10);
  --sky-border: rgba(2,132,199,0.36);
  --amber: #b45309;
  --amber-bg: rgba(245,158,11,0.12);
  --amber-border: rgba(217,119,6,0.40);
  --violet: #7e22ce;
  --violet-bg: rgba(168,85,247,0.10);
  --violet-border: rgba(147,51,234,0.36);
  --fuchsia: #a21caf;
  --fuchsia-bg: rgba(217,70,239,0.10);
  --fuchsia-border: rgba(192,38,211,0.36);
  --orange: #c2410c;
  --orange-bg: rgba(249,115,22,0.10);
  --orange-border: rgba(234,88,12,0.38);
  --shadow: 0 4px 14px rgba(15,23,42,0.08);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  font-size: 13px;
  line-height: 1.45;
  -webkit-font-smoothing: antialiased;
}
.shell { padding: 14px; display: flex; flex-direction: column; gap: 12px; }
.topbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.title-wrap { display: flex; align-items: center; gap: 8px; min-width: 0; }
.brand-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent); flex-shrink: 0; }
.title { font-size: 14px; font-weight: 650; margin: 0; color: var(--fg); }
.subtitle { font-size: 11.5px; color: var(--muted); }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px;
  height: 28px; padding: 0 10px; border-radius: 7px; border: 1px solid var(--border);
  background: var(--card-2); color: var(--fg); font-size: 11.5px; font-weight: 550;
  cursor: pointer; transition: background 120ms, border-color 120ms, transform 120ms;
  white-space: nowrap; font-family: inherit;
}
.btn:hover:not(:disabled) { border-color: var(--border-strong); background: color-mix(in srgb, var(--card-2) 70%, var(--fg) 10%); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn-xs { height: 24px; padding: 0 8px; font-size: 11px; border-radius: 6px; }
.btn-accent { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent); }
.btn-accent:hover:not(:disabled) { background: color-mix(in srgb, var(--accent-bg) 70%, var(--accent) 18%); }
.btn-rose { background: var(--rose-bg); border-color: var(--rose-border); color: var(--rose); }
.btn-ghost { background: transparent; border-color: transparent; color: var(--muted); }
.btn-ghost:hover:not(:disabled) { color: var(--fg); background: var(--card-2); }
.badge {
  display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px;
  border-radius: 999px; border: 1px solid var(--border); background: var(--card-2);
  font-size: 10.5px; font-weight: 600; line-height: 1.25; white-space: nowrap; color: var(--fg);
}
.b-emerald { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent); }
.b-rose { background: var(--rose-bg); border-color: var(--rose-border); color: var(--rose); }
.b-sky { background: var(--sky-bg); border-color: var(--sky-border); color: var(--sky); }
.b-amber { background: var(--amber-bg); border-color: var(--amber-border); color: var(--amber); }
.b-violet { background: var(--violet-bg); border-color: var(--violet-border); color: var(--violet); }
.b-fuchsia { background: var(--fuchsia-bg); border-color: var(--fuchsia-border); color: var(--fuchsia); }
.b-orange { background: var(--orange-bg); border-color: var(--orange-border); color: var(--orange); }
.mtg-art {
  position: relative; width: 100%; aspect-ratio: 488 / 680; border-radius: 4.75% / 3.5%;
  overflow: hidden; background: #14110f; border: 1px solid var(--border); box-shadow: var(--shadow);
}
.mtg-art img {
  display: block; width: 100%; height: 100%; object-fit: cover; transform: scale(1.012);
}
.mana-pip {
  display: inline-flex; align-items: center; justify-content: center;
  min-width: 16px; height: 16px; padding: 0 3px; border-radius: 999px;
  font-size: 10px; font-weight: 700; line-height: 1; margin-right: 2px;
  border: 1px solid rgba(0,0,0,0.35); color: #111; background: #cbd5e1;
  vertical-align: middle;
}
.mp-W { background: #f4edc6; } .mp-U { background: #9bc8f5; }
.mp-B { background: #b5a6c2; } .mp-R { background: #f3a183; }
.mp-G { background: #8ed19b; } .mp-C { background: #d4d8df; }
.empty { padding: 26px 14px; text-align: center; color: var(--muted); font-size: 12.5px; border: 1px dashed var(--border); border-radius: 10px; }
.toast {
  position: fixed; bottom: 10px; right: 12px; z-index: 60;
  padding: 6px 11px; border-radius: 8px; border: 1px solid var(--accent-border);
  background: var(--card); color: var(--fg); font-size: 11.5px; font-weight: 550;
  box-shadow: var(--shadow); opacity: 0; transform: translateY(6px);
  pointer-events: none; transition: opacity 160ms, transform 160ms;
}
.toast.show { opacity: 1; transform: translateY(0); }
.spinner {
  display: inline-block; width: 13px; height: 13px; border: 2px solid var(--border-strong);
  border-top-color: var(--accent); border-radius: 50%; animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
`;

const SHARED_JS = `
const ALLOWED_IMG_RE = /^https:\\/\\/cards\\.scryfall\\.io\\//;
const ALLOWED_LINK_RE = /^https:\\/\\/(?:scryfall\\.com|edhrec\\.com|commanderspellbook\\.com|scrylens\\.agras\\.si)\\//;

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
function safeImg(u) { return typeof u === "string" && ALLOWED_IMG_RE.test(u) ? u : ""; }
function safeUrl(u) { return typeof u === "string" && ALLOWED_LINK_RE.test(u) ? u : ""; }
function fmtPrice(c) {
  if (c && typeof c.price_eur === "number" && c.price_eur > 0) return "€" + c.price_eur.toFixed(2);
  if (c && typeof c.price_usd === "number" && c.price_usd > 0) return "$" + c.price_usd.toFixed(2);
  return "";
}
function renderMana(cost) {
  if (!cost) return "";
  return String(cost).replace(/\\{([^}]+)\\}/g, (_, sym) => {
    const k = sym.toUpperCase();
    const cls = ["W","U","B","R","G","C"].includes(k) ? "mp-" + k : "";
    const txt = k === "T" ? "↻" : sym;
    return '<span class="mana-pip ' + cls + '">' + esc(txt) + '</span>';
  });
}
function renderOracle(text) {
  if (!text) return "";
  return esc(text).replace(/\\{([^}]+)\\}/g, (_, sym) => {
    const k = sym.toUpperCase();
    const cls = ["W","U","B","R","G","C"].includes(k) ? "mp-" + k : "";
    const txt = k === "T" ? "↻" : sym;
    return '<span class="mana-pip ' + cls + '">' + txt + '</span>';
  });
}
function cardBadgesHtml(c) {
  const b = [];
  if (c.game_changer) b.push('<span class="badge b-rose">Game Changer</span>');
  if (c.is_new_release) b.push('<span class="badge b-fuchsia">New</span>');
  if (c.is_sleeper) {
    const r = c.edhrec_rank ? "#" + Number(c.edhrec_rank).toLocaleString() : "Unranked";
    b.push('<span class="badge b-sky">Rare · ' + esc(r) + '</span>');
  }
  if (Array.isArray(c.two_card_combo_with) && c.two_card_combo_with.length > 0) {
    const partner = String(c.two_card_combo_with[0]).split(",")[0].split(" // ")[0];
    b.push('<span class="badge b-orange">2-card combo w/ ' + esc(partner) + '</span>');
  }
  if (Array.isArray(c.guardrail_warnings) && c.guardrail_warnings.length > 0) {
    b.push('<span class="badge b-amber" title="' + esc(c.guardrail_warnings.join(" · ")) + '">⚠ Check fit</span>');
  }
  return b.join("");
}

// Toast helper
let _toastTimer = null;
function showToast(msg) {
  let el = document.getElementById("sl-toast");
  if (!el) { el = document.createElement("div"); el.id = "sl-toast"; el.className = "toast"; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
}

// Standard MCP Apps (io.modelcontextprotocol/ui) JSON-RPC 2.0 over postMessage bridge
const mcpBridge = (() => {
  let nextId = 1;
  const pending = new Map();
  let lastToolInput = null;
  let onDataCb = null;

  function applyTheme(ctx) {
    const theme = ctx && ctx.theme ? ctx.theme : (window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");
    document.documentElement.setAttribute("data-theme", theme === "light" ? "light" : "dark");
  }
  applyTheme(null);

  function post(msg) {
    if (window.parent && window.parent !== window) {
      window.parent.postMessage(msg, "*");
    }
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      post({ jsonrpc: "2.0", id, method, params });
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error("Host request timed out: " + method));
        }
      }, 15000);
    });
  }

  function extractPayload(result) {
    if (!result || typeof result !== "object") return null;
    if (result.structuredContent && typeof result.structuredContent === "object") return result.structuredContent;
    if (result._meta && result._meta.scrylens_ui) return result._meta.scrylens_ui;
    if (Array.isArray(result.content)) {
      const txt = result.content.find((x) => x && x.type === "text" && typeof x.text === "string");
      if (txt) {
        try { return JSON.parse(txt.text); } catch { return null; }
      }
    }
    return result;
  }

  function notifySize() {
    const h = Math.max(120, Math.ceil(document.documentElement.scrollHeight || document.body.scrollHeight || 320));
    const w = Math.max(280, Math.ceil(document.documentElement.scrollWidth || document.body.scrollWidth || 640));
    post({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { width: w, height: h } });
  }

  window.addEventListener("message", (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || "RPC error"));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "ui/notifications/host-context-changed") {
      applyTheme(msg.params);
    } else if (msg.method === "ui/notifications/tool-input") {
      lastToolInput = msg.params && msg.params.arguments ? msg.params.arguments : msg.params;
    } else if (msg.method === "ui/notifications/tool-result") {
      const payload = extractPayload(msg.params);
      if (payload && onDataCb) onDataCb(payload, lastToolInput);
      requestAnimationFrame(notifySize);
      setTimeout(notifySize, 150);
    }
  });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => notifySize());
    ro.observe(document.documentElement);
  }

  return {
    init(onData) {
      onDataCb = onData;
      // Handshake with MCP Apps host (Antigravity App, Claude, ChatGPT, VS Code, Goose)
      if (window.parent && window.parent !== window) {
        request("ui/initialize", {
          appInfo: { name: "scrylens-mcp-app", version: "0.4.0" },
          appCapabilities: { availableDisplayModes: ["inline"] },
          protocolVersion: "2026-01-26",
        })
          .then((res) => {
            if (res && res.hostContext) applyTheme(res.hostContext);
            post({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
            notifySize();
          })
          .catch(() => {
            notifySize();
          });
      }
      // Also support direct inline bootstrap (window.__SCRYLENS_PREVIEW__) for standalone demos
      if (window.__SCRYLENS_PREVIEW__) {
        onData(window.__SCRYLENS_PREVIEW__.data, window.__SCRYLENS_PREVIEW__.input || null);
      }
    },
    getLastInput() { return lastToolInput; },
    async callTool(name, args) {
      const res = await request("tools/call", { name, arguments: args });
      return extractPayload(res);
    },
    async sendMessage(text) {
      try {
        await request("ui/message", { role: "user", content: { type: "text", text } });
        showToast("Sent to AI chat");
      } catch {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).catch(() => {});
          showToast("Copied prompt for AI chat");
        }
      }
    },
    async openLink(url) {
      const clean = safeUrl(url);
      if (!clean) return;
      try {
        await request("ui/open-link", { url: clean });
      } catch {
        window.open(clean, "_blank", "noopener,noreferrer");
      }
    },
    notifySize,
  };
})();
`;

function wrapHtml(title: string, extraCss: string, bodyHtml: string, scriptJs: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>${SHARED_CSS}${extraCss}</style>
</head>
<body>
${bodyHtml}
<script>
${SHARED_JS}
${scriptJs}
</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// 1. Card Recommendations Grid (scrylens_discover, scrylens_find, scrylens_similar)
// ---------------------------------------------------------------------------

const CARDS_CSS = `
.focus-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.focus-pill {
  height: 24px; padding: 0 9px; border-radius: 999px; border: 1px solid var(--border);
  background: var(--card); color: var(--muted); font-size: 11px; font-weight: 550;
  cursor: pointer; font-family: inherit; transition: all 120ms;
}
.focus-pill:hover { color: var(--fg); border-color: var(--border-strong); }
.focus-pill.active { background: var(--accent-bg); border-color: var(--accent-border); color: var(--accent); }
.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 11px;
}
.tile {
  display: flex; flex-direction: column; gap: 6px;
  background: var(--card); border: 1px solid var(--border); border-radius: 10px;
  padding: 8px; transition: border-color 140ms, transform 140ms;
}
.tile:hover { border-color: var(--border-strong); transform: translateY(-1px); }
.tile.selected { border-color: var(--accent-border); box-shadow: 0 0 0 1px var(--accent-border); }
.tile-head { display: flex; align-items: baseline; justify-content: space-between; gap: 6px; }
.tile-name { font-size: 12px; font-weight: 650; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tile-price { font-size: 11px; font-weight: 600; color: var(--muted); font-variant-numeric: tabular-nums; shrink: 0; }
.tile-badges { display: flex; flex-wrap: wrap; gap: 4px; min-height: 18px; }
.tile-actions { display: flex; gap: 4px; margin-top: auto; }
.tile-actions .btn { flex: 1; padding: 0 6px; }
.tile-actions .btn-flip { flex: 0 0 auto; width: 26px; padding: 0; }
.detail-drawer {
  display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 14px;
  background: var(--card); border: 1px solid var(--accent-border); border-radius: 10px; padding: 12px;
}
@media (max-width: 520px) { .detail-drawer { grid-template-columns: 1fr; } }
.oracle-box {
  background: var(--card-2); border: 1px solid var(--border); border-radius: 8px;
  padding: 9px 10px; font-size: 12px; white-space: pre-line; line-height: 1.5; margin: 6px 0;
}
.tags-row { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.tag-chip {
  font-size: 10.5px; padding: 2px 7px; border-radius: 5px; border: 1px solid var(--border);
  background: var(--card-2); color: var(--muted); cursor: pointer; font-family: inherit;
}
.tag-chip:hover { color: var(--fg); border-color: var(--border-strong); }
`;

const CARDS_BODY = `<div class="shell" id="root"><div class="empty">Waiting for ScryLens card results…</div></div>`;

const CARDS_JS = `
const FOCUS_MODES = [
  { v: -0.2, label: "Commander staples" },
  { v: 0, label: "Balanced" },
  { v: 0.25, label: "My deck's strategy" },
  { v: 0.5, label: "Deep deck synergy" },
];
let state = { data: null, input: null, selected: null, flipped: {}, loading: false, steer: 0 };

function render() {
  const root = document.getElementById("root");
  const d = state.data;
  if (!d) return;
  const items = Array.isArray(d.top) ? d.top : [];
  const heading = d.ui_title || (Array.isArray(d.seeds) ? "Similar to " + d.seeds.join(", ") : "ScryLens v4 Recommendations");
  const sub = items.length
    ? "Showing " + items.length + (d.total_matches ? " of " + Number(d.total_matches).toLocaleString() : "") + " cards"
    : "No matching cards";
  const canSteer = Boolean(state.input && state.input.for_deck && d.ui_kind === "discover");

  let html = '<div class="topbar">';
  html += '<div class="title-wrap"><span class="brand-dot"></span><div><h1 class="title">' + esc(heading) + '</h1><div class="subtitle">' + esc(sub) + '</div></div></div>';
  if (canSteer) {
    html += '<div class="focus-bar">';
    for (const m of FOCUS_MODES) {
      const act = Math.abs((state.steer || 0) - m.v) < 0.02;
      html += '<button class="focus-pill' + (act ? ' active' : '') + '" data-steer="' + m.v + '"' + (state.loading ? ' disabled' : '') + '>' + esc(m.label) + '</button>';
    }
    if (state.loading) html += '<span class="spinner"></span>';
    html += '</div>';
  }
  html += '</div>';

  if (state.selected) {
    const c = state.selected;
    const isBack = Boolean(state.flipped[c.name] && c.back_image_url);
    const img = safeImg(isBack ? c.back_image_url : c.image_url);
    const pr = fmtPrice(c);
    html += '<div class="detail-drawer">';
    html += '<div><div class="mtg-art">' + (img ? '<img src="' + esc(img) + '" alt="' + esc(c.name) + '" />' : '') + '</div></div>';
    html += '<div style="min-width:0;display:flex;flex-direction:column;gap:5px;">';
    html += '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">';
    html += '<div style="font-size:15px;font-weight:700;">' + esc(c.name) + ' ' + renderMana(c.mana_cost) + '</div>';
    html += '<button class="btn btn-xs btn-ghost" data-close-detail>Close ✕</button>';
    html += '</div>';
    html += '<div class="subtitle">' + esc([c.type_line, c.stats, pr, c.edhrec_rank ? "EDHREC #" + Number(c.edhrec_rank).toLocaleString() : ""].filter(Boolean).join(" · ")) + '</div>';
    const badges = cardBadgesHtml(c);
    if (badges) html += '<div class="tile-badges">' + badges + '</div>';
    if (c.why && (Array.isArray(c.why.top_deckmates) && c.why.top_deckmates.length || c.why.signal_source)) {
      const srcMap = { your_99: "Matches your 99", commander: "Commander staple", both: "Matches commander + 99" };
      const srcLabel = srcMap[c.why.signal_source] || "";
      const mates = Array.isArray(c.why.top_deckmates) ? c.why.top_deckmates.slice(0, 3) : [];
      html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:5px;padding:6px 8px;border-radius:7px;background:var(--accent-bg);border:1px solid var(--accent-border);font-size:11px;">';
      html += '<strong style="color:var(--accent);">Why ScryLens v4 picked this:</strong>';
      if (srcLabel) html += '<span class="badge b-emerald">' + esc(srcLabel) + '</span>';
      if (mates.length) html += '<span style="color:var(--fg);">Synergizes with ' + mates.map((m) => '<strong>' + esc(m) + '</strong>').join(", ") + '</span>';
      html += '</div>';
    }
    html += '<div class="oracle-box">' + renderOracle(c.oracle || "") + '</div>';
    if (Array.isArray(c.functional_tags) && c.functional_tags.length) {
      html += '<div class="tags-row">' + c.functional_tags.slice(0, 8).map((t) => '<button class="tag-chip" data-tag="' + esc(t) + '">#' + esc(t) + '</button>').join("") + '</div>';
    }
    html += '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">';
    html += '<button class="btn btn-xs btn-accent" data-ask="' + esc(c.name) + '">Ask AI what to cut for this</button>';
    html += '<button class="btn btn-xs" data-sim="' + esc(c.name) + '">Find Similar</button>';
    if (c.back_image_url) html += '<button class="btn btn-xs" data-flip="' + esc(c.name) + '">Flip Face</button>';
    if (c.scryfall_url) html += '<button class="btn btn-xs" data-link="' + esc(c.scryfall_url) + '">Scryfall ↗</button>';
    if (c.edhrec_url) html += '<button class="btn btn-xs" data-link="' + esc(c.edhrec_url) + '">EDHREC ↗</button>';
    html += '</div></div></div>';
  }

  if (!items.length) {
    html += '<div class="empty">No cards matched these filters.</div>';
  } else {
    html += '<div class="card-grid">';
    items.forEach((c, idx) => {
      const isBack = Boolean(state.flipped[c.name] && c.back_image_url);
      const img = safeImg(isBack ? c.back_image_url : c.image_url);
      const pr = fmtPrice(c);
      const sel = state.selected && state.selected.name === c.name;
      html += '<div class="tile' + (sel ? ' selected' : '') + '">';
      html += '<div class="mtg-art" style="cursor:pointer;" data-inspect="' + idx + '">' + (img ? '<img loading="lazy" src="' + esc(img) + '" alt="' + esc(c.name) + '" />' : '') + '</div>';
      html += '<div class="tile-head"><span class="tile-name" title="' + esc(c.name) + '">' + esc(c.name) + '</span>' + (pr ? '<span class="tile-price">' + esc(pr) + '</span>' : '') + '</div>';
      const b = cardBadgesHtml(c);
      if (b) html += '<div class="tile-badges">' + b + '</div>';
      html += '<div class="tile-actions">';
      html += '<button class="btn btn-xs" data-inspect="' + idx + '">Details</button>';
      html += '<button class="btn btn-xs btn-accent" data-ask="' + esc(c.name) + '">+ Ask AI</button>';
      if (c.back_image_url) html += '<button class="btn btn-xs btn-flip" title="Flip card" data-flip="' + esc(c.name) + '">↻</button>';
      html += '</div></div>';
    });
    html += '</div>';
  }

  root.innerHTML = html;

  root.querySelectorAll("[data-inspect]").forEach((el) => {
    el.addEventListener("click", () => {
      const c = items[Number(el.getAttribute("data-inspect"))];
      if (!c) return;
      state.selected = state.selected && state.selected.name === c.name ? null : c;
      render();
      mcpBridge.notifySize();
    });
  });
  const closeBtn = root.querySelector("[data-close-detail]");
  if (closeBtn) closeBtn.addEventListener("click", () => { state.selected = null; render(); mcpBridge.notifySize(); });
  root.querySelectorAll("[data-flip]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const nm = el.getAttribute("data-flip");
      state.flipped[nm] = !state.flipped[nm];
      render();
    });
  });
  root.querySelectorAll("[data-ask]").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      const nm = el.getAttribute("data-ask");
      mcpBridge.sendMessage("Evaluate " + nm + " for my deck and suggest the best card to cut for it.");
    });
  });
  root.querySelectorAll("[data-link]").forEach((el) => {
    el.addEventListener("click", () => mcpBridge.openLink(el.getAttribute("data-link")));
  });
  root.querySelectorAll("[data-sim]").forEach((el) => {
    el.addEventListener("click", async () => {
      const nm = el.getAttribute("data-sim");
      state.loading = true; render();
      try {
        const res = await mcpBridge.callTool("scrylens_similar", { cards: [nm], top: 12 });
        if (res && Array.isArray(res.top)) {
          state.data = { ...res, ui_title: "Cards similar to " + nm, ui_kind: "similar" };
          state.selected = null;
        }
      } catch {
        mcpBridge.sendMessage("Find cards similar to " + nm + " using scrylens_similar.");
      } finally {
        state.loading = false; render(); mcpBridge.notifySize();
      }
    });
  });
  root.querySelectorAll("[data-tag]").forEach((el) => {
    el.addEventListener("click", () => {
      const t = el.getAttribute("data-tag");
      mcpBridge.sendMessage("Find more Commander cards with the Scryfall tag '" + t + "' that fit my deck.");
    });
  });
  root.querySelectorAll("[data-steer]").forEach((el) => {
    el.addEventListener("click", async () => {
      const v = Number(el.getAttribute("data-steer"));
      if (!state.input) return;
      state.steer = v; state.loading = true; render();
      try {
        const res = await mcpBridge.callTool("scrylens_discover", { ...state.input, tactical_steer: v });
        if (res && Array.isArray(res.top)) { state.data = res; state.selected = null; }
      } catch {
        showToast("Could not re-rank live");
      } finally {
        state.loading = false; render(); mcpBridge.notifySize();
      }
    });
  });
}

mcpBridge.init((data, input) => {
  state.data = data;
  state.input = input || (data && data.ui_input) || null;
  state.steer = state.input && typeof state.input.tactical_steer === "number" ? state.input.tactical_steer : 0;
  state.selected = null;
  render();
});
`;

// ---------------------------------------------------------------------------
// 2. Visual Cut -> Add Replacement Swap Cards (scrylens_show_swaps)
// ---------------------------------------------------------------------------

const SWAPS_CSS = `
.swap-list { display: flex; flex-direction: column; gap: 10px; }
.swap-row {
  background: var(--card); border: 1px solid var(--border); border-radius: 11px;
  padding: 12px; display: flex; flex-direction: column; gap: 10px;
  transition: border-color 140ms;
}
.swap-row.accepted { border-color: var(--accent-border); background: color-mix(in srgb, var(--card) 92%, var(--accent) 8%); }
.swap-row.rejected { opacity: 0.62; border-color: var(--rose-border); }
.swap-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.swap-pair {
  display: grid; grid-template-columns: minmax(0, 1fr) 36px minmax(0, 1fr); gap: 10px; align-items: start;
}
@media (max-width: 560px) { .swap-pair { grid-template-columns: 1fr; } .swap-arrow { transform: rotate(90deg); height: 26px !important; } }
.swap-side {
  display: grid; grid-template-columns: 104px minmax(0, 1fr); gap: 10px; align-items: start;
  padding: 8px; border-radius: 9px; border: 1px solid var(--border); background: var(--card-2);
}
.swap-side.cut { border-color: var(--rose-border); background: color-mix(in srgb, var(--card-2) 88%, var(--rose) 6%); }
.swap-side.add { border-color: var(--accent-border); background: color-mix(in srgb, var(--card-2) 88%, var(--accent) 6%); }
.swap-label { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 3px; }
.swap-label.cut { color: var(--rose); }
.swap-label.add { color: var(--accent); }
.swap-arrow {
  display: flex; align-items: center; justify-content: center; height: 146px;
  font-size: 18px; font-weight: 700; color: var(--muted);
}
.swap-card-name { font-size: 12.5px; font-weight: 700; color: var(--fg); margin-bottom: 2px; }
.swap-meta { font-size: 11px; color: var(--muted); margin-bottom: 5px; }
.swap-oracle { font-size: 11px; color: var(--muted); display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; overflow: hidden; line-height: 1.4; }
.swap-oracle.expanded { -webkit-line-clamp: unset; color: var(--fg); }
.swap-reason {
  font-size: 12px; color: var(--fg); background: var(--card-2); border-left: 3px solid var(--accent);
  padding: 7px 10px; border-radius: 0 7px 7px 0;
}
.swap-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding-top: 2px; }
.summary-bar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 9px 12px;
}
`;

const SWAPS_BODY = `<div class="shell" id="root"><div class="empty">Waiting for card swap recommendations…</div></div>`;

const SWAPS_JS = `
let state = { data: null, decisions: {}, expanded: {}, flipped: {} };

function renderSide(kind, rawCard, idx) {
  const card = typeof rawCard === "string" ? { name: rawCard } : (rawCard || { name: "" });
  const key = idx + ":" + kind;
  const isBack = Boolean(state.flipped[key] && card.back_image_url);
  const img = safeImg(isBack ? card.back_image_url : card.image_url);
  const pr = fmtPrice(card);
  const exp = Boolean(state.expanded[key]);
  let h = '<div class="swap-side ' + kind + '">';
  h += '<div style="display:flex;flex-direction:column;gap:4px;">';
  h += '<div class="mtg-art" style="cursor:pointer;" data-exp="' + key + '">' + (img ? '<img src="' + esc(img) + '" alt="' + esc(card.name) + '" />' : '') + '</div>';
  if (card.back_image_url) h += '<button class="btn btn-xs" data-flip="' + key + '">↻ Flip</button>';
  h += '</div>';
  h += '<div style="min-width:0;">';
  h += '<div class="swap-label ' + kind + '">' + (kind === "cut" ? "Cut" : "Add") + '</div>';
  h += '<div class="swap-card-name">' + esc(card.name) + '</div>';
  h += '<div class="swap-meta">' + renderMana(card.mana_cost) + (pr ? ' · ' + esc(pr) : '') + (card.edhrec_rank ? ' · #' + Number(card.edhrec_rank).toLocaleString() : '') + '</div>';
  const b = cardBadgesHtml(card);
  if (b) h += '<div style="display:flex;flex-wrap:wrap;gap:3px;margin-bottom:4px;">' + b + '</div>';
  h += '<div class="swap-oracle' + (exp ? ' expanded' : '') + '" style="cursor:pointer;" data-exp="' + key + '" title="Click to expand full oracle text">' + renderOracle(card.oracle || card.type_line || "") + '</div>';
  h += '</div></div>';
  return h;
}

function render() {
  const root = document.getElementById("root");
  const d = state.data;
  if (!d) return;
  const swaps = Array.isArray(d.swaps) ? d.swaps : [];
  const accepted = swaps.filter((_, i) => state.decisions[i] === "accept");
  const rejected = swaps.filter((_, i) => state.decisions[i] === "reject");

  let html = '<div class="topbar">';
  html += '<div class="title-wrap"><span class="brand-dot"></span><div><h1 class="title">' + esc(d.title || "Recommended Deck Swaps") + '</h1><div class="subtitle">' + swaps.length + ' suggested replacement' + (swaps.length === 1 ? '' : 's') + ' · Click any card to read full oracle text</div></div></div>';
  html += '</div>';

  html += '<div class="swap-list">';
  swaps.forEach((s, i) => {
    const dec = state.decisions[i] || "";
    const cmcDelta = typeof s.add.cmc === "number" && typeof s.cut.cmc === "number" ? s.add.cmc - s.cut.cmc : null;
    const pDelta = typeof s.add.price_eur === "number" && typeof s.cut.price_eur === "number" ? s.add.price_eur - s.cut.price_eur : null;
    html += '<div class="swap-row' + (dec === "accept" ? ' accepted' : dec === "reject" ? ' rejected' : '') + '">';
    html += '<div class="swap-head">';
    html += '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">';
    html += '<span class="badge">Swap #' + (i + 1) + '</span>';
    if (s.category) html += '<span class="badge b-sky">' + esc(s.category) + '</span>';
    if (cmcDelta !== null && cmcDelta !== 0) {
      html += '<span class="badge ' + (cmcDelta < 0 ? 'b-emerald' : 'b-amber') + '">' + (cmcDelta > 0 ? '+' : '') + cmcDelta + ' MV</span>';
    }
    if (pDelta !== null) {
      html += '<span class="badge">' + (pDelta >= 0 ? '+€' : '-€') + Math.abs(pDelta).toFixed(2) + '</span>';
    }
    html += '</div>';
    html += '<div style="display:flex;gap:5px;">';
    html += '<button class="btn btn-xs' + (dec === "accept" ? ' btn-accent' : '') + '" data-dec="accept" data-i="' + i + '">' + (dec === "accept" ? '✓ Accepted' : 'Accept') + '</button>';
    html += '<button class="btn btn-xs' + (dec === "reject" ? ' btn-rose' : '') + '" data-dec="reject" data-i="' + i + '">' + (dec === "reject" ? '✕ Skipped' : 'Skip') + '</button>';
    html += '<button class="btn btn-xs" data-alt="' + i + '">Find alternative</button>';
    html += '</div></div>';

    html += '<div class="swap-pair">';
    html += renderSide("cut", s.cut, i);
    html += '<div class="swap-arrow">→</div>';
    html += renderSide("add", s.add, i);
    html += '</div>';

    if (s.reason) html += '<div class="swap-reason">' + esc(s.reason) + '</div>';
    html += '</div>';
  });
  html += '</div>';

  html += '<div class="summary-bar">';
  html += '<div class="subtitle">' + accepted.length + ' accepted · ' + rejected.length + ' skipped · ' + (swaps.length - accepted.length - rejected.length) + ' undecided</div>';
  html += '<div style="display:flex;gap:6px;flex-wrap:wrap;">';
  html += '<button class="btn btn-xs" id="copy-adds">Copy added cards</button>';
  html += '<button class="btn btn-xs btn-accent" id="send-choices"' + (accepted.length + rejected.length === 0 ? ' disabled' : '') + '>Apply my choices in chat</button>';
  html += '</div></div>';

  root.innerHTML = html;

  root.querySelectorAll("[data-exp]").forEach((el) => {
    el.addEventListener("click", () => {
      const k = el.getAttribute("data-exp");
      state.expanded[k] = !state.expanded[k];
      render(); mcpBridge.notifySize();
    });
  });
  root.querySelectorAll("[data-flip]").forEach((el) => {
    el.addEventListener("click", () => {
      const k = el.getAttribute("data-flip");
      state.flipped[k] = !state.flipped[k];
      render();
    });
  });
  root.querySelectorAll("[data-dec]").forEach((el) => {
    el.addEventListener("click", () => {
      const i = Number(el.getAttribute("data-i"));
      const dVal = el.getAttribute("data-dec");
      state.decisions[i] = state.decisions[i] === dVal ? "" : dVal;
      render();
    });
  });
  root.querySelectorAll("[data-alt]").forEach((el) => {
    el.addEventListener("click", () => {
      const s = swaps[Number(el.getAttribute("data-alt"))];
      if (!s) return;
      mcpBridge.sendMessage("Instead of adding " + s.add.name + " for " + s.cut.name + ", suggest 2 other alternatives for that slot.");
    });
  });
  const copyBtn = document.getElementById("copy-adds");
  if (copyBtn) copyBtn.addEventListener("click", () => {
    const pick = accepted.length ? accepted : swaps;
    const lines = pick.map((s) => "1 " + s.add.name).join("\\n");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(lines).then(() => showToast("Copied " + pick.length + " card(s)"));
    }
  });
  const sendBtn = document.getElementById("send-choices");
  if (sendBtn) sendBtn.addEventListener("click", () => {
    const parts = [];
    if (accepted.length) parts.push("Apply these swaps: " + accepted.map((s) => "Cut " + s.cut.name + " -> Add " + s.add.name).join("; ") + ".");
    if (rejected.length) parts.push("Skip these swaps (suggest alternatives if needed): " + rejected.map((s) => s.cut.name + " -> " + s.add.name).join("; ") + ".");
    mcpBridge.sendMessage(parts.join(" "));
  });
}

mcpBridge.init((data) => {
  state.data = data;
  state.decisions = {};
  render();
});
`;

// ---------------------------------------------------------------------------
// 3. Single Card Spotlight (scrylens_card_detail)
// ---------------------------------------------------------------------------

const CARD_CSS = `
.spotlight {
  display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 16px; align-items: start;
  background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px;
}
@media (max-width: 560px) { .spotlight { grid-template-columns: 1fr; } }
.oracle-box {
  background: var(--card-2); border: 1px solid var(--border); border-radius: 8px;
  padding: 10px 12px; font-size: 12.5px; white-space: pre-line; line-height: 1.55; margin: 8px 0;
}
.tags-row { display: flex; flex-wrap: wrap; gap: 5px; margin: 6px 0 10px; }
.tag-chip {
  font-size: 11px; padding: 2px 8px; border-radius: 6px; border: 1px solid var(--border);
  background: var(--card-2); color: var(--muted); cursor: pointer; font-family: inherit;
}
.tag-chip:hover { color: var(--fg); border-color: var(--border-strong); }
.sim-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(115px, 1fr)); gap: 8px; margin-top: 10px; }
`;

const CARD_BODY = `<div class="shell" id="root"><div class="empty">Waiting for card details…</div></div>`;

const CARD_JS = `
let state = { card: null, flipped: false, similar: null, loadingSim: false };

function render() {
  const root = document.getElementById("root");
  const c = state.card;
  if (!c) return;
  const img = safeImg(state.flipped && c.back_image_url ? c.back_image_url : c.image_url);
  const pr = fmtPrice(c);
  const meta = [c.type_line, c.stats, pr, c.edhrec_rank ? "EDHREC #" + Number(c.edhrec_rank).toLocaleString() : "", c.released_at ? String(c.released_at).slice(0, 4) : ""].filter(Boolean);

  let html = '<div class="spotlight">';
  html += '<div style="display:flex;flex-direction:column;gap:8px;">';
  html += '<div class="mtg-art">' + (img ? '<img src="' + esc(img) + '" alt="' + esc(c.name) + '" />' : '') + '</div>';
  if (c.back_image_url) html += '<button class="btn btn-xs" id="flip-btn">↻ Flip Double-Faced Card</button>';
  html += '</div>';

  html += '<div style="min-width:0;">';
  html += '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;"><h1 style="font-size:17px;font-weight:700;margin:0;">' + esc(c.name) + '</h1><div>' + renderMana(c.mana_cost) + '</div></div>';
  html += '<div class="subtitle" style="margin-top:3px;">' + esc(meta.join(" · ")) + '</div>';
  const b = cardBadgesHtml(c);
  if (b) html += '<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:7px;">' + b + '</div>';
  html += '<div class="oracle-box">' + renderOracle(c.oracle || "") + '</div>';
  if (Array.isArray(c.functional_tags) && c.functional_tags.length) {
    html += '<div class="tags-row">' + c.functional_tags.map((t) => '<button class="tag-chip" data-tag="' + esc(t) + '">#' + esc(t) + '</button>').join("") + '</div>';
  }
  html += '<div style="display:flex;flex-wrap:wrap;gap:6px;">';
  html += '<button class="btn btn-accent" id="ask-fit">Ask AI if this fits my deck</button>';
  html += '<button class="btn" id="find-sim"' + (state.loadingSim ? ' disabled' : '') + '>' + (state.loadingSim ? '<span class="spinner"></span> Loading…' : 'Find Similar Cards') + '</button>';
  if (c.scryfall_url) html += '<button class="btn" data-link="' + esc(c.scryfall_url) + '">Scryfall ↗</button>';
  if (c.edhrec_url) html += '<button class="btn" data-link="' + esc(c.edhrec_url) + '">EDHREC ↗</button>';
  html += '</div>';

  if (Array.isArray(state.similar) && state.similar.length) {
    html += '<div style="margin-top:12px;"><div class="subtitle" style="font-weight:600;color:var(--fg);">Similar cards</div>';
    html += '<div class="sim-strip">';
    state.similar.slice(0, 6).forEach((s) => {
      const si = safeImg(s.image_url);
      html += '<div style="cursor:pointer;" data-open-sim="' + esc(s.name) + '"><div class="mtg-art">' + (si ? '<img loading="lazy" src="' + esc(si) + '" alt="' + esc(s.name) + '" />' : '') + '</div><div style="font-size:10.5px;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(s.name) + '</div></div>';
    });
    html += '</div></div>';
  }
  html += '</div></div>';
  root.innerHTML = html;

  const flipBtn = document.getElementById("flip-btn");
  if (flipBtn) flipBtn.addEventListener("click", () => { state.flipped = !state.flipped; render(); });
  const askBtn = document.getElementById("ask-fit");
  if (askBtn) askBtn.addEventListener("click", () => mcpBridge.sendMessage("Should I run " + c.name + " in my deck? If yes, what would you cut for it?"));
  const simBtn = document.getElementById("find-sim");
  if (simBtn) simBtn.addEventListener("click", async () => {
    state.loadingSim = true; render();
    try {
      const res = await mcpBridge.callTool("scrylens_similar", { cards: [c.name], top: 6 });
      if (res && Array.isArray(res.top)) state.similar = res.top;
    } catch {
      mcpBridge.sendMessage("Find cards similar to " + c.name + ".");
    } finally {
      state.loadingSim = false; render(); mcpBridge.notifySize();
    }
  });
  root.querySelectorAll("[data-link]").forEach((el) => el.addEventListener("click", () => mcpBridge.openLink(el.getAttribute("data-link"))));
  root.querySelectorAll("[data-tag]").forEach((el) => el.addEventListener("click", () => mcpBridge.sendMessage("Find Commander cards with Scryfall tag '" + el.getAttribute("data-tag") + "'.")));
  root.querySelectorAll("[data-open-sim]").forEach((el) => el.addEventListener("click", async () => {
    const nm = el.getAttribute("data-open-sim");
    try {
      const detail = await mcpBridge.callTool("scrylens_card_detail", { card: nm });
      if (detail && detail.name) { state.card = detail; state.flipped = false; state.similar = null; render(); mcpBridge.notifySize(); }
    } catch {
      mcpBridge.sendMessage("Inspect " + nm + " with scrylens_card_detail.");
    }
  }));
}

mcpBridge.init((data) => {
  state.card = data;
  state.flipped = false;
  state.similar = null;
  render();
});
`;

// ---------------------------------------------------------------------------
// 4. Deck Audit & Combos Dashboard (scrylens_gaps, scrylens_combos)
// ---------------------------------------------------------------------------

const AUDIT_CSS = `
.hero {
  display: flex; flex-wrap: wrap; align-items: center; gap: 12px;
  background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px;
}
.cmdr-thumbs { display: flex; gap: 6px; flex-shrink: 0; }
.cmdr-thumbs .mtg-art { width: 58px; }
.stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
@media (max-width: 560px) { .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.stat-box { background: var(--card); border: 1px solid var(--border); border-radius: 9px; padding: 9px 10px; }
.stat-lbl { font-size: 10px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
.stat-val { font-size: 18px; font-weight: 700; margin-top: 2px; font-variant-numeric: tabular-nums; }
.two-col { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.45fr); gap: 10px; }
@media (max-width: 600px) { .two-col { grid-template-columns: 1fr; } }
.panel { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 11px 12px; }
.panel-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 8px; }
.curve { display: flex; align-items: flex-end; gap: 8px; height: 92px; padding-top: 14px; }
.curve-col { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 4px; height: 100%; justify-content: flex-end; }
.curve-bar { width: 100%; max-width: 34px; border-radius: 5px 5px 2px 2px; background: var(--accent-border); min-height: 4px; }
.curve-n { font-size: 10.5px; font-weight: 650; font-variant-numeric: tabular-nums; }
.curve-k { font-size: 10px; color: var(--muted); }
.gap-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 8px; border-radius: 7px; border: 1px solid var(--border); background: var(--card-2); margin-bottom: 6px;
}
.combo-row {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--card-2); margin-bottom: 6px;
}
.combo-cards { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
.combo-pill {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 6px;
  border: 1px solid var(--border); background: var(--card); font-size: 11.5px; font-weight: 600;
}
.combo-pill.missing { border-color: var(--amber-border); background: var(--amber-bg); color: var(--amber); }
.combo-thumb { width: 18px; height: 25px; border-radius: 2px; object-fit: cover; }
`;

const AUDIT_BODY = `<div class="shell" id="root"><div class="empty">Waiting for deck audit…</div></div>`;

const AUDIT_JS = `
let state = { data: null };

function bracketTone(level) { return level >= 4 ? "b-rose" : level === 3 ? "b-amber" : "b-sky"; }

function formatComboKind(kind) {
  if (!kind) return "";
  const map = {
    infinite_loop: { label: "Infinite Loop", cls: "b-rose" },
    near_infinite: { label: "Near-Infinite", cls: "b-orange" },
    finite_burst: { label: "Finite Burst", cls: "b-sky" },
    win_lock: { label: "Win / Lock", cls: "b-violet" },
  };
  return map[kind] || { label: String(kind).replace(/_/g, " "), cls: "b-sky" };
}

function renderComboRow(c, cardArt) {
  const cards = Array.isArray(c.cards) ? c.cards : [];
  const missingList = [];
  if (typeof c.missing_card === "string" && c.missing_card) missingList.push(c.missing_card);
  if (Array.isArray(c.missing)) c.missing.forEach((x) => missingList.push(String(x)));
  const missingSet = new Set(missingList.map((x) => x.toLowerCase()));
  const resText = Array.isArray(c.produces) ? c.produces.slice(0, 2).join(", ") : (c.result || "");
  let h = '<div class="combo-row"><div class="combo-cards">';
  cards.forEach((nm, i) => {
    const isMiss = missingSet.has(String(nm).toLowerCase());
    const img = safeImg(cardArt && cardArt[nm]);
    if (i > 0) h += '<span style="color:var(--muted);font-weight:700;">+</span>';
    h += '<span class="combo-pill' + (isMiss ? ' missing' : '') + '">';
    if (img) h += '<img class="combo-thumb" src="' + esc(img) + '" alt="" />';
    h += (isMiss ? '+ ' : '') + esc(nm) + '</span>';
  });
  if (resText) h += '<span class="subtitle">= ' + esc(resText) + '</span>';
  h += '</div><div style="display:flex;align-items:center;gap:5px;flex-wrap:wrap;">';
  const kInfo = formatComboKind(c.combo_kind);
  if (kInfo) h += '<span class="badge ' + kInfo.cls + '">' + esc(kInfo.label) + '</span>';
  if (typeof c.salt === "number" && c.salt > 0) h += '<span class="badge b-amber">Salt ' + c.salt.toFixed(1) + '</span>';
  if (c.url) h += '<button class="btn btn-xs" data-open-url="' + esc(c.url) + '">Guide ↗</button>';
  if (missingList.length === 1) {
    h += '<button class="btn btn-xs btn-accent" data-ask-combo="' + esc(missingList[0]) + '">Evaluate + ' + esc(missingList[0]) + '</button>';
  }
  h += '</div></div>';
  return h;
}

function render() {
  const root = document.getElementById("root");
  const d = state.data;
  if (!d) return;
  if (d.ui_kind === "audit_empty") {
    root.innerHTML = '<div class="empty"><strong>ScryLens v4 Deck Workbench</strong><div style="margin-top:6px;">' + esc(d.message || "Share a Commander decklist or Archidekt / Scryfall / MTGGoldfish URL in chat to audit gaps, cuts, combos, and upgrades.") + '</div></div>';
    return;
  }
  const cmdrs = Array.isArray(d.commanders) ? d.commanders : [];
  const art = d.ui_card_art || {};
  let html = '';

  // Hero banner
  html += '<div class="hero">';
  if (cmdrs.length) {
    html += '<div class="cmdr-thumbs">';
    cmdrs.forEach((nm) => {
      const img = safeImg(art[nm]);
      html += '<div class="mtg-art">' + (img ? '<img src="' + esc(img) + '" alt="' + esc(nm) + '" />' : '') + '</div>';
    });
    html += '</div>';
  }
  html += '<div style="min-width:0;flex:1;">';
  html += '<h1 class="title" style="font-size:15px;">' + esc(cmdrs.length ? cmdrs.join(" + ") : (d.ui_kind === "combos" ? "Commander Spellbook Combos" : "Commander Deck Audit")) + '</h1>';
  html += '<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:5px;">';
  if (d.bracket && d.bracket.label) html += '<span class="badge ' + bracketTone(d.bracket.level) + '">' + esc(d.bracket.label) + '</span>';
  if (d.color_identity) html += '<span class="badge">CI: ' + esc(d.color_identity) + '</span>';
  if (d.composition && typeof d.composition.total_price_eur === "number" && d.composition.total_price_eur > 0) {
    html += '<span class="badge">~€' + Math.round(d.composition.total_price_eur).toLocaleString() + '</span>';
  }
  if (Array.isArray(d.legality_issues)) {
    html += d.legality_issues.length === 0
      ? '<span class="badge b-emerald">Legal Commander Deck</span>'
      : '<span class="badge b-rose">' + d.legality_issues.length + ' Legality Issue(s)</span>';
  }
  html += '</div></div></div>';

  // Gaps / Audit Mode
  if (d.composition || d.bracket) {
    const comp = d.composition || {};
    const gc = (d.bracket && d.bracket.game_changers) ? d.bracket.game_changers.length : (comp.game_changers_count || 0);
    const c2 = (d.bracket && typeof d.bracket.two_card_combos_count === "number") ? d.bracket.two_card_combos_count : 0;
    const totalLands = typeof comp.lands === "number" ? comp.lands + (Number(comp.mdfc_lands) || 0) : "—";
    const avgMv = typeof comp.avg_mv_nonland === "number" ? comp.avg_mv_nonland : comp.avg_cmc;
    html += '<div class="stats-grid">';
    html += '<div class="stat-box"><div class="stat-lbl">Lands + MDFCs</div><div class="stat-val">' + esc(totalLands) + '</div></div>';
    html += '<div class="stat-box"><div class="stat-lbl">Avg Mana Value</div><div class="stat-val">' + (typeof avgMv === "number" ? avgMv.toFixed(2) : "—") + '</div></div>';
    html += '<div class="stat-box"><div class="stat-lbl">Game Changers</div><div class="stat-val">' + gc + '</div></div>';
    html += '<div class="stat-box"><div class="stat-lbl">2-Card Combos</div><div class="stat-val">' + c2 + '</div></div>';
    html += '</div>';

    html += '<div class="two-col">';
    // Mana curve panel
    const curve = comp.curve || comp.mana_curve || {};
    const buckets = ["0-1", "2", "3", "4", "5", "6+"];
    const maxV = Math.max(1, ...buckets.map((k) => Number(curve[k] || 0)));
    html += '<div class="panel"><div class="panel-title">Mana Curve (Nonlands)</div><div class="curve">';
    buckets.forEach((k) => {
      const v = Number(curve[k] || 0);
      const pct = v === 0 ? 4 : Math.max(12, Math.round((v / maxV) * 100));
      html += '<div class="curve-col"><span class="curve-n">' + v + '</span><div class="curve-bar" style="height:' + pct + '%;' + (v === 0 ? 'opacity:0.25;' : '') + '"></div><span class="curve-k">' + k + '</span></div>';
    });
    html += '</div></div>';

    // Role counts / Gaps panel
    const gaps = Array.isArray(d.gaps) ? d.gaps : [];
    const roles = d.role_counts || {};
    html += '<div class="panel"><div class="panel-title">Detected Gaps & Roles</div>';
    if (gaps.length) {
      gaps.slice(0, 5).forEach((g) => {
        const label = typeof g === "string" ? g : (g.summary || g.message || g.role || g.title || g.id || "");
        const sev = g && g.severity === "high" ? "b-rose" : g && g.severity === "medium" ? "b-amber" : "b-sky";
        html += '<div class="gap-row"><div style="display:flex;align-items:center;gap:6px;min-width:0;">';
        if (g && g.severity) html += '<span class="badge ' + sev + '" style="flex-shrink:0;text-transform:capitalize;">' + esc(g.severity) + '</span>';
        html += '<span style="font-size:11.5px;min-width:0;">' + esc(label) + '</span></div>';
        html += '<button class="btn btn-xs btn-accent" style="flex-shrink:0;" data-fix-gap="' + esc(label) + '">Find Fix</button></div>';
      });
    } else {
      const keys = Object.keys(roles).slice(0, 6);
      keys.forEach((k) => {
        html += '<div class="gap-row"><span style="font-size:11.5px;text-transform:capitalize;">' + esc(k.replace(/_/g, " ")) + '</span><span class="badge">' + esc(roles[k]) + '</span></div>';
      });
    }
    html += '</div></div>';
  }

  // Self-Nonbos & Cut Candidates (from scrylens_cuts or scrylens_upgrade)
  const selfNonbos = Array.isArray(d.self_nonbos) ? d.self_nonbos : [];
  const topCuts = Array.isArray(d.top_cuts) ? d.top_cuts : [];
  if (selfNonbos.length || topCuts.length) {
    html += '<div class="panel"><div class="panel-title">ScryLens v4 Cut Audit &amp; Self-Nonbos</div>';
    selfNonbos.slice(0, 6).forEach((item) => {
      const warn = Array.isArray(item.self_warnings) && item.self_warnings.length ? item.self_warnings[0] : "Mechanical clash with commander or shell";
      html += '<div class="gap-row"><div style="min-width:0;"><span class="badge b-rose" style="margin-right:6px;">Self-Nonbo</span><strong>' + esc(item.name) + '</strong> <span class="subtitle">— ' + esc(warn) + '</span></div>';
      html += '<button class="btn btn-xs btn-accent" data-cut-replace="' + esc(item.name) + '">Replace</button></div>';
    });
    topCuts.filter((c) => c.classification !== "self_nonbo").slice(0, 8).forEach((item) => {
      const pct = typeof item.fit_percentile === "number" ? Math.round(item.fit_percentile) + "% fit" : "";
      const cls = item.classification === "spice" ? "b-violet" : "b-amber";
      const lbl = item.classification === "spice" ? "Unique Spice" : "Flex Cut";
      const rsn = Array.isArray(item.reasons) && item.reasons.length ? item.reasons[0] : "";
      html += '<div class="gap-row"><div style="min-width:0;"><span class="badge ' + cls + '" style="margin-right:6px;">' + lbl + '</span><strong>' + esc(item.name) + '</strong>' + (pct ? ' <span class="subtitle">(' + pct + ')</span>' : '') + (rsn ? ' <span class="subtitle">· ' + esc(rsn) + '</span>' : '') + '</div>';
      html += '<button class="btn btn-xs" data-cut-replace="' + esc(item.name) + '">Find Replacement</button></div>';
    });
    html += '</div>';
  }

  // Top Upgrades preview (from scrylens_upgrade)
  const synPicks = Array.isArray(d.synergy_picks) ? d.synergy_picks : [];
  if (synPicks.length) {
    html += '<div class="panel"><div class="panel-title">Top ScryLens v4 Upgrade Picks (' + synPicks.length + ')</div>';
    html += '<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;">';
    synPicks.slice(0, 8).forEach((c) => {
      const img = safeImg(c.image_url);
      html += '<div style="background:var(--card-2);border:1px solid var(--border);border-radius:8px;padding:6px;display:flex;flex-direction:column;gap:4px;">';
      html += '<div class="mtg-art">' + (img ? '<img loading="lazy" src="' + esc(img) + '" alt="' + esc(c.name) + '" />' : '') + '</div>';
      html += '<div style="font-size:11px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + esc(c.name) + '">' + esc(c.name) + '</div>';
      html += '<button class="btn btn-xs btn-accent" data-add-pick="' + esc(c.name) + '">Swap In</button>';
      html += '</div>';
    });
    html += '</div></div>';
  }

  // Combos section (for scrylens_combos OR bracket 2-card combos)
  const inDeck = Array.isArray(d.present) ? d.present : (Array.isArray(d.in_deck) ? d.in_deck : []);
  const condCombos = Array.isArray(d.conditional) ? d.conditional : [];
  const oneAway = Array.isArray(d.one_card_away) ? d.one_card_away : [];
  if (inDeck.length || condCombos.length || oneAway.length) {
    if (inDeck.length) {
      html += '<div class="panel"><div class="panel-title">In-Deck Combos (' + inDeck.length + ')</div>';
      inDeck.slice(0, 8).forEach((c) => { html += renderComboRow(c, art); });
      html += '</div>';
    }
    if (condCombos.length) {
      html += '<div class="panel"><div class="panel-title">Conditional Combos (' + condCombos.length + ')</div>';
      condCombos.slice(0, 5).forEach((c) => { html += renderComboRow(c, art); });
      html += '</div>';
    }
    if (oneAway.length) {
      html += '<div class="panel"><div class="panel-title">1 Card Away From Completing (' + (d.one_card_away_count || oneAway.length) + ')</div>';
      oneAway.slice(0, 8).forEach((c) => { html += renderComboRow(c, art); });
      html += '</div>';
    }
  }

  root.innerHTML = html;
  root.querySelectorAll("[data-fix-gap]").forEach((el) => {
    el.addEventListener("click", () => mcpBridge.sendMessage("Use scrylens_discover to find the best upgrades for my deck that fix this gap: " + el.getAttribute("data-fix-gap")));
  });
  root.querySelectorAll("[data-ask-combo]").forEach((el) => {
    el.addEventListener("click", () => mcpBridge.sendMessage("Evaluate adding " + el.getAttribute("data-ask-combo") + " to complete that combo — does it fit my target Bracket?"));
  });
  root.querySelectorAll("[data-open-url]").forEach((el) => {
    el.addEventListener("click", () => mcpBridge.openLink(el.getAttribute("data-open-url")));
  });
  root.querySelectorAll("[data-cut-replace]").forEach((el) => {
    el.addEventListener("click", () => mcpBridge.sendMessage("Suggest the best ScryLens v4 replacement for " + el.getAttribute("data-cut-replace") + " in my deck and show the swap with scrylens_show_swaps."));
  });
  root.querySelectorAll("[data-add-pick]").forEach((el) => {
    el.addEventListener("click", () => mcpBridge.sendMessage("I want to add " + el.getAttribute("data-add-pick") + " to my deck. Pick the best cut and show the swap with scrylens_show_swaps."));
  });
}

mcpBridge.init((data) => {
  state.data = data;
  render();
});
`;

export function readMcpUiResource(uri: string): {
  uri: string;
  mimeType: string;
  text: string;
  _meta: McpUiResourceSpec["_meta"];
} | null {
  switch (uri) {
    case UI_URI_CARDS:
      return {
        uri: UI_URI_CARDS,
        mimeType: MCP_APP_MIME,
        text: wrapHtml("ScryLens Card Grid", CARDS_CSS, CARDS_BODY, CARDS_JS),
        _meta: DEFAULT_UI_META,
      };
    case UI_URI_SWAPS:
      return {
        uri: UI_URI_SWAPS,
        mimeType: MCP_APP_MIME,
        text: wrapHtml("ScryLens Cut -> Add Swaps", SWAPS_CSS, SWAPS_BODY, SWAPS_JS),
        _meta: DEFAULT_UI_META,
      };
    case UI_URI_CARD:
      return {
        uri: UI_URI_CARD,
        mimeType: MCP_APP_MIME,
        text: wrapHtml("ScryLens Card Spotlight", CARD_CSS, CARD_BODY, CARD_JS),
        _meta: DEFAULT_UI_META,
      };
    case UI_URI_DECK_AUDIT:
      return {
        uri: UI_URI_DECK_AUDIT,
        mimeType: MCP_APP_MIME,
        text: wrapHtml("ScryLens Deck Audit & Combos", AUDIT_CSS, AUDIT_BODY, AUDIT_JS),
        _meta: DEFAULT_UI_META,
      };
    default:
      return null;
  }
}
