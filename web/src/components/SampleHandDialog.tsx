import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDownToLine, Crown, Dices, Layers, Plus, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  CardArtworkImg,
  CardSignalBadge,
  MTG_CARD_RADIUS_CLS,
  ToneBadge,
} from "@/components/CardVisuals";
import { smallImageUrl } from "@/lib/deckCodec";
import type { CardHit, CommittedDeck } from "@/lib/types";
import { cn } from "@/lib/utils";

interface DeckInstance {
  uid: string;
  card: CardHit;
}

interface SampleHandDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  committedDeck: CommittedDeck | null;
  onInspectCard?: (cards: CardHit[], idx: number, trigger: HTMLElement | null) => void;
}

function isLandOrMdfc(card: CardHit): boolean {
  const tl = card.type_line || "";
  return tl.includes("Land");
}

function isTrueLand(card: CardHit): boolean {
  const front = (card.type_line || "").split(" // ")[0];
  return front.includes("Land");
}

function shuffleArray<T>(items: T[]): T[] {
  const arr = items.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function SampleHandDialog({
  open,
  onOpenChange,
  committedDeck,
  onInspectCard,
}: SampleHandDialogProps) {
  const commanders = committedDeck?.cards?.commanders || [];

  const baseLibrary = useMemo<DeckInstance[]>(() => {
    const out: DeckInstance[] = [];
    for (const entry of committedDeck?.cards?.mainboard || []) {
      for (let i = 0; i < entry.qty; i++) {
        out.push({ uid: `${entry.card.name}#${i}`, card: entry.card });
      }
    }
    return out;
  }, [committedDeck]);

  const [hand, setHand] = useState<DeckInstance[]>([]);
  const [library, setLibrary] = useState<DeckInstance[]>([]);
  const [mulligans, setMulligans] = useState(0);
  const [pendingBottom, setPendingBottom] = useState(0);
  const [selectedBottom, setSelectedBottom] = useState<Set<string>>(new Set());
  const [drawsTaken, setDrawsTaken] = useState(0);

  const dealFresh = useCallback(
    (nextMulliganCount: number) => {
      const shuffled = shuffleArray(baseLibrary);
      const opening = shuffled.slice(0, 7);
      const rest = shuffled.slice(7);
      setHand(opening);
      setLibrary(rest);
      setMulligans(nextMulliganCount);
      // Multiplayer Commander rule: first mulligan is free (keep 7), subsequent mulligans bottom (mulligans - 1) cards
      setPendingBottom(Math.max(0, nextMulliganCount - 1));
      setSelectedBottom(new Set());
      setDrawsTaken(0);
    },
    [baseLibrary]
  );

  useEffect(() => {
    if (open && baseLibrary.length > 0) {
      dealFresh(0);
    }
  }, [open, baseLibrary, dealFresh]);

  if (!committedDeck) return null;

  const toggleBottomSelection = (uid: string) => {
    if (pendingBottom <= 0) return;
    setSelectedBottom((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) {
        next.delete(uid);
      } else if (next.size < pendingBottom) {
        next.add(uid);
      }
      return next;
    });
  };

  const confirmBottom = () => {
    if (pendingBottom <= 0 || selectedBottom.size !== pendingBottom) return;
    const toBottom = hand.filter((item) => selectedBottom.has(item.uid));
    const kept = hand.filter((item) => !selectedBottom.has(item.uid));
    setHand(kept);
    setLibrary((prev) => [...prev, ...toBottom]);
    setPendingBottom(0);
    setSelectedBottom(new Set());
  };

  const drawNextCard = () => {
    if (pendingBottom > 0 || library.length === 0) return;
    const [top, ...rest] = library;
    setHand((prev) => [...prev, top]);
    setLibrary(rest);
    setDrawsTaken((n) => n + 1);
  };

  const landCount = hand.filter((h) => isTrueLand(h.card)).length;
  const mdfcCount = hand.filter((h) => !isTrueLand(h.card) && isLandOrMdfc(h.card)).length;
  const earlyPlays = hand.filter((h) => !isTrueLand(h.card) && h.card.cmc <= 3).length;
  const nextMulliganBottoms = Math.max(0, mulligans);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90dvh] w-[96vw] max-w-5xl flex-col gap-4 overflow-hidden p-5 sm:max-w-5xl">
        <DialogHeader className="space-y-1 text-left">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <DialogTitle className="flex items-center gap-2 text-lg">
              <Dices className="size-4 text-primary" />
              Sample Opening Hand
            </DialogTitle>
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <ToneBadge
                tone={landCount + mdfcCount >= 2 && landCount + mdfcCount <= 4 ? "emerald" : "amber"}
                className="px-2 py-0.5 text-[11px]"
              >
                {landCount} {landCount === 1 ? "land" : "lands"}
                {mdfcCount > 0 ? ` + ${mdfcCount} MDFC` : ""}
              </ToneBadge>
              <Badge variant="secondary" className="text-[11px] font-medium">
                {earlyPlays} early {earlyPlays === 1 ? "play" : "plays"} (≤3 MV)
              </Badge>
              <Badge variant="outline" className="font-mono text-[11px] text-muted-foreground">
                {drawsTaken === 0 ? "Opening 7" : `Turn ${drawsTaken} (${hand.length} cards)`}
              </Badge>
              <Badge variant="outline" className="font-mono text-[11px] text-muted-foreground">
                <Layers className="mr-1 size-3" />
                {library.length} left
              </Badge>
            </div>
          </div>
          <DialogDescription className="text-xs">
            Multiplayer Commander London Mulligan: your first mulligan is free; subsequent mulligans return {pendingBottom > 0 ? pendingBottom : "N"} card(s) to the bottom of your library.
          </DialogDescription>
        </DialogHeader>

        {/* Command Zone + Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/35 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1 font-semibold text-muted-foreground">
              <Crown className="size-3.5 text-amber-500" />
              Command Zone:
            </span>
            {commanders.length > 0 ? (
              commanders.map((c, ci) => (
                <button
                  key={c.name}
                  type="button"
                  onClick={(e) => onInspectCard?.(commanders, ci, e.currentTarget)}
                  className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-0.5 font-medium text-foreground hover:border-ring"
                >
                  {c.image_url && (
                    <span className="mtg-card-radius aspect-[488/680] h-5 overflow-hidden bg-[#14110f]">
                      <CardArtworkImg
                        src={smallImageUrl(c.image_url) || c.image_url}
                        alt=""
                        imgClassName="h-full w-full object-cover"
                      />
                    </span>
                  )}
                  <span>{c.name}</span>
                </button>
              ))
            ) : (
              <span className="text-muted-foreground">None</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {pendingBottom > 0 ? (
              <Button
                type="button"
                size="sm"
                disabled={selectedBottom.size !== pendingBottom}
                onClick={confirmBottom}
                className="h-8 gap-1.5 text-xs"
              >
                <ArrowDownToLine className="size-3.5" />
                Put {selectedBottom.size} / {pendingBottom} on Bottom
              </Button>
            ) : (
              <Button
                type="button"
                size="sm"
                disabled={library.length === 0}
                onClick={drawNextCard}
                className="h-8 gap-1.5 text-xs"
              >
                <Plus className="size-3.5" />
                Draw Card
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={mulligans >= 6 || baseLibrary.length < 7}
              onClick={() => dealFresh(mulligans + 1)}
              className="h-8 gap-1.5 text-xs"
            >
              <RotateCcw className="size-3.5" />
              {mulligans === 0
                ? "Mulligan (Free)"
                : `Mulligan (Bottom ${nextMulliganBottoms})`}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => dealFresh(0)}
              className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              <Dices className="size-3.5" />
              New Hand
            </Button>
          </div>
        </div>

        {/* London Mulligan instruction banner */}
        {pendingBottom > 0 && (
          <div className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-300">
            <span>
              Mulligan #{mulligans}: click {pendingBottom} {pendingBottom === 1 ? "card" : "cards"} below to put on the bottom of your library.
            </span>
            <span className="font-mono">
              {selectedBottom.size} / {pendingBottom} selected
            </span>
          </div>
        )}

        {/* Hand cards grid */}
        <div className="min-h-0 flex-1 overflow-y-auto pr-1">
          {hand.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              Add cards to your decklist to simulate opening hands.
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
              {hand.map((inst, idx) => {
                const isBottomPick = selectedBottom.has(inst.uid);
                const isNewlyDrawn = idx >= 7 - Math.max(0, mulligans - 1) && drawsTaken > 0 && idx >= hand.length - drawsTaken;
                return (
                  <button
                    key={inst.uid}
                    type="button"
                    onClick={(e) => {
                      if (pendingBottom > 0) {
                        toggleBottomSelection(inst.uid);
                      } else {
                        onInspectCard?.(hand.map((h) => h.card), idx, e.currentTarget);
                      }
                    }}
                    title={
                      pendingBottom > 0
                        ? isBottomPick
                          ? `Keep ${inst.card.name}`
                          : `Put ${inst.card.name} on bottom`
                        : `Inspect ${inst.card.name}`
                    }
                    className={cn(
                      "group relative aspect-[488/680] w-full overflow-hidden bg-[#14110f] text-left transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      MTG_CARD_RADIUS_CLS,
                      isBottomPick
                        ? "scale-[0.96] opacity-70 ring-2 ring-rose-500"
                        : "ring-1 ring-border/75 hover:-translate-y-0.5 hover:ring-ring hover:shadow-lg"
                    )}
                  >
                    <CardArtworkImg
                      src={inst.card.image_url}
                      alt={inst.card.name}
                      loading="eager"
                      imgClassName="h-full w-full scale-[1.012] object-cover"
                      fallback={
                        <span className="flex h-full w-full items-center justify-center bg-muted p-2 text-center text-xs font-medium">
                          {inst.card.name}
                        </span>
                      }
                    />
                    {isBottomPick && (
                      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex justify-center bg-gradient-to-t from-black/90 via-black/50 to-transparent px-2 pb-2 pt-6">
                        <CardSignalBadge tone="gameChanger" appearance="glass">
                          Bottom of Library
                        </CardSignalBadge>
                      </div>
                    )}
                    {!isBottomPick && isNewlyDrawn && (
                      <div className="pointer-events-none absolute right-1.5 top-1.5">
                        <CardSignalBadge tone="inDeck" appearance="glass">
                          Draw #{idx - (hand.length - drawsTaken) + 1}
                        </CardSignalBadge>
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
