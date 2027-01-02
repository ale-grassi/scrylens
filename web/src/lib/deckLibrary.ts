/**
 * Multi-deck local browser library (`localStorage`) so Commander players can keep,
 * switch between, and delete multiple decks without overwriting their active deck.
 */

const DECK_LIBRARY_KEY = "scrylens-deck-library-v1";
const MAX_SAVED_DECKS = 24;

export interface SavedDeckEntry {
  id: string;
  title: string;
  commanders: string[];
  colorIdentity: string;
  cardCount: number;
  bracketLevel?: number;
  text: string;
  updatedAt: number;
}

function generateDeckId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `deck-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `deck-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function deckIdentityKey(commanders: string[], fallbackTitle: string): string {
  if (commanders.length > 0) {
    return commanders
      .map((c) => c.trim().toLowerCase())
      .sort()
      .join(" + ");
  }
  return `custom:${fallbackTitle.trim().toLowerCase() || "untitled"}`;
}

export function loadDeckLibrary(): SavedDeckEntry[] {
  try {
    const raw = localStorage.getItem(DECK_LIBRARY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (d): d is SavedDeckEntry =>
          Boolean(d && typeof d === "object" && typeof d.id === "string" && typeof d.text === "string" && d.text.trim())
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, MAX_SAVED_DECKS);
  } catch {
    return [];
  }
}

function persistLibrary(entries: SavedDeckEntry[]): SavedDeckEntry[] {
  const trimmed = entries
    .slice()
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, MAX_SAVED_DECKS);
  try {
    localStorage.setItem(DECK_LIBRARY_KEY, JSON.stringify(trimmed));
  } catch {
    // ignore quota errors
  }
  return trimmed;
}

export function upsertSavedDeck(
  existing: SavedDeckEntry[],
  input: {
    commanders: string[];
    colorIdentity: string;
    cardCount: number;
    bracketLevel?: number;
    text: string;
    preferredTitle?: string;
    activeId?: string | null;
    createNew?: boolean;
  }
): { list: SavedDeckEntry[]; entry: SavedDeckEntry } {
  const cleanText = input.text.trim();
  const defaultTitle =
    input.commanders.length > 0 ? input.commanders.join(" + ") : `Commander Deck (${input.cardCount})`;

  let target: SavedDeckEntry | undefined;
  if (!input.createNew && input.activeId) {
    target = existing.find((d) => d.id === input.activeId);
  }
  if (!input.createNew && !target) {
    // Reuse an existing deck if its normalized text matches identically
    target = existing.find((d) => d.text.trim() === cleanText);
  }
  if (!input.createNew && !target && !input.preferredTitle) {
    // Legacy compatibility: if only one deck with the same commander exists and we have no explicit new-variant flag,
    // check if commanders match an unrenamed legacy entry vs a distinct variant
    const legacyKey = deckIdentityKey(input.commanders, defaultTitle);
    const sameId = existing.find((d) => d.id === legacyKey);
    if (sameId && input.activeId === undefined) {
      target = sameId;
    }
  }

  let id = target?.id || generateDeckId();
  let title = input.preferredTitle?.trim() || "";
  if (!title) {
    if (target) {
      const oldDefault =
        target.commanders.length > 0 ? target.commanders.join(" + ") : `Commander Deck (${target.cardCount})`;
      // Preserve custom user title if they renamed it; otherwise keep synced with current commanders
      title = target.title && target.title !== oldDefault ? target.title : defaultTitle;
    } else {
      const sameTitleCount = existing.filter(
        (d) => d.title.toLowerCase() === defaultTitle.toLowerCase() || d.title.toLowerCase().startsWith(`${defaultTitle.toLowerCase()} (`)
      ).length;
      title = sameTitleCount > 0 ? `${defaultTitle} (${sameTitleCount + 1})` : defaultTitle;
    }
  }

  const entry: SavedDeckEntry = {
    id,
    title,
    commanders: input.commanders.slice(),
    colorIdentity: input.colorIdentity || "",
    cardCount: input.cardCount,
    bracketLevel: input.bracketLevel,
    text: cleanText,
    updatedAt: Date.now(),
  };
  const next = [entry, ...existing.filter((d) => d.id !== id)];
  return { list: persistLibrary(next), entry };
}

export function renameSavedDeck(
  existing: SavedDeckEntry[],
  id: string,
  newTitle: string
): SavedDeckEntry[] {
  const clean = newTitle.trim();
  if (!clean) return existing;
  return persistLibrary(
    existing.map((d) => (d.id === id ? { ...d, title: clean, updatedAt: Date.now() } : d))
  );
}

export function duplicateSavedDeck(
  existing: SavedDeckEntry[],
  id: string
): { list: SavedDeckEntry[]; entry: SavedDeckEntry | null } {
  const src = existing.find((d) => d.id === id);
  if (!src) return { list: existing, entry: null };
  const baseTitle = src.title.replace(/\s*\(Copy(?:\s+\d+)?\)$/i, "").trim();
  const copyCount = existing.filter((d) => d.title.toLowerCase().startsWith(`${baseTitle.toLowerCase()} (copy`)).length;
  const title = copyCount === 0 ? `${baseTitle} (Copy)` : `${baseTitle} (Copy ${copyCount + 1})`;
  const entry: SavedDeckEntry = {
    ...src,
    id: generateDeckId(),
    title,
    updatedAt: Date.now(),
  };
  return { list: persistLibrary([entry, ...existing]), entry };
}

export function removeSavedDeck(existing: SavedDeckEntry[], id: string): SavedDeckEntry[] {
  return persistLibrary(existing.filter((d) => d.id !== id));
}
