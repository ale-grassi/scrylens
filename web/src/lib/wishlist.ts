import { cardKey } from "@/lib/deckCodec";

export const WISHLIST_STORAGE_KEY = "scrylens-wishlist-v1";
export const MAX_WISHLIST = 200;

export interface WishlistCommander {
  name: string;
  colorIdentity?: string;
  note?: string;
  addedAt: number;
}

export function loadWishlistCommanders(): WishlistCommander[] {
  try {
    const raw = localStorage.getItem(WISHLIST_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is WishlistCommander =>
          Boolean(x && typeof x === "object" && typeof x.name === "string" && x.name.trim())
      )
      .slice(0, MAX_WISHLIST);
  } catch {
    return [];
  }
}

export function saveWishlistCommanders(items: WishlistCommander[]): WishlistCommander[] {
  const trimmed = items.slice(0, MAX_WISHLIST);
  try {
    if (trimmed.length === 0) {
      localStorage.removeItem(WISHLIST_STORAGE_KEY);
    } else {
      localStorage.setItem(WISHLIST_STORAGE_KEY, JSON.stringify(trimmed));
    }
  } catch {
    // ignore storage quota errors
  }
  return trimmed;
}

export function isCommanderWishlisted(list: WishlistCommander[], name: string): boolean {
  const target = cardKey(name);
  if (!target) return false;
  return list.some((x) => cardKey(x.name) === target);
}

export function toggleWishlistCommander(
  list: WishlistCommander[],
  name: string,
  meta: { colorIdentity?: string; note?: string } = {}
): { list: WishlistCommander[]; added: boolean; limitReached?: boolean } {
  const clean = name.trim();
  const target = cardKey(clean);
  if (!target) return { list, added: false };
  const exists = list.some((x) => cardKey(x.name) === target);
  if (exists) {
    const next = saveWishlistCommanders(list.filter((x) => cardKey(x.name) !== target));
    return { list: next, added: false };
  }
  if (list.length >= MAX_WISHLIST) {
    return { list, added: false, limitReached: true };
  }
  const entry: WishlistCommander = {
    name: clean,
    colorIdentity: meta.colorIdentity,
    note: meta.note?.trim() || undefined,
    addedAt: Date.now(),
  };
  const next = saveWishlistCommanders([entry, ...list]);
  return { list: next, added: true };
}

export function updateWishlistCommanderNote(
  list: WishlistCommander[],
  name: string,
  note: string
): WishlistCommander[] {
  const target = cardKey(name);
  if (!target) return list;
  const cleanNote = note.trim();
  return saveWishlistCommanders(
    list.map((x) =>
      cardKey(x.name) === target ? { ...x, note: cleanNote || undefined } : x
    )
  );
}
