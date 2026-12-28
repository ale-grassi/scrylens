import { useEffect, useRef, useState } from "react";
import { Download, RotateCcw, Trash2, Upload, X } from "lucide-react";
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
import { ManaSymbols } from "@/components/ManaText";
import type { TriageDecision, TriageRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

interface TriageSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  items: TriageRecord[];
  counts: { all: number; pending: number; keep: number; spare: number; reject: number };
  undoClearCount: number;
  onUndoClear: () => void;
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

const DECISION_ORDER: Record<TriageDecision, number> = {
  keep: 0,
  spare: 1,
  pending: 2,
  reject: 3,
};

const DECISION_LABELS: Record<"all" | TriageDecision, string> = {
  all: "All",
  keep: "Saved",
  spare: "Maybe",
  reject: "Hidden",
  pending: "Notes",
};

const BADGE_CLS: Record<TriageDecision, string> = {
  keep: "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
  spare: "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-400",
  reject: "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-400",
  pending: "border-border bg-secondary text-muted-foreground",
};

function TriageRow({
  item,
  onDecide,
  onInspectCard,
}: {
  item: TriageRecord;
  onDecide: TriageSheetProps["onDecide"];
  onInspectCard: (name: string, trigger: HTMLElement | null) => void;
}) {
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
      onDecideRef.current(itemRef.current, itemRef.current.decision, {
        reason: draftRef.current,
        toggleOff: false,
      });
    }
  };

  return (
    <div className="space-y-2 rounded-lg border bg-card p-2.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => onInspectCard(item.name, e.currentTarget)}
            className="text-left text-sm font-semibold text-foreground hover:underline"
          >
            {item.name}
          </button>
          {item.mana_cost && <ManaSymbols text={item.mana_cost} className="text-xs" />}
          <Badge variant="outline" className={cn("px-1.5 py-0 text-[10px]", BADGE_CLS[item.decision])}>
            {DECISION_LABELS[item.decision]}
          </Badge>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={`Remove ${item.name}`}
          onClick={() => {
            flushReason();
            onDecide(item, null);
          }}
          className="size-6 shrink-0 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="flex gap-1">
        {(["keep", "spare", "reject"] as const).map((dec) => {
          const on = item.decision === dec;
          const activeStyle =
            dec === "keep"
              ? "border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
              : dec === "spare"
              ? "border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-400"
              : "border-rose-500/60 bg-rose-500/15 text-rose-700 dark:text-rose-400";
          return (
            <Button
              key={dec}
              type="button"
              variant="outline"
              size="sm"
              aria-pressed={on}
              onClick={() => {
                flushReason();
                onDecide(item, dec, { toggleOff: false });
              }}
              className={cn("h-6 px-2 text-[11px]", on ? activeStyle : "text-muted-foreground")}
            >
              {DECISION_LABELS[dec]}
            </Button>
          );
        })}
      </div>

      <Input
        type="text"
        value={reason}
        aria-label={`Triage note for ${item.name}`}
        placeholder="1-line reason…"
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
  counts,
  undoClearCount,
  onUndoClear,
  onDecide,
  onClearAll,
  onImportJson,
  onExportJson,
  onExportMd,
  onInspectCard,
  restoreFocusRef,
}: TriageSheetProps) {
  const [filter, setFilter] = useState<"all" | TriageDecision>("all");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const undoBtnRef = useRef<HTMLButtonElement | null>(null);

  const filtered = (filter === "all" ? items : items.filter((it) => it.decision === filter))
    .slice()
    .sort((a, b) => (DECISION_ORDER[a.decision] ?? 9) - (DECISION_ORDER[b.decision] ?? 9) || a.name.localeCompare(b.name));

  // Focus inline Undo button right after Clear so keyboard users can immediately press Enter
  useEffect(() => {
    if (open && undoClearCount > 0) {
      undoBtnRef.current?.focus();
    }
  }, [open, undoClearCount]);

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
          <SheetTitle>Saved Shortlist</SheetTitle>
          <SheetDescription className="text-xs">
            Cards you saved, marked as maybe, or hid — stored locally in your browser.
          </SheetDescription>
        </SheetHeader>

        {/* Filter tabs with valid ARIA roles and live counts */}
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="Filter saved cards">
          {(["all", "keep", "spare", "reject", "pending"] as const).map((k) => (
            <Button
              key={k}
              type="button"
              role="tab"
              aria-selected={filter === k}
              variant={filter === k ? "secondary" : "outline"}
              size="sm"
              onClick={() => setFilter(k)}
              className="h-7 gap-1 px-2 text-xs"
            >
              {DECISION_LABELS[k]}
              <span className="rounded-full bg-background/60 px-1.5 text-[10px] text-muted-foreground">
                {counts[k]}
              </span>
            </Button>
          ))}
        </div>

        {/* Actions */}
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
            variant="outline"
            size="sm"
            onClick={() => fileRef.current?.click()}
            className="h-7 gap-1 text-xs"
          >
            <Upload className="size-3.5" />
            Import JSON
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={onExportJson} className="h-7 gap-1 text-xs">
            <Download className="size-3.5" />
            JSON
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={onExportMd} className="h-7 gap-1 text-xs">
            <Download className="size-3.5" />
            MD
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={items.length === 0}
            onClick={onClearAll}
            className="ml-auto h-7 gap-1 text-xs"
          >
            <Trash2 className="size-3.5" />
            Clear
          </Button>
        </div>

        {/* Keyboard-accessible inline Undo bar inside the modal Sheet */}
        {undoClearCount > 0 && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
          >
            <span className="font-medium text-amber-800 dark:text-amber-300">
              Cleared {undoClearCount} card(s).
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
          <div className="space-y-2 pb-4" role="tabpanel" aria-label={`${filter} triage items`}>
            {filtered.length === 0 ? (
              <p className="py-8 text-center text-xs text-muted-foreground">
                {items.length
                  ? `No cards marked "${filter}".`
                  : "Mark cards Keep / Spare / Reject from any grid or modal, or import a CLI triage.json ledger."}
              </p>
            ) : (
              filtered.map((item) => (
                <TriageRow
                  key={item.name}
                  item={item}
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
