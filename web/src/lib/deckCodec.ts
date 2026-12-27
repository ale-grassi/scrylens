import type { SearchState, TabId, ViewMode } from "./types";

export const MAX_DECK_FRAGMENT_BYTES = 256 * 1024;

export const ROLE_TARGETS = [
  { key: "ramp", label: "Ramp", target: 8, blueOnly: false },
  { key: "spot_removal", label: "Spot Removal", target: 6, blueOnly: false },
  { key: "board_wipe", label: "Board Wipes", target: 3, blueOnly: false },
  { key: "stack_counters", label: "Counterspells", target: 3, blueOnly: true },
  { key: "graveyard_hate", label: "Graveyard Hate", target: 2, blueOnly: false },
] as const;

export const ROLE_LABELS: Record<string, string> = {
  draw_engine: "Draw Engines",
  draw_matters: "Draw Matters",
  second_draw_matters: "2nd-Draw Matters",
  own_draw_damage: "Own-Draw Damage",
  own_draw_board: "Own-Draw Board",
  opponent_draw_trigger: "Opp-Draw Triggers",
  token_producer: "Token Producers",
  token_payoff: "Token Payoffs",
  phasing_protection: "Phasing / Protection",
  lifegain: "Lifegain / Drain",
  self_life_loss: "Self Life Loss",
  ramp: "Ramp",
  spot_removal: "Spot Removal",
  board_wipe: "Board Wipes",
  stack_counters: "Counterspells",
  graveyard_hate: "Graveyard Hate",
};

export const CI_ALIAS_MAP: Record<string, string> = {
  C: "C", COLORLESS: "C", COLOURLESS: "C",
  W: "W", WHITE: "W", "MONO-WHITE": "W",
  U: "U", BLUE: "U", "MONO-BLUE": "U",
  B: "B", BLACK: "B", "MONO-BLACK": "B",
  R: "R", RED: "R", "MONO-RED": "R",
  G: "G", GREEN: "G", "MONO-GREEN": "G",
  AZORIUS: "WU", DIMIR: "UB", RAKDOS: "BR", GRUUL: "RG", SELESNYA: "WG",
  ORZHOV: "WB", SILVERQUILL: "WB", IZZET: "UR", PRISMARI: "UR",
  GOLGARI: "BG", WITHERBLOOM: "BG", BOROS: "WR", LOREHOLD: "WR", SIMIC: "UG", QUANDRIX: "UG",
  BANT: "WUG", BROKERS: "WUG", ESPER: "WUB", OBSCURA: "WUB", GRIXIS: "UBR", MAESTROS: "UBR",
  JUND: "BRG", RIVETEERS: "BRG", NAYA: "WRG", CABARETTI: "WRG",
  ABZAN: "WBG", JESKAI: "WUR", SULTAI: "UBG", MARDU: "WBR", TEMUR: "URG",
  GLINT: "UBRG", "GLINT-EYE": "UBRG", "SANS-WHITE": "UBRG", "NON-WHITE": "UBRG",
  DUNE: "WBRG", "DUNE-BROOD": "WBRG", "SANS-BLUE": "WBRG", "NON-BLUE": "WBRG",
  INK: "WURG", "INK-TREADER": "WURG", "SANS-BLACK": "WURG", "NON-BLACK": "WURG",
  WITCH: "WUBG", "WITCH-MAW": "WUBG", "SANS-RED": "WUBG", "NON-RED": "WUBG",
  YORE: "WUBR", "YORE-TILLER": "WUBR", "SANS-GREEN": "WUBR", "NON-GREEN": "WUBR",
  WUBRG: "WUBRG", "FIVE-COLOR": "WUBRG", "FIVE-COLOUR": "WUBRG", "5-COLOR": "WUBRG", "5C": "WUBRG", RAINBOW: "WUBRG", ALL: "WUBRG",
};

export const SEARCH_DEFAULTS: SearchState = {
  q: "",
  tags: [],
  any: [],
  like: [],
  rx: "",
  name: "",
  ci: "",
  mv: "",
  type: "",
  trig: "",
  sort: "rrf",
  noGc: false,
  noLands: false,
  newOnly: false,
  useDeck: false,
  boost: false,
};

export function cardKey(name: string): string {
  return String(name || "").split(" // ")[0].trim().toLowerCase();
}

export function smallImageUrl(url: string | null | undefined): string {
  if (!url) return "";
  return url.replace("/normal/", "/small/");
}

export function splitList(val: string | null | undefined, sep = ","): string[] {
  return String(val || "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function resolveCiAlias(raw: string): string {
  const clean = String(raw || "").trim().toUpperCase().replace(/\s+/g, "-");
  if (!clean) return "";
  if (clean in CI_ALIAS_MAP) return CI_ALIAS_MAP[clean];
  if (/^[WUBRG]+$/.test(clean)) {
    return ["W", "U", "B", "R", "G"].filter((c) => clean.includes(c)).join("");
  }
  return raw.trim();
}

export function formatChannelSummary(groups: string[] | null | undefined): string {
  if (!Array.isArray(groups) || !groups.length) return "";
  const map: Record<string, string> = { structured: "tags", concept: "concept", like: "similar", for_deck: "deck" };
  return `Matched: ${groups.map((g) => map[g] || g).join(" + ")}`;
}

export function validateRegex(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  try {
    new RegExp(trimmed, "i");
    return null;
  } catch (e) {
    return e instanceof Error ? `Invalid regex: ${e.message}` : "Invalid regex";
  }
}

export function readStateFromUrl(): {
  next: SearchState;
  explicitTab: TabId | null;
  simParam: string | null;
  viewParam: ViewMode | null;
} {
  const params = new URLSearchParams(window.location.search);
  const next: SearchState = { ...SEARCH_DEFAULTS };
  if (params.get("q")) next.q = params.get("q")!;
  if (params.get("tags")) next.tags = splitList(params.get("tags"), ",");
  if (params.get("any")) {
    next.any = splitList(params.get("any"), ";")
      .map((g) => splitList(g, ","))
      .filter((g) => g.length > 0);
  }
  if (params.get("like")) next.like = splitList(params.get("like"), ";");
  if (params.get("rx")) next.rx = params.get("rx")!;
  if (params.get("name")) next.name = params.get("name")!;
  if (params.get("ci")) next.ci = params.get("ci")!;
  if (params.get("mv")) next.mv = params.get("mv")!;
  if (params.get("type")) next.type = params.get("type")!;
  if (params.get("trig")) next.trig = params.get("trig")!;
  if (params.get("sort")) next.sort = params.get("sort")!;
  if (params.get("nogc") === "1") next.noGc = true;
  if (params.get("nolands") === "1") next.noLands = true;
  if (params.get("new") === "1") next.newOnly = true;
  if (params.get("deck") === "1") next.useDeck = true;
  if (params.get("boost") === "1") next.boost = true;

  const rawTab = params.get("tab");
  const explicitTab: TabId | null =
    rawTab === "discover" || rawTab === "similar" || rawTab === "deck" || rawTab === "tags" ? rawTab : null;
  const rawView = params.get("view");
  const viewParam: ViewMode | null = rawView === "list" || rawView === "grid" ? rawView : null;
  const simParam = params.get("sim");
  return { next, explicitTab, simParam, viewParam };
}

export function writeStateToUrl(
  state: SearchState,
  activeTab: TabId,
  viewMode: ViewMode,
  similarSeeds: string[],
  push = false
): void {
  const params = new URLSearchParams();
  if (activeTab !== "discover") params.set("tab", activeTab);
  if (state.q) params.set("q", state.q);
  if (state.tags.length) params.set("tags", state.tags.join(","));
  if (state.any.length) params.set("any", state.any.map((g) => g.join(",")).join(";"));
  if (state.like.length) params.set("like", state.like.join(";"));
  if (state.rx) params.set("rx", state.rx);
  if (state.name) params.set("name", state.name);
  if (state.ci) params.set("ci", state.ci);
  if (state.mv) params.set("mv", state.mv);
  if (state.type) params.set("type", state.type);
  if (state.trig) params.set("trig", state.trig);
  if (state.sort && state.sort !== "rrf") params.set("sort", state.sort);
  if (state.noGc) params.set("nogc", "1");
  if (state.noLands) params.set("nolands", "1");
  if (state.newOnly) params.set("new", "1");
  if (state.useDeck) params.set("deck", "1");
  if (state.boost) params.set("boost", "1");
  if (viewMode === "list") params.set("view", "list");
  if (activeTab === "similar" && similarSeeds.length) params.set("sim", similarSeeds.join(";"));

  const qs = params.toString();
  const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
  if (nextUrl === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
  try {
    if (push) window.history.pushState(null, "", nextUrl);
    else window.history.replaceState(null, "", nextUrl);
  } catch {
    // ignore
  }
}

export function clearDeckHashFromUrl(): void {
  if (window.location.hash.startsWith("#deck=")) {
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    } catch {
      // ignore
    }
  }
}

export async function encodeDeckFragment(deckText: string): Promise<string> {
  const raw = new TextEncoder().encode(deckText);
  if (raw.byteLength > MAX_DECK_FRAGMENT_BYTES) {
    throw new Error("Decklist exceeds 256 KB share limit.");
  }
  if (typeof CompressionStream === "undefined") {
    throw new Error("This browser does not support CompressionStream('deflate').");
  }
  const cs = new CompressionStream("deflate");
  const stream = new Blob([raw]).stream().pipeThrough(cs);
  const comp = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < comp.length; i += chunkSize) {
    bin += String.fromCharCode(...comp.subarray(i, i + chunkSize));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function decodeDeckFragment(b64url: string): Promise<string> {
  const pad = "=".repeat((4 - (b64url.length % 4)) % 4);
  const binStr = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
  const ds = new DecompressionStream("deflate");
  const reader = new Blob([bytes]).stream().pipeThrough(ds).getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > MAX_DECK_FRAGMENT_BYTES) {
      await reader.cancel();
      throw new Error("Deck URL fragment exceeds 256 KB safety limit.");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(totalBytes);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function downloadTextFile(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
