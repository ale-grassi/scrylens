import type { EdhrecPageData, EdhrecRow } from "./types";

const VALID_EDHREC_PATH = /^(commanders|tags)\/[a-z0-9-]+(\/[a-z0-9-]+)?$/;
const SESSION_PREFIX = "scrylens-edhrec-v1:";
const SLUG_CACHE_KEY = "scrylens-edhrec-slugs-v1";
const MEM_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
export const MAX_EDHREC_PAGES = 4;

interface CachedEntry {
  ts: number;
  data: EdhrecPageData;
}

const memCache = new Map<string, CachedEntry>();
const inFlight = new Map<string, Promise<EdhrecPageData>>();

export function slugifyCardName(name: string): string {
  const front = String(name || "").split(" // ")[0];
  return front
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’",.?꞉:]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function loadSlugMap(): Record<string, string> {
  try {
    const raw = localStorage.getItem(SLUG_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveSlugMapping(cacheKey: string, resolvedPath: string): void {
  if (!cacheKey || !VALID_EDHREC_PATH.test(resolvedPath)) return;
  try {
    const map = loadSlugMap();
    map[cacheKey] = resolvedPath;
    localStorage.setItem(SLUG_CACHE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

function pairCacheKey(names: string[]): string {
  return names
    .map((n) => slugifyCardName(n))
    .filter(Boolean)
    .sort()
    .join("|");
}

export function canonicalizeCachedPath(path: string): string {
  const clean = path.trim().toLowerCase();
  const mapped = loadSlugMap()[clean];
  return mapped && VALID_EDHREC_PATH.test(mapped) ? mapped : clean;
}

export function buildCommanderEdhrecSpec(commanders: string[]): string {
  const clean = commanders.map((c) => c.trim()).filter(Boolean);
  if (!clean.length) return "";
  if (clean.length === 1) {
    const s = slugifyCardName(clean[0]);
    return s ? canonicalizeCachedPath(`commanders/${s}`) : "";
  }
  const key = pairCacheKey(clean.slice(0, 2));
  const cached = loadSlugMap()[key];
  if (cached && VALID_EDHREC_PATH.test(cached)) return cached;
  const s1 = slugifyCardName(clean[0]);
  const s2 = slugifyCardName(clean[1]);
  return s1 && s2 ? canonicalizeCachedPath(`commanders/${s1}-${s2}`) : "";
}

/**
 * Normalize user EDHREC input (full or bare URL, `commanders/<slug>`, `tags/<slug>`, `tag:<slug>`,
 * DFC `Front // Back`, partner pair `A + B` / `A // B`, or plain commander name) into candidate paths.
 */
export function resolveEdhrecCandidates(rawInput: string): { candidates: string[]; pairKey?: string } {
  const trimmed = String(rawInput || "").trim();
  if (!trimmed) return { candidates: [] };

  // Full or schemeless EDHREC URL
  const maybeUrl = /^(?:https?:\/\/)?(?:www\.|json\.)?edhrec\.com\//i.test(trimmed)
    ? /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`
    : null;
  if (maybeUrl) {
    try {
      const u = new URL(maybeUrl);
      const host = u.hostname.toLowerCase();
      if (host === "edhrec.com" || host === "www.edhrec.com" || host === "json.edhrec.com") {
        let p = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
        if (p.startsWith("pages/")) p = p.slice("pages/".length);
        if (p.endsWith(".json")) p = p.slice(0, -5);
        p = p.toLowerCase();
        if (VALID_EDHREC_PATH.test(p)) {
          const canon = canonicalizeCachedPath(p);
          return { candidates: canon !== p ? [canon, p] : [p] };
        }
      }
    } catch {
      return { candidates: [] };
    }
    return { candidates: [] };
  }

  // Explicit path: commanders/... or tags/...
  const asPath = trimmed
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.json$/i, "")
    .toLowerCase();
  if (VALID_EDHREC_PATH.test(asPath)) {
    const canon = canonicalizeCachedPath(asPath);
    return { candidates: canon !== asPath ? [canon, asPath] : [asPath] };
  }

  // Tag shorthand: tag:second-draw or theme:wheels
  const tagPrefix = /^(?:tag|tags|theme):(.+)$/i.exec(trimmed);
  if (tagPrefix) {
    const slug = slugifyCardName(tagPrefix[1]);
    return slug ? { candidates: [`tags/${slug}`] } : { candidates: [] };
  }

  // Partner pair (`A + B`) or DFC/partner (`A // B`)
  const isDoubleSlash = trimmed.includes("//");
  const pairParts = trimmed
    .split(/\s*\+\s*|\s*\/\/\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (pairParts.length === 2) {
    const pKey = pairCacheKey(pairParts);
    const cached = loadSlugMap()[pKey];
    const s1 = slugifyCardName(pairParts[0]);
    const s2 = slugifyCardName(pairParts[1]);
    const out: string[] = [];
    if (cached && VALID_EDHREC_PATH.test(cached)) out.push(cached);
    if (s1 && s2) {
      const fwd = canonicalizeCachedPath(`commanders/${s1}-${s2}`);
      const rev = canonicalizeCachedPath(`commanders/${s2}-${s1}`);
      if (!out.includes(fwd)) out.push(fwd);
      if (!out.includes(rev)) out.push(rev);
    }
    // For `Front // Back` DFC commanders (e.g. Esika, God of the Tree // The Prismatic Bridge), also try front face
    if (isDoubleSlash && s1) {
      const frontPath = canonicalizeCachedPath(`commanders/${s1}`);
      if (!out.includes(frontPath)) out.push(frontPath);
    }
    return { candidates: out, pairKey: pKey };
  }

  // Plain commander name
  const slug = slugifyCardName(trimmed);
  if (!slug) return { candidates: [] };
  const p = `commanders/${slug}`;
  const canon = canonicalizeCachedPath(p);
  return { candidates: canon !== p ? [canon, p] : [p] };
}

/**
 * True if `spec` (raw user input, path, or partner pair) resolves to the same EDHREC page as `targetPath`.
 */
export function edhrecSpecsMatch(spec: string, targetPath: string): boolean {
  if (!spec || !targetPath) return false;
  const targetCanon = canonicalizeCachedPath(targetPath);
  const targetSet = new Set([targetPath.trim().toLowerCase(), targetCanon]);
  const { candidates } = resolveEdhrecCandidates(spec);
  for (const c of candidates) {
    if (targetSet.has(c) || targetSet.has(canonicalizeCachedPath(c))) return true;
  }
  return false;
}

function readCachedPage(path: string): EdhrecPageData | null {
  const now = Date.now();
  const mem = memCache.get(path);
  if (mem && now - mem.ts < MEM_TTL_MS) return mem.data;
  try {
    const raw = sessionStorage.getItem(`${SESSION_PREFIX}${path}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedEntry;
    if (parsed && typeof parsed.ts === "number" && now - parsed.ts < MEM_TTL_MS && parsed.data?.rows?.length) {
      memCache.set(path, parsed);
      return parsed.data;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeCachedPage(path: string, data: EdhrecPageData): void {
  const entry: CachedEntry = { ts: Date.now(), data };
  memCache.set(path, entry);
  try {
    sessionStorage.setItem(`${SESSION_PREFIX}${path}`, JSON.stringify(entry));
  } catch {
    // ignore storage quota
  }
}

async function fetchJsonWithTimeout(
  url: string,
  externalSignal?: AbortSignal
): Promise<{ status: number; data: Record<string, unknown> | null }> {
  const ctrl = new AbortController();
  const onExtAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener("abort", onExtAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const resp = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return { status: resp.status, data: null };
    }
    const data = (await resp.json()) as Record<string, unknown>;
    return { status: resp.status, data };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExtAbort);
  }
}

function normalizeEdhrecCardlists(data: Record<string, unknown>): EdhrecRow[] {
  const container = data.container as Record<string, unknown> | undefined;
  const jsonDict = container?.json_dict as Record<string, unknown> | undefined;
  const cardlists = jsonDict?.cardlists;
  if (!Array.isArray(cardlists) || cardlists.length === 0) {
    return [];
  }

  const seen = new Map<string, EdhrecRow>();
  for (const cl of cardlists) {
    if (!cl || typeof cl !== "object") continue;
    const cardviews = (cl as Record<string, unknown>).cardviews;
    if (!Array.isArray(cardviews)) continue;
    for (const cv of cardviews) {
      if (!cv || typeof cv !== "object") continue;
      const obj = cv as Record<string, unknown>;
      const name = typeof obj.name === "string" ? obj.name.trim() : "";
      if (!name) continue;
      const synNum = Number(obj.synergy ?? 0);
      const liftNum = Number(obj.lift ?? 0);
      const decksNum = Number(obj.num_decks ?? 0);
      const row: EdhrecRow = {
        name,
        synergy: Number.isFinite(synNum) ? Math.round(1000 * synNum) / 10 : 0,
        lift: Number.isFinite(liftNum) ? Math.round(1000 * liftNum) / 1000 : 0,
        num_decks: Number.isFinite(decksNum) ? Math.max(0, Math.trunc(decksNum)) : 0,
      };
      const prev = seen.get(name);
      if (!prev || (row.synergy ?? -999) > (prev.synergy ?? -999)) {
        seen.set(name, row);
      }
    }
  }

  const rows = Array.from(seen.values());
  // Exact parity with Python `screen.py:105`: sort by (-synergy, -num_decks)
  rows.sort((a, b) => (b.synergy ?? 0) - (a.synergy ?? 0) || (b.num_decks ?? 0) - (a.num_decks ?? 0));
  return rows;
}

async function fetchSinglePath(path: string, allowRedirect = true, signal?: AbortSignal): Promise<EdhrecPageData> {
  if (!VALID_EDHREC_PATH.test(path)) {
    throw new Error(`Invalid EDHREC path "${path}". Use commanders/<slug>, tags/<slug>, or paste an edhrec.com URL.`);
  }
  const cached = readCachedPage(path);
  if (cached) return cached;

  // Share identical in-flight requests when not using an external abort signal
  if (!signal && inFlight.has(path)) {
    return inFlight.get(path)!;
  }

  const run = (async () => {
    const url = `https://json.edhrec.com/pages/${path}.json`;
    let res: { status: number; data: Record<string, unknown> | null };
    try {
      res = await fetchJsonWithTimeout(url, signal);
    } catch (err) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      if (err instanceof DOMException && err.name === "AbortError") {
        throw new Error(`EDHREC request timed out for "${path}".`);
      }
      throw new Error(
        `EDHREC page "${path}" is not found or unreachable (paste an edhrec.com URL if the slug is irregular).`
      );
    }

    if (!res.data) {
      throw new Error(
        `EDHREC page "${path}" not found (HTTP ${res.status}). Check the spelling or paste the full edhrec.com URL.`
      );
    }

    // Follow one validated EDHREC redirect (used automatically for reversed partner orders!)
    if (allowRedirect && typeof res.data.redirect === "string" && res.data.redirect.trim()) {
      const redir = res.data.redirect
        .trim()
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
        .replace(/\.json$/i, "")
        .toLowerCase();
      if (VALID_EDHREC_PATH.test(redir) && redir !== path) {
        const targetData = await fetchSinglePath(redir, false, signal);
        saveSlugMapping(path, targetData.page);
        writeCachedPage(path, targetData);
        return targetData;
      }
    }

    const rows = normalizeEdhrecCardlists(res.data);
    if (!rows.length) {
      throw new Error(`EDHREC returned 0 cardlists for "${path}". Paste an edhrec.com URL if the slug is irregular.`);
    }

    const pageData: EdhrecPageData = { page: path, rows };
    writeCachedPage(path, pageData);
    return pageData;
  })();

  if (!signal) {
    inFlight.set(path, run);
    run.finally(() => inFlight.delete(path)).catch(() => {});
  }
  return run;
}

export async function fetchEdhrecInput(rawInput: string, signal?: AbortSignal): Promise<EdhrecPageData> {
  const { candidates, pairKey } = resolveEdhrecCandidates(rawInput);
  if (!candidates.length) {
    throw new Error(`Unrecognized EDHREC page "${rawInput}". Enter a commander name, tags/<theme>, or an edhrec.com URL.`);
  }

  let lastErr: Error | null = null;
  for (const cand of candidates) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    try {
      const data = await fetchSinglePath(cand, true, signal);
      if (pairKey) saveSlugMapping(pairKey, data.page);
      return data;
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError" && signal?.aborted) throw e;
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr || new Error(`Could not load EDHREC page for "${rawInput}".`);
}

export function formatEdhrecBadge(synergy?: number | null, numDecks?: number | null): string {
  const bits: string[] = [];
  if (synergy != null && Number.isFinite(synergy)) {
    const rounded = Math.round(synergy);
    if (rounded !== 0) {
      const sign = rounded > 0 ? "+" : "";
      bits.push(`${sign}${rounded}% EDHREC`);
    }
  }
  if (!bits.length && numDecks != null && Number.isFinite(numDecks) && numDecks > 0) {
    bits.push(`${numDecks.toLocaleString()} EDHREC decks`);
  }
  return bits.join(" · ");
}

export interface EdhrecAverageDeckCard {
  name: string;
  qty: number;
  category?: string;
}

export interface EdhrecAverageDeckData {
  slug: string;
  url: string;
  numDecks: number;
  cards: EdhrecAverageDeckCard[];
}

export interface EdhrecCommanderEntry {
  name: string;
  numDecks: number;
  rank: number;
  sanitized: string;
  url: string;
  imageUrl?: string;
}

export const EDHREC_COLOR_FILTERS: Array<{ slug: string; label: string; colors: string }> = [
  { slug: "year", label: "Top Overall", colors: "" },
  { slug: "mono-white", label: "Mono W", colors: "W" },
  { slug: "mono-blue", label: "Mono U", colors: "U" },
  { slug: "mono-black", label: "Mono B", colors: "B" },
  { slug: "mono-red", label: "Mono R", colors: "R" },
  { slug: "mono-green", label: "Mono G", colors: "G" },
  { slug: "azorius", label: "Azorius", colors: "WU" },
  { slug: "dimir", label: "Dimir", colors: "UB" },
  { slug: "rakdos", label: "Rakdos", colors: "BR" },
  { slug: "gruul", label: "Gruul", colors: "RG" },
  { slug: "selesnya", label: "Selesnya", colors: "GW" },
  { slug: "orzhov", label: "Orzhov", colors: "WB" },
  { slug: "izzet", label: "Izzet", colors: "UR" },
  { slug: "golgari", label: "Golgari", colors: "BG" },
  { slug: "boros", label: "Boros", colors: "RW" },
  { slug: "simic", label: "Simic", colors: "GU" },
  { slug: "esper", label: "Esper", colors: "WUB" },
  { slug: "grixis", label: "Grixis", colors: "UBR" },
  { slug: "jund", label: "Jund", colors: "BRG" },
  { slug: "naya", label: "Naya", colors: "RGW" },
  { slug: "bant", label: "Bant", colors: "GWU" },
  { slug: "abzan", label: "Abzan", colors: "WBG" },
  { slug: "jeskai", label: "Jeskai", colors: "URW" },
  { slug: "sultai", label: "Sultai", colors: "BGU" },
  { slug: "mardu", label: "Mardu", colors: "RWB" },
  { slug: "temur", label: "Temur", colors: "GUR" },
  { slug: "five-color", label: "5-Color", colors: "WUBRG" },
  { slug: "colorless", label: "Colorless", colors: "C" },
];

export const EDHREC_POPULAR_THEMES: Array<{ slug: string; label: string }> = [
  { slug: "tokens", label: "Tokens" },
  { slug: "aristocrats", label: "Aristocrats" },
  { slug: "spellslinger", label: "Spellslinger" },
  { slug: "plus-1-plus-1-counters", label: "+1/+1 Counters" },
  { slug: "reanimator", label: "Reanimator" },
  { slug: "artifacts", label: "Artifacts" },
  { slug: "enchantress", label: "Enchantress" },
  { slug: "landfall", label: "Landfall" },
  { slug: "blink", label: "Blink" },
  { slug: "voltron", label: "Voltron" },
  { slug: "wheels", label: "Wheels" },
  { slug: "lifegain", label: "Lifegain" },
  { slug: "treasure", label: "Treasure" },
  { slug: "graveyard", label: "Graveyard" },
  { slug: "group-hug", label: "Group Hug" },
  { slug: "stax", label: "Stax" },
];

const VALID_COLOR_SLUGS = new Set(EDHREC_COLOR_FILTERS.map((c) => c.slug));
const AVG_DECK_CACHE_PREFIX = "scrylens-edhrec-avg-v1:";
const DIR_CACHE_PREFIX = "scrylens-edhrec-dir-v1:";

/**
 * Fetch the EDHREC Average Deck for a commander or partner pair (cached 30m in sessionStorage).
 */
export async function fetchEdhrecAverageDeck(
  commanders: string[],
  signal?: AbortSignal
): Promise<EdhrecAverageDeckData> {
  const clean = commanders.map((c) => c.trim()).filter(Boolean);
  if (!clean.length) throw new Error("No commander detected to compare against EDHREC.");

  const rawSpec = clean.length >= 2 ? `${clean[0]} + ${clean[1]}` : clean[0];
  const { candidates, pairKey } = resolveEdhrecCandidates(rawSpec);
  const slugs = candidates
    .map((p) => p.replace(/^commanders\//, ""))
    .filter((s) => /^[a-z0-9-]+$/.test(s));
  if (!slugs.length) throw new Error("Could not build an EDHREC slug for this commander.");

  let lastErr: Error | null = null;
  for (const slug of slugs) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const cacheKey = `${AVG_DECK_CACHE_PREFIX}${slug}`;
    try {
      const cachedRaw = sessionStorage.getItem(cacheKey);
      if (cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as { ts: number; data: EdhrecAverageDeckData };
        if (parsed && Date.now() - parsed.ts < MEM_TTL_MS && parsed.data?.cards?.length) {
          return parsed.data;
        }
      }
    } catch {
      // ignore storage errors
    }

    try {
      const res = await fetchJsonWithTimeout(
        `https://json.edhrec.com/pages/average-decks/${slug}.json`,
        signal
      );
      if (!res.data) {
        lastErr = new Error(`No EDHREC average deck found for "${slug}" (HTTP ${res.status}).`);
        continue;
      }

      // Follow redirect if EDHREC prefers reversed partner order
      let payload = res.data;
      let resolvedSlug = slug;
      if (typeof payload.redirect === "string" && payload.redirect.trim()) {
        const redirSlug = payload.redirect
          .trim()
          .replace(/^\/+/, "")
          .replace(/^average-decks\//, "")
          .replace(/\/+$/, "")
          .toLowerCase();
        if (/^[a-z0-9-]+$/.test(redirSlug) && redirSlug !== slug) {
          const r2 = await fetchJsonWithTimeout(
            `https://json.edhrec.com/pages/average-decks/${redirSlug}.json`,
            signal
          );
          if (r2.data) {
            payload = r2.data;
            resolvedSlug = redirSlug;
          }
        }
      }

      const cardsMap = new Map<string, EdhrecAverageDeckCard>();
      const rawDeck = payload.deck;
      if (Array.isArray(rawDeck)) {
        for (const line of rawDeck) {
          if (typeof line !== "string") continue;
          const m = line.trim().match(/^(\d+)\s+(.+)$/);
          const qty = m ? Math.max(1, Number(m[1])) : 1;
          const name = (m ? m[2] : line).trim();
          if (!name) continue;
          const prev = cardsMap.get(name.toLowerCase());
          if (prev) prev.qty += qty;
          else cardsMap.set(name.toLowerCase(), { name, qty });
        }
      }

      // Enrich categories / fallback if deck array missing
      const container = payload.container as Record<string, unknown> | undefined;
      const jsonDict = container?.json_dict as Record<string, unknown> | undefined;
      const cardlists = jsonDict?.cardlists;
      if (Array.isArray(cardlists)) {
        for (const cl of cardlists) {
          if (!cl || typeof cl !== "object") continue;
          const header = String((cl as Record<string, unknown>).header || "");
          const cardviews = (cl as Record<string, unknown>).cardviews;
          if (!Array.isArray(cardviews)) continue;
          for (const cv of cardviews) {
            if (!cv || typeof cv !== "object") continue;
            const nm = String((cv as Record<string, unknown>).name || "").trim();
            if (!nm) continue;
            const k = nm.toLowerCase();
            const existing = cardsMap.get(k);
            if (existing) {
              if (!existing.category && header) existing.category = header;
            } else {
              cardsMap.set(k, { name: nm, qty: 1, category: header || undefined });
            }
          }
        }
      }

      const cards = Array.from(cardsMap.values());
      if (cards.length === 0) {
        lastErr = new Error(`EDHREC average deck for "${resolvedSlug}" had no cards.`);
        continue;
      }
      const numDecks = Number(
        (jsonDict?.card as Record<string, unknown> | undefined)?.num_decks ??
          payload.num_decks_avg ??
          0
      );
      const result: EdhrecAverageDeckData = {
        slug: resolvedSlug,
        url: `https://edhrec.com/average-decks/${resolvedSlug}`,
        numDecks: Number.isFinite(numDecks) ? numDecks : 0,
        cards,
      };
      if (pairKey) saveSlugMapping(pairKey, `commanders/${resolvedSlug}`);
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data: result }));
      } catch {
        // ignore quota
      }
      return result;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError" && signal?.aborted) throw err;
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr || new Error("Could not load EDHREC average deck.");
}

/**
 * Fetch popular Commanders from EDHREC directory (top overall or filtered by color identity).
 */
export async function fetchEdhrecCommandersDirectory(
  colorSlug = "year",
  signal?: AbortSignal
): Promise<EdhrecCommanderEntry[]> {
  const safeSlug = VALID_COLOR_SLUGS.has(colorSlug) ? colorSlug : "year";
  const cacheKey = `${DIR_CACHE_PREFIX}${safeSlug}`;
  try {
    const cachedRaw = sessionStorage.getItem(cacheKey);
    if (cachedRaw) {
      const parsed = JSON.parse(cachedRaw) as { ts: number; data: EdhrecCommanderEntry[] };
      if (parsed && Date.now() - parsed.ts < MEM_TTL_MS && Array.isArray(parsed.data) && parsed.data.length) {
        return parsed.data;
      }
    }
  } catch {
    // ignore storage errors
  }

  const res = await fetchJsonWithTimeout(
    `https://json.edhrec.com/pages/commanders/${safeSlug}.json`,
    signal
  );
  if (!res.data) {
    throw new Error(`Could not load EDHREC commander directory (HTTP ${res.status}).`);
  }
  let payload = res.data;
  if (typeof payload.redirect === "string" && payload.redirect.trim()) {
    const redirSlug = payload.redirect
      .trim()
      .replace(/^\/+/, "")
      .replace(/^commanders\//, "")
      .replace(/\/+$/, "")
      .toLowerCase();
    if (/^[a-z0-9-]+$/.test(redirSlug) && redirSlug !== safeSlug) {
      const r2 = await fetchJsonWithTimeout(
        `https://json.edhrec.com/pages/commanders/${redirSlug}.json`,
        signal
      );
      if (r2.data) payload = r2.data;
    }
  }
  const container = payload.container as Record<string, unknown> | undefined;
  const jsonDict = container?.json_dict as Record<string, unknown> | undefined;
  const cardlists = jsonDict?.cardlists;
  const out: EdhrecCommanderEntry[] = [];
  if (Array.isArray(cardlists)) {
    for (const cl of cardlists) {
      if (!cl || typeof cl !== "object") continue;
      const cardviews = (cl as Record<string, unknown>).cardviews;
      if (!Array.isArray(cardviews)) continue;
      for (const cv of cardviews) {
        if (!cv || typeof cv !== "object") continue;
        const obj = cv as Record<string, unknown>;
        const name = String(obj.name || "").trim();
        if (!name) continue;
        const sanitized = String(obj.sanitized || slugifyCardName(name));
        const imgArr = Array.isArray(obj.image_uris) ? obj.image_uris : [];
        const firstImg = imgArr[0] as Record<string, unknown> | undefined;
        const imageUrl =
          typeof firstImg?.art_crop === "string"
            ? firstImg.art_crop
            : typeof firstImg?.normal === "string"
            ? firstImg.normal
            : undefined;
        out.push({
          name,
          numDecks: Number(obj.num_decks || 0) || 0,
          rank: Number(obj.rank || out.length + 1) || out.length + 1,
          sanitized,
          url: `https://edhrec.com/commanders/${sanitized}`,
          imageUrl,
        });
        if (out.length >= 36) break;
      }
      if (out.length > 0) break;
    }
  }
  try {
    sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data: out }));
  } catch {
    // ignore quota
  }
  return out;
}
