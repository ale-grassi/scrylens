import {
  EXCLUDABLE_TYPES,
  resolveCiAlias,
  sanitizeIsoDate,
  sanitizeNumParam,
  SEARCH_DEFAULTS,
} from "@/lib/deckCodec";
import { edhrecSpecsMatch, MAX_EDHREC_PAGES } from "@/lib/edhrec";
import type { SearchState } from "@/lib/types";

export const CARD_TYPE_SLUGS = [
  "permanent",
  "creature",
  "instant",
  "sorcery",
  "artifact",
  "enchantment",
  "planeswalker",
  "land",
  "noncreature",
] as const;

export const RARITY_SLUGS = ["common", "uncommon", "rare", "mythic"] as const;

const RARITY_ALIAS_MAP: Record<string, (typeof RARITY_SLUGS)[number]> = {
  c: "common",
  common: "common",
  u: "uncommon",
  uncommon: "uncommon",
  r: "rare",
  rare: "rare",
  m: "mythic",
  mythic: "mythic",
};

export const SORT_ALIASES: Record<string, string> = {
  scrylens: "rrf",
  synergy: "rrf",
  ai: "rrf",
  rrf: "rrf",
  best: "rrf",
  rare: "sleeper",
  gems: "sleeper",
  sleeper: "sleeper",
  underplayed: "sleeper",
  new: "newest",
  newest: "newest",
  recent: "newest",
  released: "newest",
  mv: "mv",
  cmc: "mv",
  mana: "mv",
  price: "price_eur",
  cheapest: "price_eur",
  budget: "price_eur",
  eur: "price_eur",
  usd: "price_usd",
  edhrec: "rrf",
  agreement: "agreement",
  multi: "agreement",
};

export interface SyntaxExample {
  syntax: string;
  description: string;
  group: "scryfall" | "scrylens";
}

export const QUERY_SYNTAX_EXAMPLES: SyntaxExample[] = [
  { syntax: "t:creature mv<=3", description: "Card type & max mana value", group: "scryfall" },
  { syntax: "eur<=5 r:rare", description: "Budget price (eur<= / usd<=) & rarity", group: "scryfall" },
  { syntax: "c:u id<=ub", description: "Card colors (c:, c=, c<=) or identity", group: "scryfall" },
  { syntax: "otag:draw-engine", description: "Require a Scryfall functional tag", group: "scryfall" },
  { syntax: "-t:land -otag:tutor", description: "Exclude lands, card types, or tags", group: "scryfall" },
  { syntax: 'o:"second card" -o:"enters tapped"', description: "Include or exclude oracle text (or o:/regex/)", group: "scryfall" },
  { syntax: "(t:angel OR t:demon) kw:flying", description: "OR groups & keyword / canonical set filter (kw:, e:)", group: "scryfall" },
  { syntax: "is:mdfc is:commander is:partner", description: "MDFCs, legal commanders, partners, or DFCs (is:dfc / is:transform)", group: "scryfall" },
  { syntax: "pow>=4 tou>=4", description: "Minimum creature power or toughness", group: "scryfall" },
  { syntax: "is:firstprint -is:gamechanger", description: "First printings only, no Game Changers", group: "scryfall" },
  { syntax: 'similar:"Rhystic Study"', description: "Mechanically similar cards (AI)", group: "scrylens" },
  { syntax: "edhrec:commander", description: "Blend live EDHREC picks (or edhrec:tags/wheels)", group: "scrylens" },
  { syntax: "-is:combo trigger:opponent", description: "Hide 2-card combos / filter trigger subject", group: "scrylens" },
];

function quoteIfNeeded(val: string, alwaysQuote = false): string {
  const clean = val.trim().replace(/"/g, "");
  if (!clean) return "";
  if (alwaysQuote || /[\s():;]/.test(clean)) {
    return `"${clean}"`;
  }
  return clean;
}

export function formatSimilarToken(cardName: string): string {
  const clean = cardName.trim().replace(/"/g, "");
  return clean ? `similar:"${clean}"` : "";
}

/**
 * Formats all active filter/search terms in a `SearchState` into a single Scryfall-style query string,
 * including `-t:land` whenever `noLands` is enabled so every filter is visible and editable 1-to-1.
 */
export function formatUnifiedQuery(
  s: SearchState,
  opts: { commanderEdhrecSpec?: string } = {}
): string {
  const parts: string[] = [];
  const commanderSpec = opts.commanderEdhrecSpec || "";

  for (const card of s.like) {
    const tok = formatSimilarToken(card);
    if (tok) parts.push(tok);
  }
  if (s.type) {
    parts.push(`t:${s.type}`);
  }
  for (const tt of s.typeTerms || []) {
    parts.push(`t:${quoteIfNeeded(tt)}`);
  }
  if (s.noLands && s.type !== "land" && !s.notTypes.includes("land")) {
    parts.push("-t:land");
  }
  for (const nt of s.notTypes) {
    parts.push(`-t:${nt}`);
  }
  for (const ntt of s.notTypeTerms || []) {
    parts.push(`-t:${quoteIfNeeded(ntt)}`);
  }
  for (const grp of s.anyTypeTerms || []) {
    if (grp.length === 1) parts.push(`t:${quoteIfNeeded(grp[0])}`);
    else if (grp.length > 1) parts.push(`(${grp.map((t) => `t:${quoteIfNeeded(t)}`).join(" OR ")})`);
  }
  for (const kw of s.keywords || []) {
    parts.push(`kw:${quoteIfNeeded(kw)}`);
  }
  for (const nkw of s.notKeywords || []) {
    parts.push(`-kw:${quoteIfNeeded(nkw)}`);
  }
  for (const sc of s.sets || []) {
    parts.push(`e:${sc.toLowerCase()}`);
  }
  for (const nsc of s.notSets || []) {
    parts.push(`-e:${nsc.toLowerCase()}`);
  }
  if (s.isCommander === true) parts.push("is:commander");
  else if (s.isCommander === false) parts.push("-is:commander");
  if (s.isPartner === true) parts.push("is:partner");
  else if (s.isPartner === false) parts.push("-is:partner");
  if (s.isMdfc === true) parts.push("is:mdfc");
  else if (s.isMdfc === false) parts.push("-is:mdfc");
  if (s.isDfc === true) parts.push("is:dfc");
  else if (s.isDfc === false) parts.push("-is:dfc");
  if (s.isTransform === true) parts.push("is:transform");
  else if (s.isTransform === false) parts.push("-is:transform");
  if (s.isReprint === true) parts.push("is:reprint");
  else if (s.isReprint === false && !s.newOnly) parts.push("-is:reprint");
  if (s.mvMin && s.mv && s.mvMin === s.mv) {
    parts.push(`mv=${s.mv}`);
  } else {
    if (s.mvMin) parts.push(`mv>=${s.mvMin}`);
    if (s.mv) parts.push(`mv<=${s.mv}`);
  }
  if (s.eurMin && s.eurMax && s.eurMin === s.eurMax) {
    parts.push(`eur=${s.eurMax}`);
  } else {
    if (s.eurMin) parts.push(`eur>=${s.eurMin}`);
    if (s.eurMax) parts.push(`eur<=${s.eurMax}`);
  }
  if (s.usdMin && s.usdMax && s.usdMin === s.usdMax) {
    parts.push(`usd=${s.usdMax}`);
  } else {
    if (s.usdMin) parts.push(`usd>=${s.usdMin}`);
    if (s.usdMax) parts.push(`usd<=${s.usdMax}`);
  }
  if (s.colors) {
    const op = s.colorMode === "exact" ? "=" : s.colorMode === "subset" ? "<=" : ":";
    parts.push(`c${op}${s.colors.toLowerCase()}`);
  }
  if (s.ciFilter) {
    const op = s.ciMode === "exact" ? "=" : "<=";
    parts.push(`id${op}${s.ciFilter.toLowerCase()}`);
  }
  for (const r of s.rarities) {
    parts.push(`r:${r}`);
  }
  for (const nr of s.notRarities) {
    parts.push(`-r:${nr}`);
  }
  if (s.powerMin && s.powerMax && s.powerMin === s.powerMax) {
    parts.push(`pow=${s.powerMin}`);
  } else {
    if (s.powerMin) parts.push(`pow>=${s.powerMin}`);
    if (s.powerMax) parts.push(`pow<=${s.powerMax}`);
  }
  if (s.toughMin && s.toughMax && s.toughMin === s.toughMax) {
    parts.push(`tou=${s.toughMin}`);
  } else {
    if (s.toughMin) parts.push(`tou>=${s.toughMin}`);
    if (s.toughMax) parts.push(`tou<=${s.toughMax}`);
  }
  for (const tag of s.tags) {
    parts.push(`otag:${tag}`);
  }
  for (const grp of s.any) {
    if (grp.length === 1) {
      parts.push(`otag:${grp[0]}`);
    } else if (grp.length > 1) {
      parts.push(`(${grp.map((t) => `otag:${t}`).join(" OR ")})`);
    }
  }
  for (const nt of s.notTags) {
    parts.push(`-otag:${nt}`);
  }
  if (s.name) {
    parts.push(`name:${quoteIfNeeded(s.name)}`);
  }
  if (s.rx) {
    parts.push(`o:/${s.rx.replace(/\//g, "\\/")}/`);
  }
  for (const no of s.notOracle) {
    parts.push(`-o:${quoteIfNeeded(no, true)}`);
  }
  for (const grp of s.anyOracle || []) {
    if (grp.length === 1) parts.push(`o:${quoteIfNeeded(grp[0], true)}`);
    else if (grp.length > 1) parts.push(`(${grp.map((x) => `o:${quoteIfNeeded(x, true)}`).join(" OR ")})`);
  }
  if (s.trig) {
    parts.push(`trigger:${s.trig}`);
  }
  if (s.releasedAfter) {
    parts.push(`date>=${s.releasedAfter}`);
  }
  if (s.releasedBefore) {
    parts.push(`date<=${s.releasedBefore}`);
  }
  if (s.newOnly) {
    parts.push("is:firstprint");
  }
  if (s.noGc) {
    parts.push("-is:gamechanger");
  }
  if (s.noAllCombos) {
    parts.push("-is:anycombo");
  } else if (s.no2c) {
    parts.push("-is:combo");
  }
  for (const spec of s.edhrec) {
    if (commanderSpec && edhrecSpecsMatch(spec, commanderSpec)) {
      parts.push("edhrec:commander");
    } else {
      parts.push(`edhrec:${quoteIfNeeded(spec)}`);
    }
  }
  if (s.q.trim()) {
    parts.push(s.q.trim());
  }

  return parts.join(" ");
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function addUnique(arr: string[], val: string): void {
  const v = val.trim();
  if (!v) return;
  const low = v.toLowerCase();
  if (!arr.some((x) => x.toLowerCase() === low)) {
    arr.push(v);
  }
}

const VALID_TYPES = new Set<string>(CARD_TYPE_SLUGS);
const VALID_EXCLUDABLE_TYPES = new Set<string>(EXCLUDABLE_TYPES);

/**
 * Parses a Scryfall-style unified search string into a `SearchState`.
 * Preserves non-text ranking preferences (`sort`, `boost`, `noPop`, `useDeck`) from `base`
 * unless explicitly overridden by operators in `raw`.
 */
export function parseUnifiedQuery(
  raw: string,
  base: SearchState,
  opts: { commanderEdhrecSpec?: string } = {}
): SearchState {
  const commanderSpec = opts.commanderEdhrecSpec || "";
  const next: SearchState = {
    ...SEARCH_DEFAULTS,
    tags: [],
    any: [],
    notTags: [],
    like: [],
    edhrec: [],
    notTypes: [],
    typeTerms: [],
    notTypeTerms: [],
    anyTypeTerms: [],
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
    ci: base.ci,
    lens: base.lens,
    sort: base.sort,
    noLands: false,
    noPop: base.noPop,
    useDeck: base.useDeck,
    boost: base.boost,
    cfgGamma: base.cfgGamma,
  };

  let src = raw.trim();
  if (!src) return next;

  /** Split `inner` on top-level ` OR ` tokens while respecting double/single quotes. */
  const splitOrClauses = (inner: string): string[] => {
    const out: string[] = [];
    let cur = "";
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
        continue;
      }
      if (
        (ch === " " || ch === "\t") &&
        /^[\s]+OR[\s]+/i.test(inner.slice(i))
      ) {
        const m = inner.slice(i).match(/^[\s]+OR[\s]+/i)!;
        if (cur.trim()) out.push(cur.trim());
        cur = "";
        i += m[0].length - 1;
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  };

  // 1. Extract parenthesized OR groups (and negated `-(... OR ...)`)
  src = src.replace(/(-?)\(([^()]+)\)/g, (full, negPrefix: string, inner: string) => {
    const pieces = splitOrClauses(inner);
    if (pieces.length < 2) return full;
    const isNegGroup = negPrefix === "-";
    // Try OR tag group
    if (pieces.every((p) => /^(?:otag|tag|oracletag|function):([a-z0-9_-]+)$/i.test(p))) {
      const slugs = pieces.map((p) => p.slice(p.indexOf(":") + 1).toLowerCase());
      if (isNegGroup) {
        for (const sl of slugs) addUnique(next.notTags, sl);
      } else {
        next.any.push(slugs);
      }
      return " ";
    }
    // Try OR type/subtype group (supports quoted multi-word types like t:"time lord")
    if (pieces.every((p) => /^(?:t|type):(?:"([^"]+)"|'([^']+)'|([a-z0-9'-]{2,32}))$/i.test(p))) {
      const terms = pieces.map((p) => unquote(p.slice(p.indexOf(":") + 1)).toLowerCase()).filter(Boolean);
      if (terms.length >= 2) {
        if (isNegGroup) {
          for (const tm of terms) {
            if (tm === "land") next.noLands = true;
            else if (VALID_EXCLUDABLE_TYPES.has(tm)) addUnique(next.notTypes, tm);
            else addUnique(next.notTypeTerms, tm);
          }
        } else {
          next.anyTypeTerms.push(terms);
        }
        return " ";
      }
    }
    // Try OR oracle phrase group
    if (pieces.every((p) => /^(?:o|oracle):(?:"([^"]+)"|'([^']+)'|([^\s]+))$/i.test(p))) {
      const phrases = pieces.map((p) => unquote(p.slice(p.indexOf(":") + 1))).filter(Boolean);
      if (phrases.length >= 2) {
        if (isNegGroup) {
          for (const ph of phrases) addUnique(next.notOracle, ph);
        } else {
          next.anyOracle.push(phrases);
        }
        return " ";
      }
    }
    return full;
  });

  // 2. Extract oracle regex: o:/pattern/ or oracle:/pattern/
  src = src.replace(/(?:^|\s)(?:o|oracle):\/((?:\\\/|[^/])+)\//gi, (_full, pattern: string) => {
    next.rx = pattern.replace(/\\\//g, "/").trim();
    return " ";
  });

  // 3. Extract quoted similar:/like: tokens FIRST so trailing concept words stay in `q`
  src = src.replace(/(?:^|\s)(?:similar|like):(?:"([^"]+)"|'([^']+)')/gi, (_full, q1: string, q2: string) => {
    addUnique(next.like, q1 || q2 || "");
    return " ";
  });

  // 4. Extract structured operator tokens (quoted or single-token values)
  // Matches: optional `-`, key, comparator (`<=`, `>=`, `<`, `>`, `=`, `:`), and quoted or non-space value
  const opRe =
    /(?:^|\s)(-?)(t|type|otag|tag|oracletag|function|kw|keyword|e|set|edition|mv|cmc|eur|usd|r|rarity|c|color|id|identity|pow|power|tou|toughness|name|n|o|oracle|is|trigger|trig|date|year|edhrec|sort|order|include)(<=|>=|<|>|=|:)(?:"([^"]+)"|'([^']+)'|([^\s]+))/gi;

  src = src.replace(
    opRe,
    (
      full,
      neg: string,
      rawKey: string,
      op: string,
      q1: string | undefined,
      q2: string | undefined,
      bare: string | undefined
    ) => {
      const key = rawKey.toLowerCase();
      const val = unquote(q1 ?? q2 ?? bare ?? "");
      if (!val) return full;
      const valLow = val.toLowerCase();
      const isNeg = neg === "-";

      switch (key) {
        case "t":
        case "type": {
          if (isNeg) {
            if (valLow === "land") {
              next.noLands = true;
              return " ";
            }
            if (VALID_EXCLUDABLE_TYPES.has(valLow)) {
              addUnique(next.notTypes, valLow);
              return " ";
            }
            if (/^[a-z0-9' -]{2,40}$/.test(valLow)) {
              addUnique(next.notTypeTerms, valLow);
              return " ";
            }
            return full;
          }
          if (VALID_TYPES.has(valLow)) {
            if (!next.type) {
              next.type = valLow;
            } else if (next.type !== valLow) {
              addUnique(next.typeTerms, valLow);
            }
            if (valLow === "land") next.noLands = false;
            return " ";
          }
          if (/^[a-z0-9' -]{2,40}$/.test(valLow)) {
            addUnique(next.typeTerms, valLow);
            return " ";
          }
          return full;
        }

        case "kw":
        case "keyword": {
          if (isNeg) addUnique(next.notKeywords, valLow);
          else addUnique(next.keywords, valLow);
          return " ";
        }

        case "e":
        case "set":
        case "edition": {
          if (!/^[a-z0-9]{2,8}$/i.test(valLow)) return full;
          if (isNeg) addUnique(next.notSets, valLow);
          else addUnique(next.sets, valLow);
          return " ";
        }

        case "otag":
        case "tag":
        case "oracletag":
        case "function": {
          if (isNeg) {
            addUnique(next.notTags, valLow);
          } else {
            addUnique(next.tags, valLow);
          }
          return " ";
        }

        case "mv":
        case "cmc": {
          const num = Number(val);
          if (!Number.isFinite(num) || num < 0) return full;
          if (op === "<=") next.mv = sanitizeNumParam(String(num), { min: 0 });
          else if (op === "<") next.mv = sanitizeNumParam(String(Math.max(0, num - 1)), { min: 0 });
          else if (op === ">=") next.mvMin = sanitizeNumParam(String(num), { min: 0 });
          else if (op === ">") next.mvMin = sanitizeNumParam(String(num + 1), { min: 0 });
          else {
            const s = sanitizeNumParam(String(num), { min: 0 });
            next.mvMin = s;
            next.mv = s;
          }
          return " ";
        }

        case "eur":
        case "usd": {
          if (isNeg) return full;
          const num = Number(val);
          if (!Number.isFinite(num) || num < 0) return full;
          const setMin = (v: number) => {
            const s = sanitizeNumParam(String(Math.round(v * 100) / 100), { min: 0 });
            if (key === "eur") next.eurMin = s;
            else next.usdMin = s;
          };
          const setMax = (v: number) => {
            const s = sanitizeNumParam(String(Math.max(0, Math.round(v * 100) / 100)), { min: 0 });
            if (key === "eur") next.eurMax = s;
            else next.usdMax = s;
          };
          if (op === "<=") setMax(num);
          else if (op === "<") setMax(Math.max(0, num - 0.01));
          else if (op === ">=") setMin(num);
          else if (op === ">") setMin(num + 0.01);
          else {
            setMin(num);
            setMax(num);
          }
          return " ";
        }

        case "r":
        case "rarity": {
          const canon = RARITY_ALIAS_MAP[valLow];
          if (!canon) return full;
          const idx = RARITY_SLUGS.indexOf(canon);
          if (isNeg) {
            addUnique(next.notRarities, canon);
            return " ";
          }
          if (op === ">=" || op === ">") {
            const start = op === ">" ? idx + 1 : idx;
            for (const r of RARITY_SLUGS.slice(start)) addUnique(next.rarities, r);
          } else if (op === "<=" || op === "<") {
            const end = op === "<" ? idx : idx + 1;
            for (const r of RARITY_SLUGS.slice(0, end)) addUnique(next.rarities, r);
          } else {
            addUnique(next.rarities, canon);
          }
          return " ";
        }

        case "c":
        case "color": {
          if (isNeg) return full;
          const resolved = resolveCiAlias(val);
          if (!resolved || !/^(?:C|[WUBRG]+)$/.test(resolved)) return full;
          next.colors = resolved;
          next.colorMode = op === "=" ? "exact" : op === "<=" || op === "<" ? "subset" : "at_least";
          return " ";
        }

        case "id":
        case "identity": {
          if (isNeg) return full;
          const resolved = resolveCiAlias(val);
          if (!resolved || !/^(?:C|[WUBRG]+)$/.test(resolved)) return full;
          next.ciFilter = resolved;
          next.ciMode = op === "=" ? "exact" : "subset";
          return " ";
        }

        case "pow":
        case "power": {
          const num = Number(val);
          if (!Number.isFinite(num)) return full;
          if (op === "<=") next.powerMax = sanitizeNumParam(String(num));
          else if (op === "<") next.powerMax = sanitizeNumParam(String(num - 1));
          else if (op === ">=") next.powerMin = sanitizeNumParam(String(num));
          else if (op === ">") next.powerMin = sanitizeNumParam(String(num + 1));
          else {
            const s = sanitizeNumParam(String(num));
            next.powerMin = s;
            next.powerMax = s;
          }
          return " ";
        }

        case "tou":
        case "toughness": {
          const num = Number(val);
          if (!Number.isFinite(num)) return full;
          if (op === "<=") next.toughMax = sanitizeNumParam(String(num));
          else if (op === "<") next.toughMax = sanitizeNumParam(String(num - 1));
          else if (op === ">=") next.toughMin = sanitizeNumParam(String(num));
          else if (op === ">") next.toughMin = sanitizeNumParam(String(num + 1));
          else {
            const s = sanitizeNumParam(String(num));
            next.toughMin = s;
            next.toughMax = s;
          }
          return " ";
        }

        case "name":
        case "n": {
          if (isNeg) return full;
          next.name = val;
          return " ";
        }

        case "o":
        case "oracle": {
          if (isNeg) {
            addUnique(next.notOracle, val);
            return " ";
          }
          // Escape plain Scryfall oracle text literal (e.g. o:"draw a card" or o:flying) into regex
          const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          next.rx = next.rx ? `${next.rx}.*${escaped}` : escaped;
          return " ";
        }

        case "is": {
          if (valLow === "new" || valLow === "firstprint") {
            next.newOnly = !isNeg;
            return " ";
          }
          if (valLow === "gc" || valLow === "gamechanger" || valLow === "game-changer") {
            if (isNeg) {
              next.noGc = true;
              return " ";
            }
            return full;
          }
          if (valLow === "anycombo" || valLow === "allcombos" || valLow === "all-combos") {
            if (isNeg) {
              next.noAllCombos = true;
              next.no2c = true;
              return " ";
            }
            return full;
          }
          if (valLow === "combo" || valLow === "2cardcombo" || valLow === "2-card-combo") {
            if (isNeg) {
              next.no2c = true;
              return " ";
            }
            return full;
          }
          if (valLow === "lands" || valLow === "land") {
            next.noLands = isNeg;
            return " ";
          }
          if (valLow === "commander" || valLow === "cmdr") {
            next.isCommander = !isNeg;
            return " ";
          }
          if (valLow === "partner") {
            next.isPartner = !isNeg;
            return " ";
          }
          if (valLow === "mdfc" || valLow === "mdfc-land") {
            next.isMdfc = !isNeg;
            if (!isNeg) next.noLands = false;
            return " ";
          }
          if (valLow === "transform") {
            next.isTransform = !isNeg;
            return " ";
          }
          if (valLow === "dfc" || valLow === "doublefaced") {
            next.isDfc = !isNeg;
            return " ";
          }
          if (valLow === "reprint") {
            if (isNeg) {
              next.newOnly = true;
              next.isReprint = false;
            } else {
              next.isReprint = true;
            }
            return " ";
          }
          return full;
        }

        case "include": {
          if (valLow === "lands" || valLow === "land") {
            next.noLands = false;
            return " ";
          }
          return full;
        }

        case "trigger":
        case "trig": {
          if (valLow === "you" || valLow === "opponent" || valLow === "any") {
            next.trig = valLow;
            return " ";
          }
          return full;
        }

        case "date":
        case "year": {
          if (/^\d{4}$/.test(val)) {
            const yr = Number(val);
            if (op === "<=") {
              next.releasedBefore = `${yr}-12-31`;
            } else if (op === "<") {
              next.releasedBefore = `${Math.max(1993, yr - 1)}-12-31`;
            } else if (op === "=") {
              next.releasedAfter = `${yr}-01-01`;
              next.releasedBefore = `${yr}-12-31`;
            } else {
              next.releasedAfter = `${op === ">" ? yr + 1 : yr}-01-01`;
            }
            return " ";
          }
          const iso = sanitizeIsoDate(val);
          if (iso) {
            if (op === "<=" || op === "<") {
              next.releasedBefore = iso;
            } else if (op === "=") {
              next.releasedAfter = iso;
              next.releasedBefore = iso;
            } else {
              next.releasedAfter = iso;
            }
            return " ";
          }
          return full;
        }

        case "edhrec": {
          if (isNeg) return full;
          const resolved =
            valLow === "commander" && commanderSpec ? commanderSpec : val;
          if (resolved && next.edhrec.length < MAX_EDHREC_PAGES) {
            addUnique(next.edhrec, resolved);
          }
          return " ";
        }

        case "sort":
        case "order": {
          const mapped = SORT_ALIASES[valLow];
          if (mapped) {
            if (mapped === "sleeper") {
              next.lens = "sleeper";
              next.sort = "rrf";
            } else if (mapped === "newest") {
              next.lens = "newest";
              next.newOnly = true;
              next.sort = "rrf";
            } else {
              next.sort = mapped;
            }
            return " ";
          }
          return full;
        }

        default:
          return full;
      }
    }
  );

  // 5. Extract unquoted similar:/like: tokens (forgiving for multi-word names like `similar:Trouble in Pairs`)
  src = src.replace(/(?:^|\s)(?:similar|like):([^"']+?)(?=\s+(?:similar|like):|$)/gi, (_full, name: string) => {
    addUnique(next.like, name);
    return " ";
  });

  next.q = src.replace(/\s+/g, " ").trim();
  return next;
}

export type QueryAutocompleteKind = "card" | "tag" | "type" | "rarity" | "flag" | "sort";

export interface ExtractedQueryToken {
  kind: QueryAutocompleteKind;
  token: string;
  prefix: string;
  replaceStart: number;
  replaceEnd: number;
}

/**
 * Inspects the end of the unified search bar to detect when the user is mid-operator
 * (e.g. `similar:rhy`, `otag:draw`, `-otag:tut`, `t:cre`, `is:`, `sort:`) so live autocomplete pops.
 */
export function extractQueryAutocompleteToken(rawVal: string): ExtractedQueryToken | null {
  // Don't trigger if a quoted value was already closed at the end (e.g. `similar:"Rhystic Study"`)
  const similarMatch = rawVal.match(/(?:^|\s)((?:similar|like):)(?:"([^"]*)|([^\s"][^"]*))$/i);
  if (similarMatch) {
    const prefix = similarMatch[1];
    const token = (similarMatch[2] ?? similarMatch[3] ?? "").trimStart();
    if (token.includes('"')) return null;
    const matchStart = rawVal.length - similarMatch[0].length + (similarMatch[0].startsWith(" ") ? 1 : 0);
    return {
      kind: "card",
      token,
      prefix,
      replaceStart: matchStart,
      replaceEnd: rawVal.length,
    };
  }

  const tagMatch = rawVal.match(/(?:^|\s)(-?(?:otag|tag|oracletag|function):)([a-z0-9_-]*)$/i);
  if (tagMatch) {
    const prefix = tagMatch[1];
    const token = tagMatch[2];
    const matchStart = rawVal.length - tagMatch[0].length + (tagMatch[0].startsWith(" ") ? 1 : 0);
    return {
      kind: "tag",
      token,
      prefix,
      replaceStart: matchStart,
      replaceEnd: rawVal.length,
    };
  }

  const typeMatch = rawVal.match(/(?:^|\s)(-?(?:t|type):)([a-z]*)$/i);
  if (typeMatch) {
    const prefix = typeMatch[1];
    const token = typeMatch[2];
    const matchStart = rawVal.length - typeMatch[0].length + (typeMatch[0].startsWith(" ") ? 1 : 0);
    return {
      kind: "type",
      token,
      prefix,
      replaceStart: matchStart,
      replaceEnd: rawVal.length,
    };
  }

  const rarityMatch = rawVal.match(/(?:^|\s)(-?(?:r|rarity):)([a-z]*)$/i);
  if (rarityMatch) {
    const prefix = rarityMatch[1];
    const token = rarityMatch[2];
    const matchStart = rawVal.length - rarityMatch[0].length + (rarityMatch[0].startsWith(" ") ? 1 : 0);
    return {
      kind: "rarity",
      token,
      prefix,
      replaceStart: matchStart,
      replaceEnd: rawVal.length,
    };
  }

  const flagMatch = rawVal.match(/(?:^|\s)(-?is:)([a-z0-9-]*)$/i);
  if (flagMatch) {
    const prefix = flagMatch[1];
    const token = flagMatch[2];
    const matchStart = rawVal.length - flagMatch[0].length + (flagMatch[0].startsWith(" ") ? 1 : 0);
    return {
      kind: "flag",
      token,
      prefix,
      replaceStart: matchStart,
      replaceEnd: rawVal.length,
    };
  }

  const sortMatch = rawVal.match(/(?:^|\s)((?:sort|order):)([a-z]*)$/i);
  if (sortMatch) {
    const prefix = sortMatch[1];
    const token = sortMatch[2];
    const matchStart = rawVal.length - sortMatch[0].length + (sortMatch[0].startsWith(" ") ? 1 : 0);
    return {
      kind: "sort",
      token,
      prefix,
      replaceStart: matchStart,
      replaceEnd: rawVal.length,
    };
  }

  return null;
}
