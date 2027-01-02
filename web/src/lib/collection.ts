import { createContext, useContext } from "react";
import { cardKey, cardPriceValue } from "./deckCodec";
import type { CommittedDeck, Currency } from "./types";

const COLLECTION_KEY = "scrylens_collection_v1";

/** Map of normalized lowercased front-face card key -> total owned quantity. */
export type CollectionMap = Record<string, number>;

export const CollectionContext = createContext<CollectionMap>({});

export function useCollection(): CollectionMap {
  return useContext(CollectionContext);
}

export function loadCollection(): CollectionMap {
  try {
    const raw = localStorage.getItem(COLLECTION_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: CollectionMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n > 0) {
        out[k] = Math.min(999, Math.floor(n));
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCollection(map: CollectionMap): void {
  try {
    const keys = Object.keys(map);
    if (keys.length === 0) {
      localStorage.removeItem(COLLECTION_KEY);
    } else {
      localStorage.setItem(COLLECTION_KEY, JSON.stringify(map));
    }
  } catch {
    // ignore storage quota errors
  }
}

function parseDelimitedLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQ = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === delim) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function detectDelimiter(headerLine: string, explicitSep?: string): string {
  if (explicitSep && [",", ";", "\t"].includes(explicitSep)) return explicitSep;
  const tabCount = (headerLine.match(/\t/g) || []).length;
  const semiCount = (headerLine.match(/;/g) || []).length;
  const commaCount = (headerLine.match(/,/g) || []).length;
  if (tabCount >= 1 && tabCount >= commaCount && tabCount >= semiCount) return "\t";
  if (semiCount >= 1 && semiCount > commaCount) return ";";
  return ",";
}

const SECTION_HEADER_LINE_RE =
  /^(?:\/\/.*|#.*|(?:commander|commanders|deck|mainboard|sideboard|maybeboard|considering|tokens|companion)\s*:?\s*)$/i;

/**
 * Parse a ManaBox, Moxfield, Archidekt, Dragon Shield, Deckbox CSV, TSV, or plain-text card list
 * into a `CollectionMap` (unique card count + total copies).
 */
export function parseCollectionText(raw: string): {
  entries: CollectionMap;
  uniqueCount: number;
  totalCopies: number;
  detectedFormat: string;
} {
  const cleanRaw = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = cleanRaw.split("\n").map((l) => l.trim()).filter(Boolean);
  const entries: CollectionMap = {};
  if (lines.length === 0) {
    return { entries, uniqueCount: 0, totalCopies: 0, detectedFormat: "empty" };
  }

  let startIdx = 0;
  let explicitSep: string | undefined;
  // Dragon Shield & Excel CSV exports often begin with `sep=,` or `"sep=,"`
  const sepMatch = lines[0].match(/^"?sep=([,;\t])"?$/i);
  if (sepMatch) {
    explicitSep = sepMatch[1];
    startIdx = 1;
  }
  if (startIdx >= lines.length) {
    return { entries, uniqueCount: 0, totalCopies: 0, detectedFormat: "empty" };
  }

  const add = (rawName: string, qty: number) => {
    const clean = rawName
      .replace(/^["']|["']$/g, "")
      .replace(/\s+\*(?:F|E|A)\*$/i, "")
      .replace(/\s+\[[^\]]+\]\s*$/g, "")
      .replace(/\s+#[^#]+$/g, "")
      .replace(/\s+\([A-Z0-9]{2,6}\)(?:\s+\S+)?$/i, "")
      .replace(/\s+\*(?:F|E|A)\*$/i, "")
      .trim();
    if (!clean || clean.length > 140) return;
    const key = cardKey(clean);
    if (!key) return;
    const n = Math.max(1, Math.min(999, Math.floor(qty) || 1));
    entries[key] = Math.min(999, (entries[key] || 0) + n);
  };

  const delim = detectDelimiter(lines[startIdx], explicitSep);
  const headerCols = parseDelimitedLine(lines[startIdx], delim).map((h) =>
    h.toLowerCase().replace(/^"|"$/g, "").trim()
  );
  const nameCol = headerCols.findIndex((h) =>
    ["name", "card name", "card", "product name"].includes(h)
  );
  const qtyCol = headerCols.findIndex((h) =>
    ["quantity", "count", "qty", "tradelist count", "amount"].includes(h)
  );

  let detectedFormat = "Plain Text";
  if (nameCol >= 0 && headerCols.length >= 2) {
    detectedFormat = headerCols.includes("binder name")
      ? "ManaBox CSV"
      : headerCols.includes("tradelist count")
      ? "Moxfield CSV"
      : headerCols.includes("folder name") || Boolean(explicitSep)
      ? "Dragon Shield CSV"
      : delim === "\t"
      ? "Collection TSV"
      : "Collection CSV";
    for (let i = startIdx + 1; i < lines.length; i++) {
      const cols = parseDelimitedLine(lines[i], delim);
      const nm = cols[nameCol] || "";
      const q = qtyCol >= 0 ? Number(cols[qtyCol]) : 1;
      if (nm && (!Number.isFinite(q) || q > 0)) {
        add(nm, Number.isFinite(q) ? q : 1);
      }
    }
  } else if (
    headerCols.length >= 2 &&
    (explicitSep || delim === "\t" || delim === ";" || lines.slice(startIdx, startIdx + 5).every((l) => parseDelimitedLine(l, delim).length >= 2 && /^\d+$/.test(parseDelimitedLine(l, delim)[0])))
  ) {
    // Headerless CSV/TSV like `3,Sol Ring,CMM` or `Sol Ring,3`
    detectedFormat = "Headerless CSV";
    for (let i = startIdx; i < lines.length; i++) {
      const cols = parseDelimitedLine(lines[i], delim);
      if (cols.length < 2) continue;
      if (/^\d+$/.test(cols[0])) {
        add(cols[1], Number(cols[0]));
      } else if (/^\d+$/.test(cols[1])) {
        add(cols[0], Number(cols[1]));
      } else {
        add(cols[0], 1);
      }
    }
  } else {
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      if (SECTION_HEADER_LINE_RE.test(line)) {
        continue;
      }
      const m = line.match(/^(\d+)x?\s+(.+)$/i);
      if (m) {
        add(m[2], Number(m[1]));
      } else {
        add(line, 1);
      }
    }
  }

  let totalCopies = 0;
  for (const v of Object.values(entries)) totalCopies += v;
  return {
    entries,
    uniqueCount: Object.keys(entries).length,
    totalCopies,
    detectedFormat,
  };
}

export function mergeCollections(base: CollectionMap, incoming: CollectionMap): CollectionMap {
  const next: CollectionMap = { ...base };
  for (const [k, v] of Object.entries(incoming)) {
    next[k] = Math.min(999, (next[k] || 0) + v);
  }
  return next;
}

export function ownedQty(collection: CollectionMap, name: string): number {
  const k = cardKey(name);
  return k ? collection[k] || 0 : 0;
}

export function isCardOwned(collection: CollectionMap, name: string): boolean {
  return ownedQty(collection, name) > 0;
}

export function collectionStats(collection: CollectionMap): { unique: number; copies: number } {
  const vals = Object.values(collection);
  let copies = 0;
  for (const v of vals) copies += v;
  return { unique: vals.length, copies };
}

export function computeDeckOwnership(
  deck: CommittedDeck | null,
  collection: CollectionMap,
  currency: Currency
): {
  hasCollection: boolean;
  ownedCards: number;
  missingCards: number;
  totalCards: number;
  missingCost: number;
  unpricedMissing: number;
  missingList: Array<{ name: string; qty: number; price: number }>;
} {
  const hasCollection = Object.keys(collection).length > 0;
  if (!deck?.cards || !hasCollection) {
    return {
      hasCollection,
      ownedCards: 0,
      missingCards: 0,
      totalCards: 0,
      missingCost: 0,
      unpricedMissing: 0,
      missingList: [],
    };
  }
  let ownedCards = 0;
  let missingCards = 0;
  let totalCards = 0;
  let missingCost = 0;
  let unpricedMissing = 0;
  const missingList: Array<{ name: string; qty: number; price: number }> = [];

  const checkCard = (name: string, qty: number, rawPrice: number | null, isBasicLand: boolean) => {
    totalCards += qty;
    if (isBasicLand) {
      // Treat basic lands as owned so missing-card cost focuses on real deck cards
      ownedCards += qty;
      return;
    }
    const have = ownedQty(collection, name);
    const covered = Math.min(qty, have);
    const need = Math.max(0, qty - covered);
    ownedCards += covered;
    missingCards += need;
    if (need > 0) {
      const price = rawPrice && rawPrice > 0 ? rawPrice : 0;
      if (price === 0) unpricedMissing += need;
      missingCost += need * price;
      missingList.push({ name, qty: need, price });
    }
  };

  for (const c of deck.cards.commanders) {
    checkCard(c.name, 1, cardPriceValue(c, currency), false);
  }
  for (const e of deck.cards.mainboard) {
    checkCard(
      e.card.name,
      e.qty,
      cardPriceValue(e.card, currency),
      /basic land/i.test(e.card.type_line || "")
    );
  }
  return {
    hasCollection,
    ownedCards,
    missingCards,
    totalCards,
    missingCost,
    unpricedMissing,
    missingList,
  };
}
