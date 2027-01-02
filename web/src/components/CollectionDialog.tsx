import { useRef, useState } from "react";
import { Check, Download, FolderUp, PackageCheck, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  collectionStats,
  mergeCollections,
  parseCollectionText,
  type CollectionMap,
} from "@/lib/collection";
import {
  exportWorkspaceBackupJson,
  importWorkspaceBackupJson,
} from "@/lib/deckExtras";
import { downloadTextFile } from "@/lib/deckEdit";

interface CollectionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  collection: CollectionMap;
  onUpdateCollection: (next: CollectionMap) => void;
  onWorkspaceRestored?: () => void;
}

export function CollectionDialog({
  open,
  onOpenChange,
  collection,
  onUpdateCollection,
  onWorkspaceRestored,
}: CollectionDialogProps) {
  const [pasteText, setPasteText] = useState("");
  const [importMode, setImportMode] = useState<"replace" | "merge">("replace");
  const csvInputRef = useRef<HTMLInputElement | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const stats = collectionStats(collection);

  const applyRawImport = (raw: string) => {
    const parsed = parseCollectionText(raw);
    if (parsed.uniqueCount === 0) {
      toast.error("No cards recognized in that CSV or card list.");
      return;
    }
    const next =
      importMode === "replace" || stats.unique === 0
        ? parsed.entries
        : mergeCollections(collection, parsed.entries);
    onUpdateCollection(next);
    setPasteText("");
    toast.success(
      `Imported ${parsed.uniqueCount.toLocaleString()} unique cards (${parsed.totalCopies.toLocaleString()} copies · ${parsed.detectedFormat}).`
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] w-[95vw] max-w-2xl flex-col gap-4 overflow-y-auto p-5">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <PackageCheck className="size-4 text-emerald-500" />
            My Collection &amp; Local Backup
          </DialogTitle>
          <DialogDescription className="text-xs">
            Import a ManaBox, Moxfield, Archidekt, or Dragon Shield CSV to mark owned cards across Search, Upgrades, and Decklists — and calculate exact missing-card cost. 100% local in your browser.
          </DialogDescription>
        </DialogHeader>

        {/* Current Collection Status */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3.5 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={stats.unique > 0 ? "default" : "secondary"} className="gap-1">
              {stats.unique > 0 && <Check className="size-3" />}
              {stats.unique.toLocaleString()} unique cards
            </Badge>
            <span className="text-muted-foreground">
              {stats.copies.toLocaleString()} total copies tracked locally
            </span>
          </div>
          {stats.unique > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => {
                onUpdateCollection({});
                toast.info("Cleared local collection inventory.");
              }}
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive"
            >
              <Trash2 className="size-3" />
              Clear
            </Button>
          )}
        </div>

        {/* Upload / Paste Collection */}
        <div className="space-y-2.5 rounded-lg border p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">Import Owned Cards</span>
            <div className="flex items-center gap-1.5 text-xs">
              <button
                type="button"
                onClick={() => setImportMode("replace")}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  importMode === "replace"
                    ? "border-primary bg-primary/15 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground"
                }`}
              >
                Replace all
              </button>
              <button
                type="button"
                onClick={() => setImportMode("merge")}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                  importMode === "merge"
                    ? "border-primary bg-primary/15 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground"
                }`}
              >
                Add to existing
              </button>
            </div>
          </div>

          <input
            ref={csvInputRef}
            type="file"
            accept=".csv,.txt,.dec,.mwdeck"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (!file) return;
              file.text().then((txt) => applyRawImport(txt)).catch(() => toast.error("Failed to read file."));
              e.target.value = "";
            }}
          />

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => csvInputRef.current?.click()}
              className="gap-1.5 text-xs"
            >
              <Upload className="size-3.5" />
              Upload CSV / TXT (ManaBox, Moxfield, Archidekt, Dragon Shield)
            </Button>
          </div>

          <Textarea
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={"Or paste card lines or CSV rows here:\n4 Sol Ring\n1 Rhystic Study\n2 Swords to Plowshares"}
            className="min-h-[110px] font-mono text-xs"
          />
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              disabled={!pasteText.trim()}
              onClick={() => applyRawImport(pasteText)}
              className="text-xs"
            >
              Import Pasted Cards
            </Button>
          </div>
        </div>

        {/* Portable Workspace Backup & Restore */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-3.5 py-2.5 text-xs">
          <div className="space-y-0.5">
            <div className="font-semibold text-foreground">Portable Workspace Backup</div>
            <p className="text-[11px] text-muted-foreground">
              Save or restore all saved decks, version snapshots, primers, custom printings, triage, and collection in one JSON file.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              ref={backupInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                file
                  .text()
                  .then((txt) => {
                    const ok = window.confirm(
                      "Restore workspace backup? This will replace your current saved decks, snapshots, primers, saved cards, custom printings, and collection, then reload the page."
                    );
                    if (!ok) return;
                    const res = importWorkspaceBackupJson(txt);
                    toast.success(`Restored ${res.restoredKeys.length} workspace store(s). Reloading…`);
                    onOpenChange(false);
                    onWorkspaceRestored?.();
                  })
                  .catch((err) => toast.error(err instanceof Error ? err.message : "Invalid backup file."));
                e.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => {
                const json = exportWorkspaceBackupJson();
                const day = new Date().toISOString().slice(0, 10);
                downloadTextFile(`scrylens-backup-${day}.json`, json);
                toast.success("Downloaded workspace backup JSON.");
              }}
              className="h-7 gap-1 px-2.5 text-xs"
            >
              <Download className="size-3" />
              Export Backup
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => backupInputRef.current?.click()}
              className="h-7 gap-1 px-2.5 text-xs"
            >
              <FolderUp className="size-3" />
              Restore
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
