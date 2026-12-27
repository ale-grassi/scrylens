import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Compass,
  Copy,
  ExternalLink,
  FileUp,
  Layers,
  Loader2,
  Share2,
  Sparkles,
  Trash2,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import { ManaSymbols } from "@/components/ManaText";
import {
  copyToClipboard,
  encodeDeckFragment,
  ROLE_LABELS,
  ROLE_TARGETS,
} from "@/lib/deckCodec";
import type { ComboHit, CommittedDeck, DeckCombosReport, GapQuerySpec } from "@/lib/types";
import { cn } from "@/lib/utils";

interface DeckGapsViewProps {
  deckText: string;
  onDeckTextChange: (next: string) => void;
  committedDeck: CommittedDeck | null;
  deckCombos: DeckCombosReport | null;
  combosLoading: boolean;
  combosError: string;
  hasCombosManifest: boolean;
  onRetryCombos: () => void;
  onAnalyze: () => Promise<string | null>;
  onLoadFile: (text: string) => Promise<string | null>;
  onLoadSample: () => Promise<void>;
  onClearDeck: () => void;
  onApplyGapQuery: (q: GapQuerySpec) => void;
  onDeckDiscoveryShortcut: (sortMode: string, newOnly: boolean) => void;
  onDeckEdhrecShortcut: () => void;
  onInspectRoleCards: (cards: string[], clickedIndex: number, trigger: HTMLElement | null) => void;
}

const COLOR_BAR_CLS: Record<string, string> = {
  W: "bg-[#f2e8b8]",
  U: "bg-[#5da9ff]",
  B: "bg-[#a97ee6]",
  R: "bg-[#e8634d]",
  G: "bg-[#48b863]",
};

const SPELLBOOK_TAG_LABELS: Record<string, string> = {
  R: "Ruthless (cEDH / Bracket 5)",
  S: "Spicy (Optimized / Bracket 4)",
  E: "Exhibition (Upgraded / Bracket 3)",
  C: "Core (Bracket 2)",
  P: "Precon-level",
  O: "Oddball / Casual",
  B: "Bans / Special",
};

export function DeckGapsView({
  deckText,
  onDeckTextChange,
  committedDeck,
  deckCombos,
  combosLoading,
  combosError,
  hasCombosManifest,
  onRetryCombos,
  onAnalyze,
  onLoadFile,
  onLoadSample,
  onClearDeck,
  onApplyGapQuery,
  onDeckDiscoveryShortcut,
  onDeckEdhrecShortcut,
  onInspectRoleCards,
}: DeckGapsViewProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [expandedRole, setExpandedRole] = useState<string | null>(null);
  const [shareFallbackUrl, setShareFallbackUrl] = useState<string>("");
  const [comboTab, setComboTab] = useState<"present" | "conditional" | "one_card_away">("present");

  useEffect(() => {
    if (!deckCombos) return;
    if (deckCombos.present_count > 0) setComboTab("present");
    else if (deckCombos.one_card_away_count > 0) setComboTab("one_card_away");
    else if (deckCombos.conditional_count > 0) setComboTab("conditional");
    else setComboTab("present");
  }, [deckCombos]);

  const isDirty = Boolean(committedDeck && deckText.trim() !== committedDeck.text);

  const handleAnalyze = async () => {
    setExpandedRole(null);
    const errMsg = await onAnalyze();
    if (errMsg && textareaRef.current) {
      const m = /Unparseable decklist line:\s*'(.+)'/.exec(errMsg);
      if (m) {
        const idx = deckText.indexOf(m[1]);
        if (idx >= 0) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(idx, idx + m[1].length);
        }
      }
    }
  };

  const handleShare = async () => {
    const txt = deckText.trim() || committedDeck?.text || "";
    if (!txt) {
      toast.error("Paste or load a decklist first to share.");
      return;
    }
    try {
      const frag = await encodeDeckFragment(txt);
      const url = `${window.location.origin}${window.location.pathname}#deck=${frag}`;
      const ok = await copyToClipboard(url);
      if (ok) {
        setShareFallbackUrl("");
        toast.success("Copied shareable #deck= link!");
      } else {
        setShareFallbackUrl(url);
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not encode deck link.");
    }
  };

  const rep = committedDeck?.report ?? null;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex flex-col gap-3 space-y-0 pb-3 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <CardTitle className="text-lg">Commander Deck Analyzer</CardTitle>
            <CardDescription className="mt-1 text-xs">
              Paste Archidekt, Moxfield, MTGO, MTGA, or Forge format — or open from CLI with{" "}
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">
                scrylens open &lt;url-or-file&gt;
              </code>
              .
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={onLoadSample} className="gap-1.5">
              <Layers className="size-3.5" />
              Try Sample Deck
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.dck,.dec"
              className="hidden"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (!f) return;
                const txt = await f.text();
                e.target.value = "";
                setExpandedRole(null);
                const errMsg = await onLoadFile(txt);
                if (errMsg && textareaRef.current) {
                  const m = /Unparseable decklist line:\s*'(.+)'/.exec(errMsg);
                  if (m) {
                    const idx = txt.indexOf(m[1]);
                    if (idx >= 0) {
                      textareaRef.current.focus();
                      textareaRef.current.setSelectionRange(idx, idx + m[1].length);
                    }
                  }
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => fileRef.current?.click()}
              className="gap-1.5"
            >
              <FileUp className="size-3.5" />
              Load File
            </Button>
          </div>
        </CardHeader>

        <CardContent className="space-y-3">
          {isDirty && (
            <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
              <AlertTriangle className="size-3.5 shrink-0" />
              Decklist edited — click Analyze Gaps &amp; Legality to refresh the report and active deck filter.
            </div>
          )}

          <Textarea
            ref={textareaRef}
            rows={8}
            value={deckText}
            onChange={(e) => onDeckTextChange(e.target.value)}
            placeholder={"Commander\n1 Tymna the Weaver\n1 Sakashima of a Thousand Faces\n\nDeck\n1 Sol Ring\n..."}
            aria-label="Commander decklist text"
            className="h-48 max-h-72 resize-y overflow-y-auto font-mono text-xs leading-relaxed [field-sizing:fixed]"
          />

          <div className="flex flex-wrap gap-2">
            <Button type="button" onClick={handleAnalyze} size="sm">
              Analyze Gaps &amp; Legality
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onDeckDiscoveryShortcut("rrf", false)}
              className="gap-1.5"
            >
              <Sparkles className="size-3.5" />
              Find Synergy
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onDeckDiscoveryShortcut("sleeper", false)}
            >
              Find Sleepers
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onDeckDiscoveryShortcut("newest", true)}
            >
              Scan New Releases
            </Button>
            {rep && rep.commanders.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onDeckEdhrecShortcut}
                className="gap-1.5"
              >
                <Compass className="size-3.5" />
                + EDHREC: {rep.commanders.map((c) => c.split(",")[0].split(" // ")[0]).join(" / ")}
              </Button>
            )}
            <Button type="button" variant="outline" size="sm" onClick={handleShare} className="gap-1.5">
              <Share2 className="size-3.5" />
              Share Link
            </Button>
            {(deckText || committedDeck) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setExpandedRole(null);
                  setShareFallbackUrl("");
                  onClearDeck();
                }}
                className="ml-auto gap-1 text-muted-foreground"
              >
                <Trash2 className="size-3.5" />
                Clear
              </Button>
            )}
          </div>

          {shareFallbackUrl && (
            <div className="flex items-center gap-2">
              <Input value={shareFallbackUrl} readOnly className="h-8 font-mono text-xs" />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={async () => {
                  if (await copyToClipboard(shareFallbackUrl)) toast.success("Copied deck URL");
                }}
                className="h-8 gap-1"
              >
                <Copy className="size-3.5" />
                Copy
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {!rep ? (
        <Card className="border-dashed p-8 text-center">
          <p className="text-sm font-medium">Analyze legality, mana curve, role targets, and upgrade gaps in ~10ms</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Click <strong>Try Sample Deck</strong> to explore a 100-card Esper deck with real gaps and MDFC lands, or paste your own decklist.
          </p>
        </Card>
      ) : (
        <div className="space-y-4">
          {/* Summary + Charts */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                <span>{rep.commanders.join(" // ") || "No commander detected"}</span>
                <ManaSymbols
                  text={rep.color_identity.split("").map((c) => `{${c}}`).join("")}
                  className="text-sm"
                />
              </CardTitle>
              <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1 text-xs text-muted-foreground">
                <span>Total: <strong className="text-foreground">{rep.composition.total}</strong></span>
                <span>
                  Lands: <strong className="text-foreground">{rep.composition.lands}</strong>
                  {rep.composition.mdfc_lands > 0 && ` (+${rep.composition.mdfc_lands} MDFC)`}
                </span>
                <span>Creatures: <strong className="text-foreground">{rep.composition.creatures}</strong></span>
                <span>Noncreatures: <strong className="text-foreground">{rep.composition.noncreatures}</strong></span>
                <span>Avg MV: <strong className="text-foreground">{rep.composition.avg_mv_nonland}</strong></span>
                <span>Eff. 4-drops: <strong className="text-foreground">{rep.composition.effective_four_drops}</strong></span>
                <span>
                  Game Changers: <strong className="text-foreground">{rep.composition.game_changers_count}</strong>
                  {rep.composition.game_changers.length > 0 && ` (${rep.composition.game_changers.join(", ")})`}
                </span>
              </div>
            </CardHeader>

            <CardContent className="space-y-4">
              <Separator />
              <div className="grid grid-cols-1 gap-6 md:grid-cols-[1.4fr_1fr]">
                {/* Mana curve */}
                <div>
                  <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Mana Curve (Nonlands)
                  </p>
                  <div className="flex h-24 items-end gap-2.5">
                    {(["0-1", "2", "3", "4", "5", "6+"] as const).map((bucket) => {
                      const cnt = rep.composition.curve[bucket] || 0;
                      const maxC = Math.max(1, ...["0-1", "2", "3", "4", "5", "6+"].map((b) => rep.composition.curve[b] || 0));
                      const px = Math.max(4, Math.round((cnt / maxC) * 64));
                      return (
                        <div key={bucket} className="flex flex-1 flex-col items-center gap-1 text-xs text-muted-foreground">
                          <span className="text-[11px] font-medium text-foreground">{cnt}</span>
                          <div className="w-full max-w-10 rounded-t bg-primary/85" style={{ height: `${px}px` }} />
                          <span className="text-[11px]">{bucket}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* Nonland cards by color */}
                <div>
                  <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Nonland cards by color
                  </p>
                  <div className="space-y-2">
                    {(["W", "U", "B", "R", "G"] as const)
                      .filter((c) => (rep.composition.color_counts[c] || 0) > 0 || rep.color_identity.includes(c))
                      .map((c) => {
                        const cnt = rep.composition.color_counts[c] || 0;
                        const maxCol = Math.max(1, ...["W", "U", "B", "R", "G"].map((k) => rep.composition.color_counts[k] || 0));
                        const pct = Math.round((cnt / maxCol) * 100);
                        return (
                          <div key={c} className="grid grid-cols-[22px_1fr_28px] items-center gap-2 text-xs">
                            <ManaSymbols text={`{${c}}`} />
                            <div className="h-2.5 overflow-hidden rounded-full bg-muted">
                              <div className={cn("h-full rounded-full", COLOR_BAR_CLS[c])} style={{ width: `${pct}%` }} />
                            </div>
                            <span className="text-right font-mono text-muted-foreground">{cnt}</span>
                          </div>
                        );
                      })}
                  </div>
                </div>
              </div>

              {rep.legality_issues.length > 0 || rep.missing_from_oracle.length > 0 ? (
                <div className="space-y-1 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive dark:text-rose-300">
                  {rep.legality_issues.map((iss, i) => (
                    <p key={i} className="m-0">• {iss}</p>
                  ))}
                  {rep.missing_from_oracle.length > 0 && (
                    <p className="m-0">• Unrecognized cards: {rep.missing_from_oracle.join(", ")}</p>
                  )}
                </div>
              ) : (
                <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="size-4 shrink-0" />
                  Legality checks passed (100 cards, valid commander pairing, singleton, color identity).
                </div>
              )}
            </CardContent>
          </Card>

          {/* Detected Gaps */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Detected Gaps ({rep.gaps.length})</CardTitle>
            </CardHeader>
            <CardContent className="divide-y divide-border">
              {rep.gaps.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">No major baseline gaps detected.</p>
              ) : (
                rep.gaps.map((g) => {
                  const sev = g.severity.toLowerCase();
                  const badgeCls =
                    sev === "high"
                      ? "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-400"
                      : sev === "medium"
                      ? "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-400"
                      : "border-sky-500/40 bg-sky-500/15 text-sky-700 dark:text-sky-400";
                  return (
                    <div key={g.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-1 last:pb-1">
                      <div className="min-w-0 flex-1 text-sm">
                        <Badge variant="outline" className={cn("mr-2 px-1.5 py-0 text-[10px] uppercase", badgeCls)}>
                          {g.severity}
                        </Badge>
                        <strong className="font-mono text-xs">{g.id}:</strong>{" "}
                        <span className="text-muted-foreground">{g.summary}</span>
                      </div>
                      {g.query && (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          onClick={() => onApplyGapQuery(g.query!)}
                          className="h-7 shrink-0 text-xs"
                        >
                          Search Upgrades
                        </Button>
                      )}
                    </div>
                  );
                })
              )}
            </CardContent>
          </Card>

          {/* Local Commander Spellbook Combos */}
          {hasCombosManifest && (
            <Card id="deck-combos-card">
              <CardHeader className="flex flex-col gap-2 space-y-0 pb-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Zap className="size-4 text-amber-500" />
                    Commander Spellbook Combos (Local)
                  </CardTitle>
                  <CardDescription className="mt-0.5 text-xs">
                    {deckCombos
                      ? `Scanned ${deckCombos.n_variants_indexed.toLocaleString()} Commander-legal variants locally (snapshot ${deckCombos.snapshot_date || "cached"}).`
                      : "Scanning local Commander Spellbook index…"}
                  </CardDescription>
                </div>
                {deckCombos && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant={comboTab === "present" ? "secondary" : "outline"}
                      onClick={() => setComboTab("present")}
                      className="h-7 gap-1.5 text-xs"
                    >
                      Present
                      <Badge
                        variant={deckCombos.two_card_present_count > 0 ? "destructive" : "secondary"}
                        className="h-4 px-1.5 text-[10px]"
                      >
                        {deckCombos.present_count}
                      </Badge>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={comboTab === "conditional" ? "secondary" : "outline"}
                      onClick={() => setComboTab("conditional")}
                      className="h-7 gap-1.5 text-xs"
                    >
                      Conditional
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                        {deckCombos.conditional_count}
                      </Badge>
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={comboTab === "one_card_away" ? "secondary" : "outline"}
                      onClick={() => setComboTab("one_card_away")}
                      className="h-7 gap-1.5 text-xs"
                    >
                      1-Card Away
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                        {deckCombos.one_card_away_count}
                      </Badge>
                    </Button>
                  </div>
                )}
              </CardHeader>

              <CardContent className="space-y-3">
                {combosLoading ? (
                  <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin" />
                    Loading local Commander Spellbook combo pack…
                  </div>
                ) : combosError ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive dark:text-rose-300">
                    <span>{combosError}</span>
                    <Button type="button" variant="outline" size="sm" onClick={onRetryCombos} className="h-7 text-xs">
                      Retry
                    </Button>
                  </div>
                ) : deckCombos ? (
                  (() => {
                    const activeList: ComboHit[] =
                      comboTab === "present"
                        ? deckCombos.present
                        : comboTab === "conditional"
                        ? deckCombos.conditional
                        : deckCombos.one_card_away;
                    return (
                      <>
                        {deckCombos.two_card_present_count > 0 && (
                          <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-800 dark:text-amber-300">
                            <AlertTriangle className="size-3.5 shrink-0" />
                            <span>
                              Detected {deckCombos.two_card_present_count} 2-card Spellbook combo
                              {deckCombos.two_card_present_count === 1 ? "" : "s"} in this decklist (and{" "}
                              {deckCombos.two_card_completer_count} card
                              {deckCombos.two_card_completer_count === 1 ? "" : "s"} one card away — some require notable prerequisites; click Steps to verify).
                            </span>
                          </div>
                        )}
                        {activeList.length === 0 ? (
                          <p className="py-1 text-xs text-muted-foreground">
                            {comboTab === "present"
                              ? "No exact Commander Spellbook combos detected in this decklist."
                              : comboTab === "conditional"
                              ? "No template-conditional combos matched."
                              : "No in-color-identity 1-card-away combos matched."}
                          </p>
                        ) : (
                          <div className="divide-y divide-border">
                            {activeList.map((c) => (
                              <div
                                key={`${c.state}-${c.id}-${c.cards.join("|")}`}
                                className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0.5 last:pb-0.5"
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {c.cards.map((nm, ci) => {
                                      const isMissing = Boolean(c.missing_card && c.missing_card === nm);
                                      return (
                                        <Button
                                          key={`${nm}-${ci}`}
                                          type="button"
                                          variant={isMissing ? "secondary" : "outline"}
                                          size="sm"
                                          onClick={(e) => onInspectRoleCards(c.cards, ci, e.currentTarget)}
                                          className={cn(
                                            "h-6 px-2 text-xs font-medium",
                                            isMissing &&
                                              "border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300"
                                          )}
                                          title={isMissing ? "Missing piece (1 card away)" : "Click to inspect card"}
                                        >
                                          {isMissing ? `+ ${nm}` : nm}
                                        </Button>
                                      );
                                    })}
                                    {c.n_cards === 2 && !c.has_template && (
                                      <Badge
                                        variant="outline"
                                        className="border-amber-500/40 bg-amber-500/10 px-1.5 py-0 text-[10px] text-amber-800 dark:text-amber-300"
                                      >
                                        2-card
                                      </Badge>
                                    )}
                                    {c.bracket_tag && (
                                      <Badge
                                        variant="secondary"
                                        title={SPELLBOOK_TAG_LABELS[c.bracket_tag] || `Commander Spellbook tag ${c.bracket_tag}`}
                                        className="px-1.5 py-0 font-mono text-[10px]"
                                      >
                                        Tag {c.bracket_tag}
                                      </Badge>
                                    )}
                                    {c.has_notable_prereq && (
                                      <Badge variant="outline" className="px-1.5 py-0 text-[10px] text-muted-foreground">
                                        Prereq
                                      </Badge>
                                    )}
                                  </div>
                                  <p className="m-0 text-xs text-muted-foreground">{c.result}</p>
                                </div>
                                {c.url && (
                                  <Button type="button" variant="ghost" size="sm" asChild className="h-7 shrink-0 gap-1 px-2 text-xs">
                                    <a href={c.url} target="_blank" rel="noopener noreferrer">
                                      Steps
                                      <ExternalLink className="size-3" />
                                    </a>
                                  </Button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                        <p className="m-0 pt-1 text-[11px] text-muted-foreground">
                          Combo index powered by{" "}
                          <a
                            href="https://commanderspellbook.com/"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="underline hover:text-foreground"
                          >
                            Commander Spellbook
                          </a>
                          . Click <strong>Steps</strong> to verify exact prerequisites and lines on Commander Spellbook.
                        </p>
                      </>
                    );
                  })()
                ) : null}
              </CardContent>
            </Card>
          )}

          {/* Role Coverage */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">Role Coverage</CardTitle>
              <CardDescription className="text-xs">
                Click any role to inspect its cards in this deck.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
                {ROLE_TARGETS.filter((t) => !t.blueOnly || rep.color_identity.includes("U")).map((t) => {
                  const cnt = rep.role_counts[t.key] || 0;
                  const pct = Math.min(100, Math.round((cnt / t.target) * 100));
                  const active = expandedRole === t.key;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => setExpandedRole(active ? null : t.key)}
                      className={cn(
                        "role-target-card flex flex-col gap-2 rounded-lg border bg-secondary/40 p-2.5 text-left transition-colors hover:border-ring",
                        active && "border-ring ring-1 ring-ring"
                      )}
                    >
                      <div className="flex items-center justify-between text-xs font-medium">
                        <span>{t.label}</span>
                        <span className={cn("font-mono", cnt >= t.target ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400")}>
                          {cnt} / {t.target}
                        </span>
                      </div>
                      <Progress
                        value={pct}
                        className={cn("h-1.5", cnt >= t.target ? "[&>div]:bg-emerald-500" : "[&>div]:bg-amber-500")}
                      />
                    </button>
                  );
                })}
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
                {Object.entries(rep.role_counts)
                  .filter(([k]) => !ROLE_TARGETS.some((t) => t.key === k && (!t.blueOnly || rep.color_identity.includes("U"))))
                  .map(([k, cnt]) => {
                    const active = expandedRole === k;
                    return (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setExpandedRole(active ? null : k)}
                        className={cn(
                          "flex items-center justify-between rounded-md border bg-background px-2.5 py-1.5 text-left text-xs transition-colors hover:border-ring",
                          active && "border-ring ring-1 ring-ring"
                        )}
                      >
                        <span className="truncate text-muted-foreground">{ROLE_LABELS[k] || k}</span>
                        <strong className="ml-1.5 font-mono text-foreground">{cnt}</strong>
                      </button>
                    );
                  })}
              </div>

              {expandedRole && (
                <div className="rounded-lg border bg-muted/30 p-3">
                  <div className="mb-2 flex items-center justify-between text-xs">
                    <strong>
                      {ROLE_LABELS[expandedRole] || expandedRole} ({(rep.roles[expandedRole] || []).length})
                    </strong>
                    <span className="text-muted-foreground">Click any card to inspect</span>
                  </div>
                  {(rep.roles[expandedRole] || []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">No cards in this deck match this role.</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {(rep.roles[expandedRole] || []).map((nm, i) => (
                        <Button
                          key={`${nm}-${i}`}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={(e) => onInspectRoleCards(rep.roles[expandedRole] || [], i, e.currentTarget)}
                          className="h-7 px-2.5 text-xs"
                        >
                          {nm}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}
    </div>
  );
}
