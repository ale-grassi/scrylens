import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BookOpen,
  ChevronDown,
  ChevronUp,
  Compass,
  Crown,
  ExternalLink,
  FileText,
  GitBranch,
  GitCompareArrows,
  History,
  Loader2,
  Plus,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { CardName } from "@/components/CardHoverPreview";
import { CardArtworkImg, ToneBadge } from "@/components/CardVisuals";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import { cardKey } from "@/lib/deckCodec";
import { computeDeckDiff } from "@/lib/deckEdit";
import {
  deleteDeckSnapshot,
  listDeckSnapshots,
  loadDeckPrimer,
  saveDeckPrimer,
  saveDeckSnapshot,
  type DeckSnapshot,
} from "@/lib/deckExtras";
import {
  EDHREC_COLOR_FILTERS,
  EDHREC_POPULAR_THEMES,
  fetchEdhrecAverageDeck,
  fetchEdhrecCommandersDirectory,
  type EdhrecAverageDeckData,
  type EdhrecCommanderEntry,
} from "@/lib/edhrec";
import {
  fetchSpellbookComboDetail,
  type SpellbookComboDetail,
} from "@/lib/scryfallExtras";
import type { CommittedDeck } from "@/lib/types";
import { cn } from "@/lib/utils";

const BASIC_LAND_KEYS = new Set([
  "plains",
  "island",
  "swamp",
  "mountain",
  "forest",
  "wastes",
  "snow-covered plains",
  "snow-covered island",
  "snow-covered swamp",
  "snow-covered mountain",
  "snow-covered forest",
]);

/**
 * Expandable inline Commander Spellbook steps & prerequisites drawer for a single combo row.
 */
export function ComboStepsDrawer({
  comboId,
  open,
  onToggle,
}: {
  comboId: string;
  open: boolean;
  onToggle: () => void;
}) {
  const [detail, setDetail] = useState<SpellbookComboDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open || !comboId || detail) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError("");
    fetchSpellbookComboDetail(comboId, ctrl.signal)
      .then((d) => {
        if (!ctrl.signal.aborted) setDetail(d);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : "Could not load combo steps.");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [open, comboId, detail]);

  return (
    <>
      <Button
        type="button"
        variant={open ? "secondary" : "ghost"}
        size="sm"
        onClick={onToggle}
        className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
      >
        Steps
        {open ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
      </Button>
      {open && (
        <div className="mt-2 basis-full space-y-2 rounded-lg border bg-muted/35 p-3 text-xs">
          {loading ? (
            <div className="flex items-center gap-1.5 text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              Fetching exact Commander Spellbook steps…
            </div>
          ) : error ? (
            <p className="text-destructive dark:text-rose-400">{error}</p>
          ) : detail ? (
            <div className="space-y-2.5">
              {detail.mana_needed && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-semibold text-foreground">Mana needed:</span>
                  <ManaSymbols text={detail.mana_needed} className="text-xs" />
                </div>
              )}
              {detail.prerequisites.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-foreground">Prerequisites</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                    {detail.prerequisites.map((p, i) => (
                      <li key={i}>
                        <OracleText text={p} className="text-xs leading-snug" />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {detail.steps.length > 0 && (
                <div className="space-y-1">
                  <div className="font-semibold text-foreground">Step-by-step</div>
                  <ol className="list-decimal space-y-1 pl-4 text-foreground/90">
                    {detail.steps.map((s, i) => (
                      <li key={i}>
                        <OracleText text={s} className="text-xs leading-snug" />
                      </li>
                    ))}
                  </ol>
                </div>
              )}
              {detail.steps.length === 0 && detail.prerequisites.length === 0 && (
                <p className="text-muted-foreground">No step breakdown available — click Guide to view on Commander Spellbook.</p>
              )}
            </div>
          ) : null}
        </div>
      )}
    </>
  );
}

/**
 * 1-click diff against the live EDHREC Average Deck for the loaded commander(s):
 * shows Missing EDHREC Staples (+ Add) vs. Your Unique Spice (% originality).
 */
export function EdhrecAverageDiffCard({
  committedDeck,
  onInspectNames,
  onAddCardToDeck,
  embedded = false,
}: {
  committedDeck: CommittedDeck;
  onInspectNames: (names: string[], clickedIndex: number, trigger: HTMLElement | null) => void;
  onAddCardToDeck: (cardName: string) => void;
  embedded?: boolean;
}) {
  const commanders = committedDeck.report.commanders;
  const cmdKey = commanders.join(" + ");
  const [avgDeck, setAvgDeck] = useState<EdhrecAverageDeckData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [showAllMissing, setShowAllMissing] = useState(false);
  const [showAllSpice, setShowAllSpice] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    setAvgDeck(null);
    setLoading(false);
    setError("");
    setExpanded(false);
    setShowAllMissing(false);
    setShowAllSpice(false);
    return () => {
      abortRef.current?.abort();
    };
  }, [cmdKey]);

  const deckNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of committedDeck.cards?.commanders || []) map.set(cardKey(c.name), c.name);
    for (const e of committedDeck.cards?.mainboard || []) map.set(cardKey(e.card.name), e.card.name);
    return map;
  }, [committedDeck]);

  const comparison = useMemo(() => {
    if (!avgDeck) return null;
    const avgKeySet = new Set<string>();
    const missingStaples: Array<{ name: string; category?: string }> = [];
    for (const c of avgDeck.cards) {
      const k = cardKey(c.name);
      if (!k || BASIC_LAND_KEYS.has(k)) continue;
      avgKeySet.add(k);
      if (!deckNames.has(k)) {
        missingStaples.push({ name: c.name, category: c.category });
      }
    }
    const uniqueSpice: string[] = [];
    let nonBasicDeckCount = 0;
    for (const [k, nm] of deckNames.entries()) {
      if (BASIC_LAND_KEYS.has(k)) continue;
      if (commanders.some((c) => cardKey(c) === k)) continue;
      nonBasicDeckCount++;
      if (!avgKeySet.has(k)) uniqueSpice.push(nm);
    }
    const overlapPct =
      nonBasicDeckCount > 0
        ? Math.round(((nonBasicDeckCount - uniqueSpice.length) / nonBasicDeckCount) * 100)
        : 0;
    return {
      missingStaples,
      uniqueSpice,
      overlapPct,
      originalityPct: Math.max(0, 100 - overlapPct),
    };
  }, [avgDeck, deckNames, commanders]);

  if (commanders.length === 0) return null;

  const handleCompare = async () => {
    if (avgDeck) {
      setExpanded((e) => !e);
      return;
    }
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setLoading(true);
    setError("");
    setExpanded(true);
    try {
      const data = await fetchEdhrecAverageDeck(commanders, ctrl.signal);
      if (!ctrl.signal.aborted) setAvgDeck(data);
    } catch (err) {
      if (!ctrl.signal.aborted) {
        setError(err instanceof Error ? err.message : "Could not load EDHREC average deck.");
      }
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  };

  const bodyContent = (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground">
          See which community staples you skipped and how original your 99 is compared to the average{" "}
          {commanders.map((c) => c.split(",")[0]).join(" + ")} list.
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          {comparison && (
            <ToneBadge tone="violet" className="px-2 py-0.5 text-[11px]">
              {comparison.originalityPct}% Unique Spice
            </ToneBadge>
          )}
          <Button
            type="button"
            variant={avgDeck ? "outline" : "secondary"}
            size="sm"
            disabled={loading}
            onClick={handleCompare}
            className="h-8 gap-1.5 text-xs"
          >
            {loading ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <GitCompareArrows className="size-3.5" />
            )}
            {avgDeck ? (expanded ? "Hide Diff" : "Show Diff") : "Compare vs. EDHREC"}
          </Button>
        </div>
      </div>

      {expanded && (
        <div className="space-y-3 border-t pt-3">
          {loading ? (
            <div className="flex items-center gap-2 py-3 text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" />
              Fetching EDHREC average deck…
            </div>
          ) : error ? (
            <p className="text-destructive dark:text-rose-400">{error}</p>
          ) : comparison && avgDeck ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
                <span>
                  <strong className="text-foreground">{comparison.overlapPct}%</strong> overlap with the EDHREC average deck
                  {avgDeck.numDecks > 0 ? ` (${avgDeck.numDecks.toLocaleString()} decks averaged)` : ""} ·{" "}
                  <strong className="text-foreground">{comparison.missingStaples.length}</strong> missing staples ·{" "}
                  <strong className="text-foreground">{comparison.uniqueSpice.length}</strong> unique spice picks
                </span>
                <a
                  href={avgDeck.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  View on EDHREC
                  <ExternalLink className="size-3" />
                </a>
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Missing EDHREC Staples */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-foreground">
                      Missing EDHREC Staples ({comparison.missingStaples.length})
                    </span>
                    {comparison.missingStaples.length > 14 && (
                      <button
                        type="button"
                        onClick={() => setShowAllMissing((v) => !v)}
                        className="text-[11px] text-primary hover:underline"
                      >
                        {showAllMissing ? "Show less" : `Show all ${comparison.missingStaples.length}`}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(showAllMissing
                      ? comparison.missingStaples
                      : comparison.missingStaples.slice(0, 14)
                    ).map((item, idx) => (
                      <div
                        key={item.name}
                        className="inline-flex items-center gap-1 rounded-md border bg-background px-2 py-0.5 text-[11px]"
                      >
                        <CardName
                          name={item.name}
                          onInspect={() =>
                            onInspectNames(
                              comparison.missingStaples.map((x) => x.name),
                              idx,
                              null
                            )
                          }
                          className="font-medium text-foreground"
                        />
                        <button
                          type="button"
                          title={`Add ${item.name} to your deck`}
                          onClick={() => onAddCardToDeck(item.name)}
                          className="rounded px-1 text-emerald-600 hover:bg-emerald-500/15 dark:text-emerald-400"
                        >
                          <Plus className="size-3" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Your Unique Spice */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold text-violet-700 dark:text-violet-300">
                      Your Unique Spice ({comparison.uniqueSpice.length})
                    </span>
                    {comparison.uniqueSpice.length > 14 && (
                      <button
                        type="button"
                        onClick={() => setShowAllSpice((v) => !v)}
                        className="text-[11px] text-primary hover:underline"
                      >
                        {showAllSpice ? "Show less" : `Show all ${comparison.uniqueSpice.length}`}
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {comparison.uniqueSpice.length === 0 ? (
                      <span className="text-muted-foreground">Your deck matches the EDHREC average list closely.</span>
                    ) : (
                      (showAllSpice
                        ? comparison.uniqueSpice
                        : comparison.uniqueSpice.slice(0, 14)
                      ).map((nm, idx) => (
                        <Badge
                          key={nm}
                          variant="outline"
                          className="border-violet-500/35 bg-violet-500/5 px-2 py-0.5 text-[11px] font-normal"
                        >
                          <CardName
                            name={nm}
                            onInspect={() => onInspectNames(comparison.uniqueSpice, idx, null)}
                          />
                        </Badge>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );

  if (embedded) return bodyContent;

  return (
    <Card className="gap-3">
      <CardHeader className="pb-1">
        <CardTitle className="flex items-center gap-2 text-base">
          <Compass className="size-4 text-violet-500" />
          Compare vs. EDHREC Average Deck
        </CardTitle>
      </CardHeader>
      <CardContent>{bodyContent}</CardContent>
    </Card>
  );
}

/** Safe React inline renderer for Primer notes (supports **bold**, `code`, and [[Card Name]] hover links). */
function renderPrimerInline(
  line: string,
  onInspectCard: (name: string) => void
): ReactNode[] {
  const parts = line.split(/(\[\[[^\]]+\]\]|\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("[[") && part.endsWith("]]") && part.length > 4) {
      const cardName = part.slice(2, -2).trim();
      return (
        <CardName
          key={idx}
          name={cardName}
          onInspect={() => onInspectCard(cardName)}
          className="font-semibold text-primary underline decoration-primary/40 underline-offset-2"
        />
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return (
        <strong key={idx} className="font-semibold text-foreground">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code key={idx} className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">
          {part.slice(1, -1)}
        </code>
      );
    }
    return <span key={idx}>{part}</span>;
  });
}

/**
 * Named Deck Version Snapshots (save/diff/restore checkpoints) & Markdown Deck Primer / Strategy Notes.
 */
export function DeckSnapshotsAndPrimerCard({
  deckKey,
  committedDeck,
  onRestoreSnapshotText,
  onInspectCard,
  embedded = false,
}: {
  deckKey: string;
  committedDeck: CommittedDeck;
  onRestoreSnapshotText: (text: string, snapshotName: string) => void;
  onInspectCard: (name: string) => void;
  embedded?: boolean;
}) {
  const [section, setSection] = useState<"snapshots" | "primer">("snapshots");
  const [snapshots, setSnapshots] = useState<DeckSnapshot[]>(() => listDeckSnapshots(deckKey));
  const [snapName, setSnapName] = useState("");
  const [diffSnapId, setDiffSnapId] = useState<string | null>(null);

  const [primer, setPrimer] = useState<string>(() => loadDeckPrimer(deckKey));
  const [primerPreview, setPrimerPreview] = useState(false);
  const [primerDirty, setPrimerDirty] = useState(false);
  const primerStateRef = useRef({ deckKey, primer, primerDirty });
  primerStateRef.current = { deckKey, primer, primerDirty };

  useEffect(() => {
    return () => {
      const cur = primerStateRef.current;
      if (cur.primerDirty) {
        saveDeckPrimer(cur.deckKey, cur.primer);
      }
    };
  }, []);

  useEffect(() => {
    setSnapshots(listDeckSnapshots(deckKey));
    setDiffSnapId(null);
    setPrimer(loadDeckPrimer(deckKey));
    setPrimerDirty(false);
    setPrimerPreview(false);
  }, [deckKey]);

  const handleSaveSnapshot = () => {
    const label = snapName.trim() || `v${snapshots.length + 1}.0 (${new Date().toISOString().slice(0, 10)})`;
    const next = saveDeckSnapshot(
      deckKey,
      label,
      committedDeck.text,
      committedDeck.report.composition.total
    );
    setSnapshots(next);
    setSnapName("");
    toast.success(`Saved checkpoint "${label}"`);
  };

  const handleSavePrimer = () => {
    saveDeckPrimer(deckKey, primer);
    setPrimerDirty(false);
    toast.success("Saved deck primer notes locally.");
  };

  const innerToggle = (
    <div className="flex items-center gap-1">
      <Button
        type="button"
        size="xs"
        variant={section === "snapshots" ? "secondary" : "outline"}
        onClick={() => setSection("snapshots")}
        className="h-7 gap-1.5 px-2.5 text-xs"
      >
        <GitBranch className="size-3" />
        Snapshots ({snapshots.length})
      </Button>
      <Button
        type="button"
        size="xs"
        variant={section === "primer" ? "secondary" : "outline"}
        onClick={() => setSection("primer")}
        className="h-7 gap-1.5 px-2.5 text-xs"
      >
        <FileText className="size-3" />
        Primer {primer.trim() ? "●" : ""}
      </Button>
    </div>
  );

  const innerBody = (
    <div className="space-y-3 text-xs">
        {embedded && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground">
              Save named version snapshots to diff &amp; roll back anytime, or write strategy notes with{" "}
              <code className="font-mono">[[Card Name]]</code> hover links.
            </p>
            {innerToggle}
          </div>
        )}
        {section === "snapshots" ? (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSaveSnapshot();
              }}
              className="flex flex-wrap items-center gap-2"
            >
              <Input
                value={snapName}
                onChange={(e) => setSnapName(e.target.value)}
                placeholder="Checkpoint label (e.g. v1.9 Pre-Print, Budget Test)…"
                aria-label="Checkpoint name"
                className="h-8 min-w-[200px] flex-1 text-xs"
              />
              <Button type="submit" size="sm" className="h-8 gap-1.5 text-xs">
                <Save className="size-3.5" />
                Save Checkpoint
              </Button>
            </form>

            {snapshots.length === 0 ? (
              <p className="text-muted-foreground">
                No checkpoints saved for this deck yet. Save one before testing big swaps or printing sheets!
              </p>
            ) : (
              <div className="divide-y divide-border rounded-lg border">
                {snapshots.map((snap) => {
                  const isDiffOpen = diffSnapId === snap.id;
                  const diff = isDiffOpen ? computeDeckDiff(snap.text, committedDeck.text) : null;
                  const dateLabel = new Date(snap.createdAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  });
                  return (
                    <div key={snap.id} className="space-y-2 p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-semibold text-foreground">{snap.name}</span>
                          <Badge variant="outline" className="h-4 px-1.5 font-mono text-[10px]">
                            {snap.cardCount} cards
                          </Badge>
                          <span className="text-[11px] text-muted-foreground">{dateLabel}</span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            type="button"
                            variant={isDiffOpen ? "secondary" : "outline"}
                            size="xs"
                            onClick={() => setDiffSnapId(isDiffOpen ? null : snap.id)}
                            className="h-6 gap-1 px-2 text-[11px]"
                          >
                            <GitCompareArrows className="size-3" />
                            Diff
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => onRestoreSnapshotText(snap.text, snap.name)}
                            className="h-6 gap-1 px-2 text-[11px]"
                          >
                            <RotateCcw className="size-3" />
                            Restore
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={`Delete snapshot ${snap.name}`}
                            onClick={() => {
                              setSnapshots(deleteDeckSnapshot(deckKey, snap.id));
                              if (diffSnapId === snap.id) setDiffSnapId(null);
                            }}
                            className="size-6 text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                      </div>

                      {diff && (
                        <div className="rounded-md bg-muted/40 p-2.5 text-[11px]">
                          {diff.totalAdded === 0 && diff.totalRemoved === 0 && !diff.commandersChanged ? (
                            <span className="text-muted-foreground">Identical to your current decklist.</span>
                          ) : (
                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                              <div>
                                <div className="mb-1 font-semibold text-emerald-700 dark:text-emerald-400">
                                  Added since &ldquo;{snap.name}&rdquo; (+{diff.totalAdded})
                                </div>
                                <div className="flex flex-wrap gap-1">
                                  {diff.added.length === 0 ? (
                                    <span className="text-muted-foreground">None</span>
                                  ) : (
                                    diff.added.map((a) => (
                                      <Badge key={a.name} variant="outline" className="text-[10px] font-normal">
                                        +{a.qty} {a.name}
                                      </Badge>
                                    ))
                                  )}
                                </div>
                              </div>
                              <div>
                                <div className="mb-1 font-semibold text-rose-700 dark:text-rose-400">
                                  Cut since &ldquo;{snap.name}&rdquo; (−{diff.totalRemoved})
                                </div>
                                <div className="flex flex-wrap gap-1">
                                  {diff.removed.length === 0 ? (
                                    <span className="text-muted-foreground">None</span>
                                  ) : (
                                    diff.removed.map((r) => (
                                      <Badge key={r.name} variant="outline" className="text-[10px] font-normal">
                                        −{r.qty} {r.name}
                                      </Badge>
                                    ))
                                  )}
                                </div>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={!primerPreview ? "secondary" : "outline"}
                  onClick={() => setPrimerPreview(false)}
                  className="h-6 px-2 text-[11px]"
                >
                  Write
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={primerPreview ? "secondary" : "outline"}
                  onClick={() => setPrimerPreview(true)}
                  className="h-6 px-2 text-[11px]"
                >
                  Preview
                </Button>
                <span className="text-[11px] text-muted-foreground">
                  Tip: Wrap card names like <code className="font-mono">[[Sol Ring]]</code> for live hover previews.
                </span>
              </div>
              <Button
                type="button"
                size="xs"
                disabled={!primerDirty}
                onClick={handleSavePrimer}
                className="h-7 gap-1 px-2.5 text-xs"
              >
                <Save className="size-3" />
                {primerDirty ? "Save Notes" : "Saved"}
              </Button>
            </div>

            {primerPreview ? (
              <div className="min-h-[120px] space-y-2 rounded-lg border bg-muted/20 p-3 text-xs leading-relaxed">
                {primer.trim() ? (
                  primer.split("\n").map((line, i) => {
                    const trimmed = line.trim();
                    if (!trimmed) return <div key={i} className="h-1" />;
                    if (trimmed.startsWith("### ")) {
                      return (
                        <h4 key={i} className="text-xs font-bold text-foreground">
                          {renderPrimerInline(trimmed.slice(4), onInspectCard)}
                        </h4>
                      );
                    }
                    if (trimmed.startsWith("## ") || trimmed.startsWith("# ")) {
                      return (
                        <h3 key={i} className="text-sm font-bold text-foreground">
                          {renderPrimerInline(trimmed.replace(/^#+\s*/, ""), onInspectCard)}
                        </h3>
                      );
                    }
                    if (trimmed.startsWith("- ") || trimmed.startsWith("* ")) {
                      return (
                        <div key={i} className="flex gap-2 pl-2 text-foreground/90">
                          <span>•</span>
                          <span>{renderPrimerInline(trimmed.slice(2), onInspectCard)}</span>
                        </div>
                      );
                    }
                    return (
                      <p key={i} className="text-foreground/90">
                        {renderPrimerInline(trimmed, onInspectCard)}
                      </p>
                    );
                  })
                ) : (
                  <p className="text-muted-foreground">No primer notes written yet.</p>
                )}
              </div>
            ) : (
              <Textarea
                value={primer}
                onChange={(e) => {
                  setPrimer(e.target.value);
                  setPrimerDirty(true);
                }}
                onBlur={() => {
                  if (primerDirty) {
                    saveDeckPrimer(deckKey, primer);
                    setPrimerDirty(false);
                  }
                }}
                placeholder={"## Gameplan\n- Mulligan for 2+ lands and early ramp like [[Sol Ring]].\n- Protect your commander before committing payoffs.\n\n## Key Combos & Wincons\n..."}
                className="min-h-[140px] font-mono text-xs leading-relaxed"
              />
            )}
          </div>
        )}
    </div>
  );

  if (embedded) return innerBody;

  return (
    <Card>
      <CardHeader className="pb-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              {section === "snapshots" ? (
                <History className="size-4 text-primary" />
              ) : (
                <BookOpen className="size-4 text-primary" />
              )}
              Deck Checkpoints &amp; Primer Notes
            </CardTitle>
            <CardDescription className="text-xs">
              Save named version snapshots to diff &amp; roll back anytime, or write strategy notes with <code className="font-mono">[[Card Name]]</code> hover links.
            </CardDescription>
          </div>
          {innerToggle}
        </div>
      </CardHeader>
      <CardContent>{innerBody}</CardContent>
    </Card>
  );
}

/**
 * Commander & Theme Directory Browser for the Landing Gate:
 * filter top EDHREC Commanders by Color Identity or click a popular Theme to start building/exploring.
 */
export function CommanderDirectoryCard({
  engineReady,
  onBuildCommander,
  onExploreCommander,
  onExploreTheme,
  resolveCommanderArt,
}: {
  engineReady: boolean;
  onBuildCommander: (commanderName: string, generateSkeleton: boolean) => Promise<void>;
  onExploreCommander: (commanderName: string) => void;
  onExploreTheme: (themeSlug: string) => void;
  resolveCommanderArt?: (commanderName: string) => Promise<string | null>;
}) {
  const [open, setOpen] = useState(false);
  const [colorSlug, setColorSlug] = useState("year");
  const [commanders, setCommanders] = useState<EdhrecCommanderEntry[]>([]);
  const [artByName, setArtByName] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [buildingName, setBuildingName] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    setLoading(true);
    setError("");
    fetchEdhrecCommandersDirectory(colorSlug, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted) setCommanders(list);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : "Could not load EDHREC directory.");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [open, colorSlug]);

  // Lazily resolve crisp local Scryfall card thumbnails via WASM for visible directory commanders
  useEffect(() => {
    if (!open || !engineReady || !resolveCommanderArt || commanders.length === 0) return;
    let cancelled = false;
    const visible = commanders.slice(0, 18);
    Promise.all(
      visible.map(async (cmd) => {
        const primaryName = cmd.name.split(" // ")[0].trim();
        const url = await resolveCommanderArt(primaryName).catch(() => null);
        return url ? ([cmd.name, url] as const) : null;
      })
    ).then((pairs) => {
      if (cancelled) return;
      setArtByName((prev) => {
        const next = { ...prev };
        for (const p of pairs) {
          if (p) next[p[0]] = p[1];
        }
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [open, engineReady, commanders, resolveCommanderArt]);

  return (
    <Card className="bg-card/85">
      <CardHeader className="pb-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="flex items-center gap-2 text-base">
              <Compass className="size-4 text-violet-500" />
              Browse Popular Commanders &amp; Themes
            </CardTitle>
            <CardDescription className="text-xs">
              Explore trending EDHREC Commanders by color identity or jump straight into a theme&apos;s top cards.
            </CardDescription>
          </div>
          <Button
            type="button"
            variant={open ? "secondary" : "outline"}
            size="sm"
            onClick={() => setOpen((o) => !o)}
            className="h-8 gap-1.5 text-xs"
          >
            <Crown className="size-3.5 text-amber-500" />
            {open ? "Hide Directory" : "Browse Top Commanders"}
            {open ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {/* Popular Themes strip (always instant, 0 network cost) */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">Themes:</span>
          {EDHREC_POPULAR_THEMES.map((th) => (
            <Button
              key={th.slug}
              type="button"
              variant="outline"
              size="xs"
              disabled={!engineReady}
              onClick={() => onExploreTheme(th.slug)}
              className="h-6 rounded-full px-2.5 text-[11px] text-muted-foreground hover:border-violet-500/50 hover:text-foreground"
            >
              {th.label}
            </Button>
          ))}
        </div>

        {/* Live Color-Filtered EDHREC Commander Directory */}
        {open && (
          <div className="space-y-3 border-t pt-3">
            <div className="flex flex-wrap gap-1">
              {EDHREC_COLOR_FILTERS.map((cf) => (
                <button
                  key={cf.slug}
                  type="button"
                  onClick={() => setColorSlug(cf.slug)}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors",
                    colorSlug === cf.slug
                      ? "border-primary bg-primary/15 text-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground"
                  )}
                >
                  {cf.colors && (
                    <ManaSymbols
                      text={cf.colors
                        .split("")
                        .map((c) => `{${c}}`)
                        .join("")}
                      className="text-[10px]"
                    />
                  )}
                  <span>{cf.label}</span>
                </button>
              ))}
            </div>

            {loading ? (
              <div className="flex items-center gap-2 py-4 text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                Loading popular EDHREC commanders…
              </div>
            ) : error ? (
              <p className="text-destructive dark:text-rose-400">{error}</p>
            ) : commanders.length === 0 ? (
              <p className="py-3 text-muted-foreground">
                No commanders returned for this filter — try another color identity.
              </p>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {commanders.slice(0, 18).map((cmd) => {
                  const busy = buildingName === cmd.name;
                  const thumb = cmd.imageUrl || artByName[cmd.name] || "";
                  return (
                    <div
                      key={`${cmd.sanitized}-${cmd.rank}`}
                      className="flex items-center gap-2.5 rounded-lg border bg-background/80 p-2 transition-colors hover:border-ring/60"
                    >
                      {thumb && (
                        <div className="mtg-card-radius aspect-[488/680] w-11 shrink-0 overflow-hidden bg-[#14110f] ring-1 ring-border/70">
                          <CardArtworkImg
                            src={thumb}
                            alt={cmd.name}
                            loading="lazy"
                            imgClassName="h-full w-full scale-[1.015] object-cover"
                          />
                        </div>
                      )}
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="truncate font-semibold text-foreground" title={cmd.name}>
                          #{cmd.rank} {cmd.name}
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          {cmd.numDecks > 0 ? `${cmd.numDecks.toLocaleString()} EDHREC decks` : "Popular Commander"}
                        </div>
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="secondary"
                            disabled={!engineReady || Boolean(buildingName)}
                            onClick={async () => {
                              setBuildingName(cmd.name);
                              try {
                                await onBuildCommander(cmd.name, true);
                              } finally {
                                setBuildingName(null);
                              }
                            }}
                            className="h-5 gap-1 px-1.5 text-[10px]"
                          >
                            {busy ? <Loader2 className="size-2.5 animate-spin" /> : <Wand2 className="size-2.5" />}
                            Build Starter
                          </Button>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={!engineReady}
                            onClick={() => onExploreCommander(cmd.name)}
                            className="h-5 gap-1 px-1.5 text-[10px] text-muted-foreground hover:text-foreground"
                          >
                            <Sparkles className="size-2.5" />
                            Staples
                          </Button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
