import { AlertCircle, CheckCircle2, Cpu, Download, HardDrive, Loader2, RefreshCw, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import type { ModelRuntime } from "@/hooks/useScrylensWorker";
import type { ModelId, SiteManifest } from "@/lib/types";
import { cn } from "@/lib/utils";

interface ModelsPopoverProps {
  manifest: SiteManifest | null;
  isEngineReady: boolean;
  models: Record<ModelId, ModelRuntime>;
  enabledModels: ModelId[];
  activeModels: ModelId[];
  isDownloading: boolean;
  cachedModelBytes: number;
  onEnable: (id: ModelId) => void;
  onDisable: (id: ModelId) => void;
  onClearAll: () => void;
}

const MODEL_META: Record<
  ModelId,
  { title: string; subtitle: string; detail: string; experimental?: boolean }
> = {
  synergy: {
    title: "Deck Synergy AI",
    subtitle: "Smarter card recommendations for your deck",
    detail: "Learns which cards are played together in real Commander decks (recommended).",
  },
  svd: {
    title: "Similar Cards AI",
    subtitle: "Better 'Find Similar' & backup synergy",
    detail: "Finds cards that play the same mechanical role even with different wording.",
  },
  potion: {
    title: "Natural Language AI",
    subtitle: "Understands plain-English descriptions",
    detail: "Boosts concept searches when you describe an effect in your own words.",
    experimental: true,
  },
};

function formatMB(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

export function ModelsPopover({
  manifest,
  isEngineReady,
  models,
  enabledModels,
  activeModels,
  isDownloading,
  cachedModelBytes,
  onEnable,
  onDisable,
  onClearAll,
}: ModelsPopoverProps) {
  const anyCachedOrActive = cachedModelBytes > 0 || activeModels.length > 0 || enabledModels.length > 0;
  const anyAvailable = Boolean(manifest?.models?.synergy || manifest?.models?.svd || manifest?.models?.potion);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          id="models-toggle"
          type="button"
          variant="outline"
          size="sm"
          className="h-8 gap-1.5"
          aria-label="Configure smart search AI"
        >
          {isDownloading ? (
            <Loader2 className="size-3.5 animate-spin text-primary" />
          ) : (
            <Cpu className={cn("size-3.5", activeModels.length > 0 && "text-emerald-500")} />
          )}
          <span className="hidden sm:inline">Smart AI</span>
          {activeModels.length > 0 && (
            <Badge id="models-count" variant="secondary" className="h-4 px-1.5 text-[10px]">
              {activeModels.length}
            </Badge>
          )}
        </Button>
      </PopoverTrigger>

      <PopoverContent align="end" aria-labelledby="models-popover-title" className="w-[348px] p-0">
        <div className="space-y-1 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <h2 id="models-popover-title" className="text-sm font-semibold">Smart Search AI</h2>
            <Badge variant="outline" className="text-[10px] font-normal text-muted-foreground">
              Runs locally
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">
            Downloads once and caches in your browser. Nothing leaves your device.
          </p>
        </div>

        <Separator />

        <div className="divide-y">
          {(["synergy", "svd", "potion"] as const).map((id) => {
            const rt = models[id];
            const info = MODEL_META[id];
            const spec = manifest?.models?.[id];
            const sizeBytes =
              id === "synergy"
                ? manifest?.models?.synergy?.gzip_bytes || rt.totalBytes
                : id === "svd"
                ? manifest?.models?.svd?.gzip_bytes || rt.totalBytes
                : manifest?.models?.potion?.total_gzip_bytes || rt.totalBytes;
            const available = Boolean(spec);
            const isOptedIn = enabledModels.includes(id) && available;
            const updateAvailable = isOptedIn && rt.state === "idle" && !rt.cachedOnDisk;
            const busy = rt.state === "downloading" || rt.state === "loading";
            const checked = (rt.state === "ready" || busy) && available;
            const pct =
              rt.state === "loading"
                ? 100
                : rt.totalBytes > 0
                ? Math.min(99, Math.round((rt.loadedBytes / rt.totalBytes) * 100))
                : 0;

            return (
              <div key={id} data-model-row={id} className="space-y-2 px-4 py-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <label
                        htmlFor={`model-switch-${id}`}
                        className="cursor-pointer text-sm font-medium leading-none"
                      >
                        {info.title}
                      </label>
                      {info.experimental && (
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-amber-700 dark:text-amber-300">
                          Experimental
                        </Badge>
                      )}
                      {available && sizeBytes > 0 && (
                        <span className="text-[11px] text-muted-foreground">
                          {formatMB(sizeBytes)}
                        </span>
                      )}
                      {rt.state === "ready" && (
                        <Badge
                          variant="secondary"
                          className="h-4 gap-1 bg-emerald-500/15 px-1.5 text-[10px] text-emerald-700 dark:text-emerald-300"
                        >
                          <CheckCircle2 className="size-2.5" />
                          Ready
                        </Badge>
                      )}
                      {rt.state === "idle" && rt.cachedOnDisk && available && (
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-muted-foreground">
                          Cached
                        </Badge>
                      )}
                      {updateAvailable && (
                        <Badge
                          variant="outline"
                          className="h-4 border-amber-500/40 bg-amber-500/10 px-1.5 text-[10px] text-amber-800 dark:text-amber-300"
                        >
                          Update available
                        </Badge>
                      )}
                      {!available && (
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px] text-muted-foreground">
                          Unavailable
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground">{info.subtitle}</p>
                    <p className="text-[11px] text-muted-foreground/80">{info.detail}</p>
                  </div>

                  <Switch
                    id={`model-switch-${id}`}
                    checked={checked}
                    disabled={!isEngineReady || !available}
                    aria-label={`Enable ${info.title}`}
                    onCheckedChange={(on) => {
                      if (on) onEnable(id);
                      else onDisable(id);
                    }}
                  />
                </div>

                {updateAvailable && (
                  <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-900 dark:text-amber-200">
                    <span>Card pack updated — re-download to re-enable.</span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => onEnable(id)}
                      className="h-6 shrink-0 gap-1 px-2 text-[11px]"
                    >
                      <Download className="size-3" />
                      {formatMB(sizeBytes)}
                    </Button>
                  </div>
                )}

                {busy && (
                  <div className="space-y-1">
                    <Progress value={pct} className="h-1.5" />
                    <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                      <span>
                        {rt.state === "loading"
                          ? "Loading into WASM…"
                          : rt.fromCache
                          ? "Reading from browser cache…"
                          : `Downloading ${formatMB(rt.loadedBytes)} / ${formatMB(rt.totalBytes)}`}
                      </span>
                      <span className="tabular-nums">{pct}%</span>
                    </div>
                  </div>
                )}

                {rt.state === "error" && (
                  <div
                    role="alert"
                    className="space-y-1.5 rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-[11px] text-destructive dark:text-rose-300"
                  >
                    <div className="flex items-start gap-1.5">
                      <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                      <span>{rt.error}</span>
                    </div>
                    <div className="flex gap-1.5">
                      {rt.staleManifest ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => window.location.reload()}
                          className="h-6 gap-1 px-2 text-[11px]"
                        >
                          <RefreshCw className="size-3" />
                          Reload page
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => onEnable(id)}
                          className="h-6 px-2 text-[11px]"
                        >
                          Retry
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <Separator />

        <div className="flex items-center justify-between gap-2 bg-muted/30 px-4 py-2.5 text-xs">
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <HardDrive className="size-3.5" />
            {anyAvailable
              ? cachedModelBytes > 0
                ? `${formatMB(cachedModelBytes)} cached`
                : "No models downloaded"
              : "Static pack only"}
          </span>
          {anyCachedOrActive && (
            <Button
              id="btn-clear-models"
              type="button"
              variant="ghost"
              size="sm"
              onClick={onClearAll}
              className="h-7 gap-1 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive dark:text-rose-400"
            >
              <Trash2 className="size-3" />
              Clear models
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
