import { cardKey } from "@/lib/deckCodec";
import type { CardHit, CommittedDeck, DeckCardEntry } from "@/lib/types";

export type ExportPlatform = "moxfield" | "archidekt" | "plain" | "arena" | "csv" | "markdown";

export const QUICK_DECK_TAGS = [
  "Ramp",
  "Card Draw",
  "Spot Removal",
  "Board Wipes",
  "Counterspells",
  "Protection",
  "Graveyard Hate",
  "Tutors",
  "Token Makers",
  "Combo",
  "Finisher",
  "Core",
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
      else if (kw === "tokens" || kw === "token") section = "tokens";
      else if (kw === "companion") section = "companion";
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
    if (clean) bits.push(`#${clean.replace(/\s+/g, "_")}`);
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
      const display = rawTag.replace(/_/g, " ").trim();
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

/** Assigns (or clears when empty) the primary Moxfield-style `#Tag` on a mainboard card while preserving secondary tags. */
export function setCardTagInDeckText(deckText: string, cardName: string, tag: string): string {
  const targetKey = cardKey(cardName);
  const cleanTag = tag.trim();
  const parsed = parseAllDeckLines(deckText);
  const lines = parsed.map((p) => p.raw);

  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isCard && p.section === "mainboard" && cardKey(p.name) === targetKey) {
      let nextTags: string[];
      if (cleanTag) {
        const rest = p.tags.slice(1).filter((t) => t.toLowerCase() !== cleanTag.toLowerCase());
        nextTags = [cleanTag, ...rest];
      } else {
        // Clearing primary tag promotes any secondary tag or clears cleanly if single-tagged
        nextTags = p.tags.length > 1 ? p.tags.slice(1) : [];
      }
      lines[i] = formatEditedCardLine(p.qty, p.name, p.setPart, nextTags);
      return lines.join("\n").trim() + "\n";
    }
  }
  return deckText;
}

/**
 * Replaces the deck's Commander(s) cleanly in `deckText`, removing any promoted cards from
 * mainboard so they aren't duplicated and optionally moving old commanders into the 99.
 */
export function setCommandersInDeckText(
  deckText: string,
  newCommanders: string[],
  opts: { moveOldToMainboard?: boolean } = {}
): string {
  const { moveOldToMainboard = false } = opts;
  const cleanCmdrs: string[] = [];
  const newCmdrKeys = new Set<string>();
  for (const nm of newCommanders) {
    const clean = nm.trim();
    if (!clean) continue;
    const k = cardKey(clean);
    if (!newCmdrKeys.has(k)) {
      newCmdrKeys.add(k);
      cleanCmdrs.push(clean);
    }
  }

  const parsed = parseAllDeckLines(deckText);
  const oldCommanders: string[] = [];
  const mainLines: string[] = [];
  const sideLines: string[] = [];
  const maybeLines: string[] = [];
  const seenMainKeys = new Set<string>();

  for (const p of parsed) {
    if (!p.isCard) continue;
    const k = cardKey(p.name);
    if (p.section === "commander") {
      if (!oldCommanders.some((x) => cardKey(x) === k)) oldCommanders.push(p.name);
      continue;
    }
    if (p.section === "sideboard") {
      sideLines.push(formatEditedCardLine(p.qty, p.name, p.setPart, p.tags));
      continue;
    }
    if (p.section === "maybeboard") {
      maybeLines.push(formatEditedCardLine(p.qty, p.name, p.setPart, p.tags));
      continue;
    }
    if (p.section === "tokens" || p.section === "companion") {
      continue;
    }
    if (newCmdrKeys.has(k)) continue;
    seenMainKeys.add(k);
    mainLines.push(formatEditedCardLine(p.qty, p.name, p.setPart, p.tags));
  }

  if (moveOldToMainboard) {
    for (const old of oldCommanders) {
      const k = cardKey(old);
      if (!newCmdrKeys.has(k) && !seenMainKeys.has(k)) {
        seenMainKeys.add(k);
        mainLines.push(`1 ${old}`);
      }
    }
  }

  const out: string[] = [];
  if (cleanCmdrs.length > 0) {
    out.push("Commander");
    for (const c of cleanCmdrs) out.push(`1 ${c}`);
    out.push("");
  }
  out.push("Deck");
  out.push(...mainLines);
  if (sideLines.length > 0) {
    out.push("", "Sideboard");
    out.push(...sideLines);
  }
  if (maybeLines.length > 0) {
    out.push("", "Maybeboard");
    out.push(...maybeLines);
  }
  return out.join("\n").trim() + "\n";
}

export interface DeckDiffEntry {
  name: string;
  qty: number;
}

export interface DeckDiffSummary {
  added: DeckDiffEntry[];
  removed: DeckDiffEntry[];
  totalAdded: number;
  totalRemoved: number;
  commandersChanged: boolean;
  addedCommanders: string[];
  removedCommanders: string[];
}

/** Computes a crisp Cut → Add diff between the originally loaded deck baseline and the current live decklist. */
export function computeDeckDiff(baselineText: string, currentText: string): DeckDiffSummary {
  const tally = (txt: string) => {
    const counts = new Map<string, { name: string; qty: number }>();
    const cmdrs = new Map<string, string>();
    for (const p of parseAllDeckLines(txt)) {
      if (!p.isCard || p.section === "sideboard" || p.section === "maybeboard") continue;
      const k = cardKey(p.name);
      if (p.section === "commander") {
        cmdrs.set(k, p.name);
      }
      const prev = counts.get(k);
      counts.set(k, { name: prev?.name || p.name, qty: (prev?.qty || 0) + p.qty });
    }
    return { counts, cmdrs };
  };

  const base = tally(baselineText);
  const curr = tally(currentText);
  const added: DeckDiffEntry[] = [];
  const removed: DeckDiffEntry[] = [];

  for (const [k, c] of curr.counts.entries()) {
    const bQty = base.counts.get(k)?.qty || 0;
    if (c.qty > bQty) added.push({ name: c.name, qty: c.qty - bQty });
  }
  for (const [k, b] of base.counts.entries()) {
    const cQty = curr.counts.get(k)?.qty || 0;
    if (b.qty > cQty) removed.push({ name: b.name, qty: b.qty - cQty });
  }

  added.sort((a, b) => a.name.localeCompare(b.name));
  removed.sort((a, b) => a.name.localeCompare(b.name));

  const addedCommanders = [...curr.cmdrs.entries()]
    .filter(([k]) => !base.cmdrs.has(k))
    .map(([, nm]) => nm);
  const removedCommanders = [...base.cmdrs.entries()]
    .filter(([k]) => !curr.cmdrs.has(k))
    .map(([, nm]) => nm);

  return {
    added,
    removed,
    totalAdded: added.reduce((s, e) => s + e.qty, 0),
    totalRemoved: removed.reduce((s, e) => s + e.qty, 0),
    commandersChanged: addedCommanders.length > 0 || removedCommanders.length > 0,
    addedCommanders,
    removedCommanders,
  };
}

export function formatChangelogText(diff: DeckDiffSummary): string {
  const lines: string[] = [];
  if (diff.commandersChanged) {
    if (diff.removedCommanders.length) lines.push(`Commander Out: ${diff.removedCommanders.join(", ")}`);
    if (diff.addedCommanders.length) lines.push(`Commander In: ${diff.addedCommanders.join(", ")}`);
    lines.push("");
  }
  if (diff.added.length) {
    lines.push(`Added (+${diff.totalAdded}):`);
    for (const e of diff.added) lines.push(`+ ${e.qty} ${e.name}`);
  }
  if (diff.removed.length) {
    if (lines.length) lines.push("");
    lines.push(`Cut (-${diff.totalRemoved}):`);
    for (const e of diff.removed) lines.push(`- ${e.qty} ${e.name}`);
  }
  return lines.join("\n").trim();
}

/** Formats cards cleanly for Cardmarket Wants List import (uses front face name for DFCs). */
export function formatCardmarketWants(cards: Array<{ name: string; qty?: number }>): string {
  return cards
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => `${c.qty ?? 1} ${c.name.split(" // ")[0].trim()}`)
    .join("\n");
}

/** Builds a direct TCGplayer Mass Entry URL prefilled with the given cards. */
export function buildTcgplayerMassEntryUrl(cards: Array<{ name: string; qty?: number }>): string {
  const encoded = cards
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => `${c.qty ?? 1} ${c.name.split(" // ")[0].trim()}`)
    .join("||");
  return `https://www.tcgplayer.com/massentry?productline=Magic&c=${encodeURIComponent(encoded)}`;
}

export interface LegalitySummary {
  totalIssues: number;
  colorIdentity: string;
  offColorCards: string[];
  nonLegalCards: string[];
  duplicates: Array<{ name: string; qty: number }>;
  deckSize: { total: number; diff: number } | null;
  commanderIssues: string[];
  missingCards: string[];
  otherIssues: string[];
  fixableCount: number;
}

/**
 * Parses WASM `legality_issues` + `missing_from_oracle` into structured human-readable buckets
 * so 65 off-color violations collapse into one clear, actionable group instead of a wall of bullets.
 */
export function parseLegalitySummary(
  legalityIssues: string[],
  missingFromOracle: string[],
  colorIdentity: string,
  commanderNames: string[] = []
): LegalitySummary {
  const cmdrKeys = new Set(commanderNames.map((c) => cardKey(c)));
  const offColorCards: string[] = [];
  const nonLegalCards: string[] = [];
  const duplicates: Array<{ name: string; qty: number }> = [];
  let deckSize: { total: number; diff: number } | null = null;
  const commanderIssues: string[] = [];
  const otherIssues: string[] = [];

  for (const raw of legalityIssues) {
    const s = raw.trim();
    if (!s) continue;

    const offM = s.match(/^outside commander color identity \(([^)]+)\):\s*(.+)$/i);
    if (offM) {
      offColorCards.push(offM[2].trim());
      continue;
    }
    const nlM = s.match(/^not Commander-legal:\s*(.+)$/i);
    if (nlM) {
      const nm = nlM[1].trim();
      if (cmdrKeys.has(cardKey(nm))) {
        commanderIssues.push(s);
      } else {
        nonLegalCards.push(nm);
      }
      continue;
    }
    const dupM = s.match(/^duplicate non-basic card \((\d+)x\):\s*(.+)$/i);
    if (dupM) {
      duplicates.push({ qty: parseInt(dupM[1], 10) || 2, name: dupM[2].trim() });
      continue;
    }
    const szM = s.match(/^deck has (\d+) cards\b/i);
    if (szM) {
      const total = parseInt(szM[1], 10) || 0;
      deckSize = { total, diff: total - 100 };
      continue;
    }
    if (/^(no commander found|too many commanders|ineligible commander|duplicate commander|invalid commander pairing)/i.test(s)) {
      commanderIssues.push(s);
      continue;
    }
    otherIssues.push(s);
  }

  const missingCards: string[] = [];
  for (const rawM of missingFromOracle) {
    const m = rawM.trim();
    if (!m) continue;
    if (cmdrKeys.has(cardKey(m))) {
      commanderIssues.push(`unrecognized commander: ${m}`);
    } else {
      missingCards.push(m);
    }
  }
  const fixableCount =
    offColorCards.length + nonLegalCards.length + duplicates.length + missingCards.length;

  return {
    totalIssues: legalityIssues.length + missingFromOracle.filter((m) => m.trim()).length,
    colorIdentity,
    offColorCards,
    nonLegalCards,
    duplicates,
    deckSize,
    commanderIssues,
    missingCards,
    otherIssues,
    fixableCount,
  };
}

/** Removes all mainboard copies of every listed card name in one pass (never removes commanders). */
export function removeCardsFromDeckText(
  deckText: string,
  cardNames: string[],
  commanderNames: string[] = []
): { text: string; removedCopies: number; removedDistinct: number } {
  const targetKeys = new Set(cardNames.map((n) => cardKey(n)));
  const cmdKeys = new Set(commanderNames.map((c) => cardKey(c)));
  const parsed = parseAllDeckLines(deckText);
  const outLines: string[] = [];
  let removedCopies = 0;
  const removedNames = new Set<string>();

  for (const p of parsed) {
    if (p.isCard && p.section === "mainboard") {
      const k = cardKey(p.name);
      if (targetKeys.has(k) && !cmdKeys.has(k)) {
        removedCopies += p.qty;
        removedNames.add(k);
        continue;
      }
    }
    outLines.push(p.raw);
  }

  return {
    text: outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n",
    removedCopies,
    removedDistinct: removedNames.size,
  };
}

/** Trims duplicate copies of non-basic singleton cards in mainboard down to 1× each. */
export function deduplicateDeckText(
  deckText: string,
  cardNames: string[],
  commanderNames: string[] = []
): { text: string; trimmedCopies: number } {
  const targetKeys = new Set(cardNames.map((n) => cardKey(n)));
  const cmdKeys = new Set(commanderNames.map((c) => cardKey(c)));
  const parsed = parseAllDeckLines(deckText);
  const seen = new Set<string>();
  const outLines: string[] = [];
  let trimmedCopies = 0;

  for (const p of parsed) {
    if (p.isCard && p.section === "mainboard") {
      const k = cardKey(p.name);
      if (targetKeys.has(k)) {
        if (cmdKeys.has(k) || seen.has(k)) {
          trimmedCopies += p.qty;
          continue;
        }
        seen.add(k);
        if (p.qty > 1) {
          trimmedCopies += p.qty - 1;
          outLines.push(formatEditedCardLine(1, p.name, p.setPart, p.tags));
          continue;
        }
      }
    }
    outLines.push(p.raw);
  }

  return {
    text: outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n",
    trimmedCopies,
  };
}

/** One-click atomic cleanup for all removable legality violations (off-color, banned, duplicates, unrecognized). */
export function autoFixLegalityInDeckText(
  deckText: string,
  summary: LegalitySummary,
  commanderNames: string[] = []
): { text: string; summaryMessage: string; changed: boolean } {
  let nextText = deckText;
  const parts: string[] = [];

  if (summary.offColorCards.length > 0) {
    const r = removeCardsFromDeckText(nextText, summary.offColorCards, commanderNames);
    if (r.removedCopies > 0) {
      nextText = r.text;
      parts.push(`cut ${r.removedCopies} off-color card${r.removedCopies === 1 ? "" : "s"}`);
    }
  }
  if (summary.nonLegalCards.length > 0) {
    const r = removeCardsFromDeckText(nextText, summary.nonLegalCards, commanderNames);
    if (r.removedCopies > 0) {
      nextText = r.text;
      parts.push(`removed ${r.removedCopies} illegal card${r.removedCopies === 1 ? "" : "s"}`);
    }
  }
  if (summary.missingCards.length > 0) {
    const r = removeCardsFromDeckText(nextText, summary.missingCards, commanderNames);
    if (r.removedCopies > 0) {
      nextText = r.text;
      parts.push(`removed ${r.removedCopies} unrecognized`);
    }
  }
  if (summary.duplicates.length > 0) {
    const r = deduplicateDeckText(
      nextText,
      summary.duplicates.map((d) => d.name),
      commanderNames
    );
    if (r.trimmedCopies > 0) {
      nextText = r.text;
      parts.push(`deduplicated ${r.trimmedCopies} ${r.trimmedCopies === 1 ? "copy" : "copies"}`);
    }
  }

  const changed = nextText !== deckText;
  const summaryMessage = parts.length
    ? `Fast fix applied: ${parts.join(", ")}.`
    : "No removable legality issues found.";
  return { text: nextText, summaryMessage, changed };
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

  if (platform === "csv") {
    const escCsv = (s: string) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
    const out = ["Count,Name,Zone,Category,Mana Cost,MV,Price EUR,Price USD"];
    for (const c of commanders) {
      out.push(
        [
          "1",
          escCsv(c.name),
          "Commander",
          "Commander",
          escCsv(c.mana_cost || ""),
          String(c.cmc ?? 0),
          c.price_eur != null ? c.price_eur.toFixed(2) : "",
          c.price_usd != null ? c.price_usd.toFixed(2) : "",
        ].join(",")
      );
    }
    for (const entry of sortedMain) {
      const tag = resolveDeckCardTag(entry.card, customTags, roleByName);
      out.push(
        [
          String(entry.qty),
          escCsv(entry.card.name),
          "Mainboard",
          escCsv(tag),
          escCsv(entry.card.mana_cost || ""),
          String(entry.card.cmc ?? 0),
          entry.card.price_eur != null ? entry.card.price_eur.toFixed(2) : "",
          entry.card.price_usd != null ? entry.card.price_usd.toFixed(2) : "",
        ].join(",")
      );
    }
    return out.join("\n");
  }

  if (platform === "markdown") {
    const cmdTitle = commanders.map((c) => c.name).join(" + ") || "Commander Deck";
    const out = [
      `# ${cmdTitle}`,
      "",
      "| Qty | Card | Category | Mana Cost | MV |",
      "|---:|---|---|---|---:|",
    ];
    for (const c of commanders) {
      out.push(`| 1 | **${c.name}** | Commander | \`${c.mana_cost || ""}\` | ${c.cmc ?? 0} |`);
    }
    for (const entry of sortedMain) {
      const tag = resolveDeckCardTag(entry.card, customTags, roleByName);
      out.push(
        `| ${entry.qty} | ${entry.card.name} | ${tag} | \`${entry.card.mana_cost || ""}\` | ${entry.card.cmc ?? 0} |`
      );
    }
    return out.join("\n");
  }

  // Plain text / MTGO / ManaBox / EDHREC / TCGplayer universal format
  const out: string[] = [];
  if (commanders.length > 0) {
    out.push("Commander");
    for (const c of commanders) {
      out.push(`1 ${c.name}`);
    }
    out.push("");
  }
  for (const entry of sortedMain) {
    out.push(`${entry.qty} ${entry.card.name}`);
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
