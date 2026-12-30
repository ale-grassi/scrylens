import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { cardKey, downloadTextFile } from "@/lib/deckCodec";
import type { TriageDecision, TriageRecord, TriageState } from "@/lib/types";

const TRIAGE_KEY = "scrylens-triage-v1";
const VALID_DECISIONS = new Set<string>(["keep", "spare", "reject", "pending"]);

function normalizeDeckIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const clean = Array.from(
    new Set(raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0))
  );
  return clean.length > 0 ? clean : undefined;
}

function recordMatchesDeck(rec: TriageRecord, deckId: string | null | undefined): boolean {
  if (!deckId) return true;
  // Legacy records (no deck_ids) remain visible everywhere until edited/removed so no saves vanish on upgrade
  if (!rec.deck_ids || rec.deck_ids.length === 0) return true;
  return rec.deck_ids.includes(deckId);
}

function loadInitialTriage(): TriageState {
  const empty: TriageState = { gaps: {}, cards: new Map() };
  try {
    const raw = localStorage.getItem(TRIAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;

    const gapsObj =
      parsed.gaps && typeof parsed.gaps === "object" && !Array.isArray(parsed.gaps)
        ? (parsed.gaps as Record<string, unknown>)
        : {};
    const srcCards =
      parsed.cards && typeof parsed.cards === "object" && !Array.isArray(parsed.cards)
        ? (parsed.cards as Record<string, unknown>)
        : (parsed as Record<string, unknown>);

    const map = new Map<string, TriageRecord>();
    for (const [k, v] of Object.entries(srcCards)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const obj = v as Record<string, unknown>;
      const nm = typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : k;
      const dec: TriageDecision =
        typeof obj.decision === "string" && VALID_DECISIONS.has(obj.decision)
          ? (obj.decision as TriageDecision)
          : "pending";
      map.set(cardKey(nm), {
        ...obj,
        name: nm,
        decision: dec,
        mana_cost: typeof obj.mana_cost === "string" ? obj.mana_cost : "",
        edhrec_rank: typeof obj.edhrec_rank === "number" ? obj.edhrec_rank : null,
        price_usd: typeof obj.price_usd === "number" ? obj.price_usd : null,
        price_eur: typeof obj.price_eur === "number" ? obj.price_eur : null,
        deck_ids: normalizeDeckIds(obj.deck_ids),
        reason: typeof obj.reason === "string" ? obj.reason : "",
      });
    }
    return { gaps: gapsObj, cards: map };
  } catch {
    return empty;
  }
}

function persistTriage(state: TriageState): void {
  const payload = {
    updated_at: new Date().toISOString(),
    gaps: state.gaps,
    cards: Object.fromEntries(Array.from(state.cards.values()).map((r) => [r.name, r])),
  };
  try {
    localStorage.setItem(TRIAGE_KEY, JSON.stringify(payload));
  } catch {
    toast.warning("Could not save triage to localStorage (storage quota full).");
  }
}

export function useTriageStore(activeDeckId?: string | null) {
  const [state, setState] = useState<TriageState>(loadInitialTriage);
  const stateRef = useRef<TriageState>(state);
  const activeDeckIdRef = useRef<string | null | undefined>(activeDeckId);
  activeDeckIdRef.current = activeDeckId;
  const clearBackupRef = useRef<TriageState | null>(null);
  const clearToastIdRef = useRef<string | number | null>(null);
  const clearBannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [undoClearCount, setUndoClearCount] = useState<number>(0);

  const applyNext = useCallback((next: TriageState) => {
    stateRef.current = next;
    persistTriage(next);
    setState(next);
  }, []);

  const dismissClearUndo = useCallback(() => {
    clearBackupRef.current = null;
    if (clearBannerTimerRef.current) {
      clearTimeout(clearBannerTimerRef.current);
      clearBannerTimerRef.current = null;
    }
    if (clearToastIdRef.current !== null) {
      toast.dismiss(clearToastIdRef.current);
      clearToastIdRef.current = null;
    }
    setUndoClearCount(0);
  }, []);

  const undoClear = useCallback(() => {
    const snap = clearBackupRef.current;
    if (!snap) return;
    const cur = stateRef.current;
    const mergedCards = new Map(snap.cards);
    for (const [k, v] of cur.cards.entries()) mergedCards.set(k, v);
    applyNext({ gaps: { ...snap.gaps, ...cur.gaps }, cards: mergedCards });
    dismissClearUndo();
    toast.success("Restored saved cards.");
  }, [applyNext, dismissClearUndo]);

  const getRecord = useCallback(
    (name: string): TriageRecord | undefined => {
      const rec = state.cards.get(cardKey(name));
      if (!rec) return undefined;
      return recordMatchesDeck(rec, activeDeckId) ? rec : undefined;
    },
    [state.cards, activeDeckId]
  );

  const setDecision = useCallback(
    (
      card: {
        name: string;
        mana_cost?: string;
        edhrec_rank?: number | null;
        price_usd?: number | null;
        price_eur?: number | null;
      },
      decision: TriageDecision | null,
      opts: { reason?: string; toggleOff?: boolean; removeEverywhere?: boolean } = {}
    ) => {
      const { reason, toggleOff = true, removeEverywhere = false } = opts;
      const key = cardKey(card.name);
      const prev = stateRef.current;
      const deckId = activeDeckIdRef.current || null;
      const nextCards = new Map(prev.cards);
      const existing = nextCards.get(key);
      const existingInDeck = Boolean(existing && recordMatchesDeck(existing, deckId));
      let removedSnapshot: TriageRecord | null = null;

      const shouldRemove =
        decision === null ||
        (toggleOff && existing && existingInDeck && existing.decision === decision && reason === undefined);

      if (shouldRemove) {
        if (!existing) return;
        if (!removeEverywhere && deckId && existing.deck_ids && existing.deck_ids.length > 1) {
          const remainingDecks = existing.deck_ids.filter((id) => id !== deckId);
          if (remainingDecks.length > 0) {
            nextCards.set(key, { ...existing, deck_ids: remainingDecks });
          } else {
            if (existing.reason) removedSnapshot = { ...existing };
            nextCards.delete(key);
          }
        } else {
          if (existing.reason) removedSnapshot = { ...existing };
          nextCards.delete(key);
        }
      } else {
        const nextDec: TriageDecision = VALID_DECISIONS.has(decision) ? decision : "pending";
        let nextDeckIds = existing?.deck_ids;
        if (deckId) {
          const baseIds = existing?.deck_ids ? [...existing.deck_ids] : [];
          if (!baseIds.includes(deckId)) baseIds.push(deckId);
          nextDeckIds = baseIds;
        }
        nextCards.set(key, {
          ...(existing || {}),
          name: existing?.name || card.name,
          decision: nextDec,
          mana_cost: card.mana_cost || existing?.mana_cost || "",
          edhrec_rank: card.edhrec_rank ?? existing?.edhrec_rank ?? null,
          price_usd: card.price_usd ?? existing?.price_usd ?? null,
          price_eur: card.price_eur ?? existing?.price_eur ?? null,
          deck_ids: nextDeckIds,
          reason: reason !== undefined ? reason : existing?.reason || "",
          gaps: Array.isArray(existing?.gaps) && existing.gaps.length ? existing.gaps : ["web"],
          sources: Array.isArray(existing?.sources) && existing.sources.length ? existing.sources : ["web"],
        });
      }

      applyNext({ gaps: prev.gaps, cards: nextCards });

      if (removedSnapshot) {
        const snap = removedSnapshot;
        toast(`Removed "${snap.name}" from Saved.`, {
          duration: 7000,
          action: {
            label: "Undo",
            onClick: () => {
              const cur = stateRef.current;
              const restored = new Map(cur.cards);
              restored.set(key, snap);
              applyNext({ gaps: cur.gaps, cards: restored });
            },
          },
        });
      }
    },
    [applyNext]
  );

  const clearScoped = useCallback(
    (scope: "deck" | "all" = "all") => {
      const prev = stateRef.current;
      const deckId = activeDeckIdRef.current || null;
      if (prev.cards.size === 0) return;

      const snap: TriageState = { gaps: { ...prev.gaps }, cards: new Map(prev.cards) };
      let nextCards: Map<string, TriageRecord>;
      let clearedCount = 0;

      if (scope === "deck" && deckId) {
        nextCards = new Map();
        for (const [k, rec] of prev.cards.entries()) {
          if (!recordMatchesDeck(rec, deckId)) {
            nextCards.set(k, rec);
          } else if (rec.deck_ids && rec.deck_ids.length > 1) {
            const rest = rec.deck_ids.filter((id) => id !== deckId);
            if (rest.length > 0) nextCards.set(k, { ...rec, deck_ids: rest });
            clearedCount += 1;
          } else {
            clearedCount += 1;
          }
        }
      } else {
        nextCards = new Map();
        clearedCount = prev.cards.size;
      }

      if (clearedCount === 0) return;

      dismissClearUndo();
      clearBackupRef.current = snap;
      setUndoClearCount(clearedCount);
      applyNext({ gaps: scope === "all" ? {} : prev.gaps, cards: nextCards });

      clearBannerTimerRef.current = setTimeout(() => {
        clearBackupRef.current = null;
        clearBannerTimerRef.current = null;
        setUndoClearCount(0);
      }, 10000);

      clearToastIdRef.current = toast(`Cleared ${clearedCount} saved card(s).`, {
        duration: 10000,
        action: {
          label: "Undo",
          onClick: () => {
            undoClear();
          },
        },
      });
    },
    [applyNext, dismissClearUndo, undoClear]
  );

  const clearAll = useCallback(() => clearScoped("all"), [clearScoped]);

  const importJsonText = useCallback(
    (rawText: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        toast.error("Invalid JSON file.");
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        toast.error("Unrecognized triage ledger JSON structure.");
        return;
      }
      const root = parsed as Record<string, unknown>;
      const rawCards =
        root.cards && typeof root.cards === "object" && !Array.isArray(root.cards)
          ? (root.cards as Record<string, unknown>)
          : root;

      const prev = stateRef.current;
      const deckId = activeDeckIdRef.current || null;
      const nextGaps =
        root.gaps && typeof root.gaps === "object" && !Array.isArray(root.gaps)
          ? { ...prev.gaps, ...(root.gaps as Record<string, unknown>) }
          : prev.gaps;
      const nextCards = new Map(prev.cards);
      let imported = 0;
      let keptBrowser = 0;

      for (const [k, v] of Object.entries(rawCards)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const rec = v as Record<string, unknown>;
        const nm = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : k;
        const key = cardKey(nm);
        const incDec: TriageDecision =
          typeof rec.decision === "string" && VALID_DECISIONS.has(rec.decision)
            ? (rec.decision as TriageDecision)
            : "pending";
        const incDeckIds = normalizeDeckIds(rec.deck_ids);
        const existing = nextCards.get(key);
        if (existing) {
          const useBrowser = existing.decision !== "pending" && existing.decision !== incDec;
          if (useBrowser) keptBrowser += 1;
          const mergedGaps = Array.from(
            new Set([
              ...(Array.isArray(rec.gaps) ? (rec.gaps as string[]) : []),
              ...(Array.isArray(existing.gaps) ? existing.gaps : []),
            ])
          );
          const mergedSources = Array.from(
            new Set([
              ...(Array.isArray(rec.sources) ? (rec.sources as string[]) : []),
              ...(Array.isArray(existing.sources) ? existing.sources : []),
            ])
          );
          const mergedDecks = normalizeDeckIds([
            ...(existing.deck_ids || []),
            ...(incDeckIds || []),
            ...(deckId ? [deckId] : []),
          ]);
          nextCards.set(key, {
            ...rec,
            ...existing,
            name: existing.name || nm,
            mana_cost: existing.mana_cost || (typeof rec.mana_cost === "string" ? rec.mana_cost : ""),
            edhrec_rank: existing.edhrec_rank ?? (typeof rec.edhrec_rank === "number" ? rec.edhrec_rank : null),
            price_usd: existing.price_usd ?? (typeof rec.price_usd === "number" ? rec.price_usd : null),
            price_eur: existing.price_eur ?? (typeof rec.price_eur === "number" ? rec.price_eur : null),
            deck_ids: mergedDecks,
            gaps: mergedGaps.length ? mergedGaps : ["web"],
            sources: mergedSources.length ? mergedSources : ["web"],
            decision: useBrowser ? existing.decision : incDec,
            reason: useBrowser
              ? existing.reason || (typeof rec.reason === "string" ? rec.reason : "")
              : (typeof rec.reason === "string" ? rec.reason : "") || existing.reason || "",
          });
        } else {
          nextCards.set(key, {
            ...rec,
            name: nm,
            decision: incDec,
            mana_cost: typeof rec.mana_cost === "string" ? rec.mana_cost : "",
            edhrec_rank: typeof rec.edhrec_rank === "number" ? rec.edhrec_rank : null,
            price_usd: typeof rec.price_usd === "number" ? rec.price_usd : null,
            price_eur: typeof rec.price_eur === "number" ? rec.price_eur : null,
            deck_ids: incDeckIds ?? (deckId ? [deckId] : undefined),
            reason: typeof rec.reason === "string" ? rec.reason : "",
          });
          imported += 1;
        }
      }

      dismissClearUndo();
      applyNext({ gaps: nextGaps, cards: nextCards });

      toast.success(
        keptBrowser
          ? `Imported ${imported} card(s); kept ${keptBrowser} local browser decision(s) on conflict.`
          : `Imported ${imported} card(s) losslessly from triage.json.`
      );
    },
    [applyNext, dismissClearUndo]
  );

  const exportJson = useCallback(() => {
    const cur = stateRef.current;
    const ledger = {
      updated_at: new Date().toISOString(),
      gaps: cur.gaps,
      cards: Object.fromEntries(Array.from(cur.cards.values()).map((r) => [r.name, r])),
    };
    downloadTextFile("triage.json", JSON.stringify(ledger, null, 2) + "\n", "application/json");
  }, []);

  const exportMarkdown = useCallback(() => {
    const cur = stateRef.current;
    const lines = ["# Candidate Triage Ledger", "", "| Card | Decision | Reason |", "|---|---|---|"];
    for (const it of cur.cards.values()) {
      const r = (it.reason || "").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
      lines.push(`| **${it.name.replace(/\|/g, "\\|")}** | \`${it.decision}\` | ${r} |`);
    }
    downloadTextFile("triage.md", lines.join("\n") + "\n", "text/markdown");
  }, []);

  const allItems = useMemo(() => Array.from(state.cards.values()), [state.cards]);
  const items = useMemo(
    () => allItems.filter((r) => recordMatchesDeck(r, activeDeckId)),
    [allItems, activeDeckId]
  );

  const counts = useMemo(() => {
    const c = { all: items.length, globalAll: allItems.length, pending: 0, keep: 0, spare: 0, reject: 0 };
    for (const r of items) {
      c[r.decision] += 1;
    }
    return c;
  }, [items, allItems.length]);

  return {
    state,
    items,
    allItems,
    counts,
    undoClearCount,
    undoClear,
    getRecord,
    setDecision,
    clearAll,
    clearScoped,
    importJsonText,
    exportJson,
    exportMarkdown,
  };
}
