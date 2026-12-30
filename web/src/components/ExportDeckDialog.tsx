import { useMemo, useState } from "react";
import { Check, Copy, Download, ExternalLink, Link2 } from "lucide-react";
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
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { copyToClipboard, encodeDeckFragment } from "@/lib/deckCodec";
import {
  downloadTextFile,
  type ExportPlatform,
  formatDeckForPlatform,
} from "@/lib/deckEdit";
import type { CommittedDeck } from "@/lib/types";

interface ExportDeckDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  committedDeck: CommittedDeck | null;
  roleByName: Map<string, string>;
}

const PLATFORM_META: Record<
  ExportPlatform,
  { label: string; hint: string; supportsTags: boolean; externalUrl?: string; externalLabel?: string }
> = {
  moxfield: {
    label: "Moxfield",
    hint: "Paste into Moxfield → New Deck → Import List (preserves your Commander and #Tags).",
    supportsTags: true,
    externalUrl: "https://moxfield.com/decks/personal",
    externalLabel: "Open Moxfield",
  },
  archidekt: {
    label: "Archidekt",
    hint: "Paste into Archidekt → Sandbox / New Deck → Text Import (preserves [Categories] & Commander).",
    supportsTags: true,
    externalUrl: "https://archidekt.com/sandbox",
    externalLabel: "Open Archidekt",
  },
  plain: {
    label: "Plain / MTGO",
    hint: "Universal `1 Card Name` list accepted by ManaBox, EDHREC, TCGplayer Mass Entry, Cardmarket & MTGO.",
    supportsTags: false,
  },
  arena: {
    label: "Arena / Brawl",
    hint: "Formatted with Commander / Deck sections for Arena and similar deck importers.",
    supportsTags: false,
  },
};

export function ExportDeckDialog({
  open,
  onOpenChange,
  committedDeck,
  roleByName,
}: ExportDeckDialogProps) {
  const [platform, setPlatform] = useState<ExportPlatform>("moxfield");
  const [includeTags, setIncludeTags] = useState(true);
  const [copied, setCopied] = useState(false);

  const meta = PLATFORM_META[platform];

  const exportText = useMemo(() => {
    if (!committedDeck) return "";
    return formatDeckForPlatform(committedDeck, platform, {
      includeTags: meta.supportsTags && includeTags,
      roleByName,
    });
  }, [committedDeck, platform, meta.supportsTags, includeTags, roleByName]);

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
    downloadTextFile(`${deckSlug}-${platform}.txt`, exportText + "\n");
    toast.success(`Downloaded ${deckSlug}-${platform}.txt`);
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

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[88dvh] w-[95vw] max-w-2xl flex-col gap-3.5 overflow-hidden p-5 sm:max-w-2xl">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="text-lg">Export Decklist</DialogTitle>
          <DialogDescription className="text-xs">
            Export your live {committedDeck.report.composition.total}-card list to Moxfield, Archidekt, ManaBox, MTGO, or share a direct ScryLens link.
          </DialogDescription>
        </DialogHeader>

        <Tabs value={platform} onValueChange={(v) => setPlatform(v as ExportPlatform)}>
          <TabsList className="grid w-full grid-cols-4">
            <TabsTrigger value="moxfield" className="text-xs">Moxfield</TabsTrigger>
            <TabsTrigger value="archidekt" className="text-xs">Archidekt</TabsTrigger>
            <TabsTrigger value="plain" className="text-xs">Plain / MTGO</TabsTrigger>
            <TabsTrigger value="arena" className="text-xs">Arena</TabsTrigger>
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

        <pre className="min-h-[200px] flex-1 overflow-y-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground select-all">
          {exportText}
        </pre>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={handleCopy} className="gap-1.5">
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? "Copied!" : `Copy for ${meta.label}`}
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={handleDownload} className="gap-1.5">
              <Download className="size-3.5" />
              Download .txt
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
      </DialogContent>
    </Dialog>
  );
}
