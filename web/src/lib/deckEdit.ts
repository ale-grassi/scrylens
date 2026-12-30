import { cardKey } from "@/lib/deckCodec";
import type { CardHit, CommittedDeck, DeckCardEntry } from "@/lib/types";

export type ExportPlatform = "moxfield" | "archidekt" | "plain" | "arena";

export const QUICK_DECK_TAGS = [
  "Ramp",
  "Card Draw",
  "Spot Removal",
  "Board Wipe",
  "Counterspell",
  "Protection",
  "Graveyard Hate",
  "Tutor",
  "Combo",
  "Finisher",
  "Synergy",
] as const;

const SECTION_HEADER_RE =
  /^(?:\/\/\s*)?(commander|commanders|deck|mainboard|sideboard|maybeboard|considering|tokens|companion)\s*:?\s*$/i;

interface ParsedDeckLine {
  raw: string;
  section: string;
  qty: number;
  name: string;
  setPart: string;
  tags: string[];
  isCard: boolean;
}

function parseDeckLine(raw: string, currentSection: string): ParsedDeckLine {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("//")) {
    return { raw, section: currentSection, qty: 0, name: "", setPart: "", tags: [], isCard: false };
  }
  if (SECTION_HEADER_RE.test(trimmed)) {
    return { raw, section: currentSection, qty: 0, name: "", setPart: "", tags: [], isCard: false };
  }

  let body = trimmed;
  let qty = 1;
  const qtyMatch = body.match(/^(\d+)\s*x?\s+(.+)$/i);
  if (qtyMatch) {
    qty = Math.max(1, parseInt(qtyMatch[1], 10) || 1);
    body = qtyMatch[2].trim();
  }

  const tags: string[] = [];
  // Extract Moxfield `#Tag` / `#!Tag` markers
  body = body.replace(/\s+#!?([^\s#[\]]+(?:\s+[^\s#[\]]+)*?)(?=\s+#|\s+\[|\s+\^|$)/g, (_m, tag: string) => {
    const clean = tag.trim();
    if (clean) tags.push(clean);
    return "";
  });
  // Extract Archidekt `[Category]` markers & `^Color^` markers
  body = body.replace(/\s*\[([^\]]+)\]/g, (_m, rawCats: string) => {
    for (const part of rawCats.split(",")) {
      const clean = part.replace(/\{[^}]*\}/g, "").trim();
      if (clean && !/^commander$/i.test(clean) && !/^sideboard$/i.test(clean) && !/^maybeboard$/i.test(clean)) {
        tags.push(clean);
      }
    }
    return "";
  });
  body = body.replace(/\s*\^[^^]+\^/g, "");
  body = body.replace(/\s*\*F\*\s*/gi, " ").trim();

  // Separate trailing set code / collector number e.g. `(MKC) 15`
  let setPart = "";
  const setMatch = body.match(/\s+(\([A-Z0-9]{2,6}\)(?:\s+[A-Za-z0-9★-]+)?)$/i);
  if (setMatch) {
    setPart = setMatch[1].trim();
    body = body.slice(0, body.length - setMatch[0].length).trim();
  }

  if (!body) {
    return { raw, section: currentSection, qty: 0, name: "", setPart: "", tags: [], isCard: false };
  }

  return {
    raw,
    section: currentSection,
    qty,
    name: body,
    setPart,
    tags,
    isCard: true,
  };
}

function parseAllDeckLines(deckText: string): ParsedDeckLine[] {
  const lines = deckText.replace(/\r\n/g, "\n").split("\n");
  let section = "mainboard";
  const out: ParsedDeckLine[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    const hdr = trimmed.match(SECTION_HEADER_RE);
    if (hdr) {
      const kw = hdr[1].toLowerCase();
      if (kw.startsWith("commander")) section = "commander";
      else if (kw === "sideboard") section = "sideboard";
      else if (kw === "maybeboard" || kw === "considering") section = "maybeboard";
      else section = "mainboard";
      out.push({ raw, section, qty: 0, name: "", setPart: "", tags: [], isCard: false });
      continue;
    }
    const parsed = parseDeckLine(raw, section);
    // Archidekt inline `[Commander{top}]` marks commander even without a COMMANDER header
    if (parsed.isCard && /\[[^\]]*commander[^\]]*\]/i.test(raw)) {
      parsed.section = "commander";
    }
    out.push(parsed);
  }
  return out;
}

function formatEditedCardLine(qty: number, name: string, setPart: string, tags: string[]): string {
  const bits = [`${qty} ${name}`];
  if (setPart) bits.push(setPart);
  for (const t of tags) {
    const clean = t.trim().replace(/[#[\]]/g, "");
    if (clean) bits.push(`#${clean.replace(/\s+/g, "-")}`);
  }
  return bits.join(" ");
}

/** Extracts user-assigned Moxfield `#Tag` / Archidekt `[Category]` tags keyed by normalized `cardKey(name)`. */
export function extractDeckCustomTags(deckText: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const line of parseAllDeckLines(deckText)) {
    if (!line.isCard || line.tags.length === 0) continue;
    const key = cardKey(line.name);
    const existing = map.get(key) || [];
    for (const rawTag of line.tags) {
      const display = rawTag.replace(/-/g, " ").trim();
      if (display && !existing.some((x) => x.toLowerCase() === display.toLowerCase())) {
        existing.push(display);
      }
    }
    map.set(key, existing);
  }
  return map;
}

/** Adds `qty` copies of `cardName` to the mainboard of `deckText`, preserving commanders & sideboards. */
export function addCardToDeckText(
  deckText: string,
  cardName: string,
  qty = 1,
  tag?: string
): string {
  const targetKey = cardKey(cardName);
  const parsed = parseAllDeckLines(deckText);
  const lines = parsed.map((p) => p.raw);

  // If already in mainboard, increment quantity on that exact line
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isCard && p.section === "mainboard" && cardKey(p.name) === targetKey) {
      const nextTags = tag && !p.tags.some((t) => t.toLowerCase() === tag.toLowerCase())
        ? [...p.tags, tag]
        : p.tags;
      lines[i] = formatEditedCardLine(p.qty + qty, p.name, p.setPart, nextTags);
      return lines.join("\n").trim() + "\n";
    }
  }

  // Otherwise insert right after the last mainboard card (before any SIDEBOARD / COMMANDER footer)
  const newLine = formatEditedCardLine(qty, cardName.trim(), "", tag ? [tag] : []);
  let insertIdx = -1;
  for (let i = 0; i < parsed.length; i++) {
    if (parsed[i].isCard && parsed[i].section === "mainboard") {
      insertIdx = i + 1;
    }
  }

  if (insertIdx >= 0) {
    lines.splice(insertIdx, 0, newLine);
  } else {
    // Fallback: insert before SIDEBOARD if present, else append
    const sbIdx = parsed.findIndex((p) => !p.isCard && /^\s*(?:\/\/\s*)?sideboard\b/i.test(p.raw));
    if (sbIdx >= 0) {
      lines.splice(sbIdx, 0, newLine, "");
    } else {
      lines.push(newLine);
    }
  }

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

/** Removes 1 copy (or all copies when `removeAll=true`) of `cardName` from the mainboard of `deckText`. */
export function removeCardFromDeckText(
  deckText: string,
  cardName: string,
  commanderNames: string[] = [],
  removeAll = false
): { text: string; removedQty: number; wasCommander: boolean } {
  const targetKey = cardKey(cardName);
  const cmdKeys = new Set(commanderNames.map((c) => cardKey(c)));
  const parsed = parseAllDeckLines(deckText);
  const lines = parsed.map((p) => p.raw);

  // First try removing from mainboard
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isCard && p.section === "mainboard" && cardKey(p.name) === targetKey) {
      if (cmdKeys.has(targetKey)) {
        return { text: deckText, removedQty: 0, wasCommander: true };
      }
      if (!removeAll && p.qty > 1) {
        lines[i] = formatEditedCardLine(p.qty - 1, p.name, p.setPart, p.tags);
        return { text: lines.join("\n").trim() + "\n", removedQty: 1, wasCommander: false };
      }
      lines.splice(i, 1);
      return {
        text: lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n",
        removedQty: p.qty,
        wasCommander: false,
      };
    }
  }

  // Check if the card was in the Commander section
  const isCmd =
    cmdKeys.has(targetKey) ||
    parsed.some((p) => p.isCard && p.section === "commander" && cardKey(p.name) === targetKey);
  if (isCmd) {
    return { text: deckText, removedQty: 0, wasCommander: true };
  }

  return { text: deckText, removedQty: 0, wasCommander: false };
}

/** Assigns (or clears when empty) a Moxfield-style `#Tag` on a mainboard card in `deckText`. */
export function setCardTagInDeckText(deckText: string, cardName: string, tag: string): string {
  const targetKey = cardKey(cardName);
  const cleanTag = tag.trim();
  const parsed = parseAllDeckLines(deckText);
  const lines = parsed.map((p) => p.raw);

  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isCard && p.section === "mainboard" && cardKey(p.name) === targetKey) {
      const nextTags = cleanTag ? [cleanTag] : [];
      lines[i] = formatEditedCardLine(p.qty, p.name, p.setPart, nextTags);
      return lines.join("\n").trim() + "\n";
    }
  }
  return deckText;
}

/** Resolves a Moxfield/Archidekt display tag for a card using custom user tags first, then smart functional role. */
export function resolveDeckCardTag(
  card: CardHit,
  customTags: Map<string, string[]>,
  roleByName: Map<string, string>
): string {
  const userTags = customTags.get(cardKey(card.name));
  if (userTags && userTags.length > 0) return userTags[0];
  const front = (card.type_line || "").split(" // ")[0];
  if (front.includes("Land")) return "Lands";
  return roleByName.get(card.name) || "Synergy & Core";
}

/** Formats the active deck into clean import-ready text for Moxfield, Archidekt, Plain/MTGO, or Arena. */
export function formatDeckForPlatform(
  deck: CommittedDeck,
  platform: ExportPlatform,
  opts: { includeTags?: boolean; roleByName?: Map<string, string> } = {}
): string {
  const { includeTags = true, roleByName = new Map<string, string>() } = opts;
  const customTags = extractDeckCustomTags(deck.text);
  const commanders: CardHit[] = deck.cards?.commanders || [];
  const mainboard: DeckCardEntry[] = deck.cards?.mainboard || [];

  // Fallback if card detail list isn't populated yet
  if (commanders.length === 0 && mainboard.length === 0) {
    return deck.text.trim();
  }

  const sortedMain = mainboard.slice().sort((a, b) => a.card.name.localeCompare(b.card.name));

  if (platform === "archidekt") {
    const out: string[] = [];
    for (const c of commanders) {
      out.push(`1x ${c.name} [Commander{top}]`);
    }
    for (const entry of sortedMain) {
      if (includeTags) {
        const tag = resolveDeckCardTag(entry.card, customTags, roleByName);
        out.push(`${entry.qty}x ${entry.card.name} [${tag}]`);
      } else {
        out.push(`${entry.qty}x ${entry.card.name}`);
      }
    }
    return out.join("\n");
  }

  if (platform === "moxfield") {
    const out: string[] = [];
    for (const entry of sortedMain) {
      if (includeTags) {
        const tag = resolveDeckCardTag(entry.card, customTags, roleByName);
        const slug = tag.replace(/[#[\]]/g, "").replace(/\s+/g, "-");
        out.push(`${entry.qty} ${entry.card.name} #${slug}`);
      } else {
        out.push(`${entry.qty} ${entry.card.name}`);
      }
    }
    if (commanders.length > 0) {
      out.push("", "COMMANDER:");
      for (const c of commanders) {
        out.push(`1 ${c.name}`);
      }
    }
    return out.join("\n");
  }

  if (platform === "arena") {
    const out: string[] = [];
    if (commanders.length > 0) {
      out.push("Commander");
      for (const c of commanders) {
        out.push(`1 ${c.name}`);
      }
      out.push("");
    }
    out.push("Deck");
    for (const entry of sortedMain) {
      out.push(`${entry.qty} ${entry.card.name}`);
    }
    return out.join("\n");
  }

  // Plain text / MTGO / ManaBox / EDHREC / TCGplayer universal format
  const out: string[] = [];
  for (const entry of sortedMain) {
    out.push(`${entry.qty} ${entry.card.name}`);
  }
  if (commanders.length > 0) {
    out.push("");
    for (const c of commanders) {
      out.push(`1 ${c.name}`);
    }
  }
  return out.join("\n");
}

export function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
