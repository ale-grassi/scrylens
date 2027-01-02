import { useMemo, useState } from "react";
import { Check, Copy, Download, ExternalLink, Link2, Printer, ShoppingCart } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { usePreferredPrints } from "@/components/CardVisuals";
import { computeDeckOwnership, useCollection } from "@/lib/collection";
import { copyToClipboard, encodeDeckFragment, formatCurrencyAmount, largeImageUrl } from "@/lib/deckCodec";
import {
  buildTcgplayerMassEntryUrl,
  type DeckDiffSummary,
  downloadTextFile,
  type ExportPlatform,
  formatCardmarketWants,
  formatDeckForPlatform,
} from "@/lib/deckEdit";
import { resolveCardArt } from "@/lib/preferredPrints";
import type { CardHit, CommittedDeck, Currency } from "@/lib/types";

interface ExportDeckDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  committedDeck: CommittedDeck | null;
  roleByName: Map<string, string>;
  diff?: DeckDiffSummary | null;
  currency?: Currency;
}

const PLATFORM_META: Record<
  ExportPlatform,
  { label: string; ext: string; hint: string; supportsTags: boolean; externalUrl?: string; externalLabel?: string }
> = {
  moxfield: {
    label: "Moxfield",
    ext: "txt",
    hint: "Paste into Moxfield → New Deck → Import List (preserves your Commander and #Tags).",
    supportsTags: true,
    externalUrl: "https://moxfield.com/decks/personal",
    externalLabel: "Open Moxfield",
  },
  archidekt: {
    label: "Archidekt",
    ext: "txt",
    hint: "Paste into Archidekt → Sandbox / New Deck → Text Import (preserves [Categories] & Commander).",
    supportsTags: true,
    externalUrl: "https://archidekt.com/sandbox",
    externalLabel: "Open Archidekt",
  },
  plain: {
    label: "Plain / MTGO",
    ext: "txt",
    hint: "Universal `1 Card Name` list accepted by ManaBox, EDHREC, TCGplayer Mass Entry, Cardmarket & MTGO.",
    supportsTags: false,
  },
  arena: {
    label: "Arena",
    ext: "txt",
    hint: "Formatted with Commander / Deck sections for Arena and similar deck importers.",
    supportsTags: false,
  },
  csv: {
    label: "CSV",
    ext: "csv",
    hint: "Spreadsheet-ready CSV with quantities, zones, categories, mana costs, and prices.",
    supportsTags: false,
  },
  markdown: {
    label: "Markdown",
    ext: "md",
    hint: "Formatted Markdown table ready for Reddit, Discord, GitHub, or deck primers.",
    supportsTags: false,
  },
};

export function ExportDeckDialog({
  open,
  onOpenChange,
  committedDeck,
  roleByName,
  diff,
  currency = "eur",
}: ExportDeckDialogProps) {
  const preferredPrints = usePreferredPrints();
  const collection = useCollection();
  const [platform, setPlatform] = useState<ExportPlatform>("moxfield");
  const [includeTags, setIncludeTags] = useState(true);
  const [copied, setCopied] = useState(false);
  const [buyScope, setBuyScope] = useState<"added" | "missing" | "all">("added");
  const [proxyPaper, setProxyPaper] = useState<"a4" | "letter">("a4");
  const [proxyIncludeBacks, setProxyIncludeBacks] = useState(true);

  const meta = PLATFORM_META[platform];
  const hasAddedCards = Boolean(diff && diff.added.length > 0);
  const ownership = useMemo(
    () => computeDeckOwnership(committedDeck, collection, currency),
    [committedDeck, collection, currency]
  );
  const hasMissingCards = ownership.hasCollection && ownership.missingList.length > 0;
  const effectiveBuyScope: "added" | "missing" | "all" =
    buyScope === "added" && hasAddedCards
      ? "added"
      : buyScope === "missing" && hasMissingCards
      ? "missing"
      : buyScope === "added" && !hasAddedCards && hasMissingCards
      ? "missing"
      : "all";

  const exportText = useMemo(() => {
    if (!committedDeck) return "";
    return formatDeckForPlatform(committedDeck, platform, {
      includeTags: meta.supportsTags && includeTags,
      roleByName,
    });
  }, [committedDeck, platform, meta.supportsTags, includeTags, roleByName]);

  const buyListCards = useMemo(() => {
    if (!committedDeck) return [] as Array<{ name: string; qty: number }>;
    if (effectiveBuyScope === "added" && diff && diff.added.length > 0) {
      return diff.added;
    }
    if (effectiveBuyScope === "missing" && hasMissingCards) {
      return ownership.missingList.map((m) => ({ name: m.name, qty: m.qty }));
    }
    const all: Array<{ name: string; qty: number }> = [];
    for (const c of committedDeck.cards?.commanders || []) {
      all.push({ name: c.name, qty: 1 });
    }
    for (const e of committedDeck.cards?.mainboard || []) {
      all.push({ name: e.card.name, qty: e.qty });
    }
    return all;
  }, [committedDeck, effectiveBuyScope, diff, hasMissingCards, ownership.missingList]);

  if (!committedDeck) return null;

  const deckSlug = (committedDeck.report.commanders[0] || "commander-deck")
    .split(",")[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

  const handleCopy = async () => {
    if (!exportText) return;
    const ok = await copyToClipboard(exportText);
    if (ok) {
      setCopied(true);
      toast.success(`Copied ${meta.label} decklist to clipboard!`);
      setTimeout(() => setCopied(false), 1800);
    } else {
      toast.error("Could not access clipboard — select and copy from the box below.");
    }
  };

  const handleDownload = () => {
    if (!exportText) return;
    downloadTextFile(`${deckSlug}-${platform}.${meta.ext}`, exportText + "\n");
    toast.success(`Downloaded ${deckSlug}-${platform}.${meta.ext}`);
  };

  const handleCopyShareLink = async () => {
    try {
      const frag = await encodeDeckFragment(committedDeck.text);
      const url = `${window.location.origin}${window.location.pathname}#deck=${frag}`;
      if (await copyToClipboard(url)) {
        toast.success("Copied shareable ScryLens deck link!");
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not encode share link.");
    }
  };

  const handleBuyCardmarket = async () => {
    if (!buyListCards.length) return;
    const wants = formatCardmarketWants(buyListCards);
    await copyToClipboard(wants);
    toast.success(`Copied ${buyListCards.length} card(s) for Cardmarket Wants — paste into your Wants list.`);
    window.open("https://www.cardmarket.com/en/Magic/Wants", "_blank", "noopener,noreferrer");
  };

  /** Opens a clean print-to-PDF 3×3 MTG proxy sheet window (exact 63mm × 88mm, honoring preferredPrints). */
  const handlePrintProxySheet = () => {
    const byName = new Map<string, CardHit>();
    for (const c of committedDeck.cards?.commanders || []) byName.set(c.name.toLowerCase(), c);
    for (const e of committedDeck.cards?.mainboard || []) byName.set(e.card.name.toLowerCase(), e.card);

    const images: Array<{ name: string; url: string }> = [];
    for (const item of buyListCards) {
      const hit = byName.get(item.name.toLowerCase());
      if (!hit) continue;
      const art = resolveCardArt(hit, preferredPrints);
      const front = art.front ? largeImageUrl(art.front) || art.front : "";
      const back = proxyIncludeBacks && art.back ? largeImageUrl(art.back) || art.back : "";
      for (let i = 0; i < item.qty; i++) {
        if (front) images.push({ name: hit.name, url: front });
        if (back) images.push({ name: `${hit.name} (Back)`, url: back });
      }
    }
    if (images.length === 0) {
      toast.error("No card artwork available for proxy sheet.");
      return;
    }

    const win = window.open("", "_blank");
    if (!win) {
      toast.error("Popup blocked — allow popups for this site to print proxy sheets.");
      return;
    }
    const escHtml = (s: string) =>
      s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    const pages: Array<Array<{ name: string; url: string }>> = [];
    for (let i = 0; i < images.length; i += 9) pages.push(images.slice(i, i + 9));

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>ScryLens Proxy Sheet — ${escHtml(committedDeck.report.commanders.join(" + ") || "Deck")}</title>
<style>
  @page { size: ${proxyPaper === "letter" ? "letter" : "A4"} portrait; margin: 8mm; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 14px; font-family: system-ui, sans-serif; background: #18181b; color: #f4f4f5; }
  .toolbar { position: sticky; top: 0; z-index: 10; display: flex; gap: 10px; align-items: center; justify-content: space-between; padding: 10px 14px; margin-bottom: 14px; border-radius: 10px; background: #27272a; border: 1px solid #3f3f46; }
  .toolbar button { padding: 7px 14px; border-radius: 7px; border: none; background: #10b981; color: #052e16; font-weight: 700; cursor: pointer; }
  .page { width: ${proxyPaper === "letter" ? "200mm" : "194mm"}; margin: 0 auto 16px; padding: 2mm; background: #fff; display: grid; grid-template-columns: repeat(3, 63mm); grid-auto-rows: 88mm; gap: 0.4mm; justify-content: center; page-break-after: always; }
  .page:last-child { page-break-after: auto; }
  .card { width: 63mm; height: 88mm; position: relative; overflow: hidden; outline: 0.2mm dashed rgba(0,0,0,0.35); background: #000; }
  .card img { width: 100%; height: 100%; object-fit: cover; display: block; }
  @media print {
    body { background: #fff; padding: 0; }
    .toolbar { display: none; }
    .page { margin: 0 auto; padding: 0; box-shadow: none; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <div><strong>ScryLens 3×3 Proxy Sheet</strong> · ${images.length} card face(s) · ${pages.length} ${proxyPaper.toUpperCase()} page(s) · Exact 63×88 mm (print at 100% scale, no fit-to-page)</div>
    <button id="scrylens-print-btn" type="button">Print / Save as PDF</button>
  </div>
  ${pages
    .map(
      (pg) =>
        `<div class="page">${pg
          .map(
            (c) =>
              `<div class="card"><img src="${escHtml(c.url)}" alt="${escHtml(c.name)}" /></div>`
          )
          .join("")}</div>`
    )
    .join("")}
</body>
</html>`;
    win.document.open();
    win.document.write(html);
    win.document.close();
    // Attach click handler from opener so strict CSP (no inline onclick) never blocks printing
    const printBtn = win.document.getElementById("scrylens-print-btn");
    if (printBtn) {
      printBtn.addEventListener("click", () => win.print());
    }
  };

  const tcgMassUrl = buyListCards.length ? buildTcgplayerMassEntryUrl(buyListCards) : "";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] w-[95vw] max-w-2xl flex-col gap-3.5 overflow-hidden p-5 sm:max-w-2xl">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="text-lg">Export, Share &amp; Print Proxies</DialogTitle>
          <DialogDescription className="text-xs">
            Export your live {committedDeck.report.composition.total}-card list to Moxfield, Archidekt, CSV, Markdown, share a direct link, print 3×3 proxy PDFs, or buy cards in bulk.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={platform} onValueChange={(v) => setPlatform(v as ExportPlatform)}>
          <TabsList className="grid w-full grid-cols-3 sm:grid-cols-6">
            <TabsTrigger value="moxfield" className="text-xs">Moxfield</TabsTrigger>
            <TabsTrigger value="archidekt" className="text-xs">Archidekt</TabsTrigger>
            <TabsTrigger value="plain" className="text-xs">Plain</TabsTrigger>
            <TabsTrigger value="arena" className="text-xs">Arena</TabsTrigger>
            <TabsTrigger value="csv" className="text-xs">CSV</TabsTrigger>
            <TabsTrigger value="markdown" className="text-xs">Markdown</TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>{meta.hint}</span>
          {meta.supportsTags && (
            <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-foreground">
              <Checkbox
                checked={includeTags}
                onCheckedChange={(v) => setIncludeTags(v === true)}
              />
              <span>Include role / custom tags</span>
            </label>
          )}
        </div>

        <pre className="min-h-[160px] flex-1 overflow-y-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground select-all">
          {exportText}
        </pre>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={handleCopy} className="gap-1.5">
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? "Copied!" : `Copy ${meta.label}`}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={handleDownload} className="gap-1.5">
              <Download className="size-3.5" />
              .{meta.ext}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={handleCopyShareLink} className="gap-1.5">
              <Link2 className="size-3.5" />
              Share Link
            </Button>
          </div>

          {meta.externalUrl && (
            <Button type="button" variant="ghost" size="sm" asChild className="gap-1 text-xs">
              <a href={meta.externalUrl} target="_blank" rel="noopener noreferrer">
                {meta.externalLabel}
                <ExternalLink className="size-3" />
              </a>
            </Button>
          )}
        </div>

        {/* Buy & 3×3 Printable Proxy Strip */}
        {buyListCards.length > 0 && (
          <>
            <Separator />
            <div className="space-y-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                    <ShoppingCart className="size-3.5" />
                    Scope:
                  </span>
                  {hasAddedCards || hasMissingCards ? (
                    <ToggleGroup
                      type="single"
                      value={effectiveBuyScope}
                      onValueChange={(v) => {
                        if (v === "added" || v === "missing" || v === "all") setBuyScope(v);
                      }}
                      variant="outline"
                      size="sm"
                      aria-label="Buy or print scope"
                    >
                      {hasAddedCards && diff && (
                        <ToggleGroupItem value="added" className="h-6 px-2 text-[11px]">
                          Added (+{diff.totalAdded})
                        </ToggleGroupItem>
                      )}
                      {hasMissingCards && (
                        <ToggleGroupItem value="missing" className="h-6 px-2 text-[11px]">
                          Missing Only ({ownership.missingCards}
                          {ownership.missingCost > 0
                            ? ` · ~${formatCurrencyAmount(ownership.missingCost, currency, { wholeIfLarge: true })}`
                            : ""}
                          )
                        </ToggleGroupItem>
                      )}
                      <ToggleGroupItem value="all" className="h-6 px-2 text-[11px]">
                        Full Deck
                      </ToggleGroupItem>
                    </ToggleGroup>
                  ) : (
                    <span className="text-foreground">Full Deck ({buyListCards.reduce((s, x) => s + x.qty, 0)} cards)</span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleBuyCardmarket}
                    className="h-7 gap-1 px-2.5 text-xs"
                  >
                    Cardmarket Wants
                    <ExternalLink className="size-3 text-muted-foreground" />
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    asChild
                    className="h-7 gap-1 px-2.5 text-xs"
                  >
                    <a href={tcgMassUrl} target="_blank" rel="noopener noreferrer">
                      TCGplayer
                      <ExternalLink className="size-3 text-muted-foreground" />
                    </a>
                  </Button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3 py-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                    <Printer className="size-3.5 text-primary" />
                    Proxy PDF (3×3):
                  </span>
                  <ToggleGroup
                    type="single"
                    value={proxyPaper}
                    onValueChange={(v) => {
                      if (v === "a4" || v === "letter") setProxyPaper(v);
                    }}
                    variant="outline"
                    size="sm"
                  >
                    <ToggleGroupItem value="a4" className="h-6 px-2 text-[11px]">
                      A4
                    </ToggleGroupItem>
                    <ToggleGroupItem value="letter" className="h-6 px-2 text-[11px]">
                      Letter
                    </ToggleGroupItem>
                  </ToggleGroup>
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                    <Checkbox
                      checked={proxyIncludeBacks}
                      onCheckedChange={(v) => setProxyIncludeBacks(v === true)}
                    />
                    Include DFC backs
                  </label>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={handlePrintProxySheet}
                  className="h-7 gap-1.5 px-2.5 text-xs"
                >
                  <Printer className="size-3.5" />
                  Print Proxy Sheet
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
