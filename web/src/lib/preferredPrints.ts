import { cardKey } from "@/lib/deckCodec";

export interface CardPrinting {
  id: string;
  set: string;
  set_name: string;
  collector_number: string;
  released_at: string;
  front: string;
  back: string | null;
  price_eur: number | null;
  price_usd: number | null;
}

export interface PreferredPrint {
  id: string;
  set: string;
  collector_number?: string;
  front: string;
  back?: string | null;
}

export function resolveCardArt(
  card: { name: string; image_url?: string | null; back_image_url?: string | null },
  prints?: Record<string, PreferredPrint> | null
): { front: string | null; back: string | null; print: PreferredPrint | null } {
  const print = prints ? prints[cardKey(card.name)] ?? null : null;
  if (print?.front) {
    return {
      front: print.front,
      back: print.back !== undefined ? print.back : card.back_image_url ?? null,
      print,
    };
  }
  return {
    front: card.image_url ?? null,
    back: card.back_image_url ?? null,
    print: null,
  };
}

const PRINTS_KEY = "scrylens-prints-v1";
const printsCache = new Map<string, CardPrinting[]>();

export function loadPreferredPrints(): Record<string, PreferredPrint> {
  try {
    const raw = localStorage.getItem(PRINTS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function persistPreferredPrints(map: Record<string, PreferredPrint>): void {
  try {
    localStorage.setItem(PRINTS_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function parsePrice(raw: unknown): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Lazily fetches all distinct printings for `cardName` from Scryfall API (CORS-enabled, cached in memory).
 * Only called on-demand when a user explicitly opens the Prints picker inside Card Detail Modal.
 */
export async function fetchCardPrintings(
  cardName: string,
  signal?: AbortSignal
): Promise<CardPrinting[]> {
  const key = cardKey(cardName);
  const cached = printsCache.get(key);
  if (cached) return cached;

  const frontName = cardName.split(" // ")[0].trim();
  const q = `!"${frontName}"`;
  const url = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(q)}&unique=prints&order=released`;
  const resp = await fetch(url, { signal });
  if (!resp.ok) {
    throw new Error(`Scryfall printings lookup failed (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as {
    data?: Array<{
      id?: string;
      set?: string;
      set_name?: string;
      collector_number?: string;
      released_at?: string;
      image_uris?: { normal?: string; large?: string };
      card_faces?: Array<{ image_uris?: { normal?: string; large?: string } }>;
      prices?: { eur?: string | null; eur_foil?: string | null; usd?: string | null; usd_foil?: string | null };
    }>;
  };

  const out: CardPrinting[] = [];
  for (const item of data.data || []) {
    if (!item.id) continue;
    const front =
      item.image_uris?.normal ||
      item.card_faces?.[0]?.image_uris?.normal ||
      item.image_uris?.large ||
      item.card_faces?.[0]?.image_uris?.large ||
      "";
    if (!front) continue;
    const back =
      item.card_faces?.[1]?.image_uris?.normal ||
      item.card_faces?.[1]?.image_uris?.large ||
      null;
    out.push({
      id: item.id,
      set: (item.set || "").toUpperCase(),
      set_name: item.set_name || "",
      collector_number: item.collector_number || "",
      released_at: item.released_at || "",
      front,
      back,
      price_eur: parsePrice(item.prices?.eur) ?? parsePrice(item.prices?.eur_foil),
      price_usd: parsePrice(item.prices?.usd) ?? parsePrice(item.prices?.usd_foil),
    });
  }

  if (printsCache.size > 80) printsCache.clear();
  printsCache.set(key, out);
  return out;
}
