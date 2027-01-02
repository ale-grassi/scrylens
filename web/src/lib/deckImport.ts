/**
 * Client-side decklist importer & format normalizer for ScryLens Web.
 *
 * Supports:
 * - Plain text exports: Moxfield (Copy for Moxfield / MTGO), Archidekt, ManaBox, MTGA, MTGO, Deckstats, TappedOut, Forge
 * - CSV files & pasted CSVs: Moxfield CSV, Archidekt CSV, ManaBox CSV, Deckbox/generic CSV
 * - JSON exports: Archidekt JSON, Moxfield JSON
 * - Cockatrice `.cod` XML deck files
 * - Friendly URL detection for Moxfield, Archidekt, MTGGoldfish, Deckstats, TappedOut
 */

export interface DetectedDeckUrl {
  provider:
    | "scrylens"
    | "moxfield"
    | "archidekt"
    | "scryfall"
    | "mtggoldfish"
    | "deckstats"
    | "tappedout"
    | "manabox"
    | "other";
  providerLabel: string;
  url: string;
  steps: string;
  reason: string;
  canDirectImport?: boolean;
  scrylensFragment?: string;
}

const DEFAULT_IMPORT_GATEWAY = "https://scrylens.agras.si";

export async function fetchDecklistFromUrl(deckUrl: string): Promise<{ name: string; decklist: string; url: string }> {
  const base =
    typeof window !== "undefined" && window.location.hostname === "scrylens.agras.si"
      ? window.location.origin
      : DEFAULT_IMPORT_GATEWAY;
  const endpoint = `${base}/api/import-deck?url=${encodeURIComponent(deckUrl.trim())}`;
  const resp = await fetch(endpoint);
  const data = (await resp.json().catch(() => ({}))) as {
    name?: string;
    decklist?: string;
    url?: string;
    error?: string;
  };
  if (!resp.ok || !data.decklist) {
    throw new Error(data.error || `Failed to import deck from URL (HTTP ${resp.status}).`);
  }
  return { name: data.name || "", decklist: data.decklist, url: data.url || deckUrl };
}

export interface NormalizedDeckImport {
  text: string;
  detectedFormat: string | null;
  maybeboard?: string[];
}

export function detectDeckUrl(raw: string): DetectedDeckUrl | null {
  const lines = raw
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length !== 1) return null;
  let candidate = lines[0];
  if (
    !/^https?:\/\//i.test(candidate) &&
    /^(?:www\.)?(?:archidekt\.com|moxfield\.com|mtggoldfish\.com|deckstats\.net|tappedout\.net|scryfall\.com|manabox\.app|scrylens\.agras\.si)\/\S+$/i.test(
      candidate
    )
  ) {
    candidate = `https://${candidate}`;
  }
  if (!/^https?:\/\/\S+$/i.test(candidate)) return null;

  try {
    const u = new URL(candidate);
    const host = u.hostname.toLowerCase();
    // Detect ScryLens share links (#deck=<deflated>) — decoded 100% locally in browser!
    if (u.hash.startsWith("#deck=") && u.hash.length > 6) {
      return {
        provider: "scrylens",
        providerLabel: "ScryLens Share Link",
        url: candidate,
        steps: 'Click "Import Link" to decode and analyze this ScryLens share link locally.',
        reason: "ScryLens share links decode instantly in your browser with zero external requests.",
        canDirectImport: true,
        scrylensFragment: u.hash.slice("#deck=".length),
      };
    }
    if (host === "moxfield.com" || host === "www.moxfield.com") {
      return {
        provider: "moxfield",
        providerLabel: "Moxfield",
        url: candidate,
        steps: 'Open the deck → click "More" → "Export" → "Copy for Moxfield" (or MTGO), then click Paste & Analyze below.',
        reason: "Moxfield restricts automated URL fetches to approved API partners.",
      };
    }
    if (host === "archidekt.com" || host === "www.archidekt.com") {
      const hasDeckId = /^\/decks\/\d+(?:[/?#]|$)/i.test(u.pathname);
      return {
        provider: "archidekt",
        providerLabel: "Archidekt",
        url: candidate,
        steps: hasDeckId
          ? 'Click "Import & Analyze" below to pull this public Archidekt deck directly, or export text/CSV.'
          : 'Open the deck → click "Extras" / "Export" → "Copy" (Text or CSV), then click Paste & Analyze below.',
        reason: hasDeckId
          ? "Public Archidekt decks can be imported in 1 click via ScryLens."
          : "Archidekt blocks cross-origin browser fetches from static sites (CORS restricted).",
        canDirectImport: hasDeckId,
      };
    }
    if (host === "scryfall.com" || host === "www.scryfall.com") {
      const hasDeckUuid = /\/decks\/[0-9a-f-]{32,36}(?:[/?#]|$)/i.test(u.pathname);
      return {
        provider: "scryfall",
        providerLabel: "Scryfall Decks",
        url: candidate,
        steps: hasDeckUuid
          ? 'Click "Import Link" to pull this public Scryfall deck directly.'
          : "Open the deck → Export → Text, then paste directly.",
        reason: hasDeckUuid
          ? "Public Scryfall decks can be imported directly in 1 click."
          : "Paste a specific Scryfall deck URL (/decks/<id>) or export text.",
        canDirectImport: hasDeckUuid,
      };
    }
    if (host === "mtggoldfish.com" || host === "www.mtggoldfish.com") {
      const hasDeckId = /^\/deck\/\d+(?:[/?#]|$)/i.test(u.pathname);
      return {
        provider: "mtggoldfish",
        providerLabel: "MTGGoldfish",
        url: candidate,
        steps: hasDeckId
          ? 'Click "Import Link" to pull this public MTGGoldfish deck directly.'
          : 'Open the deck → click "Export" → "Copy to Clipboard", then click Paste & Analyze.',
        reason: hasDeckId
          ? "Public MTGGoldfish decks can be imported directly in 1 click via ScryLens."
          : "Paste a specific MTGGoldfish deck URL (/deck/<id>) or export text.",
        canDirectImport: hasDeckId,
      };
    }
    if (host === "deckstats.net" || host === "www.deckstats.net") {
      const hasDeckId = /^\/decks\/\d+\/\d+/i.test(u.pathname);
      return {
        provider: "deckstats",
        providerLabel: "Deckstats",
        url: candidate,
        steps: hasDeckId
          ? 'Click "Import Link" to pull this public Deckstats deck directly.'
          : 'Open the deck → click "Export / Download" → copy plain text, then click Paste & Analyze.',
        reason: hasDeckId
          ? "Public Deckstats decks can be imported directly in 1 click via ScryLens."
          : "Paste a specific Deckstats deck URL or export text.",
        canDirectImport: hasDeckId,
      };
    }
    if (host === "tappedout.net" || host === "www.tappedout.net") {
      const hasSlug = /^\/mtg-decks\/[A-Za-z0-9_-]+/i.test(u.pathname);
      return {
        provider: "tappedout",
        providerLabel: "TappedOut",
        url: candidate,
        steps: hasSlug
          ? 'Click "Import Link" to pull this public TappedOut deck directly.'
          : "Open the deck → copy the text export list, then click Paste & Analyze.",
        reason: hasSlug
          ? "Public TappedOut decks can be imported directly in 1 click via ScryLens."
          : "Paste a specific TappedOut deck URL (/mtg-decks/<slug>) or export text.",
        canDirectImport: hasSlug,
      };
    }
    if (host === "manabox.app" || host === "www.manabox.app") {
      return {
        provider: "manabox",
        providerLabel: "ManaBox",
        url: candidate,
        steps: 'In ManaBox: open the deck → Share / Export → "Text" or "CSV", then click Paste & Analyze or drop the file here.',
        reason: "ManaBox share links require app export — text and CSV exports import cleanly with tags.",
      };
    }
    return {
      provider: "other",
      providerLabel: host,
      url: candidate,
      steps: "Export or copy the card list as plain text or CSV from that site, then click Paste & Analyze or drop the file here.",
      reason: "Browser security prevents static sites from reading deck URLs directly across domains.",
    };
  } catch {
    return null;
  }
}

function parseCsvRows(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (input[i + 1] === "\n") i += 1;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

function formatStandardDeck(commanders: string[], mainboard: Array<{ qty: number; name: string }>): string {
  const lines: string[] = [];
  if (commanders.length > 0) {
    lines.push("Commander");
    for (const c of commanders) {
      lines.push(`1 ${c}`);
    }
    lines.push("");
  }
  lines.push("Deck");
  for (const m of mainboard) {
    lines.push(`${m.qty} ${m.name}`);
  }
  return lines.join("\n") + "\n";
}

function tryConvertJsonDeck(raw: string): NormalizedDeckImport | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  let data: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    data = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  // Archidekt JSON
  if (Array.isArray(data.cards)) {
    const excludedCats = new Set<string>();
    if (Array.isArray(data.categories)) {
      for (const c of data.categories) {
        if (c && typeof c === "object") {
          const obj = c as Record<string, unknown>;
          if (typeof obj.name === "string" && obj.includedInDeck === false) {
            excludedCats.add(obj.name.trim().toLowerCase());
          }
        }
      }
    }
    const commanders: string[] = [];
    const mainboard: Array<{ qty: number; name: string }> = [];
    const maybeboard: string[] = [];
    for (const entry of data.cards) {
      if (!entry || typeof entry !== "object") continue;
      const obj = entry as Record<string, unknown>;
      if (obj.deletedAt) continue;
      const cardObj = (obj.card as Record<string, unknown>) || {};
      const oracleCard = (cardObj.oracleCard as Record<string, unknown>) || {};
      const name = String(oracleCard.name || cardObj.name || "").trim();
      if (!name) continue;
      const qty = Math.max(1, Math.min(100, Number(obj.quantity || 1) || 1));
      const cats = Array.isArray(obj.categories)
        ? obj.categories.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
        : [];
      const isCmdr = cats.some((c) => c === "commander" || c === "commanders" || c.startsWith("commander{"));
      const isMaybe = cats.some((c) => c.includes("maybeboard") || c.includes("considering") || c.includes("sideboard"));
      const isSkip = cats.some((c) => excludedCats.has(c) || isMaybe);
      if (isSkip && !isCmdr) {
        if (isMaybe && !maybeboard.includes(name)) maybeboard.push(name);
        continue;
      }
      if (isCmdr) {
        for (let i = 0; i < qty; i++) commanders.push(name);
      } else {
        mainboard.push({ qty, name });
      }
    }
    if (commanders.length > 0 || mainboard.length > 0) {
      return { text: formatStandardDeck(commanders, mainboard), detectedFormat: "Archidekt JSON", maybeboard };
    }
  }

  // Moxfield JSON
  const boards = (data.boards as Record<string, unknown>) || {};
  const extractMoxBoard = (key: string): Array<{ qty: number; name: string }> => {
    const b = (boards[key] as Record<string, unknown>) || {};
    const rawMap =
      b && typeof b.cards === "object" && b.cards
        ? (b.cards as Record<string, unknown>)
        : typeof data[key] === "object" && data[key]
        ? (data[key] as Record<string, unknown>)
        : null;
    if (!rawMap) return [];
    const out: Array<{ qty: number; name: string }> = [];
    for (const val of Object.values(rawMap)) {
      if (!val || typeof val !== "object") continue;
      const obj = val as Record<string, unknown>;
      const cardObj = (obj.card as Record<string, unknown>) || {};
      const name = String(cardObj.name || "").trim();
      if (!name) continue;
      const qty = Math.max(1, Math.min(100, Number(obj.quantity || 1) || 1));
      out.push({ qty, name });
    }
    return out;
  };
  const moxCmdrs = extractMoxBoard("commanders").flatMap((x) => Array(x.qty).fill(x.name) as string[]);
  const moxMain = extractMoxBoard("mainboard");
  const moxMaybe = [
    ...extractMoxBoard("maybeboard"),
    ...extractMoxBoard("sideboard"),
  ].map((x) => x.name);
  if (moxCmdrs.length > 0 || moxMain.length > 0) {
    return { text: formatStandardDeck(moxCmdrs, moxMain), detectedFormat: "Moxfield JSON", maybeboard: moxMaybe };
  }

  return null;
}

function tryConvertCockatriceXml(raw: string): NormalizedDeckImport | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("<") || !/<card\b/i.test(trimmed)) return null;
  const parser = new DOMParser();
  const doc = parser.parseFromString(trimmed, "application/xml");
  if (doc.querySelector("parsererror")) return null;

  const commanders: string[] = [];
  const mainboard: Array<{ qty: number; name: string }> = [];
  const zones = Array.from(doc.querySelectorAll("zone"));
  for (const zone of zones) {
    const zName = (zone.getAttribute("name") || "").trim().toLowerCase();
    if (zName.includes("side") || zName.includes("maybe") || zName.includes("token")) continue;
    const isCmdrZone = zName === "commander" || zName === "commanders";
    for (const cardEl of Array.from(zone.querySelectorAll("card"))) {
      const name = (cardEl.getAttribute("name") || "").trim();
      if (!name) continue;
      const qty = Math.max(1, Math.min(100, Number(cardEl.getAttribute("number") || 1) || 1));
      if (isCmdrZone) {
        for (let i = 0; i < qty; i++) commanders.push(name);
      } else {
        mainboard.push({ qty, name });
      }
    }
  }
  if (commanders.length > 0 || mainboard.length > 0) {
    return { text: formatStandardDeck(commanders, mainboard), detectedFormat: "Cockatrice (.cod)" };
  }
  return null;
}

function tryConvertCsvDeck(raw: string, filename?: string): NormalizedDeckImport | null {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  const firstLine = trimmed.split(/\r?\n/, 1)[0] || "";
  const looksCsv =
    Boolean(filename && filename.toLowerCase().endsWith(".csv")) ||
    (firstLine.includes(",") && /\b(name|card name|quantity|count)\b/i.test(firstLine));
  if (!looksCsv) return null;

  const rows = parseCsvRows(trimmed);
  if (rows.length < 2) return null;
  const headers = rows[0].map((h) => h.trim().toLowerCase());

  const findCol = (candidates: string[]) => headers.findIndex((h) => candidates.includes(h));
  const nameIdx = findCol(["name", "card name", "card"]);
  if (nameIdx < 0) return null;

  const qtyIdx = findCol(["quantity", "count", "qty", "amount"]);
  const catIdx = findCol(["category", "categories", "board", "section", "zone", "tags", "type"]);

  const commanders: string[] = [];
  const mainboard: Array<{ qty: number; name: string }> = [];
  const maybeboard: string[] = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const name = (r[nameIdx] || "").trim();
    if (!name) continue;
    const qtyRaw = qtyIdx >= 0 ? Number((r[qtyIdx] || "1").trim()) : 1;
    const qty = Number.isFinite(qtyRaw) && qtyRaw > 0 ? Math.min(100, Math.trunc(qtyRaw)) : 1;
    const catRaw = catIdx >= 0 ? (r[catIdx] || "").trim().toLowerCase() : "";
    const catParts = catRaw
      .split(/[,;|]/)
      .map((s) => s.trim())
      .filter(Boolean);

    const isCmdr = catParts.some((c) => c === "commander" || c === "commanders" || c.startsWith("commander{"));
    const isMaybe = catParts.some(
      (c) => c.includes("sideboard") || c.includes("maybeboard") || c.includes("considering")
    );
    const isSkip = isMaybe || catParts.some((c) => c === "tokens");
    if (isSkip && !isCmdr) {
      if (isMaybe && !maybeboard.includes(name)) maybeboard.push(name);
      continue;
    }
    if (isCmdr) {
      for (let k = 0; k < qty; k++) commanders.push(name);
    } else {
      mainboard.push({ qty, name });
    }
  }

  if (commanders.length === 0 && mainboard.length === 0) return null;
  const label = headers.includes("tradelist count")
    ? "Moxfield CSV"
    : headers.includes("set code") && headers.includes("scryfall id")
    ? "ManaBox CSV"
    : headers.includes("categories") || headers.includes("category")
    ? "Archidekt CSV"
    : "CSV";
  return { text: formatStandardDeck(commanders, mainboard), detectedFormat: label, maybeboard };
}

export function normalizeImportedDeckText(raw: string, filename?: string): NormalizedDeckImport {
  const jsonRes = tryConvertJsonDeck(raw);
  if (jsonRes) return jsonRes;

  const xmlRes = tryConvertCockatriceXml(raw);
  if (xmlRes) return xmlRes;

  const csvRes = tryConvertCsvDeck(raw, filename);
  if (csvRes) return csvRes;

  // Also extract Maybeboard / Considering section entries from plain-text decklists so the Considering drawer auto-seeds them
  const maybeboard: string[] = [];
  let inMaybe = false;
  for (const rawLine of raw.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      inMaybe = false;
      continue;
    }
    const sec = line.replace(/:$/, "").toLowerCase();
    if (sec === "maybeboard" || sec === "considering") {
      inMaybe = true;
      continue;
    }
    if (
      sec === "commander" ||
      sec === "commanders" ||
      sec === "deck" ||
      sec === "mainboard" ||
      sec === "main" ||
      sec === "sideboard" ||
      sec === "tokens" ||
      sec === "companion"
    ) {
      inMaybe = false;
      continue;
    }
    if (inMaybe) {
      const m = line.match(/^(?:\d+x?\s+)?(.+?)(?:\s+\([A-Z0-9]{2,6}\)\s*\S*)?(?:\s+\[[^\]]+\])?$/i);
      const name = m ? m[1].trim() : line;
      if (name && !maybeboard.includes(name)) maybeboard.push(name);
    }
  }

  return { text: raw, detectedFormat: null, ...(maybeboard.length > 0 ? { maybeboard } : {}) };
}
