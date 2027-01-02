import type { Currency, SearchState, TabId, ViewMode } from "./types";

export const MAX_DECK_FRAGMENT_BYTES = 256 * 1024;

export const ROLE_TARGETS = [
  { key: "ramp", label: "Ramp", target: 8, blueOnly: false },
  { key: "draw_engine", label: "Card Draw", target: 8, blueOnly: false },
  { key: "spot_removal", label: "Spot Removal", target: 6, blueOnly: false },
  { key: "board_wipe", label: "Board Wipes", target: 3, blueOnly: false },
  { key: "stack_counters", label: "Counterspells", target: 3, blueOnly: true },
  { key: "graveyard_hate", label: "Graveyard Hate", target: 2, blueOnly: false },
] as const;

export const ROLE_LABELS: Record<string, string> = {
  draw_engine: "Card Draw",
  draw_matters: "Draw Payoffs",
  second_draw_matters: "2nd-Draw Payoffs",
  own_draw_damage: "Draw-to-Damage",
  own_draw_board: "Draw-to-Tokens",
  opponent_draw_trigger: "Punish Opponent Draw",
  token_producer: "Token Makers",
  token_payoff: "Token Payoffs",
  phasing_protection: "Phasing & Protection",
  lifegain: "Lifegain & Drain",
  self_life_loss: "Life Payment",
  ramp: "Ramp",
  spot_removal: "Spot Removal",
  board_wipe: "Board Wipes",
  stack_counters: "Counterspells",
  graveyard_hate: "Graveyard Hate",
};

export const GAP_TITLES: Record<string, string> = {
  own_draw_payoffs: "Thin Draw Payoffs",
  draw_engine_with_damage: "Add Draw Engines with Board Impact",
  token_payoffs: "Few Token Payoffs",
  board_wipes: "Light on Board Wipes",
  graveyard_hate: "Light on Graveyard Hate",
  four_drop_crowding: "Crowded 4-Mana Slot",
  ramp: "Light on Ramp",
  spot_removal: "Light on Spot Removal",
  stack_counters: "Light on Counterspells",
  lifegain_offset: "Heavy Self Life Loss",
  game_changers_over_cap: "Bracket 4 Game Changer Count",
  low_lands: "Low Land Count",
  tapped_lands: "Many Always-Tapped Lands",
};

/** Exact hypergeometric probability P(X >= k) of drawing at least k successes in n draws from population N with K successes. */
export function hypergeomAtLeast(N: number, K: number, n: number, k: number): number {
  if (k <= 0) return 1;
  if (N <= 0 || K < k || n < k) return 0;
  const logComb = (a: number, b: number): number => {
    if (b < 0 || b > a) return -Infinity;
    let res = 0;
    const m = Math.min(b, a - b);
    for (let i = 1; i <= m; i++) {
      res += Math.log(a - m + i) - Math.log(i);
    }
    return res;
  };
  const denom = logComb(N, n);
  let prob = 0;
  const maxX = Math.min(K, n);
  for (let x = k; x <= maxX; x++) {
    if (n - x > N - K) continue;
    prob += Math.exp(logComb(K, x) + logComb(N - K, n - x) - denom);
  }
  return Math.max(0, Math.min(1, prob));
}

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
  notTags: [],
  like: [],
  edhrec: [],
  rx: "",
  name: "",
  ci: "",
  ciFilter: "",
  ciMode: "",
  colors: "",
  colorMode: "",
  mvMin: "",
  mv: "",
  usdMin: "",
  usdMax: "",
  eurMin: "",
  eurMax: "",
  rarities: [],
  notRarities: [],
  notOracle: [],
  anyOracle: [],
  keywords: [],
  notKeywords: [],
  sets: [],
  notSets: [],
  isCommander: null,
  isPartner: null,
  isMdfc: null,
  isDfc: null,
  isTransform: null,
  isReprint: null,
  powerMin: "",
  powerMax: "",
  toughMin: "",
  toughMax: "",
  type: "",
  notTypes: [],
  typeTerms: [],
  notTypeTerms: [],
  anyTypeTerms: [],
  trig: "",
  releasedAfter: "",
  releasedBefore: "",
  lens: "ai",
  sort: "rrf",
  noGc: false,
  noLands: true,
  no2c: false,
  noAllCombos: false,
  newOnly: false,
  noPop: false,
  useDeck: true,
  boost: false,
  cfgGamma: 0,
};

export const EXCLUDABLE_TYPES = [
  "creature",
  "artifact",
  "enchantment",
  "instant",
  "sorcery",
  "planeswalker",
  "land",
] as const;

export function parseFiniteNumber(raw: string | null | undefined): number | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function sanitizeNumParam(raw: string | null | undefined, { min = -99 }: { min?: number } = {}): string {
  const n = parseFiniteNumber(raw);
  if (n === null || n < min) return "";
  return String(n);
}

export function sanitizeIsoDate(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return "";
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1993 || y > 2100) return "";
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return "";
  return s;
}

export function cardKey(name: string): string {
  return String(name || "").split(" // ")[0].trim().toLowerCase();
}

export function smallImageUrl(url: string | null | undefined): string {
  if (!url) return "";
  return url.replace("/normal/", "/small/");
}

export function largeImageUrl(url: string | null | undefined): string {
  if (!url) return "";
  return url.replace("/normal/", "/large/").replace("/small/", "/large/");
}

export function splitList(val: string | null | undefined, sep = ","): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(val || "").split(sep)) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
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

export function colorIdentityWithin(cardCi: string, deckCi: string): boolean {
  const d = (deckCi || "").toUpperCase();
  for (const ch of (cardCi || "").toUpperCase()) {
    if ("WUBRG".includes(ch) && !d.includes(ch)) return false;
  }
  return true;
}

export function formatCurrencyAmount(val: number, currency: Currency, { wholeIfLarge = false } = {}): string {
  const sym = currency === "usd" ? "$" : "€";
  if (wholeIfLarge && val >= 100) {
    return `${sym}${Math.round(val).toLocaleString()}`;
  }
  return `${sym}${val.toFixed(2)}`;
}

export function cardPriceValue(
  card: { price_usd?: number | null; price_eur?: number | null },
  currency: Currency
): number | null {
  const primary = currency === "usd" ? card.price_usd : card.price_eur;
  if (primary != null && Number.isFinite(primary) && primary > 0) return primary;
  return null;
}

export function formatCardPrice(
  card: { price_usd?: number | null; price_eur?: number | null },
  currency: Currency
): string {
  const primary = currency === "usd" ? card.price_usd : card.price_eur;
  if (primary != null && Number.isFinite(primary) && primary > 0) {
    return formatCurrencyAmount(primary, currency);
  }
  const fallbackCurrency: Currency = currency === "usd" ? "eur" : "usd";
  const fallback = fallbackCurrency === "usd" ? card.price_usd : card.price_eur;
  if (fallback != null && Number.isFinite(fallback) && fallback > 0) {
    return formatCurrencyAmount(fallback, fallbackCurrency);
  }
  return "";
}

export function formatChannelSummary(groups: string[] | null | undefined): string {
  if (!Array.isArray(groups) || !groups.length) return "";
  const map: Record<string, string> = {
    structured: "Tag Match",
    concept: "Effect Match",
    like: "Similar",
    for_deck: "ScryLens AI",
    edhrec: "EDHREC",
  };
  return groups.map((g) => map[g] || g).join(" + ");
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
  legacyTagsOpen: boolean;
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
  if (params.get("not_tags")) next.notTags = splitList(params.get("not_tags"), ",");
  if (params.get("like")) next.like = splitList(params.get("like"), ";");
  if (params.get("edh")) next.edhrec = splitList(params.get("edh"), ";").slice(0, 4);
  if (params.get("rx")) next.rx = params.get("rx")!;
  if (params.get("name")) next.name = params.get("name")!;
  if (params.get("ci")) next.ci = params.get("ci")!;
  if (params.get("idf")) next.ciFilter = params.get("idf")!;
  if (params.get("idm")) next.ciMode = params.get("idm")!;
  if (params.get("c")) next.colors = params.get("c")!;
  if (params.get("cm")) next.colorMode = params.get("cm")!;
  next.mvMin = sanitizeNumParam(params.get("mv_min"), { min: 0 });
  next.mv = sanitizeNumParam(params.get("mv"), { min: 0 });
  next.usdMin = sanitizeNumParam(params.get("usd_min"), { min: 0 });
  next.usdMax = sanitizeNumParam(params.get("usd_max"), { min: 0 });
  next.eurMin = sanitizeNumParam(params.get("eur_min"), { min: 0 });
  next.eurMax = sanitizeNumParam(params.get("eur_max"), { min: 0 });
  if (params.get("r")) next.rarities = splitList(params.get("r"), ",");
  if (params.get("not_r")) next.notRarities = splitList(params.get("not_r"), ",");
  if (params.get("not_o")) next.notOracle = splitList(params.get("not_o"), ";");
  if (params.get("any_o")) {
    next.anyOracle = splitList(params.get("any_o"), ";")
      .map((g) => splitList(g, "|"))
      .filter((g) => g.length > 0);
  }
  if (params.get("kw")) next.keywords = splitList(params.get("kw"), ",");
  if (params.get("not_kw")) next.notKeywords = splitList(params.get("not_kw"), ",");
  if (params.get("set")) next.sets = splitList(params.get("set"), ",");
  if (params.get("not_set")) next.notSets = splitList(params.get("not_set"), ",");
  if (params.get("cmdr") === "1") next.isCommander = true;
  else if (params.get("cmdr") === "0") next.isCommander = false;
  if (params.get("partner") === "1") next.isPartner = true;
  else if (params.get("partner") === "0") next.isPartner = false;
  if (params.get("mdfc") === "1") next.isMdfc = true;
  else if (params.get("mdfc") === "0") next.isMdfc = false;
  if (params.get("dfc") === "1") next.isDfc = true;
  else if (params.get("dfc") === "0") next.isDfc = false;
  if (params.get("xform") === "1") next.isTransform = true;
  else if (params.get("xform") === "0") next.isTransform = false;
  if (params.get("reprint") === "1") next.isReprint = true;
  else if (params.get("reprint") === "0") next.isReprint = false;
  next.powerMin = sanitizeNumParam(params.get("pmin"));
  next.powerMax = sanitizeNumParam(params.get("pmax"));
  next.toughMin = sanitizeNumParam(params.get("tmin"));
  next.toughMax = sanitizeNumParam(params.get("tmax"));
  if (params.get("type")) next.type = params.get("type")!;
  if (params.get("not_types")) next.notTypes = splitList(params.get("not_types"), ",");
  if (params.get("tterms")) next.typeTerms = splitList(params.get("tterms"), ",");
  if (params.get("not_tterms")) next.notTypeTerms = splitList(params.get("not_tterms"), ",");
  if (params.get("any_t")) {
    next.anyTypeTerms = splitList(params.get("any_t"), ";")
      .map((g) => splitList(g, ","))
      .filter((g) => g.length > 0);
  }
  if (params.get("trig")) next.trig = params.get("trig")!;
  next.releasedAfter = sanitizeIsoDate(params.get("after"));
  next.releasedBefore = sanitizeIsoDate(params.get("before"));
  if (params.get("sort")) next.sort = params.get("sort")!;
  const rawLens = params.get("lens");
  if (rawLens === "ai" || rawLens === "edhrec" || rawLens === "sleeper" || rawLens === "newest") {
    next.lens = rawLens;
  } else if (next.sort === "sleeper") {
    next.lens = "sleeper";
    next.sort = "rrf";
  } else if (params.get("new") === "1" && (next.sort === "newest" || !params.get("sort"))) {
    next.lens = "newest";
    if (next.sort === "newest") next.sort = "rrf";
  } else if (next.edhrec.length > 0) {
    next.lens = "edhrec";
  }
  if (params.get("nogc") === "1") next.noGc = true;
  if (params.get("nolands") === "0") next.noLands = false;
  else if (params.get("nolands") === "1") next.noLands = true;
  if (params.get("no2c") === "1") next.no2c = true;
  if (params.get("noallc") === "1") next.noAllCombos = true;
  if (params.get("new") === "1") next.newOnly = true;
  if (params.get("nopop") === "1") next.noPop = true;
  next.useDeck = params.get("deck") !== "0";
  if (params.get("boost") === "1") next.boost = true;
  const rawSteer = parseFiniteNumber(params.get("steer"));
  if (rawSteer !== null) {
    next.cfgGamma = Math.round(Math.max(-0.35, Math.min(0.75, rawSteer)) * 100) / 100;
  }

  const rawTab = params.get("tab");
  const explicitTab: TabId | null =
    rawTab === "home"
      ? "home"
      : rawTab === "overview" || rawTab === "deck"
      ? "overview"
      : rawTab === "cards"
      ? "cards"
      : rawTab === "combos"
      ? "combos"
      : rawTab === "upgrades" || rawTab === "discover" || rawTab === "similar" || rawTab === "tags"
      ? "upgrades"
      : null;
  const legacyTagsOpen = rawTab === "tags";
  const rawView = params.get("view");
  const viewParam: ViewMode | null = rawView === "list" || rawView === "grid" ? rawView : null;
  const simParam = params.get("sim");
  return { next, explicitTab, legacyTagsOpen, simParam, viewParam };
}

export function writeStateToUrl(
  state: SearchState,
  activeTab: TabId,
  viewMode: ViewMode,
  _similarSeeds: string[] = [],
  push = false
): void {
  const params = new URLSearchParams();
  if (activeTab !== "home") params.set("tab", activeTab);
  if (state.q) params.set("q", state.q);
  if (state.tags.length) params.set("tags", state.tags.join(","));
  if (state.any.length) params.set("any", state.any.map((g) => g.join(",")).join(";"));
  if (state.notTags.length) params.set("not_tags", state.notTags.join(","));
  if (state.like.length) params.set("like", state.like.join(";"));
  if (state.edhrec.length) params.set("edh", state.edhrec.join(";"));
  if (state.rx) params.set("rx", state.rx);
  if (state.name) params.set("name", state.name);
  if (state.ciFilter) params.set("idf", state.ciFilter);
  if (state.ciMode) params.set("idm", state.ciMode);
  if (state.colors) params.set("c", state.colors);
  if (state.colorMode) params.set("cm", state.colorMode);
  if (state.mvMin) params.set("mv_min", state.mvMin);
  if (state.mv) params.set("mv", state.mv);
  if (state.usdMin) params.set("usd_min", state.usdMin);
  if (state.usdMax) params.set("usd_max", state.usdMax);
  if (state.eurMin) params.set("eur_min", state.eurMin);
  if (state.eurMax) params.set("eur_max", state.eurMax);
  if (state.rarities.length) params.set("r", state.rarities.join(","));
  if (state.notRarities.length) params.set("not_r", state.notRarities.join(","));
  if (state.notOracle.length) params.set("not_o", state.notOracle.join(";"));
  if (state.anyOracle.length) params.set("any_o", state.anyOracle.map((g) => g.join("|")).join(";"));
  if (state.keywords.length) params.set("kw", state.keywords.join(","));
  if (state.notKeywords.length) params.set("not_kw", state.notKeywords.join(","));
  if (state.sets.length) params.set("set", state.sets.join(","));
  if (state.notSets.length) params.set("not_set", state.notSets.join(","));
  if (state.isCommander !== null) params.set("cmdr", state.isCommander ? "1" : "0");
  if (state.isPartner !== null) params.set("partner", state.isPartner ? "1" : "0");
  if (state.isMdfc !== null) params.set("mdfc", state.isMdfc ? "1" : "0");
  if (state.isDfc !== null) params.set("dfc", state.isDfc ? "1" : "0");
  if (state.isTransform !== null) params.set("xform", state.isTransform ? "1" : "0");
  if (state.isReprint !== null) params.set("reprint", state.isReprint ? "1" : "0");
  if (state.powerMin) params.set("pmin", state.powerMin);
  if (state.powerMax) params.set("pmax", state.powerMax);
  if (state.toughMin) params.set("tmin", state.toughMin);
  if (state.toughMax) params.set("tmax", state.toughMax);
  if (state.type) params.set("type", state.type);
  if (state.notTypes.length) params.set("not_types", state.notTypes.join(","));
  if (state.typeTerms.length) params.set("tterms", state.typeTerms.join(","));
  if (state.notTypeTerms.length) params.set("not_tterms", state.notTypeTerms.join(","));
  if (state.anyTypeTerms.length) {
    params.set("any_t", state.anyTypeTerms.map((g) => g.join(",")).join(";"));
  }
  if (state.trig) params.set("trig", state.trig);
  if (state.releasedAfter) params.set("after", state.releasedAfter);
  if (state.releasedBefore) params.set("before", state.releasedBefore);
  if (state.lens && state.lens !== "ai") params.set("lens", state.lens);
  if (state.sort && state.sort !== "rrf") params.set("sort", state.sort);
  if (state.noGc) params.set("nogc", "1");
  if (!state.noLands) params.set("nolands", "0");
  if (state.no2c) params.set("no2c", "1");
  if (state.noAllCombos) params.set("noallc", "1");
  if (state.newOnly) params.set("new", "1");
  if (state.noPop) params.set("nopop", "1");
  if (!state.useDeck) params.set("deck", "0");
  if (state.boost) params.set("boost", "1");
  if (state.cfgGamma && Math.abs(state.cfgGamma) >= 0.01) {
    params.set("steer", String(Math.round(state.cfgGamma * 100) / 100));
  }
  if (viewMode === "list") params.set("view", "list");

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
