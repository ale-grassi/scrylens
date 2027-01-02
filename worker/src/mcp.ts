/**
 * Stateless MCP Streamable HTTP (2025-03-26) JSON-RPC 2.0 handler
 * exposing ScryLens Rust WASM card search, Synergy deck completion, December 2026
 * Commander Bracket & gap analysis, and 130k+ Commander Spellbook combos.
 */

import { resolveDeckInput } from "./deckUrl.ts";
import { EngineError, type ScrylensWasmEngine } from "./engine.ts";
import {
  MCP_APP_MIME,
  MCP_UI_EXTENSION_ID,
  MCP_UI_RESOURCES,
  readMcpUiResource,
  UI_URI_CARD,
  UI_URI_CARDS,
  UI_URI_DECK_AUDIT,
  UI_URI_SWAPS,
  uiToolMeta,
} from "./mcpApps.ts";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2026-01-26", "2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = {
  name: "scrylens",
  title: "ScryLens — MTG Commander Search, Synergy & Combos",
  version: "0.4.0",
};
const SERVER_INSTRUCTIONS =
  "Zero-install Magic: The Gathering Commander search engine over daily Scryfall Oracle Cards, Scryfall Functional Tags, " +
  "ScryLens v4 whole-deck Set Transformer AI, December 2026 Commander Bracket estimation, and 130k+ Commander Spellbook combos. " +
  "Prefer scrylens_upgrade for 1-shot deck upgrade audits (gaps + fixes + synergy + sleepers + cuts), scrylens_cuts to audit weakest fits & self-nonbos, " +
  "scrylens_discover for concept + whole-deck synergy searches, scrylens_gaps and scrylens_combos for deck audits, " +
  "scrylens_card_detail to verify full oracle text, and scrylens_show_swaps whenever presenting concrete Cut -> Add deck replacements " +
  "so interactive visual cards render directly in MCP Apps hosts. Color identities accept guild/shard/wedge names like 'esper', 'mardu', 'sultai', 'colorless'.";

export const MAX_TOP = 50;
export const DEFAULT_TOP = 15;
export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_CONCEPT_CHARS = 500;
export const MAX_SIMILAR_SEEDS = 12;
const MAX_MCP_BATCH = 8;

const DEFAULT_ALLOWED_MCP_ORIGINS = new Set([
  "https://scrylens.agras.si",
  "https://ale-grassi.github.io",
  "https://antigravity.google",
  "https://claude.ai",
  "https://chatgpt.com",
  "https://gemini.google.com",
]);

export const PUBLIC_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept",
};

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const READ_ONLY_NET_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const MCP_TOOLS = [
  {
    name: "scrylens_status",
    description:
      "Check ScryLens engine status, daily Scryfall card/tag counts, loaded Synergy model dimension/version, and Commander Spellbook combo snapshot date.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_discover",
    description:
      "Multi-channel RRF Commander card discovery fusing free-text concepts, Scryfall Oracle Tags, seed cards, and whole-deck ScryLens v4 collaborative fit. " +
      "Structured filters (tags, ci, mv_max, types) are strictly enforced by default. Use sort='sleeper' for hidden gems or sort='newest' for recent printings.",
    annotations: READ_ONLY_NET_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_CARDS),
    inputSchema: {
      type: "object",
      properties: {
        concept: { type: "string", maxLength: MAX_CONCEPT_CHARS, description: "Natural-language mechanics or rules text concept." },
        tags: { type: "array", items: { type: "string" }, description: "Required Scryfall Oracle Tags (AND)." },
        any_tags: { type: "array", items: { type: "string" }, description: "Match any of these Scryfall Oracle Tags (OR)." },
        not_tags: { type: "array", items: { type: "string" }, description: "Exclude cards with these Scryfall Oracle Tags." },
        like: { type: "array", items: { type: "string" }, maxItems: MAX_SIMILAR_SEEDS, description: "Seed card names for mechanical/tag cousins." },
        for_deck: { type: "string", description: "Pasted multi-line Commander decklist or public Archidekt URL for whole-deck Synergy matching." },
        ci: { type: "string", description: "Color identity filter (e.g. 'WUB', 'mardu', 'esper', 'colorless')." },
        mv_min: { type: "number", description: "Minimum mana value." },
        mv_max: { type: "number", description: "Maximum mana value." },
        card_types: { type: "array", items: { type: "string" }, description: "Include card types (e.g. ['creature', 'artifact', 'instant', 'permanent', 'noncreature'])." },
        not_types: { type: "array", items: { type: "string" }, description: "Exclude card types." },
        no_gc: { type: "boolean", description: "Exclude Commander Bracket Game Changers.", default: false },
        max_gc: { type: "integer", minimum: 0, maximum: 6, description: "Auto-enforce no_gc if for_deck already meets this Game Changer cap (e.g. 3 for Bracket 3)." },
        exclude_lands: { type: "boolean", description: "Exclude lands.", default: false },
        exclude_two_card_combos: { type: "boolean", description: "Hide cards that complete a 2-card Spellbook combo with for_deck.", default: false },
        exclude_all_combos: { type: "boolean", description: "Hide ALL 1-card-away exact Spellbook combo completers (2+ cards) before truncation.", default: false },
        previously_cut: { type: "array", items: { type: "string" }, maxItems: 200, description: "Card names previously cut or dismissed from this deck (excluded before top-K)." },
        apply_deck_guardrails: { type: "boolean", description: "Apply deterministic mechanical prerequisite & trigger-semantics guardrails (default true).", default: true },
        tactical_steer: { type: "number", minimum: -0.35, maximum: 0.75, default: 0, description: "ScryLens v4 Commander-CFG tactical steering (-0.20 commander staples, 0 balanced, +0.25 your 99 first, +0.50 deep 99 synergy)." },
        new_only: { type: "boolean", description: "Only first-time printings.", default: false },
        strict_structured: { type: "boolean", description: "Strictly enforce tags/types/MV constraints (default true).", default: true },
        sort: { type: "string", enum: ["rrf", "agreement", "sleeper", "newest", "mv"], default: "rrf" },
        top: { type: "integer", minimum: 1, maximum: MAX_TOP, default: DEFAULT_TOP },
      },
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_find",
    description:
      "Deterministic structured search over Scryfall Oracle Tags, trigger subjects ('you', 'opponent', 'any'), safe oracle regexes, mana value, and card types.",
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_CARDS),
    inputSchema: {
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string" }, description: "Required Scryfall Oracle Tags (AND)." },
        any_tags: { type: "array", items: { type: "string" }, description: "Match any of these Scryfall Oracle Tags (OR)." },
        not_tags: { type: "array", items: { type: "string" }, description: "Exclude these Scryfall Oracle Tags." },
        oracle_regex: { type: "string", maxLength: 120, description: "Short case-insensitive safe regex (max 120 chars, no nested quantifiers)." },
        trigger_subject: { type: "string", enum: ["you", "opponent", "any"], description: "Filter triggered abilities by trigger subject." },
        concept: { type: "string", maxLength: MAX_CONCEPT_CHARS, description: "Optional free-text relevance ranking over structured matches." },
        name_contains: { type: "string", maxLength: 100, description: "Case-insensitive substring match on card name." },
        ci: { type: "string", description: "Color identity filter (e.g. 'WBR', 'mardu', 'esper')." },
        mv_min: { type: "number" },
        mv_max: { type: "number" },
        card_types: { type: "array", items: { type: "string" } },
        not_types: { type: "array", items: { type: "string" } },
        no_gc: { type: "boolean", default: false },
        exclude_lands: { type: "boolean", default: false },
        sort: { type: "string", enum: ["edhrec", "relevance", "sleeper", "newest", "mv", "name"], default: "edhrec" },
        top: { type: "integer", minimum: 1, maximum: MAX_TOP, default: DEFAULT_TOP },
      },
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_similar",
    description: "Find mechanical and functional-tag cousins of one or more seed cards.",
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_CARDS),
    inputSchema: {
      type: "object",
      properties: {
        cards: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_SIMILAR_SEEDS, description: "Seed card names." },
        ci: { type: "string", description: "Color identity filter." },
        mv_max: { type: "number" },
        card_types: { type: "array", items: { type: "string" } },
        no_gc: { type: "boolean", default: false },
        top: { type: "integer", minimum: 1, maximum: MAX_TOP, default: DEFAULT_TOP },
      },
      required: ["cards"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_gaps",
    description:
      "Analyze a Commander decklist (pasted text or public Archidekt URL) for CR 702.124 legality, December 2026 Commander Bracket estimate (including Permanent Fast Mana Game Changers, MLD, and untruncated Spellbook 2-card combos), mana curve, lands + MDFCs, functional roles, and detected deck gaps.",
    annotations: READ_ONLY_NET_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_DECK_AUDIT),
    inputSchema: {
      type: "object",
      properties: {
        deck: { type: "string", description: "Pasted multi-line Commander decklist (Moxfield/Archidekt/MTGO/ManaBox/plain) or public Archidekt URL." },
      },
      required: ["deck"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_combos",
    description:
      "Scan a Commander decklist against 130,000+ Commander Spellbook combos to report exact in-deck combos, conditional combos, and 1-card-away combos with bracket tags, popularity, and salt.",
    annotations: READ_ONLY_NET_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_DECK_AUDIT),
    inputSchema: {
      type: "object",
      properties: {
        deck: { type: "string", description: "Pasted multi-line Commander decklist or public Archidekt URL." },
        limit: { type: "integer", minimum: 1, maximum: 60, default: 25, description: "Max combos returned per section." },
      },
      required: ["deck"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_tags",
    description: "Search Scryfall functional Oracle Tags by keyword to discover exact tag slugs for scrylens_find / scrylens_discover.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 100, description: "Keyword or partial tag slug (e.g. 'draw', 'reanimate', 'blink', 'ramp')." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_card_detail",
    description: "Verify full Scryfall oracle text, mana cost, color identity, type line, stats, EDHREC rank, Game Changer flag, and functional tags for a Commander-legal card.",
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_CARD),
    inputSchema: {
      type: "object",
      properties: {
        card: { type: "string", maxLength: 140, description: "Exact card name (or front face name for double-faced cards)." },
      },
      required: ["card"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_cuts",
    description:
      "Run ScryLens v4 amortized Leave-One-Out deck fit scoring + incumbent guardrail self-audit to identify self-nonbos (cards clashing with your commander or shell) and lowest-fit flex cut candidates while protecting unique spice, sole role providers, and combo pieces.",
    annotations: READ_ONLY_NET_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_DECK_AUDIT),
    inputSchema: {
      type: "object",
      properties: {
        deck: {
          type: "string",
          description: "Pasted multi-line Commander decklist or public Archidekt / Scryfall / MTGGoldfish / Deckstats / TappedOut / ScryLens share URL.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 40,
          default: 12,
          description: "Maximum top cut candidates to return.",
        },
      },
      required: ["deck"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_upgrade",
    description:
      "One-shot Commander deck upgrade bundle: runs gap & Bracket analysis, ScryLens v4 LOO cut & self-nonbo audit, targeted picks per detected gap, plus top whole-deck synergy, hidden-gem sleeper, and recent-release picks in a single tool call.",
    annotations: READ_ONLY_NET_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_DECK_AUDIT, { auxPaneTitle: "ScryLens Deck Workbench", tabKey: "resourceUri" }),
    inputSchema: {
      type: "object",
      properties: {
        deck: {
          type: "string",
          description: "Pasted multi-line Commander decklist or public Archidekt / Scryfall / MTGGoldfish / Deckstats / TappedOut / ScryLens share URL.",
        },
        per_gap: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "Upgrade picks per detected role gap." },
        top: { type: "integer", minimum: 1, maximum: 25, default: 10, description: "Top whole-deck ScryLens v4 picks." },
        no_gc: { type: "boolean", default: false, description: "Exclude Commander Bracket Game Changers." },
        max_gc: { type: "integer", minimum: 0, maximum: 6, description: "Auto-enforce no_gc if deck already meets this Game Changer cap (e.g. 3 for Bracket 3)." },
        tactical_steer: {
          type: "number",
          minimum: -0.35,
          maximum: 0.75,
          default: 0,
          description: "ScryLens v4 Match Focus (-0.20 commander staples, 0 balanced, +0.25 your 99 first, +0.50 deep 99 synergy).",
        },
        exclude_two_card_combos: { type: "boolean", default: false, description: "Hide cards that complete a 2-card Spellbook combo." },
      },
      required: ["deck"],
      additionalProperties: false,
    },
  },
  {
    name: "scrylens_show_swaps",
    description:
      "Render an interactive side-by-side Cut -> Add replacement card widget inside MCP Apps hosts (Claude, ChatGPT, VS Code, etc.) with real Scryfall artwork, mana/price deltas, oracle text, and Accept / Skip / Find Alternative actions. Call this whenever presenting concrete card replacements for a Commander deck.",
    annotations: READ_ONLY_ANNOTATIONS,
    _meta: uiToolMeta(UI_URI_SWAPS),
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", maxLength: 140, description: "Short heading (e.g. 'Recommended Swaps for Kaalia of the Vast')." },
        swaps: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          description: "Ordered list of concrete Cut -> Add card swaps.",
          items: {
            type: "object",
            properties: {
              cut: { type: "string", maxLength: 140, description: "Exact name of the card to cut." },
              add: { type: "string", maxLength: 140, description: "Exact name of the card to add." },
              reason: { type: "string", maxLength: 320, description: "Concise tactical reason for this replacement." },
              category: { type: "string", maxLength: 48, description: "Optional role label (e.g. 'Card Draw', 'Ramp', 'Finisher')." },
            },
            required: ["cut", "add", "reason"],
            additionalProperties: false,
          },
        },
      },
      required: ["swaps"],
      additionalProperties: false,
    },
  },
] as const;

const KNOWN_TOOL_NAMES = new Set<string>(MCP_TOOLS.map((t) => t.name));

export interface McpPromptSpec {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required?: boolean }>;
}

export const MCP_PROMPTS: readonly McpPromptSpec[] = [
  {
    name: "upgrade-deck",
    description: "Run a complete ScryLens v4 upgrade pass (gaps, cuts, self-nonbos, synergies) and present visual Cut -> Add swaps.",
    arguments: [
      { name: "deck", description: "Commander decklist text or public deck URL (Archidekt, Scryfall, MTGGoldfish, Deckstats, TappedOut, or ScryLens #deck=).", required: true },
      { name: "target_bracket", description: "Optional target Commander Bracket (1-5, default: match deck's current bracket)." },
      { name: "budget_eur", description: "Optional max card budget in EUR (e.g. '10')." },
    ],
  },
  {
    name: "find-cuts",
    description: "Audit a Commander deck for self-nonbos and weakest ScryLens v4 Leave-One-Out fits to trim cards down to 100.",
    arguments: [
      { name: "deck", description: "Commander decklist text or public deck URL.", required: true },
      { name: "cards_to_cut", description: "Number of cards to cut (default: 5)." },
    ],
  },
  {
    name: "bracket-audit",
    description: "Check December 2026 Commander Bracket compliance (Game Changers, fast mana, MLD, extra turns, 2-card combos) and propose bracket-safe swaps.",
    arguments: [
      { name: "deck", description: "Commander decklist text or public deck URL.", required: true },
      { name: "target_bracket", description: "Desired Commander Bracket level (e.g. '2' or '3')." },
    ],
  },
  {
    name: "combo-check",
    description: "Scan a Commander deck against 130,000+ Commander Spellbook combos (in-deck, conditional, and 1-card-away lines).",
    arguments: [
      { name: "deck", description: "Commander decklist text or public deck URL.", required: true },
    ],
  },
  {
    name: "budget-swaps",
    description: "Find affordable high-synergy replacements for the most expensive or clunkiest cards in a Commander deck.",
    arguments: [
      { name: "deck", description: "Commander decklist text or public deck URL.", required: true },
      { name: "max_card_eur", description: "Target price ceiling per replacement card in EUR (default: 3)." },
    ],
  },
] as const;

function renderPromptMessages(name: string, rawArgs: Record<string, unknown>): {
  description: string;
  messages: Array<{ role: "user"; content: { type: "text"; text: string } }>;
} {
  const deck = typeof rawArgs.deck === "string" ? rawArgs.deck.trim() : "";
  if (!deck) {
    throw new InvalidParamsError(`Prompt '${name}' requires a non-empty 'deck' argument.`);
  }
  switch (name) {
    case "upgrade-deck": {
      const bracket = typeof rawArgs.target_bracket === "string" && rawArgs.target_bracket.trim() ? ` Target Bracket: ${rawArgs.target_bracket.trim()}.` : "";
      const budget = typeof rawArgs.budget_eur === "string" && rawArgs.budget_eur.trim() ? ` Prefer cards under €${rawArgs.budget_eur.trim()}.` : "";
      return {
        description: "Full ScryLens v4 Commander upgrade workflow with visual swaps",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Run a complete Commander upgrade audit on the deck below.${bracket}${budget}\n` +
                `1. Call \`scrylens_upgrade\` with the deck (set \`max_gc: 3\` and \`exclude_two_card_combos: true\` if targeting Bracket 3 or lower).\n` +
                `2. Verify any non-obvious card interactions with \`scrylens_card_detail\`.\n` +
                `3. Conclude by calling \`scrylens_show_swaps\` with 5–8 concrete Cut -> Add replacements prioritized by self-nonbos, role gaps, and ScryLens v4 fit.\n\nDeck:\n${deck}`,
            },
          },
        ],
      };
    }
    case "find-cuts": {
      const n = typeof rawArgs.cards_to_cut === "string" && rawArgs.cards_to_cut.trim() ? rawArgs.cards_to_cut.trim() : "5";
      return {
        description: "ScryLens v4 Leave-One-Out cut audit & self-nonbo detector",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Help me cut ${n} cards from this Commander deck.\n` +
                `1. Call \`scrylens_cuts\` and \`scrylens_gaps\` on the deck.\n` +
                `2. Flag any incumbent self-nonbos first, then rank flex cuts by ScryLens v4 LOO fit while preserving unique engines, combo pieces, and sole role providers.\n` +
                `3. Explain each cut concisely with its role and curve impact.\n\nDeck:\n${deck}`,
            },
          },
        ],
      };
    }
    case "bracket-audit": {
      const target = typeof rawArgs.target_bracket === "string" && rawArgs.target_bracket.trim() ? rawArgs.target_bracket.trim() : "3";
      return {
        description: "December 2026 Commander Bracket compliance audit",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Audit this Commander deck for December 2026 Commander Bracket ${target} compliance.\n` +
                `1. Call \`scrylens_gaps\` and \`scrylens_combos\` on the deck.\n` +
                `2. List every Game Changer (including fast mana), MLD piece, extra-turn chain, or early 2-card infinite combo pushing it above Bracket ${target}.\n` +
                `3. Use \`scrylens_discover\` (with \`no_gc: true\` and \`exclude_two_card_combos: true\`) to find clean replacements and display them via \`scrylens_show_swaps\`.\n\nDeck:\n${deck}`,
            },
          },
        ],
      };
    }
    case "combo-check":
      return {
        description: "Commander Spellbook in-deck and 1-card-away combo report",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Scan this Commander deck for all Commander Spellbook combos.\n` +
                `1. Call \`scrylens_combos\` and \`scrylens_gaps\` on the deck.\n` +
                `2. Summarize active in-deck combos, conditional combos, and the cleanest 1-card-away combo lines (noting whether adding them changes the Bracket).\n\nDeck:\n${deck}`,
            },
          },
        ],
      };
    case "budget-swaps": {
      const cap = typeof rawArgs.max_card_eur === "string" && rawArgs.max_card_eur.trim() ? rawArgs.max_card_eur.trim() : "3";
      return {
        description: "Budget-friendly Commander deck upgrades",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text:
                `Find high-synergy budget upgrades (ideally under €${cap} each) for this Commander deck.\n` +
                `1. Call \`scrylens_upgrade\` and \`scrylens_cuts\` on the deck.\n` +
                `2. Also use \`scrylens_similar\` on any overpriced staples to surface budget mechanical equivalents.\n` +
                `3. Present the top 5 budget Cut -> Add replacements using \`scrylens_show_swaps\`.\n\nDeck:\n${deck}`,
            },
          },
        ],
      };
    }
    default:
      throw new InvalidParamsError(`Unknown prompt: ${name}`);
  }
}

export async function readBoundedJsonBody(request: Request, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const cl = request.headers.get("Content-Length");
  if (cl) {
    const parsedLen = Number(cl);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new EngineError(`Request body exceeds ${maxBytes} byte safety limit.`, 413);
    }
  }
  const reader = request.body?.getReader();
  if (!reader) {
    throw new EngineError("Missing JSON request body.", 400);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new EngineError(`Request body exceeds ${maxBytes} byte safety limit.`, 413);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  const text = new TextDecoder().decode(merged);
  try {
    return JSON.parse(text);
  } catch {
    throw new EngineError("Parse error: invalid JSON body", 400);
  }
}

export function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === "number" && Number.isFinite(val) ? Math.trunc(val) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function asStringArray(val: unknown, maxItems = 32): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out = val
    .slice(0, maxItems)
    .map((x) => String(x).trim())
    .filter(Boolean);
  return out.length > 0 ? out : undefined;
}

export function normalizeAnyTags(val: unknown): string[][] | undefined {
  if (!Array.isArray(val) || val.length === 0) return undefined;
  if (val.every((x) => typeof x === "string")) {
    const flat = asStringArray(val, 24);
    return flat ? [flat] : undefined;
  }
  const groups: string[][] = [];
  for (const item of val.slice(0, 8)) {
    if (Array.isArray(item)) {
      const grp = asStringArray(item, 24);
      if (grp) groups.push(grp);
    } else if (typeof item === "string" && item.trim()) {
      groups.push([item.trim()]);
    }
  }
  return groups.length > 0 ? groups : undefined;
}

export function normalizeConcept(val: unknown): string | undefined {
  if (typeof val !== "string") return undefined;
  const s = val.trim();
  if (!s) return undefined;
  if (s.length > MAX_CONCEPT_CHARS) {
    throw new InvalidParamsError(`concept exceeds ${MAX_CONCEPT_CHARS}-character limit.`);
  }
  return s;
}

function scryfallCardUrl(name: string, id?: string): string {
  if (id && id.length >= 32) {
    return `https://scryfall.com/card/${encodeURIComponent(id)}`;
  }
  return `https://scryfall.com/search?q=!${encodeURIComponent(`"${name}"`)}`;
}

function edhrecCardSlug(name: string): string {
  const front = name.split(" // ")[0];
  return front
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['",]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function slimHit(raw: Record<string, unknown>, fullDetail = false): Record<string, unknown> {
  const name = String(raw.name || "");
  const id = typeof raw.id === "string" ? raw.id : undefined;
  const oracleFull = String(raw.oracle ?? "");
  const oracle = fullDetail || oracleFull.length <= 260 ? oracleFull : `${oracleFull.slice(0, 257)}...`;
  const out: Record<string, unknown> = {
    name,
    mana_cost: raw.mana_cost ?? "",
    cmc: raw.cmc ?? 0,
    color_identity: raw.color_identity ?? "",
    type_line: raw.type_line ?? "",
    stats: raw.stats ?? "",
    edhrec_rank: raw.edhrec_rank ?? null,
    game_changer: Boolean(raw.game_changer),
    is_new_release: Boolean(raw.is_new_release),
    is_sleeper: Boolean(raw.is_sleeper),
    oracle,
  };
  if (fullDetail) {
    out.released_at = raw.released_at ?? "";
    out.scryfall_url = scryfallCardUrl(name, id);
    out.edhrec_url = `https://edhrec.com/cards/${edhrecCardSlug(name)}`;
  }
  if (raw.layout_label) out.layout_label = raw.layout_label;
  if (Array.isArray(raw.functional_tags) && raw.functional_tags.length > 0) {
    out.functional_tags = raw.functional_tags.slice(0, fullDetail ? 16 : 6);
  }
  for (const k of ["rrf_score", "sim", "relevance", "channel_groups", "two_card_combo_with", "guardrail_warnings", "why"]) {
    if (raw[k] !== undefined && raw[k] !== null) {
      out[k] = raw[k];
    }
  }
  return out;
}

function isAllowedMcpOrigin(origin: string, requestOrigin: string, extraAllowed?: string): boolean {
  if (origin === requestOrigin) return true;
  if (DEFAULT_ALLOWED_MCP_ORIGINS.has(origin)) return true;
  if (/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin)) return true;
  if (extraAllowed) {
    for (const entry of extraAllowed.split(",")) {
      const clean = entry.trim().replace(/\/+$/, "");
      if (clean && (clean === "*" || clean === origin)) return true;
    }
  }
  return false;
}

function mcpHeaders(origin: string | null, protocolVersion?: string): Record<string, string> {
  const hdrs: Record<string, string> = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Authorization",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
    "X-Content-Type-Options": "nosniff",
    "MCP-Protocol-Version": protocolVersion || DEFAULT_PROTOCOL_VERSION,
    Vary: "Origin",
  };
  if (origin) {
    hdrs["Access-Control-Allow-Origin"] = origin;
  }
  return hdrs;
}

export function uiHit(raw: Record<string, unknown>): Record<string, unknown> {
  const base = slimHit(raw, true);
  if (typeof raw.image_url === "string" && raw.image_url) base.image_url = raw.image_url;
  if (typeof raw.back_image_url === "string" && raw.back_image_url) base.back_image_url = raw.back_image_url;
  if (typeof raw.price_eur === "number" && Number.isFinite(raw.price_eur)) base.price_eur = raw.price_eur;
  if (typeof raw.price_usd === "number" && Number.isFinite(raw.price_usd)) base.price_usd = raw.price_usd;
  if (typeof raw.set === "string" && raw.set) base.set = raw.set;
  return base;
}

async function resolveArtMap(
  engine: ScrylensWasmEngine,
  cardNames: string[],
  waitUntil?: (p: Promise<unknown>) => void,
  maxCards = 18
): Promise<Record<string, string>> {
  const art: Record<string, string> = {};
  const seen = new Set<string>();
  for (const rawName of cardNames) {
    const nm = String(rawName || "").trim();
    if (!nm || seen.has(nm.toLowerCase())) continue;
    seen.add(nm.toLowerCase());
    if (Object.keys(art).length >= maxCards) break;
    try {
      const det = await engine.cardDetail(nm, waitUntil);
      if (typeof det.image_url === "string" && det.image_url) {
        art[nm] = det.image_url;
      }
    } catch {
      // Skip unindexed or custom card names
    }
  }
  return art;
}

interface ExecutedToolPayload {
  llm: Record<string, unknown>;
  ui?: Record<string, unknown>;
}

interface ToolExecOpts {
  waitUntil?: (p: Promise<unknown>) => void;
  moxfieldUserAgent?: string;
}

async function executeTool(
  engine: ScrylensWasmEngine,
  name: string,
  args: Record<string, unknown>,
  opts: ToolExecOpts = {}
): Promise<ExecutedToolPayload> {
  const { waitUntil, moxfieldUserAgent } = opts;
  const deckOpts = moxfieldUserAgent ? { moxfieldUserAgent } : undefined;
  switch (name) {
    case "scrylens_status": {
      await engine.ensureReady(waitUntil);
      return { llm: engine.getStatus() };
    }

    case "scrylens_discover": {
      const forDeckRaw = typeof args.for_deck === "string" ? args.for_deck : undefined;
      const forDeckText = forDeckRaw ? await resolveDeckInput(forDeckRaw, "for_deck", deckOpts) : undefined;
      const like = asStringArray(args.like, MAX_SIMILAR_SEEDS);
      const steerVal =
        typeof args.tactical_steer === "number" && Number.isFinite(args.tactical_steer)
          ? Math.max(-0.35, Math.min(0.75, args.tactical_steer))
          : undefined;
      const discoverReq = {
        concept: normalizeConcept(args.concept),
        tags: asStringArray(args.tags),
        any_tags: normalizeAnyTags(args.any_tags),
        not_tags: asStringArray(args.not_tags),
        like,
        for_deck_text: forDeckText,
        ci: typeof args.ci === "string" ? args.ci : undefined,
        mv_min: typeof args.mv_min === "number" && Number.isFinite(args.mv_min) ? args.mv_min : undefined,
        mv_max: typeof args.mv_max === "number" && Number.isFinite(args.mv_max) ? args.mv_max : undefined,
        card_types: asStringArray(args.card_types),
        not_types: asStringArray(args.not_types),
        no_gc: Boolean(args.no_gc),
        max_gc: typeof args.max_gc === "number" && Number.isFinite(args.max_gc) ? Math.max(0, Math.floor(args.max_gc)) : undefined,
        exclude_lands: args.exclude_lands === undefined ? undefined : Boolean(args.exclude_lands),
        exclude_two_card_combos: Boolean(args.exclude_two_card_combos),
        exclude_all_combos: Boolean(args.exclude_all_combos),
        previously_cut: asStringArray(args.previously_cut, 200),
        apply_deck_guardrails: args.apply_deck_guardrails === undefined ? true : Boolean(args.apply_deck_guardrails),
        synergy_cfg_gamma: steerVal,
        new_only: Boolean(args.new_only),
        strict_structured: args.strict_structured === undefined ? true : Boolean(args.strict_structured),
        sort: typeof args.sort === "string" ? args.sort : "rrf",
        top: clampInt(args.top, DEFAULT_TOP, 1, MAX_TOP),
      };
      const res = await engine.discover(discoverReq, waitUntil);
      const topArr = Array.isArray(res.top) ? (res.top as Record<string, unknown>[]) : [];
      const base = {
        total_matches: res.total_matches,
        shown: topArr.length,
        channel_groups: res.channel_groups,
        inferred_tags: res.inferred_tags,
        active_models: res.active_models,
      };
      const uiTitle = normalizeConcept(args.concept)
        ? `ScryLens v4 · "${normalizeConcept(args.concept)}"`
        : forDeckRaw
          ? "ScryLens v4 Deck Upgrades"
          : "ScryLens v4 Card Discovery";
      const uiInput: Record<string, unknown> = {
        ...(forDeckRaw ? { for_deck: forDeckRaw } : {}),
        ...(discoverReq.concept ? { concept: discoverReq.concept } : {}),
        ...(discoverReq.tags ? { tags: discoverReq.tags } : {}),
        ...(discoverReq.ci ? { ci: discoverReq.ci } : {}),
        ...(discoverReq.mv_max !== undefined ? { mv_max: discoverReq.mv_max } : {}),
        ...(discoverReq.no_gc ? { no_gc: true } : {}),
        ...(discoverReq.max_gc !== undefined ? { max_gc: discoverReq.max_gc } : {}),
        ...(discoverReq.exclude_lands !== undefined ? { exclude_lands: discoverReq.exclude_lands } : {}),
        ...(discoverReq.exclude_two_card_combos ? { exclude_two_card_combos: true } : {}),
        tactical_steer: steerVal ?? 0,
        sort: discoverReq.sort,
        top: discoverReq.top,
      };
      return {
        llm: { ...base, top: topArr.map((h) => slimHit(h, false)) },
        ui: { ...base, ui_kind: "discover", ui_title: uiTitle, ui_input: uiInput, top: topArr.map((h) => uiHit(h)) },
      };
    }

    case "scrylens_find": {
      const res = await engine.find(
        {
          tags: asStringArray(args.tags),
          any_tags: normalizeAnyTags(args.any_tags),
          not_tags: asStringArray(args.not_tags),
          oracle_regex: typeof args.oracle_regex === "string" ? args.oracle_regex : undefined,
          trigger_subject: typeof args.trigger_subject === "string" ? args.trigger_subject : undefined,
          concept: normalizeConcept(args.concept),
          name_contains: typeof args.name_contains === "string" ? args.name_contains.slice(0, 100) : undefined,
          ci: typeof args.ci === "string" ? args.ci : undefined,
          mv_min: typeof args.mv_min === "number" && Number.isFinite(args.mv_min) ? args.mv_min : undefined,
          mv_max: typeof args.mv_max === "number" && Number.isFinite(args.mv_max) ? args.mv_max : undefined,
          card_types: asStringArray(args.card_types),
          not_types: asStringArray(args.not_types),
          no_gc: Boolean(args.no_gc),
          exclude_lands: Boolean(args.exclude_lands),
          sort: typeof args.sort === "string" ? args.sort : "edhrec",
          top: clampInt(args.top, DEFAULT_TOP, 1, MAX_TOP),
        },
        waitUntil
      );
      const topArr = Array.isArray(res.top) ? (res.top as Record<string, unknown>[]) : [];
      return {
        llm: {
          total_matches: res.total_matches,
          shown: topArr.length,
          top: topArr.map((h) => slimHit(h, false)),
        },
        ui: {
          ui_kind: "find",
          ui_title: "ScryLens Structured Search",
          total_matches: res.total_matches,
          shown: topArr.length,
          top: topArr.map((h) => uiHit(h)),
        },
      };
    }

    case "scrylens_similar": {
      const cards = asStringArray(args.cards, MAX_SIMILAR_SEEDS);
      if (!cards || cards.length === 0) {
        throw new InvalidParamsError("`cards` must be a non-empty array of card names.");
      }
      const res = await engine.similar(
        {
          like: cards,
          ci: typeof args.ci === "string" ? args.ci : undefined,
          mv_max: typeof args.mv_max === "number" && Number.isFinite(args.mv_max) ? args.mv_max : undefined,
          card_types: asStringArray(args.card_types),
          no_gc: Boolean(args.no_gc),
          top: clampInt(args.top, DEFAULT_TOP, 1, MAX_TOP),
        },
        waitUntil
      );
      const topArr = Array.isArray(res.top) ? (res.top as Record<string, unknown>[]) : [];
      return {
        llm: {
          seeds: cards,
          shown: topArr.length,
          active_models: res.active_models,
          top: topArr.map((h) => slimHit(h, false)),
        },
        ui: {
          ui_kind: "similar",
          ui_title: `Similar to ${cards.join(", ")}`,
          seeds: cards,
          shown: topArr.length,
          active_models: res.active_models,
          top: topArr.map((h) => uiHit(h)),
        },
      };
    }

    case "scrylens_gaps": {
      const deckRaw = typeof args.deck === "string" ? args.deck : "";
      const deckText = await resolveDeckInput(deckRaw, "deck", deckOpts);
      const raw = await engine.gaps(deckText, waitUntil);
      const cmdrs = Array.isArray(raw.commanders) ? raw.commanders.map(String) : [];
      const ui_card_art = await resolveArtMap(engine, cmdrs, waitUntil, 6);
      return {
        llm: raw,
        ui: { ...raw, ui_kind: "gaps", ui_card_art },
      };
    }

    case "scrylens_combos": {
      const deckRaw = typeof args.deck === "string" ? args.deck : "";
      const deckText = await resolveDeckInput(deckRaw, "deck", deckOpts);
      const limit = clampInt(args.limit, 25, 1, 60);
      const raw = await engine.checkCombos(deckText, limit, waitUntil);
      const comboCardNames: string[] = [];
      for (const listKey of ["present", "conditional", "one_card_away"] as const) {
        const arr = Array.isArray(raw[listKey]) ? (raw[listKey] as Record<string, unknown>[]) : [];
        for (const item of arr.slice(0, 6)) {
          if (Array.isArray(item.cards)) {
            for (const cn of item.cards) comboCardNames.push(String(cn));
          }
        }
      }
      const ui_card_art = await resolveArtMap(engine, comboCardNames, waitUntil, 18);
      return {
        llm: raw,
        ui: { ...raw, ui_kind: "combos", ui_card_art },
      };
    }

    case "scrylens_cuts": {
      const deckRaw = typeof args.deck === "string" ? args.deck : "";
      const deckText = await resolveDeckInput(deckRaw, "deck", deckOpts);
      const limit = clampInt(args.limit, 12, 1, 40);
      const [cutsRes, gapsRes] = await Promise.all([
        engine.deckCuts(deckText, limit, waitUntil),
        engine.gaps(deckText, waitUntil),
      ]);
      const cmdrs = Array.isArray(gapsRes.commanders) ? gapsRes.commanders.map(String) : [];
      const ui_card_art = await resolveArtMap(engine, cmdrs, waitUntil, 6);
      const slimCuts = {
        commanders: cmdrs,
        color_identity: gapsRes.color_identity,
        model_loaded: cutsRes.model_loaded,
        total_scored: cutsRes.total_scored,
        self_nonbo_count: cutsRes.self_nonbo_count,
        self_nonbos: cutsRes.self_nonbos,
        top_cuts: cutsRes.top_cuts,
      };
      return {
        llm: slimCuts,
        ui: { ...gapsRes, ...slimCuts, ui_kind: "cuts", ui_card_art },
      };
    }

    case "scrylens_upgrade": {
      const deckRaw = typeof args.deck === "string" ? args.deck.trim() : "";
      // Support manual Antigravity aux_pane open with `{}` gracefully
      if (!deckRaw) {
        const msg = "Paste a Commander decklist or Archidekt / Scryfall / MTGGoldfish / Deckstats / TappedOut URL in chat to run a ScryLens v4 upgrade audit.";
        return {
          llm: { ready: true, message: msg },
          ui: { ui_kind: "audit_empty", message: msg },
        };
      }
      const deckText = await resolveDeckInput(deckRaw, "deck", deckOpts);
      const perGap = clampInt(args.per_gap, 5, 1, 10);
      const topN = clampInt(args.top, 10, 1, 25);
      const noGc = Boolean(args.no_gc);
      const maxGc = typeof args.max_gc === "number" && Number.isFinite(args.max_gc) ? Math.max(0, Math.floor(args.max_gc)) : undefined;
      const exclTwoCard = Boolean(args.exclude_two_card_combos);
      const steerVal =
        typeof args.tactical_steer === "number" && Number.isFinite(args.tactical_steer)
          ? Math.max(-0.35, Math.min(0.75, args.tactical_steer))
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

      // Fetch targeted gap fixes for the top 4 gaps that carry a query spec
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
          // Skip gap query if tag missing
        }
      }

      const synTop = Array.isArray(synRes.top) ? (synRes.top as Record<string, unknown>[]) : [];
      const slTop = Array.isArray(sleeperRes.top) ? (sleeperRes.top as Record<string, unknown>[]) : [];
      const newTop = Array.isArray(newestRes.top) ? (newestRes.top as Record<string, unknown>[]) : [];
      const cmdrs = Array.isArray(gapsRes.commanders) ? gapsRes.commanders.map(String) : [];
      const ui_card_art = await resolveArtMap(engine, cmdrs, waitUntil, 6);

      const llmPayload = {
        commanders: cmdrs,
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
      };
      return {
        llm: llmPayload,
        ui: {
          ...gapsRes,
          self_nonbos: cutsRes.self_nonbos,
          top_cuts: cutsRes.top_cuts,
          synergy_picks: synTop.map((h) => uiHit(h)),
          ui_kind: "upgrade",
          ui_card_art,
        },
      };
    }

    case "scrylens_tags": {
      const query = typeof args.query === "string" ? args.query.slice(0, 100) : "";
      const limit = clampInt(args.limit, 20, 1, 50);
      const list = await engine.tags(query, limit, waitUntil);
      return { llm: { query, tags: list } };
    }

    case "scrylens_card_detail": {
      const card = typeof args.card === "string" ? args.card.trim().slice(0, 140) : "";
      if (!card) throw new InvalidParamsError("`card` must be a non-empty card name.");
      const raw = await engine.cardDetail(card, waitUntil);
      return { llm: slimHit(raw, true), ui: uiHit(raw) };
    }

    case "scrylens_show_swaps": {
      const rawSwaps = Array.isArray(args.swaps) ? args.swaps : [];
      if (rawSwaps.length === 0 || rawSwaps.length > 12) {
        throw new InvalidParamsError("`swaps` must contain between 1 and 12 { cut, add, reason } entries.");
      }
      const title =
        typeof args.title === "string" && args.title.trim()
          ? args.title.trim().slice(0, 140)
          : "Recommended Commander Deck Swaps";

      const resolvedUi: Record<string, unknown>[] = [];
      const resolvedLlm: Record<string, unknown>[] = [];
      for (const item of rawSwaps) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          throw new InvalidParamsError("Each swap entry must be an object with cut, add, and reason.");
        }
        const rec = item as Record<string, unknown>;
        const cutName = typeof rec.cut === "string" ? rec.cut.trim().slice(0, 140) : "";
        const addName = typeof rec.add === "string" ? rec.add.trim().slice(0, 140) : "";
        const reason = typeof rec.reason === "string" ? rec.reason.trim().slice(0, 320) : "";
        const category = typeof rec.category === "string" ? rec.category.trim().slice(0, 48) : "";
        if (!cutName || !addName || !reason) {
          throw new InvalidParamsError("Each swap requires non-empty `cut`, `add`, and `reason` strings.");
        }
        const lookupOrFallback = async (cardName: string): Promise<{ ui: Record<string, unknown>; unresolved?: boolean }> => {
          try {
            const raw = await engine.cardDetail(cardName, waitUntil);
            return { ui: uiHit(raw) };
          } catch {
            return {
              unresolved: true,
              ui: {
                name: cardName,
                mana_cost: "",
                cmc: null,
                color_identity: "",
                type_line: "Unresolved card name — check spelling",
                oracle: "Card not found in local Scryfall Commander index.",
              },
            };
          }
        };
        const [cutRes, addRes] = await Promise.all([lookupOrFallback(cutName), lookupOrFallback(addName)]);
        const cutUi = cutRes.ui;
        const addUi = addRes.ui;
        resolvedUi.push({ cut: cutUi, add: addUi, reason, ...(category ? { category } : {}) });
        resolvedLlm.push({
          cut: cutUi.name,
          cut_mv: cutUi.cmc,
          ...(cutRes.unresolved ? { cut_unresolved: true } : {}),
          add: addUi.name,
          add_mv: addUi.cmc,
          ...(addRes.unresolved ? { add_unresolved: true } : {}),
          ...(category ? { category } : {}),
          reason,
        });
      }
      return {
        llm: { title, swap_count: resolvedLlm.length, swaps: resolvedLlm },
        ui: { title, swaps: resolvedUi },
      };
    }

    default:
      throw new InvalidParamsError(`Unknown tool: ${name}`);
  }
}

async function handleJsonRpcMessage(
  msg: JsonRpcRequest,
  engine: ScrylensWasmEngine,
  opts: ToolExecOpts = {}
): Promise<{ response: JsonRpcResponse | null; negotiatedProtocol?: string }> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return {
      response: {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      },
    };
  }
  // Strict JSON-RPC 2.0 envelope validation (M5)
  if (msg.jsonrpc !== "2.0") {
    return {
      response: {
        jsonrpc: "2.0",
        id: typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null,
        error: { code: -32600, message: "Invalid Request: missing or unsupported jsonrpc='2.0'" },
      },
    };
  }
  // JSON-RPC responses sent by client have no method -> 202 accepted, no reply (M5)
  if (msg.method === undefined && ("result" in msg || "error" in msg)) {
    return { response: null };
  }
  if (typeof msg.method !== "string" || !msg.method) {
    return {
      response: {
        jsonrpc: "2.0",
        id: typeof msg.id === "string" || typeof msg.id === "number" ? msg.id : null,
        error: { code: -32600, message: "Invalid JSON-RPC request: missing method" },
      },
    };
  }

  // Per JSON-RPC 2.0 & MCP 2025-03-26: ANY message without `id` is a notification -> NEVER reply (202)
  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
  if (!hasId || msg.method.startsWith("notifications/")) {
    return { response: null };
  }
  const id = msg.id ?? null;

  switch (msg.method) {
    case "initialize": {
      const reqVer = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : DEFAULT_PROTOCOL_VERSION;
      return {
        negotiatedProtocol: protocolVersion,
        response: {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
              prompts: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              extensions: {
                [MCP_UI_EXTENSION_ID]: {
                  mimeTypes: [MCP_APP_MIME],
                },
              },
            },
            serverInfo: SERVER_INFO,
            instructions: SERVER_INSTRUCTIONS,
          },
        },
      };
    }

    case "ping": {
      return { response: { jsonrpc: "2.0", id, result: {} } };
    }

    case "tools/list": {
      return {
        response: {
          jsonrpc: "2.0",
          id,
          result: { tools: MCP_TOOLS },
        },
      };
    }

    case "prompts/list": {
      return {
        response: {
          jsonrpc: "2.0",
          id,
          result: { prompts: MCP_PROMPTS },
        },
      };
    }

    case "prompts/get": {
      const pName = typeof msg.params?.name === "string" ? msg.params.name.trim() : "";
      const pArgs =
        msg.params?.arguments && typeof msg.params.arguments === "object" && !Array.isArray(msg.params.arguments)
          ? (msg.params.arguments as Record<string, unknown>)
          : {};
      try {
        const result = renderPromptMessages(pName, pArgs);
        return { response: { jsonrpc: "2.0", id, result } };
      } catch (err) {
        return {
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: String((err as Error)?.message || err) },
          },
        };
      }
    }

    case "resources/list": {
      return {
        response: {
          jsonrpc: "2.0",
          id,
          result: { resources: MCP_UI_RESOURCES },
        },
      };
    }

    case "resources/read": {
      const uri = typeof msg.params?.uri === "string" ? msg.params.uri.trim() : "";
      const res = uri ? readMcpUiResource(uri) : null;
      if (!res) {
        return {
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32002, message: `Resource not found: ${uri || "(empty)"}` },
          },
        };
      }
      return {
        response: {
          jsonrpc: "2.0",
          id,
          result: { contents: [res] },
        },
      };
    }

    case "tools/call": {
      const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
      if (!toolName || !KNOWN_TOOL_NAMES.has(toolName)) {
        return {
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown or missing tool: ${toolName || "(empty)"}` },
          },
        };
      }
      const rawArgs = msg.params?.arguments;
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        return {
          response: {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Tool `arguments` must be a JSON object." },
          },
        };
      }
      const toolArgs = (rawArgs as Record<string, unknown> | undefined) ?? {};
      try {
        const { llm, ui } = await executeTool(engine, toolName, toolArgs, opts);
        // Lean JSON in `content` for model context; full artwork/price payload in `structuredContent` (per MCP Apps 2026-01-26) + `_meta.scrylens_ui`!
        return {
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(llm) }],
              ...(ui ? { structuredContent: ui, _meta: { scrylens_ui: ui } } : {}),
              isError: false,
            },
          },
        };
      } catch (err) {
        if (err instanceof InvalidParamsError) {
          return {
            response: {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: err.message },
            },
          };
        }
        const message = String((err as Error)?.message || err);
        return {
          response: {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Error: ${message}` }],
              isError: true,
            },
          },
        };
      }
    }

    default: {
      return {
        response: {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        },
      };
    }
  }
}

export async function handleMcpRequest(
  request: Request,
  engine: ScrylensWasmEngine,
  opts?: { allowedOrigins?: string; waitUntil?: (p: Promise<unknown>) => void; moxfieldUserAgent?: string }
): Promise<Response> {
  const reqOrigin = new URL(request.url).origin;
  const suppliedOrigin = request.headers.get("Origin");
  if (suppliedOrigin && !isAllowedMcpOrigin(suppliedOrigin, reqOrigin, opts?.allowedOrigins)) {
    return new Response(
      JSON.stringify({ error: "Forbidden Origin for MCP endpoint" }),
      {
        status: 403,
        headers: { "Content-Type": "application/json", "X-Content-Type-Options": "nosniff", Vary: "Origin" },
      }
    );
  }
  const reqProto = request.headers.get("MCP-Protocol-Version") || undefined;
  const effProto = reqProto && SUPPORTED_PROTOCOL_VERSIONS.has(reqProto) ? reqProto : DEFAULT_PROTOCOL_VERSION;
  const hdrs = mcpHeaders(suppliedOrigin, effProto);
  const execOpts: ToolExecOpts = { waitUntil: opts?.waitUntil, moxfieldUserAgent: opts?.moxfieldUserAgent };

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: hdrs });
  }
  if (request.method === "DELETE" || request.method === "GET") {
    // Stateless Streamable HTTP MCP server does not support GET SSE streams or DELETE sessions -> 405 (M5)
    return new Response(
      JSON.stringify({
        error: "Method Not Allowed — send MCP JSON-RPC 2.0 requests via POST /mcp",
      }),
      {
        status: 405,
        headers: {
          ...hdrs,
          Allow: "POST, OPTIONS",
          "Content-Type": "application/json",
        },
      }
    );
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { ...hdrs, Allow: "POST, OPTIONS" },
    });
  }

  let body: unknown;
  try {
    body = await readBoundedJsonBody(request, MAX_JSON_BODY_BYTES);
  } catch (err) {
    if (err instanceof EngineError && err.status === 413) {
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: err.message } }),
        { status: 413, headers: { ...hdrs, "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON body" },
      }),
      {
        status: 400,
        headers: { ...hdrs, "Content-Type": "application/json" },
      }
    );
  }

  if (Array.isArray(body)) {
    if (body.length === 0) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: empty JSON-RPC batch" },
        }),
        { status: 400, headers: { ...hdrs, "Content-Type": "application/json" } }
      );
    }
    if (body.length > MAX_MCP_BATCH) {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: `Invalid Request: batch exceeds limit of ${MAX_MCP_BATCH} items` },
        }),
        { status: 400, headers: { ...hdrs, "Content-Type": "application/json" } }
      );
    }
    const responses: JsonRpcResponse[] = [];
    let protoOut = effProto;
    for (const item of body) {
      const { response, negotiatedProtocol } = await handleJsonRpcMessage(item as JsonRpcRequest, engine, execOpts);
      if (negotiatedProtocol) protoOut = negotiatedProtocol;
      if (response !== null) responses.push(response);
    }
    const finalHdrs = mcpHeaders(suppliedOrigin, protoOut);
    if (responses.length === 0) {
      return new Response(null, { status: 202, headers: finalHdrs });
    }
    return new Response(JSON.stringify(responses), {
      status: 200,
      headers: { ...finalHdrs, "Content-Type": "application/json" },
    });
  }

  const { response, negotiatedProtocol } = await handleJsonRpcMessage(body as JsonRpcRequest, engine, execOpts);
  const finalHdrs = mcpHeaders(suppliedOrigin, negotiatedProtocol || effProto);
  if (response === null) {
    return new Response(null, { status: 202, headers: finalHdrs });
  }
  return new Response(JSON.stringify(response), {
    status: 200,
    headers: { ...finalHdrs, "Content-Type": "application/json" },
  });
}
