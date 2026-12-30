/**
 * Strict, SSRF-safe decklist input helper for the Cloudflare Worker AI gateway.
 * Accepts pasted multi-line decklists (<= 32 KiB) or public Archidekt deck URLs.
 */

const ARCHIDEKT_URL_RE = /^https:\/\/(?:www\.)?archidekt\.com\/decks\/(\d+)(?:[/?#].*)?$/i;
const MOXFIELD_URL_RE = /^https:\/\/(?:www\.)?moxfield\.com\/decks\/([A-Za-z0-9_-]+)(?:[/?#].*)?$/i;
const USER_AGENT = "scrylens-mcp-worker/0.3 (+https://github.com/ale-grassi/scrylens)";

export const MAX_DECK_TEXT_BYTES = 32 * 1024;
const MAX_ARCHIDEKT_RESPONSE_BYTES = 512 * 1024;
const ARCHIDEKT_TIMEOUT_MS = 10_000;

interface ArchidektCategoryMeta {
  name?: string;
  includedInDeck?: boolean;
  isPremier?: boolean;
}

interface ArchidektCardEntry {
  quantity?: number;
  categories?: string[];
  deleted?: boolean;
  card?: {
    oracleCard?: {
      name?: string;
    };
  };
}

interface ArchidektDeckJson {
  name?: string;
  categories?: ArchidektCategoryMeta[];
  cards?: ArchidektCardEntry[];
}

export class DeckInputError extends Error {
  public readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "DeckInputError";
    this.status = status;
  }
}

async function readBoundedText(resp: Response, maxBytes: number): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new DeckInputError("Upstream deck response exceeded safety size limit.", 502);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export interface ImportedDeckResult {
  source: "archidekt" | "moxfield";
  name: string;
  decklist: string;
  url: string;
}

export interface DeckImportOptions {
  /** Optional approved partnership User-Agent secret for Moxfield API (unset by default). */
  moxfieldUserAgent?: string;
}

interface MoxfieldCardSlot {
  quantity?: number;
  card?: { name?: string };
}

interface MoxfieldDeckJson {
  name?: string;
  boards?: {
    commanders?: { cards?: Record<string, MoxfieldCardSlot> };
    mainboard?: { cards?: Record<string, MoxfieldCardSlot> };
  };
}

function formatMoxfieldAsText(data: MoxfieldDeckJson): string {
  const commanders: string[] = [];
  const mainboard: string[] = [];
  for (const slot of Object.values(data.boards?.commanders?.cards || {})) {
    const nm = slot?.card?.name?.trim();
    if (!nm) continue;
    const qty = Math.max(1, Math.min(100, Math.trunc(Number(slot.quantity || 1))));
    commanders.push(`${qty} ${nm}`);
  }
  for (const slot of Object.values(data.boards?.mainboard?.cards || {})) {
    const nm = slot?.card?.name?.trim();
    if (!nm) continue;
    const qty = Math.max(1, Math.min(100, Math.trunc(Number(slot.quantity || 1))));
    mainboard.push(`${qty} ${nm}`);
  }
  if (commanders.length === 0 && mainboard.length === 0) {
    throw new DeckInputError("Moxfield deck returned no cards.", 400);
  }
  const lines: string[] = [];
  if (commanders.length > 0) {
    lines.push("Commander", ...commanders, "");
  }
  lines.push("Deck", ...mainboard);
  const out = lines.join("\n");
  if (new TextEncoder().encode(out).byteLength > MAX_DECK_TEXT_BYTES) {
    throw new DeckInputError("Imported Moxfield deck exceeds the 32 KiB safety limit.", 413);
  }
  return out;
}

export async function fetchDeckFromUrl(rawUrl: string, opts: DeckImportOptions = {}): Promise<ImportedDeckResult> {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) {
    throw new DeckInputError("Missing `url` parameter; pass a public Archidekt deck URL.", 400);
  }
  const moxMatch = MOXFIELD_URL_RE.exec(trimmed);
  if (moxMatch) {
    const moxUa = (opts.moxfieldUserAgent || "").trim();
    if (!moxUa) {
      throw new DeckInputError(
        "Moxfield restricts automated URL fetches to approved API partners. Export the deck as plain text (Moxfield → Export → Copy for Moxfield) and paste it directly.",
        400
      );
    }
    const publicId = moxMatch[1];
    const apiUrl = `https://api2.moxfield.com/v3/decks/all/${publicId}`;
    let resp: Response;
    try {
      resp = await fetch(apiUrl, {
        headers: { Accept: "application/json", "User-Agent": moxUa },
        redirect: "error",
        signal: AbortSignal.timeout(ARCHIDEKT_TIMEOUT_MS),
      });
    } catch (err) {
      throw new DeckInputError(
        `Timed out or failed fetching Moxfield deck ${publicId}: ${String((err as Error)?.message || err)}`,
        502
      );
    }
    if (!resp.ok) {
      const status = resp.status === 404 || resp.status === 403 ? 400 : 502;
      throw new DeckInputError(
        `Failed to fetch Moxfield deck ${publicId} (HTTP ${resp.status}). Make sure the deck is public or paste the exported text directly.`,
        status
      );
    }
    const text = await readBoundedText(resp, MAX_ARCHIDEKT_RESPONSE_BYTES);
    let data: MoxfieldDeckJson;
    try {
      data = JSON.parse(text) as MoxfieldDeckJson;
    } catch {
      throw new DeckInputError(`Invalid JSON returned by Moxfield for deck ${publicId}.`, 502);
    }
    return {
      source: "moxfield",
      name: String(data.name || "").trim(),
      decklist: formatMoxfieldAsText(data),
      url: `https://moxfield.com/decks/${publicId}`,
    };
  }
  const archMatch = ARCHIDEKT_URL_RE.exec(trimmed);
  if (!archMatch) {
    throw new DeckInputError(
      "Unsupported deck URL. Pass a public Archidekt URL (https://archidekt.com/decks/<id>).",
      400
    );
  }
  const deckId = archMatch[1];
  const apiUrl = `https://archidekt.com/api/decks/${deckId}/`;
  let resp: Response;
  try {
    resp = await fetch(apiUrl, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      redirect: "error",
      signal: AbortSignal.timeout(ARCHIDEKT_TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeckInputError(
      `Timed out or failed fetching Archidekt deck #${deckId}: ${String((err as Error)?.message || err)}`,
      502
    );
  }
  if (!resp.ok) {
    const status = resp.status === 404 || resp.status === 403 ? 400 : 502;
    throw new DeckInputError(
      `Failed to fetch Archidekt deck #${deckId} (HTTP ${resp.status}). Make sure the deck is public or paste the exported text directly.`,
      status
    );
  }
  const text = await readBoundedText(resp, MAX_ARCHIDEKT_RESPONSE_BYTES);
  let data: ArchidektDeckJson;
  try {
    data = JSON.parse(text) as ArchidektDeckJson;
  } catch {
    throw new DeckInputError(`Invalid JSON returned by Archidekt for deck #${deckId}.`, 502);
  }
  return {
    source: "archidekt",
    name: String(data.name || "").trim(),
    decklist: formatArchidektAsText(data),
    url: `https://archidekt.com/decks/${deckId}`,
  };
}

export async function resolveDeckInput(raw: string, paramName = "deck"): Promise<string> {
  const trimmed = (raw || "").trim();
  if (!trimmed) {
    throw new DeckInputError(
      `\`${paramName}\` cannot be empty; provide a pasted multi-line decklist or a public Archidekt URL.`,
      400
    );
  }
  if (new TextEncoder().encode(raw).byteLength > MAX_DECK_TEXT_BYTES) {
    throw new DeckInputError(`\`${paramName}\` exceeds the 32 KiB safety limit.`, 413);
  }

  if (ARCHIDEKT_URL_RE.test(trimmed)) {
    const imported = await fetchDeckFromUrl(trimmed);
    return imported.decklist;
  }

  if (MOXFIELD_URL_RE.test(trimmed)) {
    throw new DeckInputError(
      "Moxfield blocks automated API fetches from serverless workers. Export the deck as plain text (Moxfield -> Export -> Copy for MTGO / Text) and pass the pasted decklist text instead.",
      400
    );
  }

  if (/^https?:\/\//i.test(trimmed)) {
    throw new DeckInputError(
      `Unsupported deck URL in \`${paramName}\`. Pass a public Archidekt URL (https://archidekt.com/decks/<id>) or paste the plain-text decklist.`,
      400
    );
  }

  if (!trimmed.includes("\n")) {
    throw new DeckInputError(
      `\`${paramName}\` must be a multi-line decklist or a public Archidekt URL.`,
      400
    );
  }

  return raw;
}

function formatArchidektAsText(data: ArchidektDeckJson): string {
  const commanders: string[] = [];
  const mainboard: string[] = [];
  const excludedCats = new Set(["maybeboard", "sideboard", "considering"]);
  const premierCats = new Set(["commander", "commanders"]);

  // Respect Archidekt category metadata (`includedInDeck: false` / `isPremier: true`) matching web/src/lib/deckImport.ts
  for (const meta of data.categories || []) {
    const nm = String(meta?.name || "").trim().toLowerCase();
    if (!nm) continue;
    if (meta.isPremier) premierCats.add(nm);
    if (meta.includedInDeck === false && !premierCats.has(nm)) {
      excludedCats.add(nm);
    }
  }

  for (const entry of data.cards || []) {
    if (entry.deleted) continue;
    const name = entry.card?.oracleCard?.name?.trim();
    if (!name) continue;
    const qty = Math.max(1, Math.min(100, Math.trunc(Number(entry.quantity || 1))));
    const cats = (entry.categories || []).map((c) => String(c).trim()).filter(Boolean);
    const lowCats = cats.map((c) => c.toLowerCase());
    const isCmdr = lowCats.some((c) => premierCats.has(c));
    const isExcluded = lowCats.some((c) => excludedCats.has(c));
    if (isExcluded && !isCmdr) continue;
    if (isCmdr) {
      commanders.push(`${qty} ${name}`);
    } else {
      const primaryCat = cats.find((c) => !excludedCats.has(c.toLowerCase()));
      const catTag = primaryCat ? ` [${primaryCat}]` : "";
      mainboard.push(`${qty} ${name}${catTag}`);
    }
  }

  if (commanders.length === 0 && mainboard.length === 0) {
    throw new DeckInputError("Archidekt deck returned no cards.", 400);
  }

  const lines: string[] = [];
  if (commanders.length > 0) {
    lines.push("Commander");
    lines.push(...commanders);
    lines.push("");
  }
  lines.push("Deck");
  lines.push(...mainboard);
  const out = lines.join("\n");
  if (new TextEncoder().encode(out).byteLength > MAX_DECK_TEXT_BYTES) {
    throw new DeckInputError("Imported Archidekt deck exceeds the 32 KiB safety limit.", 413);
  }
  return out;
}
