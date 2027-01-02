import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ClipboardPaste,
  Crown,
  ExternalLink,
  FileUp,
  Layers,
  Link2,
  Loader2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { TokenCombobox, type ComboOption } from "@/components/TokenCombobox";
import { decodeDeckFragment } from "@/lib/deckCodec";
import { detectDeckUrl, fetchDecklistFromUrl } from "@/lib/deckImport";
import type { Currency } from "@/lib/types";
import { cn } from "@/lib/utils";

interface ImportDeckDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  engineReady: boolean;
  currency: Currency;
  defaultTab?: "import" | "build";
  onLoadDeckText: (text: string, filename?: string, preferredTitle?: string) => Promise<string | null>;
  onLoadSample: () => Promise<void>;
  onBuildFromCommander: (
    commanders: string[],
    opts: { generateSkeleton: boolean; theme?: string; budgetEur?: number; budgetUsd?: number }
  ) => Promise<{ ok: boolean; error?: string }>;
  searchCommanders: (token: string) => Promise<ComboOption[]>;
}

export function ImportDeckDialog({
  open,
  onOpenChange,
  engineReady,
  currency,
  defaultTab = "import",
  onLoadDeckText,
  onLoadSample,
  onBuildFromCommander,
  searchCommanders,
}: ImportDeckDialogProps) {
  const [tab, setTab] = useState<"import" | "build">(defaultTab);
  const [dialogError, setDialogError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setTab(defaultTab);
      setDialogError(null);
    }
  }, [open, defaultTab]);
  const [pasteText, setPasteText] = useState("");
  const [linkInput, setLinkInput] = useState("");
  const [importingUrl, setImportingUrl] = useState(false);
  const [submittingText, setSubmittingText] = useState(false);
  const [isDraggingFile, setIsDraggingFile] = useState(false);

  const [buildCmdr1, setBuildCmdr1] = useState("");
  const [buildCmdr2, setBuildCmdr2] = useState("");
  const [buildTheme, setBuildTheme] = useState("");
  const [buildBudget, setBuildBudget] = useState("");
  const [buildingSkeleton, setBuildingSkeleton] = useState(false);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const detectedPasteUrl = useMemo(() => detectDeckUrl(pasteText), [pasteText]);
  const detectedLinkUrl = useMemo(() => detectDeckUrl(linkInput), [linkInput]);
  const activeUrlNotice =
    detectedLinkUrl && !detectedLinkUrl.canDirectImport
      ? detectedLinkUrl
      : detectedPasteUrl;

  const handleImportUrl = async (targetUrl?: string) => {
    const raw = (targetUrl ?? (linkInput.trim() || detectedPasteUrl?.url || pasteText)).trim();
    if (!raw) return;
    const match = detectDeckUrl(raw);
    if (match && !match.canDirectImport) {
      toast.info(`${match.providerLabel} blocks direct URL imports — copy the exported text list and click Paste & Analyze.`);
      return;
    }
    setImportingUrl(true);
    setDialogError(null);
    try {
      if (match?.provider === "scrylens" && match.scrylensFragment) {
        const decoded = await decodeDeckFragment(match.scrylensFragment);
        const err = await onLoadDeckText(decoded);
        if (!err) {
          setLinkInput("");
          setPasteText("");
          setDialogError(null);
          onOpenChange(false);
          toast.success("Loaded deck from ScryLens share link!");
        } else {
          setDialogError(err);
        }
        return;
      }
      const imported = await fetchDecklistFromUrl(raw);
      const err = await onLoadDeckText(imported.decklist, undefined, imported.name || undefined);
      if (!err) {
        setLinkInput("");
        setPasteText("");
        setDialogError(null);
        onOpenChange(false);
        toast.success(imported.name ? `Imported "${imported.name}"!` : "Imported deck from link!");
      } else {
        setDialogError(err);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not import deck URL.";
      setDialogError(msg);
      toast.error(msg);
    } finally {
      setImportingUrl(false);
    }
  };

  const handleAnalyzePaste = async () => {
    if (detectedPasteUrl?.canDirectImport) {
      await handleImportUrl(detectedPasteUrl.url);
      return;
    }
    const clean = pasteText.trim();
    if (!clean) return;
    setSubmittingText(true);
    setDialogError(null);
    try {
      const err = await onLoadDeckText(clean);
      if (!err) {
        setPasteText("");
        setDialogError(null);
        onOpenChange(false);
      } else {
        setDialogError(err);
      }
    } finally {
      setSubmittingText(false);
    }
  };

  const handlePasteClipboard = async () => {
    setDialogError(null);
    try {
      if (!navigator.clipboard || !navigator.clipboard.readText) {
        toast.info("Press Ctrl+V / Cmd+V in the box below, then click Analyze Deck.");
        textareaRef.current?.focus();
        return;
      }
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        toast.error("Your clipboard is empty. Copy a decklist from Moxfield or Archidekt first.");
        return;
      }
      const urlMatch = detectDeckUrl(clip);
      if (urlMatch) {
        setLinkInput(clip);
        if (urlMatch.canDirectImport) {
          await handleImportUrl(urlMatch.url);
          return;
        }
        toast.info("That's a deck URL — copy the exported card list text instead.");
        return;
      }
      const err = await onLoadDeckText(clip);
      if (!err) {
        setPasteText("");
        setDialogError(null);
        onOpenChange(false);
      } else {
        setPasteText(clip);
        setDialogError(err);
      }
    } catch {
      toast.info("Clipboard permission was blocked — press Ctrl+V / Cmd+V in the box below.");
      textareaRef.current?.focus();
    }
  };

  const handleDroppedFile = async (file: File) => {
    setDialogError(null);
    const txt = await file.text();
    const err = await onLoadDeckText(txt, file.name);
    if (!err) {
      setPasteText("");
      setDialogError(null);
      onOpenChange(false);
    } else {
      setPasteText(txt);
      setDialogError(err);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] w-[95vw] max-w-2xl flex-col gap-4 overflow-y-auto p-5">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="text-lg">Add a Commander Deck</DialogTitle>
          <DialogDescription className="text-xs">
            Import a decklist from Moxfield, Archidekt, ManaBox, MTGO/Arena, or build a fresh 100-card deck around any commander with ScryLens AI.
          </DialogDescription>
        </DialogHeader>

        <input
          ref={fileRef}
          type="file"
          accept=".txt,.csv,.json,.dck,.dec,.cod"
          className="hidden"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            e.target.value = "";
            await handleDroppedFile(f);
          }}
        />

        <Tabs
          value={tab}
          onValueChange={(v) => {
            setTab(v as "import" | "build");
            setDialogError(null);
          }}
          className="space-y-3"
        >
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="import" className="gap-1.5 text-xs">
              <Upload className="size-3.5" />
              Import Decklist / Link
            </TabsTrigger>
            <TabsTrigger value="build" className="gap-1.5 text-xs">
              <Crown className="size-3.5 text-amber-500" />
              Build Around Commander
            </TabsTrigger>
          </TabsList>

          {dialogError && (
            <div
              role="alert"
              className="flex items-start justify-between gap-2 rounded-lg border border-destructive/45 bg-destructive/12 px-3 py-2 text-xs text-destructive dark:text-rose-300"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                <span>{dialogError}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss dialog error"
                onClick={() => setDialogError(null)}
                className="shrink-0 rounded p-0.5 hover:bg-destructive/15"
              >
                <X className="size-3" />
              </button>
            </div>
          )}

          <TabsContent value="import" className="space-y-3">
            {/* Direct URL import */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleImportUrl(linkInput);
              }}
              className="flex flex-col gap-2 sm:flex-row"
            >
              <div className="relative flex-1">
                <Link2 className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  type="text"
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                  placeholder="Archidekt, Scryfall, MTGGoldfish, or ScryLens #deck= link…"
                  aria-label="Import deck from link"
                  className="h-9 pl-9 pr-8 text-xs"
                />
                {linkInput && (
                  <button
                    type="button"
                    aria-label="Clear link"
                    onClick={() => setLinkInput("")}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
              <Button
                type="submit"
                variant={detectedLinkUrl?.canDirectImport ? "default" : "secondary"}
                size="sm"
                disabled={
                  !engineReady ||
                  importingUrl ||
                  !linkInput.trim() ||
                  Boolean(detectedLinkUrl && !detectedLinkUrl.canDirectImport)
                }
                className="h-9 shrink-0 gap-1.5 px-4 text-xs"
              >
                {importingUrl ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />}
                {importingUrl ? "Importing…" : "Import Link"}
              </Button>
            </form>

            {activeUrlNotice && !activeUrlNotice.canDirectImport && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
                <div className="flex items-start gap-2 text-amber-800 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                  <span>
                    <strong>{activeUrlNotice.providerLabel}</strong> blocks direct URL fetching — export text and click{" "}
                    <strong>Paste &amp; Analyze</strong>.
                  </span>
                </div>
                <Button type="button" variant="outline" size="xs" asChild className="h-7 gap-1 text-xs">
                  <a href={activeUrlNotice.url} target="_blank" rel="noopener noreferrer">
                    Open
                    <ExternalLink className="size-3" />
                  </a>
                </Button>
              </div>
            )}

            {/* Quick action buttons */}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={!engineReady}
                onClick={handlePasteClipboard}
                className="gap-1.5 text-xs"
              >
                <ClipboardPaste className="size-3.5" />
                Paste &amp; Analyze
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!engineReady}
                onClick={() => fileRef.current?.click()}
                className="gap-1.5 text-xs"
              >
                <FileUp className="size-3.5" />
                Upload File / CSV
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!engineReady}
                onClick={async () => {
                  await onLoadSample();
                  onOpenChange(false);
                }}
                className="ml-auto gap-1.5 text-xs"
              >
                <Layers className="size-3.5" />
                Try Sample Deck
              </Button>
            </div>

            {/* Paste & Drag-Drop Textarea */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingFile(true);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setIsDraggingFile(false);
                }
              }}
              onDrop={async (e) => {
                e.preventDefault();
                setIsDraggingFile(false);
                const f = e.dataTransfer.files?.[0];
                if (f) await handleDroppedFile(f);
              }}
              className={cn(
                "relative rounded-lg transition-all",
                isDraggingFile && "ring-2 ring-primary"
              )}
            >
              <Textarea
                ref={textareaRef}
                rows={8}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder={"Paste from Moxfield, Archidekt, ManaBox, MTGO/Arena, or drop a .txt / .csv file here…\n\nCommander\n1 Kaalia of the Vast\n\nDeck\n1 Sol Ring\n1 Arcane Signet"}
                aria-label="Decklist text to import"
                className="h-48 resize-y font-mono text-xs leading-relaxed"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-muted-foreground">
                Supports Moxfield, Archidekt, ManaBox, MTGO, Arena, CSV &amp; JSON.
              </span>
              <Button
                type="button"
                size="sm"
                disabled={
                  !engineReady ||
                  submittingText ||
                  importingUrl ||
                  !pasteText.trim() ||
                  Boolean(detectedPasteUrl && !detectedPasteUrl.canDirectImport)
                }
                onClick={handleAnalyzePaste}
                className="px-5 text-xs"
              >
                {submittingText || importingUrl ? "Analyzing…" : "Analyze Deck"}
              </Button>
            </div>
          </TabsContent>

          <TabsContent value="build" className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Choose 1 or 2 commanders and let ScryLens v4 generate a balanced 100-card starter list (ramp, draw, removal, wipes, mana base, and deck-specific synergies) — or start with a blank canvas.
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <TokenCombobox
                value={buildCmdr1}
                onChange={setBuildCmdr1}
                fetchOptions={searchCommanders}
                separator=""
                placeholder="Primary Commander (e.g. The Second Doctor)…"
                ariaLabel="Primary Commander"
                inputClassName="h-9 text-xs"
              />
              <TokenCombobox
                value={buildCmdr2}
                onChange={setBuildCmdr2}
                fetchOptions={searchCommanders}
                separator=""
                placeholder="Optional Partner / Background…"
                ariaLabel="Partner or Background Commander"
                inputClassName="h-9 text-xs"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={buildTheme}
                onChange={(e) => setBuildTheme(e.target.value)}
                placeholder="Optional theme (e.g. tokens, wheels, lifegain)…"
                className="h-9 min-w-[180px] flex-1 text-xs"
              />
              <Input
                type="number"
                min={0}
                step={1}
                value={buildBudget}
                onChange={(e) => setBuildBudget(e.target.value)}
                placeholder={`Max ${currency === "usd" ? "$" : "€"}/card`}
                className="h-9 w-36 text-xs"
              />
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!engineReady || buildingSkeleton || !buildCmdr1.trim()}
                onClick={async () => {
                  const cmdrs = [buildCmdr1.trim(), buildCmdr2.trim()].filter(Boolean);
                  if (!cmdrs.length) return;
                  setDialogError(null);
                  setBuildingSkeleton(true);
                  try {
                    const res = await onBuildFromCommander(cmdrs, { generateSkeleton: false });
                    if (res.ok) {
                      setBuildCmdr1("");
                      setBuildCmdr2("");
                      setBuildTheme("");
                      setBuildBudget("");
                      onOpenChange(false);
                    } else if (res.error) {
                      setDialogError(res.error);
                    }
                  } finally {
                    setBuildingSkeleton(false);
                  }
                }}
                className="h-9 text-xs"
              >
                Start Empty (1/100)
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!engineReady || buildingSkeleton || !buildCmdr1.trim()}
                onClick={async () => {
                  const cmdrs = [buildCmdr1.trim(), buildCmdr2.trim()].filter(Boolean);
                  if (!cmdrs.length) return;
                  setDialogError(null);
                  setBuildingSkeleton(true);
                  try {
                    const bNum = Number(buildBudget);
                    const validBudget = Number.isFinite(bNum) && bNum > 0 ? bNum : undefined;
                    const res = await onBuildFromCommander(cmdrs, {
                      generateSkeleton: true,
                      theme: buildTheme.trim() || undefined,
                      budgetEur: currency === "eur" ? validBudget : undefined,
                      budgetUsd: currency === "usd" ? validBudget : undefined,
                    });
                    if (res.ok) {
                      setBuildCmdr1("");
                      setBuildCmdr2("");
                      setBuildTheme("");
                      setBuildBudget("");
                      onOpenChange(false);
                    } else if (res.error) {
                      setDialogError(res.error);
                    }
                  } finally {
                    setBuildingSkeleton(false);
                  }
                }}
                className="h-9 gap-1.5 text-xs"
              >
                {buildingSkeleton ? <Loader2 className="size-3.5 animate-spin" /> : <Wand2 className="size-3.5" />}
                Generate 100-Card Starter
              </Button>
            </div>
          </TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
