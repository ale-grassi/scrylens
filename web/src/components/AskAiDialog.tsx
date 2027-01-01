import { useMemo, useState } from "react";
import {
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  ExternalLink,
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
import { copyToClipboard, GAP_TITLES, ROLE_TARGETS } from "@/lib/deckCodec";
import type { CommittedDeck, DeckCombosReport, SiteManifest, TriageRecord } from "@/lib/types";

type PromptPresetId = "upgrade" | "cuts" | "bracket" | "gameplan";

const PROMPT_PRESETS: Array<{
  id: PromptPresetId;
  label: string;
  instruction: string;
}> = [
  {
    id: "upgrade",
    label: "Upgrade Deck",
    instruction:
      "Recommend 6-10 high-impact swaps (exact Cut -> Add pairs) respecting color identity and curve. Explain why each cut underperforms and how each add improves synergy or reliability.",
  },
  {
    id: "cuts",
    label: "Find Cuts",
    instruction:
      "Identify the 8-10 least typical or potentially cuttable flex slots in this 99. Explicitly distinguish justified spice/meta tech (burst fixing, asymmetric wipes, modal answers) from genuine weak links, and note which roles need reinforcement.",
  },
  {
    id: "bracket",
    label: "Bracket Audit",
    instruction:
      "Audit this deck's Commander Bracket (Dec 2026 rules), Game Changers, Permanent Fast Mana, mana base, curve, and combo lines. Highlight any bracket mismatches.",
  },
  {
    id: "gameplan",
    label: "Gameplan",
    instruction:
      "Break down ideal opening hands, mulligan heuristics, early/mid/late-game plan, primary win lines, and commander-removal resilience.",
  },
];

const MAX_PREFILL_URL_CHARS = 5800;
const SCRYLENS_PUBLIC_BASE = "https://scrylens.agras.si";

function resolveGatewayBase(): string {
  const envUrl = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SCRYLENS_MCP_URL || ""
  )
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/mcp$/i, "");
  if (envUrl) return envUrl;
  if (typeof window !== "undefined" && window.location.hostname === "scrylens.agras.si") {
    return window.location.origin;
  }
  return SCRYLENS_PUBLIC_BASE;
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
  const [editedPrompt, setEditedPrompt] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const gatewayBase = useMemo(resolveGatewayBase, []);
  const mcpUrl = `${gatewayBase}/mcp`;
  const llmsUrl = `${gatewayBase}/llms.txt`;

  const activeSaved = useMemo(
    () => savedCards.filter((c) => c.decision !== "reject"),
    [savedCards]
  );

  const cardCountLabel = manifest?.n_cards ? manifest.n_cards.toLocaleString() : "32,650+";

  const generatedPrompt = useMemo(() => {
    if (!committedDeck) {
      const lines = [
        `Connect to ScryLens (MCP ${mcpUrl} | Batch card lookup: ${gatewayBase}/api/cards?names=Card+A;Card+B | Guide: ${llmsUrl}) to search all ${cardCountLabel} Commander cards, score deck upgrades, estimate Commander Brackets, and verify 130,000+ Commander Spellbook combos.`,
      ];
      if (customGoal.trim()) lines.push("", `Goal: ${customGoal.trim()}`);
      if (includeSaved && activeSaved.length > 0) {
        lines.push("", `Saved shortlist: ${activeSaved.slice(0, 15).map((s) => s.name).join(", ")}`);
      }
      return lines.join("\n");
    }

    const rep = committedDeck.report;
    const presetObj = PROMPT_PRESETS.find((p) => p.id === preset) ?? PROMPT_PRESETS[0];
    const lines: string[] = [
      `Commander Deck: ${rep.commanders.join(" + ") || "Commander Deck"} (${rep.color_identity || "C"})`,
      `Goal: ${presetObj.instruction}`,
    ];
    if (customGoal.trim()) {
      lines.push(`Notes: ${customGoal.trim()}`);
    }

    lines.push(
      "",
      `ScryLens Tools: MCP ${mcpUrl} | Batch card lookup (up to 40 cards in 1 call): ${gatewayBase}/api/cards?names=Card+A;Card+B | Search: ${gatewayBase}/api/search?q=...&ci=${rep.color_identity || "C"} | Guide: ${llmsUrl}`,
      `Tip: Use ONE batched /api/cards?names=... call instead of many single /api/card requests.`
    );

    if (includeAnalysis) {
      const totalMana = rep.composition.lands + rep.composition.mdfc_lands;
      const roleBits = ROLE_TARGETS.filter((r) => !r.blueOnly || rep.color_identity.includes("U")).map(
        (r) => `${r.label} ${rep.role_counts[r.key] ?? 0}/${r.target}`
      );
      lines.push(
        "",
        `Summary: ${effectiveBracket?.label || "Bracket 2"} | ${rep.composition.total} cards | ${totalMana} mana (${rep.composition.lands}L+${rep.composition.mdfc_lands}MDFC) | Avg MV ${rep.composition.avg_mv_nonland.toFixed(2)} | GC ${rep.composition.game_changers_count}`,
        `Roles: ${roleBits.join(", ")}`
      );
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

    lines.push("", "Decklist:", committedDeck.text.trim());
    return lines.join("\n");
  }, [
    activeSaved,
    cardCountLabel,
    committedDeck,
    customGoal,
    deckCombos,
    effectiveBracket,
    gatewayBase,
    includeAnalysis,
    includeSaved,
    llmsUrl,
    mcpUrl,
    preset,
  ]);

  const finalPrompt = editedPrompt ?? generatedPrompt;

  const markCopied = (id: string) => {
    setCopiedId(id);
    setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
  };

  // Synchronous window.open BEFORE awaiting clipboard so popups are never blocked
  const openWebAi = (provider: "claude" | "chatgpt" | "gemini") => {
    if (provider === "gemini") {
      window.open("https://gemini.google.com/app", "_blank", "noopener,noreferrer");
      copyToClipboard(finalPrompt).then((ok) => {
        if (ok) {
          markCopied("gemini");
          toast.success("Copied deck prompt — press Ctrl+V / Cmd+V in Gemini.");
        } else {
          toast.error("Opened Gemini, but clipboard copy failed — copy from Prompt preview below.");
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
          toast.info(`Prompt copied — press Ctrl+V / Cmd+V in ${label}.`);
        } else {
          toast.error(`Opened ${label}, but clipboard copy failed — copy from Prompt preview below.`);
        }
      });
    }
  };

  const mcpConfigJson = useMemo(
    () => JSON.stringify({ mcpServers: { scrylens: { url: mcpUrl } } }, null, 2),
    [mcpUrl]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92dvh] w-[calc(100vw-2rem)] flex-col gap-4 overflow-x-hidden overflow-y-auto p-5 sm:max-w-lg">
        <DialogHeader className="min-w-0 space-y-1 pr-6 text-left">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <Bot className="size-5 shrink-0 text-primary" />
            {committedDeck ? "Ask AI About Your Deck" : "Connect AI to ScryLens"}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {committedDeck
              ? "Pick a goal and send your decklist with live ScryLens card tools straight to your AI."
              : "Connect Claude, ChatGPT, Gemini, Antigravity, or Cursor to ScryLens — zero install needed."}
          </DialogDescription>
        </DialogHeader>

        {/* 1. Goal selector + inline optional note (deck mode) OR quick MCP endpoint (no-deck mode) */}
        {committedDeck ? (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {PROMPT_PRESETS.map((p) => {
                const active = preset === p.id;
                return (
                  <Button
                    key={p.id}
                    type="button"
                    size="sm"
                    variant={active ? "default" : "outline"}
                    aria-pressed={active}
                    onClick={() => {
                      setPreset(p.id);
                      setEditedPrompt(null);
                    }}
                    className="h-8 px-2.5 text-xs"
                  >
                    {p.label}
                  </Button>
                );
              })}
            </div>

            <Input
              id="ask-ai-custom-goal"
              value={customGoal}
              onChange={(e) => {
                setCustomGoal(e.target.value);
                setEditedPrompt(null);
              }}
              placeholder="Optional note — e.g. budget under €15/card, keep Bracket 3, more draw…"
              aria-label="Optional AI instructions"
              className="h-9 text-xs"
            />
          </div>
        ) : (
          <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-medium text-foreground">Remote MCP Endpoint</span>
              {onGoToDeck && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenChange(false);
                    onGoToDeck();
                  }}
                  className="text-[11px] font-medium text-primary hover:underline"
                >
                  Load a deck first →
                </button>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <code className="min-w-0 flex-1 truncate rounded border bg-background px-2.5 py-1.5 font-mono text-xs">
                {mcpUrl}
              </code>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={async () => {
                  if (await copyToClipboard(mcpUrl)) {
                    markCopied("mcp-top");
                    toast.success("Copied ScryLens MCP URL.");
                  }
                }}
                className="h-8 shrink-0 gap-1.5 text-xs"
              >
                {copiedId === "mcp-top" ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
                Copy
              </Button>
            </div>
          </div>
        )}

        {/* 2. Clean 2x2 AI launch grid */}
        <div className="grid grid-cols-2 gap-2">
          <Button type="button" size="sm" onClick={() => openWebAi("claude")} className="h-9 justify-center gap-1.5 text-xs">
            <Sparkles className="size-3.5" />
            <span>Open in Claude</span>
            <ExternalLink className="size-3 opacity-70" />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => openWebAi("chatgpt")}
            className="h-9 justify-center gap-1.5 text-xs"
          >
            <span>Open in ChatGPT</span>
            <ExternalLink className="size-3 opacity-70" />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => openWebAi("gemini")}
            className="h-9 justify-center gap-1.5 text-xs"
          >
            {copiedId === "gemini" ? <Check className="size-3.5 text-emerald-500" /> : null}
            <span>Open in Gemini</span>
            <ExternalLink className="size-3 opacity-70" />
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={async () => {
              if (await copyToClipboard(finalPrompt)) {
                markCopied("copy");
                toast.success("Copied deck prompt for AGY / Cursor / any AI.");
              } else {
                toast.error("Clipboard copy failed — copy from Prompt preview below.");
              }
            }}
            className="h-9 justify-center gap-1.5 text-xs"
          >
            {copiedId === "copy" ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
            <span>{copiedId === "copy" ? "Copied!" : "Copy Prompt"}</span>
          </Button>
        </div>

        {/* 3. Single compact collapsible drawer: Prompt preview & MCP agent setup */}
        <div className="min-w-0 rounded-lg border bg-muted/20 px-3 py-2">
          <button
            type="button"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((o) => !o)}
            className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            <span className="flex items-center gap-1.5">
              <SlidersHorizontal className="size-3.5" />
              Prompt preview &amp; MCP setup
              {editedPrompt !== null && (
                <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                  Edited
                </Badge>
              )}
            </span>
            {advancedOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </button>

          {advancedOpen && (
            <div className="mt-3 min-w-0 space-y-3 border-t pt-3">
              {committedDeck && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                  <label className="flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      checked={includeAnalysis}
                      onCheckedChange={(v) => {
                        setIncludeAnalysis(v === true);
                        setEditedPrompt(null);
                      }}
                    />
                    Include bracket, stats &amp; combos
                  </label>
                  {activeSaved.length > 0 && (
                    <label className="flex cursor-pointer items-center gap-1.5">
                      <Checkbox
                        checked={includeSaved}
                        onCheckedChange={(v) => {
                          setIncludeSaved(v === true);
                          setEditedPrompt(null);
                        }}
                      />
                      Include Saved ({activeSaved.length})
                    </label>
                  )}
                </div>
              )}

              <div className="min-w-0 space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-muted-foreground">Prompt</span>
                  <div className="flex items-center gap-2">
                    {editedPrompt !== null && (
                      <button
                        type="button"
                        onClick={() => setEditedPrompt(null)}
                        className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                      >
                        <RotateCcw className="size-3" />
                        Reset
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
                  rows={6}
                  aria-label="Generated AI prompt"
                  style={{ fieldSizing: "fixed" } as React.CSSProperties}
                  className="h-36 max-h-56 w-full min-w-0 resize-y overflow-y-auto font-mono text-[11px] leading-relaxed md:text-[11px]"
                />
              </div>

              <div className="space-y-1.5 border-t pt-2.5 text-xs">
                <div className="text-[11px] font-medium text-muted-foreground">
                  Connect AI agents directly (MCP)
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <code className="min-w-0 flex-1 truncate rounded border bg-background px-2 py-1 font-mono text-[11px] text-foreground">
                    {mcpUrl}
                  </code>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={async () => {
                      if (await copyToClipboard(mcpUrl)) {
                        markCopied("mcpurl");
                        toast.success("Copied MCP URL.");
                      }
                    }}
                    className="h-7 gap-1 px-2 text-[11px]"
                  >
                    {copiedId === "mcpurl" ? <Check className="size-3 text-emerald-500" /> : <Terminal className="size-3" />}
                    Copy URL
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={async () => {
                      if (await copyToClipboard(mcpConfigJson)) {
                        markCopied("mcpjson");
                        toast.success("Copied MCP JSON config.");
                      }
                    }}
                    className="h-7 gap-1 px-2 text-[11px]"
                  >
                    {copiedId === "mcpjson" ? <Check className="size-3 text-emerald-500" /> : <Copy className="size-3" />}
                    MCP JSON
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
