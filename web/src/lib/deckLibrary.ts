/**
 * Multi-deck local browser library (`localStorage`) so Commander players can keep,
 * switch between, and delete multiple decks without overwriting their active deck.
 */

const DECK_LIBRARY_KEY = "scrylens-deck-library-v1";
const MAX_SAVED_DECKS = 15;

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
  }
): { list: SavedDeckEntry[]; entry: SavedDeckEntry } {
  const title =
    input.preferredTitle?.trim() ||
    (input.commanders.length > 0 ? input.commanders.join(" + ") : `Commander Deck (${input.cardCount})`);
  const id = deckIdentityKey(input.commanders, title);
  const entry: SavedDeckEntry = {
    id,
    title,
    commanders: input.commanders.slice(),
    colorIdentity: input.colorIdentity || "",
    cardCount: input.cardCount,
    bracketLevel: input.bracketLevel,
    text: input.text.trim(),
    updatedAt: Date.now(),
  };
  const next = [entry, ...existing.filter((d) => d.id !== id)];
  return { list: persistLibrary(next), entry };
}

export function removeSavedDeck(existing: SavedDeckEntry[], id: string): SavedDeckEntry[] {
  return persistLibrary(existing.filter((d) => d.id !== id));
}
