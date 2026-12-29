import { useEffect, useRef, useState } from "react";
import { Copy, Download, PlusCircle, RotateCcw, Trash2, Upload, X } from "lucide-react";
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
import { useCardPreview } from "@/components/CardHoverPreview";
import { ManaSymbols } from "@/components/ManaText";
import { cardKey, copyToClipboard } from "@/lib/deckCodec";
import type { TriageDecision, TriageRecord } from "@/lib/types";

interface TriageSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: TriageRecord[];
  counts: { all: number; pending: number; keep: number; spare: number; reject: number };
  undoClearCount: number;
  onUndoClear: () => void;
  hasActiveDeck?: boolean;
  deckCardKeys?: Set<string>;
  onAddSavedToDeck?: (names: string[]) => Promise<void>;
  onDecide: (
    card: { name: string; mana_cost?: string; edhrec_rank?: number | null },
    decision: TriageDecision | null,
    opts?: { reason?: string; toggleOff?: boolean }
  ) => void;
  onClearAll: () => void;
  onImportJson: (text: string) => void;
  onExportJson: () => void;
  onExportMd: () => void;
  onInspectCard: (name: string, trigger: HTMLElement | null) => void;
  restoreFocusRef?: React.RefObject<HTMLElement | null>;
}

function SavedCardRow({
  item,
  inDeck,
  onDecide,
  onInspectCard,
}: {
  item: TriageRecord;
  inDeck: boolean;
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
          {inDeck && (
            <Badge
              variant="outline"
              className="border-emerald-500/50 bg-emerald-500/15 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-300"
            >
              In Deck
            </Badge>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Remove ${item.name}`}
          title={`Remove ${item.name}`}
          onClick={() => {
            flushReason();
            onDecide(item, null);
          }}
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </Button>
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
  undoClearCount,
  onUndoClear,
  hasActiveDeck,
  deckCardKeys,
  onAddSavedToDeck,
  onDecide,
  onClearAll,
  onImportJson,
  onExportJson,
  onExportMd,
  onInspectCard,
  restoreFocusRef,
}: TriageSheetProps) {
  const fileRef = useRef<HTMLInputElement | null>(null);
  const undoBtnRef = useRef<HTMLButtonElement | null>(null);
  const [testingInDeck, setTestingInDeck] = useState(false);

  const sorted = items.slice().sort((a, b) => a.name.localeCompare(b.name));
  const newToDeck = hasActiveDeck
    ? sorted.filter((it) => !deckCardKeys?.has(cardKey(it.name)))
    : [];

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
          <SheetTitle>Saved Cards ({sorted.length})</SheetTitle>
          <SheetDescription className="text-xs">
            Cards you bookmarked while browsing — saved locally in your browser.
          </SheetDescription>
        </SheetHeader>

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
              ? "Testing in My Deck…"
              : `Test +${newToDeck.length} Card${newToDeck.length === 1 ? "" : "s"} in My Deck`}
          </Button>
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
            onClick={onClearAll}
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
            {sorted.length === 0 ? (
              <p className="py-10 text-center text-xs text-muted-foreground">
                No saved cards yet. Click <strong>Save</strong> on any card you like to collect upgrade ideas here.
              </p>
            ) : (
              sorted.map((item) => (
                <SavedCardRow
                  key={item.name}
                  item={item}
                  inDeck={Boolean(deckCardKeys?.has(cardKey(item.name)))}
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
