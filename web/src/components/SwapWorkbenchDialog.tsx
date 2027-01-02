import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeftRight, Check, Lock, Search, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  CardArtworkImg,
  MTG_CARD_RADIUS_CLS,
  ToneBadge,
  usePreferredPrints,
} from "@/components/CardVisuals";
import { ManaSymbols } from "@/components/ManaText";
import {
  cardKey,
  cardPriceValue,
  formatCardPrice,
  formatCurrencyAmount,
  smallImageUrl,
} from "@/lib/deckCodec";
import { resolveCardArt } from "@/lib/preferredPrints";
import type {
  CardHit,
  CommittedDeck,
  Currency,
  CutCandidate,
  DeckCutsReport,
} from "@/lib/types";
import { cn } from "@/lib/utils";

interface SwapWorkbenchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  incomingCard: CardHit | null;
  committedDeck: CommittedDeck | null;
  deckCuts: DeckCutsReport | null;
  currency: Currency;
  onApplySwap: (cutCardName: string, addCard: CardHit) => void;
  onAddWithoutCut?: (addCard: CardHit) => void;
}

const ROLE_LABELS: Record<string, string> = {
  ramp: "Ramp",
  draw: "Draw",
  removal: "Removal",
  wipe: "Board Wipe",
  counter: "Counterspell",
  gy_hate: "GY Hate",
};

function inferCardRolesFromTags(card: CardHit): Set<string> {
  const out = new Set<string>();
  const tags = new Set(card.functional_tags || []);
  if (tags.has("ramp")) out.add("ramp");
  if (tags.has("draw-engine") || tags.has("repeatable-draw")) out.add("draw");
  if (tags.has("spot-removal") || tags.has("removal-creature")) out.add("removal");
  if (tags.has("sweeper")) out.add("wipe");
  if (tags.has("counterspell")) out.add("counter");
  if (tags.has("hate-graveyard") || tags.has("sweeper-graveyard")) out.add("gy_hate");
  return out;
}

export function SwapWorkbenchDialog({
  open,
  onOpenChange,
  incomingCard,
  committedDeck,
  deckCuts,
  currency,
  onApplySwap,
  onAddWithoutCut,
}: SwapWorkbenchDialogProps) {
  const preferredPrints = usePreferredPrints();
  const [filterText, setFilterText] = useState("");
  const [selectedCutName, setSelectedCutName] = useState<string>("");

  const cutMap = useMemo(() => {
    const map = new Map<string, CutCandidate>();
    for (const s of deckCuts?.scores || []) {
      map.set(cardKey(s.name), s);
    }
    return map;
  }, [deckCuts]);

  const incomingRoles = useMemo(
    () => (incomingCard ? inferCardRolesFromTags(incomingCard) : new Set<string>()),
    [incomingCard]
  );

  // Rank all removable mainboard cards: same-role flex cuts + self-nonbos + lowest ScryLens v4 fit first
  const candidates = useMemo(() => {
    if (!committedDeck?.cards || !incomingCard) return [];
    const cmdKeys = new Set((committedDeck.report.commanders || []).map((c) => cardKey(c)));
    const incKey = cardKey(incomingCard.name);
    const incIsLand = (incomingCard.type_line || "").split(" // ")[0].includes("Land");

    const list = committedDeck.cards.mainboard
      .filter((e) => !cmdKeys.has(cardKey(e.card.name)) && cardKey(e.card.name) !== incKey)
      .map((entry) => {
        const k = cardKey(entry.card.name);
        const cut = cutMap.get(k) || null;
        const isLand = (entry.card.type_line || "").split(" // ")[0].includes("Land");
        const sharedRole = cut
          ? cut.roles.find((r) => incomingRoles.has(r)) || null
          : null;
        let rankScore = cut ? cut.cut_priority : isLand ? 12 : 30;
        if (sharedRole) rankScore += 18;
        if (incIsLand === isLand) rankScore += 14;
        else if (isLand && !incIsLand) rankScore -= 28;
        if (Math.abs((entry.card.cmc || 0) - (incomingCard.cmc || 0)) <= 1) {
          rankScore += 5;
        }
        return { entry, cut, sharedRole, isLand, rankScore };
      });

    list.sort((a, b) => b.rankScore - a.rankScore || a.entry.card.name.localeCompare(b.entry.card.name));
    return list;
  }, [committedDeck, incomingCard, cutMap, incomingRoles]);

  const filteredCandidates = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (c) =>
        c.entry.card.name.toLowerCase().includes(q) ||
        c.entry.card.type_line.toLowerCase().includes(q) ||
        (c.cut?.roles || []).some((r) => (ROLE_LABELS[r] || r).toLowerCase().includes(q))
    );
  }, [candidates, filterText]);

  useEffect(() => {
    if (open && candidates.length > 0) {
      setFilterText("");
      setSelectedCutName(candidates[0].entry.card.name);
    }
  }, [open, incomingCard?.name, candidates.length]);

  if (!incomingCard || !committedDeck) return null;

  const selectedObj =
    candidates.find((c) => c.entry.card.name === selectedCutName) || candidates[0] || null;
  const cutCard = selectedObj?.entry.card || null;
  const cutMeta = selectedObj?.cut || null;

  const addArt = resolveCardArt(incomingCard, preferredPrints).front;
  const cutArt = cutCard ? resolveCardArt(cutCard, preferredPrints).front : null;

  const mvDelta = cutCard ? incomingCard.cmc - cutCard.cmc : null;
  const addPrice = cardPriceValue(incomingCard, currency);
  const cutPrice = cutCard ? cardPriceValue(cutCard, currency) : null;
  const priceDelta = addPrice != null && cutPrice != null ? addPrice - cutPrice : null;

  const curTotal = committedDeck.report.composition.total;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[92dvh] w-[96vw] max-w-4xl flex-col gap-4 overflow-hidden p-5 sm:max-w-4xl">
        <DialogHeader className="space-y-1 text-left">
          <DialogTitle className="flex items-center gap-2 text-lg">
            <ArrowLeftRight className="size-4 text-primary" />
            Swap Workbench — Cut → Add
          </DialogTitle>
          <DialogDescription className="text-xs">
            Compare <strong className="text-foreground">{incomingCard.name}</strong> side-by-side against your weakest fits or same-role flex slots to keep your deck tight at {curTotal} cards.
          </DialogDescription>
        </DialogHeader>

        {/* Side-by-side Cut -> Add Comparison Stage */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:items-stretch">
          {/* CUT CARD */}
          <div className="flex gap-3 rounded-xl border border-rose-500/35 bg-rose-500/[0.04] p-3">
            <div className={cn("aspect-[488/680] w-24 shrink-0 overflow-hidden bg-[#14110f] ring-1 ring-border/75", MTG_CARD_RADIUS_CLS)}>
              <CardArtworkImg
                src={cutArt ? smallImageUrl(cutArt) || cutArt : null}
                alt={cutCard?.name || "Select a cut"}
                loading="eager"
                imgClassName="h-full w-full scale-[1.012] object-cover"
              />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-1.5">
                <ToneBadge tone="rose" className="px-1.5 py-0 text-[10px] uppercase tracking-wider">
                  Cut
                </ToneBadge>
                {cutMeta && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    Fit {Math.round(cutMeta.fit_percentile)}%
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-foreground">
                  {cutCard?.name || "Choose a card below"}
                </span>
                {cutCard?.mana_cost && <ManaSymbols text={cutCard.mana_cost} className="text-xs" />}
              </div>
              {cutCard && (
                <p className="text-[11px] text-muted-foreground">
                  {[cutCard.type_line.split(" — ")[0], formatCardPrice(cutCard, currency)].filter(Boolean).join(" · ")}
                </p>
              )}
              {cutMeta?.classification === "self_nonbo" && (
                <ToneBadge tone="amber" className="w-fit gap-1 px-1.5 py-0.5 text-[10px]">
                  <AlertTriangle className="size-3" />
                  Self-Nonbo
                </ToneBadge>
              )}
              {cutMeta?.is_combo_piece && (
                <ToneBadge tone="orange" className="w-fit gap-1 px-1.5 py-0.5 text-[10px]">
                  <Lock className="size-3" />
                  Active Combo Piece
                </ToneBadge>
              )}
              {cutMeta?.reasons && cutMeta.reasons.length > 0 && (
                <p className="mt-auto line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                  {cutMeta.reasons[0]}
                </p>
              )}
            </div>
          </div>

          {/* CENTER DELTAS */}
          <div className="flex flex-row items-center justify-center gap-2 md:flex-col md:px-1">
            {mvDelta !== null && (
              <ToneBadge
                tone={mvDelta < 0 ? "emerald" : mvDelta > 0 ? "amber" : "neutral"}
                className="font-mono text-[11px]"
              >
                {mvDelta === 0 ? "±0 MV" : mvDelta > 0 ? `+${mvDelta} MV` : `${mvDelta} MV`}
              </ToneBadge>
            )}
            {priceDelta !== null && (
              <Badge variant="outline" className="font-mono text-[11px] text-muted-foreground">
                {priceDelta >= 0 ? "+" : "-"}
                {formatCurrencyAmount(Math.abs(priceDelta), currency)}
              </Badge>
            )}
            <Badge variant="secondary" className="font-mono text-[10px]">
              {curTotal} → {curTotal}
            </Badge>
          </div>

          {/* ADD CARD */}
          <div className="flex gap-3 rounded-xl border border-emerald-500/35 bg-emerald-500/[0.04] p-3">
            <div className={cn("aspect-[488/680] w-24 shrink-0 overflow-hidden bg-[#14110f] ring-1 ring-border/75", MTG_CARD_RADIUS_CLS)}>
              <CardArtworkImg
                src={addArt ? smallImageUrl(addArt) || addArt : null}
                alt={incomingCard.name}
                loading="eager"
                imgClassName="h-full w-full scale-[1.012] object-cover"
              />
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex items-center justify-between gap-1.5">
                <ToneBadge tone="emerald" className="px-1.5 py-0 text-[10px] uppercase tracking-wider">
                  Add
                </ToneBadge>
                {incomingCard.why?.signal_source && (
                  <span className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    <Sparkles className="size-2.5" />
                    {incomingCard.why.signal_source === "your_99"
                      ? "Matches your 99"
                      : incomingCard.why.signal_source === "commander"
                      ? "Commander staple"
                      : "Commander + 99"}
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate text-sm font-semibold text-foreground">{incomingCard.name}</span>
                {incomingCard.mana_cost && <ManaSymbols text={incomingCard.mana_cost} className="text-xs" />}
              </div>
              <p className="text-[11px] text-muted-foreground">
                {[incomingCard.type_line.split(" — ")[0], formatCardPrice(incomingCard, currency)]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {incomingCard.why?.top_deckmates && incomingCard.why.top_deckmates.length > 0 && (
                <p className="mt-auto line-clamp-2 text-[11px] leading-snug text-muted-foreground">
                  Pairs with <span className="text-foreground">{incomingCard.why.top_deckmates.join(", ")}</span>
                </p>
              )}
            </div>
          </div>
        </div>

        {/* Cut Candidate Picker */}
        <div className="flex min-h-0 flex-1 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              Suggested Cuts from Your 99 {deckCuts?.model_loaded ? "· Ranked by ScryLens v4 Fit" : ""}
            </span>
            <div className="relative w-full sm:w-64">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Search any card in your 99…"
                className="h-7 pl-8 text-xs"
              />
            </div>
          </div>

          <div className="min-h-0 max-h-[42dvh] flex-1 overflow-y-auto rounded-lg border bg-muted/20 p-2">
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {filteredCandidates.slice(0, 40).map(({ entry, cut, sharedRole }) => {
                const isSelected = cutCard?.name === entry.card.name;
                return (
                  <button
                    key={entry.card.name}
                    type="button"
                    onClick={() => setSelectedCutName(entry.card.name)}
                    className={cn(
                      "flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors",
                      isSelected
                        ? "border-rose-500/70 bg-rose-500/10 ring-1 ring-rose-500/40"
                        : "border-border/70 bg-card hover:border-ring/60"
                    )}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">{entry.card.name}</span>
                        {sharedRole && (
                          <Badge variant="secondary" className="h-4 px-1 text-[9px]">
                            Same role: {ROLE_LABELS[sharedRole] || sharedRole}
                          </Badge>
                        )}
                        {cut?.classification === "self_nonbo" && (
                          <ToneBadge tone="amber" className="h-4 px-1 text-[9px]">
                            Nonbo
                          </ToneBadge>
                        )}
                        {cut?.classification === "spice" && (
                          <ToneBadge tone="violet" className="h-4 px-1 text-[9px]">
                            Spice
                          </ToneBadge>
                        )}
                        {cut?.is_combo_piece && (
                          <ToneBadge tone="orange" className="h-4 px-1 text-[9px]">
                            Combo
                          </ToneBadge>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        {cut && deckCuts?.model_loaded && <span>Fit {Math.round(cut.fit_percentile)}%</span>}
                        {entry.card.mana_cost && <ManaSymbols text={entry.card.mana_cost} className="text-[11px]" />}
                        {formatCardPrice(entry.card, currency) && (
                          <span className="font-mono">{formatCardPrice(entry.card, currency)}</span>
                        )}
                      </div>
                    </div>
                    {isSelected && <Check className="size-4 shrink-0 text-rose-500" />}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t pt-3">
          {onAddWithoutCut ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                onAddWithoutCut(incomingCard);
                onOpenChange(false);
              }}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              Add without cutting ({curTotal + 1} cards)
            </Button>
          ) : (
            <div />
          )}
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!cutCard}
              onClick={() => {
                if (!cutCard) return;
                onApplySwap(cutCard.name, incomingCard);
                onOpenChange(false);
              }}
              className="gap-1.5"
            >
              <ArrowLeftRight className="size-3.5" />
              Swap: Cut {cutCard ? cutCard.name.split(",")[0] : "…"} → Add {incomingCard.name.split(",")[0]}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
