import type { Currency } from "./types";
import type { PreferredPrint } from "./preferredPrints";

export interface ScryfallRuling {
  source: string;
  published_at: string;
  comment: string;
}

export interface SpellbookComboDetail {
  id: string;
  steps: string[];
  prerequisites: string[];
  mana_needed: string;
  produces: string[];
}

const rulingsCache = new Map<string, ScryfallRuling[]>();
const comboDetailCache = new Map<string, SpellbookComboDetail>();
const VALID_COMBO_ID_RE = /^[0-9]+(?:--?[0-9]+)*$/;

const DEFAULT_API_ORIGIN = "https://scrylens.agras.si";

function apiOrigin(): string {
  try {
    const host = window.location.hostname;
    if (host === "scrylens.agras.si") return window.location.origin;
  } catch {
    // ignore
  }
  return DEFAULT_API_ORIGIN;
}

/** Lazy-fetch official Gatherer/Scryfall rulings for a card UUID (cached in memory). */
export async function fetchCardRulings(
  cardId: string,
  signal?: AbortSignal
): Promise<ScryfallRuling[]> {
  const cleanId = String(cardId || "").trim();
  if (!cleanId || cleanId.length < 32) return [];
  const cached = rulingsCache.get(cleanId);
  if (cached) return cached;

  const resp = await fetch(`https://api.scryfall.com/cards/${encodeURIComponent(cleanId)}/rulings`, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!resp.ok) {
    throw new Error(`Scryfall rulings unavailable (HTTP ${resp.status})`);
  }
  const json = (await resp.json()) as { data?: Array<Record<string, unknown>> };
  const list: ScryfallRuling[] = (json.data || [])
    .map((r) => ({
      source: String(r.source || "wotc"),
      published_at: String(r.published_at || ""),
      comment: String(r.comment || "").trim(),
    }))
    .filter((r) => Boolean(r.comment));
  rulingsCache.set(cleanId, list);
  return list;
}

/** Lazy-fetch exact Commander Spellbook step-by-step instructions & prerequisites via edge-cached Worker proxy. */
export async function fetchSpellbookComboDetail(
  comboId: string,
  signal?: AbortSignal
): Promise<SpellbookComboDetail> {
  const clean = String(comboId || "").trim();
  if (!VALID_COMBO_ID_RE.test(clean)) {
    throw new Error("Invalid combo ID");
  }
  const cached = comboDetailCache.get(clean);
  if (cached) return cached;

  const resp = await fetch(
    `${apiOrigin()}/api/combo-detail?id=${encodeURIComponent(clean)}`,
    { headers: { Accept: "application/json" }, signal }
  );
  if (!resp.ok) {
    throw new Error(`Combo steps unavailable (HTTP ${resp.status})`);
  }
  const json = (await resp.json()) as SpellbookComboDetail;
  const normalized: SpellbookComboDetail = {
    id: clean,
    steps: Array.isArray(json.steps) ? json.steps.filter(Boolean) : [],
    prerequisites: Array.isArray(json.prerequisites) ? json.prerequisites.filter(Boolean) : [],
    mana_needed: String(json.mana_needed || ""),
    produces: Array.isArray(json.produces) ? json.produces.filter(Boolean) : [],
  };
  comboDetailCache.set(clean, normalized);
  return normalized;
}

/** Fetch the cheapest paper printing on Scryfall for a card name (used by "Use Cheapest Printings"). */
export async function fetchCheapestPrinting(
  cardName: string,
  currency: Currency,
  signal?: AbortSignal
): Promise<PreferredPrint | null> {
  const q = `!"${cardName.replace(/"/g, "")}" game:paper`;
  const resp = await fetch(
    `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=${currency}&dir=asc`,
    { headers: { Accept: "application/json" }, signal }
  );
  if (!resp.ok) return null;
  const json = (await resp.json()) as { data?: Array<Record<string, unknown>> };
  const prints = json.data || [];
  let best: Record<string, unknown> | null = null;
  let bestPrice = Infinity;
  for (const p of prints) {
    const prices = (p.prices as Record<string, string | null> | undefined) || {};
    const raw = currency === "usd" ? prices.usd : prices.eur;
    const val = raw ? Number(raw) : NaN;
    if (Number.isFinite(val) && val > 0 && val < bestPrice) {
      bestPrice = val;
      best = p;
    }
  }
  const picked = best || prints[0];
  if (!picked) return null;
  const imgUris = picked.image_uris as Record<string, string> | undefined;
  const faces = picked.card_faces as Array<{ image_uris?: Record<string, string> }> | undefined;
  const front = imgUris?.normal || faces?.[0]?.image_uris?.normal || "";
  const back = faces?.[1]?.image_uris?.normal || null;
  if (!front) return null;
  return {
    id: String(picked.id || ""),
    set: String(picked.set || "").toUpperCase(),
    collector_number: String(picked.collector_number || ""),
    front,
    back,
  };
}
