/**
 * Local-only persistence for Named Deck Version Snapshots, Markdown Deck Primers,
 * and portable full-workspace JSON Backup / Restore (zero backend required).
 */

const SNAPSHOTS_KEY = "scrylens_deck_snapshots_v1";
const PRIMERS_KEY = "scrylens_deck_primers_v1";
const MAX_SNAPSHOTS_PER_DECK = 15;

export interface DeckSnapshot {
  id: string;
  name: string;
  createdAt: number;
  cardCount: number;
  text: string;
}

type SnapshotStore = Record<string, DeckSnapshot[]>;
type PrimerStore = Record<string, string>;

function readJsonObj<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonObj(key: string, val: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch {
    // ignore storage quota
  }
}

export function listDeckSnapshots(deckKey: string): DeckSnapshot[] {
  if (!deckKey) return [];
  const store = readJsonObj<SnapshotStore>(SNAPSHOTS_KEY, {});
  const list = store[deckKey];
  return Array.isArray(list) ? list : [];
}

export function saveDeckSnapshot(
  deckKey: string,
  name: string,
  text: string,
  cardCount: number
): DeckSnapshot[] {
  if (!deckKey || !text.trim()) return listDeckSnapshots(deckKey);
  const store = readJsonObj<SnapshotStore>(SNAPSHOTS_KEY, {});
  const prev = Array.isArray(store[deckKey]) ? store[deckKey] : [];
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? `snap_${crypto.randomUUID().slice(0, 10)}`
      : `snap_${Date.now().toString(36)}`;
  const entry: DeckSnapshot = {
    id,
    name: name.trim() || `Checkpoint ${prev.length + 1}`,
    createdAt: Date.now(),
    cardCount,
    text: text.trim(),
  };
  const next = [entry, ...prev].slice(0, MAX_SNAPSHOTS_PER_DECK);
  store[deckKey] = next;
  writeJsonObj(SNAPSHOTS_KEY, store);
  return next;
}

export function deleteDeckSnapshot(deckKey: string, snapshotId: string): DeckSnapshot[] {
  if (!deckKey) return [];
  const store = readJsonObj<SnapshotStore>(SNAPSHOTS_KEY, {});
  const prev = Array.isArray(store[deckKey]) ? store[deckKey] : [];
  const next = prev.filter((s) => s.id !== snapshotId);
  store[deckKey] = next;
  writeJsonObj(SNAPSHOTS_KEY, store);
  return next;
}

export function loadDeckPrimer(deckKey: string): string {
  if (!deckKey) return "";
  const store = readJsonObj<PrimerStore>(PRIMERS_KEY, {});
  return typeof store[deckKey] === "string" ? store[deckKey] : "";
}

export function saveDeckPrimer(deckKey: string, content: string): void {
  if (!deckKey) return;
  const store = readJsonObj<PrimerStore>(PRIMERS_KEY, {});
  if (!content.trim()) {
    delete store[deckKey];
  } else {
    store[deckKey] = content;
  }
  writeJsonObj(PRIMERS_KEY, store);
}

const BACKUP_KEYS = [
  "scrylens-deck-library-v1",
  "scrylens-wishlist-v1",
  "scrylens-prints-v1",
  "scrylens-triage-v1",
  "scrylens-last-deck-v1",
  "scrylens_deck_snapshots_v1",
  "scrylens_deck_primers_v1",
  "scrylens_collection_v1",
] as const;

export function exportWorkspaceBackupJson(): string {
  const data: Record<string, unknown> = {};
  for (const k of BACKUP_KEYS) {
    try {
      const raw = localStorage.getItem(k);
      if (raw !== null) {
        try {
          data[k] = JSON.parse(raw);
        } catch {
          data[k] = raw;
        }
      }
    } catch {
      // skip inaccessible entry
    }
  }
  return JSON.stringify(
    {
      format: "scrylens-workspace-backup-v1",
      exported_at: new Date().toISOString(),
      data,
    },
    null,
    2
  );
}

export function importWorkspaceBackupJson(raw: string): { restoredKeys: string[] } {
  const parsed = JSON.parse(raw) as { format?: string; data?: Record<string, unknown> };
  if (!parsed || parsed.format !== "scrylens-workspace-backup-v1" || !parsed.data) {
    throw new Error("Invalid ScryLens workspace backup file.");
  }
  const previousValues = new Map<string, string | null>();
  const restoredKeys: string[] = [];
  try {
    for (const k of BACKUP_KEYS) {
      if (Object.prototype.hasOwnProperty.call(parsed.data, k)) {
        previousValues.set(k, localStorage.getItem(k));
        const val = parsed.data[k];
        localStorage.setItem(k, typeof val === "string" ? val : JSON.stringify(val));
        restoredKeys.push(k);
      }
    }
  } catch (err) {
    // Roll back partial writes on storage quota failure so workspace is never half-corrupted
    for (const [k, prev] of previousValues.entries()) {
      try {
        if (prev === null) localStorage.removeItem(k);
        else localStorage.setItem(k, prev);
      } catch {
        // best-effort rollback
      }
    }
    throw new Error(
      err instanceof Error ? `Backup restore failed (storage full): ${err.message}` : "Backup restore failed."
    );
  }
  return { restoredKeys };
}
