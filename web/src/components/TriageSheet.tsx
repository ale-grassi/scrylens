import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  Ban,
  Copy,
  Download,
  ExternalLink,
  PlusCircle,
  RotateCcw,
  ShoppingCart,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useCardPreview } from "@/components/CardHoverPreview";
import { CardSignalBadge, ToneBadge } from "@/components/CardVisuals";
import { ManaSymbols } from "@/components/ManaText";
import { cardKey, copyToClipboard, formatCardPrice } from "@/lib/deckCodec";
import { buildTcgplayerMassEntryUrl, formatCardmarketWants } from "@/lib/deckEdit";
import type { Currency, DeckCutsReport, TriageDecision, TriageRecord } from "@/lib/types";

interface TriageSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: TriageRecord[];
  allItems?: TriageRecord[];
  counts: { all: number; globalAll?: number; pending: number; keep: number; spare: number; reject: number };
  undoClearCount: number;
  onUndoClear: () => void;
  hasActiveDeck?: boolean;
  activeDeckLabel?: string | null;
  currency?: Currency;
  deckCardKeys?: Set<string>;
  deckCuts?: DeckCutsReport | null;
  onAddSavedToDeck?: (names: string[]) => Promise<void>;
  onSwapSavedCard?: (cardName: string) => void;
  onCutCardFromDeck?: (cardName: string) => void;
  onDecide: (
    card: { name: string; mana_cost?: string; edhrec_rank?: number | null },
    decision: TriageDecision | null,
    opts?: { reason?: string; toggleOff?: boolean; removeEverywhere?: boolean }
  ) => void;
  onClearAll: () => void;
  onClearScoped?: (scope: "deck" | "all") => void;
  onImportJson: (text: string) => void;
  onExportJson: () => void;
  onExportMd: () => void;
  onInspectCard: (name: string, trigger: HTMLElement | null) => void;
  restoreFocusRef?: React.RefObject<HTMLElement | null>;
}

function SavedCardRow({
  item,
  inDeck,
  hasActiveDeck,
  currency,
  removeEverywhere,
  onSwapSavedCard,
  onDecide,
  onInspectCard,
}: {
  item: TriageRecord;
  inDeck: boolean;
  hasActiveDeck?: boolean;
  currency: Currency;
  removeEverywhere: boolean;
  onSwapSavedCard?: (cardName: string) => void;
  onDecide: TriageSheetProps["onDecide"];
  onInspectCard: (name: string, trigger: HTMLElement | null) => void;
}) {
  const preview = useCardPreview();
  const [reason, setReason] = useState(item.reason || "");
  const draftRef = useRef(reason);
  const savedRef = useRef(item.reason || "");
  const itemRef = useRef(item);
  const onDecideRef = useRef(onDecide);
  itemRef.current = item;
  onDecideRef.current = onDecide;

  useEffect(() => {
    const nextSaved = item.reason || "";
    savedRef.current = nextSaved;
    draftRef.current = nextSaved;
    setReason(nextSaved);
  }, [item.reason]);

  const flushReason = () => {
    if (draftRef.current !== savedRef.current) {
      savedRef.current = draftRef.current;
      onDecideRef.current(itemRef.current, itemRef.current.decision || "keep", {
        reason: draftRef.current,
        toggleOff: false,
      });
    }
  };

  const priceLabel = formatCardPrice(item, currency);

  return (
    <div className="space-y-1.5 rounded-lg border bg-card p-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              preview?.hidePreview();
              onInspectCard(item.name, e.currentTarget);
            }}
            onPointerEnter={(e) => {
              if (e.pointerType !== "touch") {
                preview?.showPreview(item.name, e.currentTarget.getBoundingClientRect());
              }
            }}
            onPointerLeave={() => preview?.hidePreview()}
            className="text-left text-sm font-semibold text-foreground hover:underline"
          >
            {item.name}
          </button>
          {item.mana_cost && <ManaSymbols text={item.mana_cost} className="text-xs" />}
          {priceLabel && (
            <span className="font-mono text-[11px] text-muted-foreground">{priceLabel}</span>
          )}
          {inDeck && (
            <CardSignalBadge tone="inDeck" appearance="surface">
              In Deck
            </CardSignalBadge>
          )}
          {item.decision === "reject" && (
            <ToneBadge tone="rose" className="px-1.5 py-0 text-[10px]">
              Rejected
            </ToneBadge>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {hasActiveDeck && !inDeck && item.decision !== "reject" && onSwapSavedCard && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title={`Swap ${item.name} into deck`}
              onClick={() => onSwapSavedCard(item.name)}
              className="h-6 gap-1 px-1.5 text-[11px] text-primary hover:bg-primary/10"
            >
              <ArrowLeftRight className="size-3" />
              Swap
            </Button>
          )}
          {item.decision === "reject" ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              title={`Restore ${item.name} to Considering`}
              onClick={() => onDecide(item, "keep", { toggleOff: false })}
              className="h-6 gap-1 px-1.5 text-[11px] text-emerald-600 dark:text-emerald-400"
            >
              <RotateCcw className="size-3" />
              Restore
            </Button>
          ) : (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Reject ${item.name} (hide from Find Upgrades)`}
              title={`Reject ${item.name} — hides it from Find Upgrades`}
              onClick={() => {
                flushReason();
                onDecide(item, "reject", { toggleOff: false });
              }}
              className="size-6 text-muted-foreground hover:text-rose-500"
            >
              <Ban className="size-3" />
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove ${item.name}`}
            title={`Remove ${item.name}`}
            onClick={() => {
              flushReason();
              onDecide(item, null, { removeEverywhere });
            }}
            className="size-6 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        </div>
      </div>

      <Input
        type="text"
        value={reason}
        aria-label={`Note for ${item.name}`}
        placeholder="Optional note…"
        onChange={(e) => {
          draftRef.current = e.target.value;
          setReason(e.target.value);
        }}
        onBlur={flushReason}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === "Escape") {
            flushReason();
          }
        }}
        className="h-7 text-xs"
      />
    </div>
  );
}

function isInsideSonner(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest("[data-sonner-toaster]"));
}

export function TriageSheet({
  open,
  onOpenChange,
  items,
  allItems,
  undoClearCount,
  onUndoClear,
  hasActiveDeck,
  activeDeckLabel,
  currency = "eur",
  deckCardKeys,
  deckCuts,
  onAddSavedToDeck,
  onSwapSavedCard,
  onCutCardFromDeck,
  onDecide,
  onClearAll,
  onClearScoped,
  onImportJson,
  onExportJson,
  onExportMd,
  onInspectCard,
  restoreFocusRef,
}: TriageSheetProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const undoBtnRef = useRef<HTMLButtonElement | null>(null);
  const [testingInDeck, setTestingInDeck] = useState(false);
  const [scope, setScope] = useState<"deck" | "all">("deck");
  const [ledgerTab, setLedgerTab] = useState<"considering" | "cuts" | "rejected">("considering");

  const globalList = allItems ?? items;
  const effectiveScope: "deck" | "all" = hasActiveDeck ? scope : "all";
  const scopedBase = effectiveScope === "deck" ? items : globalList;
  const visibleItems = scopedBase.filter((it) => it.decision !== "reject");
  const rejectedItems = scopedBase
    .filter((it) => it.decision === "reject")
    .slice()
    .sort((a, b) => a.name.localeCompare(b.name));
  const sorted = visibleItems.slice().sort((a, b) => a.name.localeCompare(b.name));
  const newToDeck = hasActiveDeck
    ? sorted.filter((it) => !deckCardKeys?.has(cardKey(it.name)))
    : [];
  const cutList = hasActiveDeck ? deckCuts?.top_cuts || [] : [];

  useEffect(() => {
    if (open && undoClearCount > 0) {
      undoBtnRef.current?.focus();
    }
  }, [open, undoClearCount]);

  const handleCopyList = async () => {
    if (!sorted.length) return;
    const text = sorted.map((it) => `1 ${it.name}`).join("\n");
    if (await copyToClipboard(text)) {
      toast.success(`Copied ${sorted.length} card${sorted.length === 1 ? "" : "s"} to clipboard!`);
    }
  };

  const handleBuyCardmarket = async () => {
    if (!sorted.length) return;
    await copyToClipboard(formatCardmarketWants(sorted.map((it) => ({ name: it.name, qty: 1 }))));
    toast.success(`Copied ${sorted.length} card(s) for Cardmarket Wants — paste into your Wants list.`);
    window.open("https://www.cardmarket.com/en/Magic/Wants", "_blank", "noopener,noreferrer");
  };

  const tcgMassUrl = sorted.length
    ? buildTcgplayerMassEntryUrl(sorted.map((it) => ({ name: it.name, qty: 1 })))
    : "";

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        onPointerDownOutside={(e) => {
          if (isInsideSonner(e.target)) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (isInsideSonner(e.target)) e.preventDefault();
        }}
        onCloseAutoFocus={(e) => {
          if (restoreFocusRef?.current && document.contains(restoreFocusRef.current)) {
            e.preventDefault();
            restoreFocusRef.current.focus();
          }
        }}
        className="flex w-full max-w-md flex-col gap-3 p-4 sm:max-w-md"
      >
        <SheetHeader className="space-y-1 p-0 text-left">
          <SheetTitle>Considering &amp; Cuts ({sorted.length})</SheetTitle>
          <SheetDescription className="text-xs">
            {hasActiveDeck && effectiveScope === "deck"
              ? `Shortlist, ScryLens v4 cut candidates & rejected cards for ${activeDeckLabel || "your active deck"}.`
              : "All bookmarked & rejected cards across your decks — saved locally in your browser."}
          </SheetDescription>
        </SheetHeader>

        {/* Ledger View Switcher: Considering | Cuts | Rejected */}
        <ToggleGroup
          type="single"
          value={ledgerTab}
          onValueChange={(v) => {
            if (v === "considering" || v === "cuts" || v === "rejected") setLedgerTab(v);
          }}
          variant="outline"
          size="sm"
          aria-label="Shortlist view"
          className="grid w-full grid-cols-3"
        >
          <ToggleGroupItem value="considering" className="h-7 text-xs">
            Considering ({sorted.length})
          </ToggleGroupItem>
          <ToggleGroupItem value="cuts" disabled={!hasActiveDeck} className="h-7 text-xs">
            Cuts ({cutList.length})
          </ToggleGroupItem>
          <ToggleGroupItem value="rejected" className="h-7 text-xs">
            Rejected ({rejectedItems.length})
          </ToggleGroupItem>
        </ToggleGroup>

        {/* Per-Deck vs All Saved scope toggle */}
        {hasActiveDeck && (
          <ToggleGroup
            type="single"
            value={effectiveScope}
            onValueChange={(v) => {
              if (v === "deck" || v === "all") setScope(v);
            }}
            variant="outline"
            size="sm"
            aria-label="Saved cards scope"
            className="grid w-full grid-cols-2"
          >
            <ToggleGroupItem value="deck" className="h-7 text-xs">
              This Deck ({items.filter((it) => it.decision !== "reject").length})
            </ToggleGroupItem>
            <ToggleGroupItem value="all" className="h-7 text-xs">
              All Saved ({globalList.filter((it) => it.decision !== "reject").length})
            </ToggleGroupItem>
          </ToggleGroup>
        )}

        {/* Test Saved Cards directly inside active deck (re-checks Bracket, Curve, Roles & Combos!) */}
        {hasActiveDeck && onAddSavedToDeck && newToDeck.length > 0 && (
          <Button
            type="button"
            size="sm"
            disabled={testingInDeck}
            onClick={async () => {
              setTestingInDeck(true);
              try {
                await onAddSavedToDeck(newToDeck.map((c) => c.name));
                onOpenChange(false);
              } finally {
                setTestingInDeck(false);
              }
            }}
            className="h-8 w-full gap-1.5 text-xs"
          >
            <PlusCircle className="size-3.5" />
            {testingInDeck
              ? "Adding to Deck…"
              : `Add +${newToDeck.length} Card${newToDeck.length === 1 ? "" : "s"} to Deck`}
          </Button>
        )}

        {/* Buy Shortlist on Cardmarket / TCGplayer */}
        {sorted.length > 0 && (
          <div className="grid grid-cols-2 gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleBuyCardmarket}
              className="h-7 gap-1 text-xs"
            >
              <ShoppingCart className="size-3" />
              Cardmarket
              <ExternalLink className="size-2.5 text-muted-foreground" />
            </Button>
            <Button type="button" variant="outline" size="sm" asChild className="h-7 gap-1 text-xs">
              <a href={tcgMassUrl} target="_blank" rel="noopener noreferrer">
                <ShoppingCart className="size-3" />
                TCGplayer
                <ExternalLink className="size-2.5 text-muted-foreground" />
              </a>
            </Button>
          </div>
        )}

        {/* Simple actions: Copy List + Export + Import + Clear */}
        <div className="flex flex-wrap gap-1.5">
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              onImportJson(await f.text());
              e.target.value = "";
            }}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={sorted.length === 0}
            onClick={handleCopyList}
            className="h-7 gap-1.5 text-xs"
          >
            <Copy className="size-3.5" />
            Copy List
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={sorted.length === 0}
            onClick={onExportMd}
            title="Download as Markdown table"
            className="h-7 gap-1 text-xs"
          >
            <Download className="size-3.5" />
            MD
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={sorted.length === 0}
            onClick={onExportJson}
            title="Download as JSON backup"
            className="h-7 gap-1 text-xs"
          >
            <Download className="size-3.5" />
            JSON
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => fileRef.current?.click()}
            title="Import saved JSON file"
            className="h-7 gap-1 text-xs"
          >
            <Upload className="size-3.5" />
            Import
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={sorted.length === 0}
            onClick={() => {
              if (onClearScoped) onClearScoped(effectiveScope);
              else onClearAll();
            }}
            className="ml-auto h-7 gap-1 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
          >
            <Trash2 className="size-3.5" />
            Clear
          </Button>
        </div>

        {/* Inline Undo bar right after Clear */}
        {undoClearCount > 0 && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
          >
            <span className="font-medium text-amber-800 dark:text-amber-300">
              Cleared {undoClearCount} saved card{undoClearCount === 1 ? "" : "s"}.
            </span>
            <Button
              ref={undoBtnRef}
              type="button"
              variant="secondary"
              size="sm"
              onClick={onUndoClear}
              className="h-7 gap-1 px-2.5 text-xs"
            >
              <RotateCcw className="size-3" />
              Undo
            </Button>
          </div>
        )}

        {/* Scrollable list */}
        <ScrollArea className="min-h-0 flex-1 pr-2">
          <div className="space-y-2 pb-4">
            {ledgerTab === "cuts" ? (
              cutList.length === 0 ? (
                <p className="py-10 text-center text-xs text-muted-foreground">
                  Load a deck with ScryLens v4 ready to see Leave-One-Out cut candidates and self-nonbos here.
                </p>
              ) : (
                cutList.map((cut) => (
                  <div key={cut.name} className="space-y-1.5 rounded-lg border bg-card p-2.5 text-xs">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => onInspectCard(cut.name, e.currentTarget)}
                          className="text-left text-sm font-semibold text-foreground hover:underline"
                        >
                          {cut.name}
                        </button>
                        {cut.mana_cost && <ManaSymbols text={cut.mana_cost} className="text-xs" />}
                        {cut.classification === "self_nonbo" ? (
                          <ToneBadge tone="amber" className="gap-1 px-1.5 py-0 text-[10px]">
                            <AlertTriangle className="size-2.5" />
                            Self-Nonbo
                          </ToneBadge>
                        ) : cut.classification === "spice" ? (
                          <ToneBadge tone="violet" className="px-1.5 py-0 text-[10px]">
                            Spice
                          </ToneBadge>
                        ) : (
                          <Badge variant="secondary" className="px-1.5 py-0 font-mono text-[10px]">
                            Fit {Math.round(cut.fit_percentile)}%
                          </Badge>
                        )}
                      </div>
                      {onCutCardFromDeck && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => onCutCardFromDeck(cut.name)}
                          className="h-6 shrink-0 border-rose-500/40 px-2 text-[11px] text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                        >
                          Cut
                        </Button>
                      )}
                    </div>
                    {cut.reasons && cut.reasons.length > 0 && (
                      <p className="text-[11px] leading-snug text-muted-foreground">{cut.reasons[0]}</p>
                    )}
                  </div>
                ))
              )
            ) : ledgerTab === "rejected" ? (
              rejectedItems.length === 0 ? (
                <p className="py-10 text-center text-xs text-muted-foreground">
                  No rejected cards yet. Rejecting a card hides it from future Find Upgrades recommendations.
                </p>
              ) : (
                rejectedItems.map((item) => (
                  <SavedCardRow
                    key={item.name}
                    item={item}
                    inDeck={Boolean(deckCardKeys?.has(cardKey(item.name)))}
                    hasActiveDeck={hasActiveDeck}
                    currency={currency}
                    removeEverywhere={effectiveScope === "all"}
                    onDecide={onDecide}
                    onInspectCard={onInspectCard}
                  />
                ))
              )
            ) : sorted.length === 0 ? (
              <p className="py-10 text-center text-xs text-muted-foreground">
                No cards in Considering {hasActiveDeck && effectiveScope === "deck" ? "for this deck " : ""}yet. Click{" "}
                <strong>Save</strong> on any card you like to stage upgrade ideas here.
              </p>
            ) : (
              sorted.map((item) => (
                <SavedCardRow
                  key={item.name}
                  item={item}
                  inDeck={Boolean(deckCardKeys?.has(cardKey(item.name)))}
                  hasActiveDeck={hasActiveDeck}
                  currency={currency}
                  removeEverywhere={effectiveScope === "all"}
                  onSwapSavedCard={onSwapSavedCard}
                  onDecide={onDecide}
                  onInspectCard={onInspectCard}
                />
              ))
            )}
          </div>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
