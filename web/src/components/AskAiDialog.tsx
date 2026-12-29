import { useEffect, useMemo, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
  Link2,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
  Terminal,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { copyToClipboard, encodeDeckFragment, GAP_TITLES, ROLE_TARGETS } from "@/lib/deckCodec";
import type { CommittedDeck, DeckCombosReport, SiteManifest, TriageRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

type PromptPresetId = "upgrade" | "cuts" | "bracket" | "gameplan";
type WorkerHealthState = "idle" | "checking" | "warming" | "verified" | "unreachable";

const PROMPT_PRESETS: Array<{
  id: PromptPresetId;
  label: string;
  instruction: string;
}> = [
  {
    id: "upgrade",
    label: "Upgrade My Deck",
    instruction:
      "Recommend 6-10 high-impact swaps (exact Cut -> Add pairs) respecting color identity and curve. Explain why each cut underperforms and how each add improves synergy or reliability.",
  },
  {
    id: "cuts",
    label: "Find Cuts & Weak Links",
    instruction:
      "Identify the 8-10 weakest, slowest, or most off-plan cards in this 99. Group them by why they underperform and note which roles need reinforcement.",
  },
  {
    id: "bracket",
    label: "Bracket & Power Audit",
    instruction:
      "Audit this deck's Commander Bracket (Dec 2026 rules), Game Changers, Permanent Fast Mana, mana base, curve, and combo lines. Highlight any bracket mismatches.",
  },
  {
    id: "gameplan",
    label: "Gameplan & Mulligans",
    instruction:
      "Break down ideal opening hands, mulligan heuristics, early/mid/late-game plan, primary win lines, and commander-removal resilience.",
  },
];

const MAX_PREFILL_URL_CHARS = 5800;
const WORKER_URL_STORAGE_KEY = "scrylens-worker-url-v1";
const ENV_MCP_URL = (
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SCRYLENS_MCP_URL || ""
).trim();

function normalizeWorkerBase(raw: string): string {
  const s = raw.trim().replace(/\/+$/, "");
  if (!s) return "";
  const stripped = s.replace(/\/mcp$/i, "");
  try {
    const parsed = new URL(stripped);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return parsed.origin + parsed.pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function defaultWorkerBase(): string {
  if (ENV_MCP_URL) return normalizeWorkerBase(ENV_MCP_URL);
  if (typeof window !== "undefined" && window.location.hostname === "scrylens.agras.si") {
    return window.location.origin;
  }
  return "";
}

function loadSavedWorkerBase(): string {
  const fallback = defaultWorkerBase();
  try {
    const stored = localStorage.getItem(WORKER_URL_STORAGE_KEY);
    if (stored !== null) {
      // Auto-migrate stale legacy *.workers.dev URLs to the current live gateway (Opus P2 #10)
      if (/\.workers\.dev(?:\/|$)/i.test(stored) && fallback) {
        localStorage.setItem(WORKER_URL_STORAGE_KEY, fallback);
        return fallback;
      }
      return stored;
    }
  } catch {
    // ignore storage errors
  }
  return fallback;
}

export interface EffectiveBracketInfo {
  level: number;
  label: string;
  reasons: string[];
  combosChecked: boolean;
}

interface AskAiDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  committedDeck: CommittedDeck | null;
  deckCombos: DeckCombosReport | null;
  effectiveBracket: EffectiveBracketInfo | null;
  savedCards: TriageRecord[];
  manifest?: SiteManifest | null;
  onGoToDeck?: () => void;
}

export function AskAiDialog({
  open,
  onOpenChange,
  committedDeck,
  deckCombos,
  effectiveBracket,
  savedCards,
  manifest,
  onGoToDeck,
}: AskAiDialogProps) {
  const [preset, setPreset] = useState<PromptPresetId>("upgrade");
  const [customGoal, setCustomGoal] = useState("");
  const [includeAnalysis, setIncludeAnalysis] = useState(true);
  const [includeSaved, setIncludeSaved] = useState(true);
  const [deckFrag, setDeckFrag] = useState("");
  const [editedPrompt, setEditedPrompt] = useState<string | null>(null);
  const [workerInput, setWorkerInput] = useState<string>(loadSavedWorkerBase);
  const [workerHealth, setWorkerHealth] = useState<WorkerHealthState>("idle");
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const cleanBase = normalizeWorkerBase(workerInput);
  const mcpUrl = cleanBase ? `${cleanBase}/mcp` : "";
  const llmsUrl = cleanBase ? `${cleanBase}/llms.txt` : "";
  const deckApiUrl = cleanBase && deckFrag ? `${cleanBase}/api/deck?d=${encodeURIComponent(deckFrag)}` : "";

  const activeSaved = useMemo(
    () => savedCards.filter((c) => c.decision !== "reject"),
    [savedCards]
  );

  const modelLabel = useMemo(() => {
    const syn = manifest?.models?.synergy;
    if (!syn) return "Synergy";
    return syn.b2_attn4 || syn.dim === 192 ? `Synergy-${syn.dim} v3` : `Synergy-${syn.dim}`;
  }, [manifest]);

  const cardCountLabel = manifest?.n_cards ? manifest.n_cards.toLocaleString() : "32,650+";

  // Clear stale fragment immediately when deck text changes; re-encode cleanly
  const deckTextVal = committedDeck?.text || "";
  useEffect(() => {
    setDeckFrag("");
    if (!open || !deckTextVal) return;
    let cancelled = false;
    encodeDeckFragment(deckTextVal)
      .then((frag) => {
        if (!cancelled) setDeckFrag(frag);
      })
      .catch(() => {
        if (!cancelled) setDeckFrag("");
      });
    return () => {
      cancelled = true;
    };
  }, [open, deckTextVal]);

  // Verify Worker /health cleanly when dialog opens or Worker URL changes (checks ok && ready honestly! Opus P3)
  useEffect(() => {
    if (!open || !cleanBase) {
      setWorkerHealth("idle");
      return;
    }
    let cancelled = false;
    setWorkerHealth("checking");
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    fetch(`${cleanBase}/health`, { signal: ctrl.signal })
      .then(async (r) => {
        if (!r.ok) {
          if (!cancelled) setWorkerHealth("unreachable");
          return;
        }
        const d = (await r.json().catch(() => ({}))) as { ok?: boolean; ready?: boolean };
        if (cancelled) return;
        if (d.ok && d.ready) {
          setWorkerHealth("verified");
          return;
        }
        if (d.ok) {
          setWorkerHealth("warming");
          const wr = await fetch(`${cleanBase}/health?warm=1`, { signal: ctrl.signal });
          const wd = (await wr.json().catch(() => ({}))) as { ok?: boolean; ready?: boolean };
          if (!cancelled) setWorkerHealth(wr.ok && wd.ok && wd.ready ? "verified" : "unreachable");
        } else {
          setWorkerHealth("unreachable");
        }
      })
      .catch(() => {
        if (!cancelled) setWorkerHealth("unreachable");
      })
      .finally(() => clearTimeout(timer));
    return () => {
      cancelled = true;
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, cleanBase]);

  const persistWorkerInput = (val: string) => {
    try {
      const cleaned = normalizeWorkerBase(val);
      if (val.trim() === "") {
        localStorage.setItem(WORKER_URL_STORAGE_KEY, "");
      } else if (cleaned && new URL(cleaned).hostname.includes(".")) {
        localStorage.setItem(WORKER_URL_STORAGE_KEY, cleaned);
      }
    } catch {
      // ignore storage errors
    }
  };

  const handleWorkerInputChange = (val: string) => {
    setWorkerInput(val);
  };

  const oneLineConnectPrompt = useMemo(() => {
    const cmdrs = committedDeck?.report.commanders.join(" + ") || "Commander deckbuilding";
    if (cleanBase) {
      return `Connect to ScryLens (${mcpUrl} for MCP, or read ${llmsUrl} via HTTP) to search all ${cardCountLabel} Commander cards, score ${modelLabel} deck upgrades, and verify combos for ${cmdrs}.${
        deckApiUrl ? ` Full deck data: ${deckApiUrl}` : ""
      }`;
    }
    return `Review my ${cmdrs} Commander deck using ScryLens. Verify exact oracle text, color identity, and Commander Spellbook combos before suggesting cuts or upgrades.`;
  }, [cardCountLabel, cleanBase, committedDeck, deckApiUrl, llmsUrl, mcpUrl, modelLabel]);

  // Compact prompt design: fits under 5,800 URL-encoded chars for TRUE 1-click launch in Claude & ChatGPT! (U1)
  const generatedPrompt = useMemo(() => {
    if (!committedDeck) {
      const lines = [
        `Connect to ScryLens (${mcpUrl || "https://scrylens.agras.si/mcp"} for MCP, or read ${llmsUrl || "https://scrylens.agras.si/llms.txt"} via HTTP) to search all ${cardCountLabel} Commander cards, score ${modelLabel} deck upgrades, estimate Commander Brackets, and verify 130,000+ Commander Spellbook combos.`,
      ];
      if (customGoal.trim()) {
        lines.push("", `Goal: ${customGoal.trim()}`);
      }
      if (includeSaved && activeSaved.length > 0) {
        lines.push("", `Saved cards shortlist: ${activeSaved.slice(0, 15).map((s) => s.name).join(", ")}`);
      }
      return lines.join("\n");
    }

    const rep = committedDeck.report;
    const presetObj = PROMPT_PRESETS.find((p) => p.id === preset) ?? PROMPT_PRESETS[0];
    const lines: string[] = [];

    lines.push(
      `Commander Deck: ${rep.commanders.join(" + ") || "Commander Deck"} (${rep.color_identity || "C"})`
    );
    lines.push(`Goal: ${presetObj.instruction}`);
    if (customGoal.trim()) {
      lines.push(`Notes: ${customGoal.trim()}`);
    }

    // Live Gateway mode: super-compact 1-click prompt referencing live API + MCP directly.
    // If the gateway health check failed (unreachable), fall back cleanly to standalone mode (Opus P2 #10).
    if (cleanBase && deckApiUrl && workerHealth !== "unreachable") {
      lines.push("");
      lines.push(`Live deck JSON (decklist + bracket + gaps + combos): ${deckApiUrl}`);
      lines.push(`ScryLens MCP: ${mcpUrl} | HTTP guide: ${llmsUrl}`);
      lines.push(
        `Use ScryLens (${modelLabel}) to look up exact oracle text, score upgrades, and verify combos.`
      );
      if (includeSaved && activeSaved.length > 0) {
        lines.push(`Shortlist: ${activeSaved.slice(0, 15).map((s) => s.name).join(", ")}`);
      }
      return lines.join("\n");
    }

    // Standalone compact mode (no duplicate share link so full 100-card decks stay < 5,800 encoded chars!)
    if (includeAnalysis) {
      const totalMana = rep.composition.lands + rep.composition.mdfc_lands;
      const roleBits = ROLE_TARGETS.filter((r) => !r.blueOnly || rep.color_identity.includes("U")).map(
        (r) => `${r.label} ${rep.role_counts[r.key] ?? 0}/${r.target}`
      );
      lines.push("");
      lines.push(
        `Summary: ${effectiveBracket?.label || "Bracket 2"} | ${rep.composition.total} cards | ${totalMana} mana (${rep.composition.lands}L+${rep.composition.mdfc_lands}MDFC) | Avg MV ${rep.composition.avg_mv_nonland.toFixed(2)} | GC ${rep.composition.game_changers_count}`
      );
      lines.push(`Roles: ${roleBits.join(", ")}`);
      if (rep.gaps.length > 0) {
        lines.push(`Gaps: ${rep.gaps.map((g) => GAP_TITLES[g.id] || g.id).join(", ")}`);
      }
      if (deckCombos && deckCombos.present.length > 0) {
        const inDeck = deckCombos.present
          .slice(0, 4)
          .map((c) => `${c.cards.join(" + ")} = ${c.result}`)
          .join("; ");
        lines.push(`In-Deck Combos (${deckCombos.present_count}): ${inDeck}`);
      }
    }

    if (includeSaved && activeSaved.length > 0) {
      lines.push(
        `Shortlist: ${activeSaved
          .slice(0, 15)
          .map((i) => (i.reason ? `${i.name} (${i.reason})` : i.name))
          .join(", ")}`
      );
    }

    lines.push("");
    lines.push("Decklist:");
    lines.push(committedDeck.text.trim());
    return lines.join("\n");
  }, [
    activeSaved,
    cardCountLabel,
    cleanBase,
    committedDeck,
    customGoal,
    deckApiUrl,
    deckCombos,
    effectiveBracket,
    includeAnalysis,
    includeSaved,
    llmsUrl,
    mcpUrl,
    modelLabel,
    preset,
    workerHealth,
  ]);

  const finalPrompt = editedPrompt ?? generatedPrompt;
  const encodedLen = encodeURIComponent(finalPrompt).length;
  const fitsPrefill = encodedLen + 30 <= MAX_PREFILL_URL_CHARS;

  const markCopied = (id: string) => {
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
  };

  // Synchronous window.open BEFORE awaiting clipboard so popups are never blocked (U1 / Opus 2)
  const openWebAi = (provider: "claude" | "chatgpt" | "gemini") => {
    if (provider === "gemini") {
      window.open("https://gemini.google.com/app", "_blank", "noopener,noreferrer");
      copyToClipboard(finalPrompt).then((ok) => {
        if (ok) {
          markCopied("gemini");
          toast.success("Copied deck prompt — press Ctrl+V / Cmd+V in Gemini!");
        } else {
          toast.error("Opened Gemini, but clipboard copy failed — copy from the preview box.");
        }
      });
      return;
    }

    const baseUrl = provider === "claude" ? "https://claude.ai/new" : "https://chatgpt.com/";
    const label = provider === "claude" ? "Claude" : "ChatGPT";
    const fullUrl = `${baseUrl}?q=${encodeURIComponent(finalPrompt)}`;

    if (fullUrl.length <= MAX_PREFILL_URL_CHARS) {
      window.open(fullUrl, "_blank", "noopener,noreferrer");
      toast.success(`Opened pre-filled deck prompt in ${label}.`);
    } else {
      window.open(baseUrl, "_blank", "noopener,noreferrer");
      copyToClipboard(finalPrompt).then((ok) => {
        if (ok) {
          toast.info(`Prompt copied (${finalPrompt.length.toLocaleString()} chars) — press Ctrl+V / Cmd+V in ${label}.`);
        } else {
          toast.error(`Opened ${label}, but clipboard copy failed — copy from Customize -> Prompt preview.`);
        }
      });
    }
  };

  const mcpEndpointDisplay = mcpUrl || "https://scrylens.agras.si/mcp";
  const mcpConfigJson = JSON.stringify(
    {
      mcpServers: {
        scrylens: { url: mcpEndpointDisplay },
      },
    },
    null,
    2
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92dvh] w-[calc(100vw-2rem)] flex-col overflow-x-hidden overflow-y-auto p-5 sm:max-w-xl">
        <DialogHeader className="min-w-0 space-y-1 pr-6 text-left">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <Bot className="size-5 shrink-0 text-primary" />
            {committedDeck ? "Ask AI About Your Deck" : "Connect AI & MCP to ScryLens"}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {committedDeck
              ? "Pick a goal and open your deck directly in Claude, ChatGPT, Gemini, or copy for Antigravity (AGY)."
              : "Connect Antigravity (AGY), Claude, ChatGPT, Cursor, or any AI agent directly to ScryLens — zero install required."}
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-3.5">
          {/* 1. Preset selector (deck mode) OR direct 1-click MCP URL bar (global mode) */}
          {committedDeck ? (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-muted-foreground">What do you want help with?</span>
              <div className="flex flex-wrap gap-1.5">
                {PROMPT_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    aria-pressed={preset === p.id}
                    onClick={() => setPreset(p.id)}
                    className={cn(
                      "rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                      preset === p.id
                        ? "border-primary/60 bg-primary/15 text-foreground"
                        : "border-border bg-secondary/40 text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-2 rounded-lg border bg-secondary/30 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">Remote MCP Endpoint (Streamable HTTP)</span>
                <a
                  href={`${cleanBase || "https://scrylens.agras.si"}/llms.txt`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                >
                  /llms.txt
                  <ExternalLink className="size-3" />
                </a>
              </div>
              <div className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded border bg-background px-2.5 py-1.5 font-mono text-xs text-foreground">
                  {mcpEndpointDisplay}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={async () => {
                    if (await copyToClipboard(mcpEndpointDisplay)) {
                      markCopied("mcp-top");
                      toast.success("Copied ScryLens MCP URL!");
                    }
                  }}
                  className="h-8 shrink-0 gap-1.5 text-xs"
                >
                  {copiedId === "mcp-top" ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                  Copy URL
                </Button>
              </div>
              {onGoToDeck && (
                <p className="text-[11px] text-muted-foreground">
                  Want deck-specific upgrade prompts?{" "}
                  <button
                    type="button"
                    onClick={() => {
                      onOpenChange(false);
                      onGoToDeck();
                    }}
                    className="font-medium text-foreground underline underline-offset-2 hover:text-primary"
                  >
                    Load your Commander deck
                  </button>{" "}
                  first.
                </p>
              )}
            </div>
          )}

          {/* 2. Primary 1-click launch buttons */}
          <div className="space-y-2 rounded-lg border bg-muted/25 p-3">
            <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-muted-foreground">
              <span className="font-medium">
                {fitsPrefill ? "1-click pre-filled launch" : "Launch AI chat (prompt copies automatically)"}
              </span>
              {cleanBase && (
                <Badge
                  variant={workerHealth === "verified" ? "default" : "secondary"}
                  className="h-4 px-1.5 text-[10px]"
                >
                  {workerHealth === "verified"
                    ? "Live Gateway Verified"
                    : workerHealth === "warming"
                      ? "Warming Gateway…"
                      : workerHealth === "unreachable"
                        ? "Gateway Unreachable"
                        : "Checking Gateway…"}
                </Badge>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={() => openWebAi("claude")} className="gap-1.5">
                <Sparkles className="size-3.5" />
                Open in Claude
                <ExternalLink className="size-3 opacity-75" />
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => openWebAi("chatgpt")} className="gap-1.5">
                Open in ChatGPT
                <ExternalLink className="size-3 opacity-75" />
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => openWebAi("gemini")} className="gap-1.5">
                Copy &amp; Open Gemini
                <ExternalLink className="size-3 opacity-75" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={async () => {
                  const ok = await copyToClipboard(finalPrompt);
                  if (ok) {
                    markCopied("copy");
                    toast.success("Copied deck prompt for AGY / Claude / ChatGPT / Gemini!");
                  } else {
                    toast.error("Clipboard copy failed — copy directly from Customize -> Prompt preview.");
                  }
                }}
                className="gap-1.5"
              >
                {copiedId === "copy" ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                Copy for AGY / Any AI
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {committedDeck
                ? "Opening a provider sends your decklist and selected summary to that AI service."
                : "Launches a pre-filled prompt linking the AI to ScryLens's live MCP & HTTP tools."}
            </p>
          </div>

          {/* 3. Collapsible Customize & Live MCP Setup (keeps default view dead simple! Opus 3.1 / U7) */}
          <div className="min-w-0 rounded-lg border bg-muted/20 px-3 py-2.5">
            <button
              type="button"
              aria-expanded={customizeOpen}
              onClick={() => setCustomizeOpen((o) => !o)}
              className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span className="flex items-center gap-1.5">
                <SlidersHorizontal className="size-3.5" />
                Customize prompt, notes &amp; Live MCP link
                {editedPrompt !== null && (
                  <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                    Edited
                  </Badge>
                )}
              </span>
              {customizeOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </button>

            {customizeOpen && (
              <div className="mt-3 min-w-0 space-y-3 border-t pt-3">
                {/* Optional notes */}
                <div className="space-y-1">
                  <label htmlFor="ask-ai-custom-goal" className="text-xs font-medium text-muted-foreground">
                    Optional notes (budget, target bracket, theme)
                  </label>
                  <Input
                    id="ask-ai-custom-goal"
                    value={customGoal}
                    onChange={(e) => setCustomGoal(e.target.value)}
                    placeholder="e.g. Budget under €15/card, keep it Bracket 3 (Clash), faster early draw…"
                    className="h-8 text-xs"
                  />
                </div>

                {/* Context toggles */}
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      checked={includeAnalysis}
                      onCheckedChange={(v) => setIncludeAnalysis(v === true)}
                    />
                    Include bracket, stats &amp; combos
                  </label>
                  {activeSaved.length > 0 && (
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Checkbox
                        checked={includeSaved}
                        onCheckedChange={(v) => setIncludeSaved(v === true)}
                      />
                      Include Saved shortlist ({activeSaved.length})
                    </label>
                  )}
                </div>

                {/* Editable prompt preview */}
                <div className="min-w-0 space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-muted-foreground">Prompt preview</span>
                    <div className="flex items-center gap-2">
                      {editedPrompt !== null && (
                        <button
                          type="button"
                          onClick={() => setEditedPrompt(null)}
                          className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                        >
                          <RotateCcw className="size-3" />
                          Reset to generated
                        </button>
                      )}
                      <span className="text-[11px] text-muted-foreground tabular-nums">
                        {finalPrompt.length.toLocaleString()} chars
                      </span>
                    </div>
                  </div>
                  <Textarea
                    value={finalPrompt}
                    onChange={(e) => setEditedPrompt(e.target.value)}
                    rows={7}
                    aria-label="Generated AI prompt"
                    style={{ fieldSizing: "fixed" } as React.CSSProperties}
                    className="h-40 max-h-60 w-full min-w-0 resize-y overflow-y-auto font-mono text-[11px] leading-relaxed md:text-[11px]"
                  />
                </div>

                {/* Live ScryLens Cloudflare Worker MCP + HTTP gateway URL */}
                <div className="space-y-2 border-t pt-2.5 text-xs text-muted-foreground">
                  <div className="space-y-1">
                    <label htmlFor="scrylens-worker-url" className="text-[11px] font-medium text-foreground">
                      Live ScryLens Cloudflare Worker URL (optional — enables MCP &amp; live deck links)
                    </label>
                    <div className="flex gap-1.5">
                      <Input
                        id="scrylens-worker-url"
                        value={workerInput}
                        onChange={(e) => handleWorkerInputChange(e.target.value)}
                        onBlur={(e) => persistWorkerInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") persistWorkerInput(workerInput);
                        }}
                        placeholder="https://scrylens.agras.si"
                        className="h-8 min-w-0 font-mono text-xs"
                      />
                      {cleanBase && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={async () => {
                            if (await copyToClipboard(oneLineConnectPrompt)) {
                              markCopied("oneline");
                              toast.success("Copied 1-line connect prompt!");
                            } else {
                              toast.error("Clipboard copy failed.");
                            }
                          }}
                          className="h-8 shrink-0 gap-1 text-xs"
                        >
                          {copiedId === "oneline" ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                          1-Line Prompt
                        </Button>
                      )}
                    </div>
                  </div>

                  {cleanBase ? (
                    <div className="flex flex-wrap gap-1.5">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (await copyToClipboard(mcpUrl)) {
                            markCopied("mcpurl");
                            toast.success("Copied MCP endpoint URL!");
                          }
                        }}
                        className="h-7 gap-1 text-[11px]"
                      >
                        {copiedId === "mcpurl" ? <Check className="size-3 text-emerald-500" /> : <Terminal className="size-3" />}
                        Copy MCP URL
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (await copyToClipboard(llmsUrl)) {
                            markCopied("llmsurl");
                            toast.success("Copied /llms.txt HTTP guide URL!");
                          }
                        }}
                        className="h-7 gap-1 text-[11px]"
                      >
                        {copiedId === "llmsurl" ? <Check className="size-3 text-emerald-500" /> : <Link2 className="size-3" />}
                        Copy /llms.txt
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={async () => {
                          if (await copyToClipboard(mcpConfigJson)) {
                            markCopied("mcpjson");
                            toast.success("Copied AGY / Cursor mcp_config.json snippet!");
                          }
                        }}
                        className="h-7 gap-1 text-[11px]"
                      >
                        {copiedId === "mcpjson" ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
                        Copy AGY mcp_config.json
                      </Button>
                    </div>
                  ) : (
                    <p className="text-[11px]">
                      Deploy the included <code>worker/</code> folder once (<code>cd worker &amp;&amp; npm run deploy</code>) and paste your URL above (or set repo variable <code>SCRYLENS_MCP_URL</code>) so every AI chat &amp; agent can interrogate ScryLens live.
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
