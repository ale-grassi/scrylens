import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent as ReactFocusEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  ArrowDownToLine,
  Crown,
  Dices,
  Eye,
  Heart,
  Layers,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Search,
  Shuffle,
  SkipForward,
  Skull,
  Sparkles,
  Trash2,
} from "lucide-react";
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
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  CardArtworkImg,
  CardSignalBadge,
  MTG_CARD_RADIUS_CLS,
  ToneBadge,
  usePreferredPrints,
} from "@/components/CardVisuals";
import { useCardPreview } from "@/components/CardHoverPreview";
import { hypergeomAtLeast, smallImageUrl } from "@/lib/deckCodec";
import { resolveCardArt } from "@/lib/preferredPrints";
import type { CardHit, CommittedDeck } from "@/lib/types";
import { cn } from "@/lib/utils";

interface DeckInstance {
  uid: string;
  card: CardHit;
  tapped?: boolean;
  isCommander?: boolean;
}

interface SampleHandDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  committedDeck: CommittedDeck | null;
  onInspectCard?: (cards: CardHit[], idx: number, trigger: HTMLElement | null) => void;
}

function isLandOrMdfc(card: CardHit): boolean {
  return (card.type_line || "").includes("Land");
}

function isTrueLand(card: CardHit): boolean {
  const front = (card.type_line || "").split(" // ")[0];
  return front.includes("Land");
}

function isInstantOrSorcery(card: CardHit): boolean {
  const front = (card.type_line || "").split(" // ")[0];
  return front.includes("Instant") || front.includes("Sorcery");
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
  const preferredPrints = usePreferredPrints();
  const cardPreview = useCardPreview();
  const lastDeckTextRef = useRef<string>("");
  const commanders = committedDeck?.cards?.commanders || [];

  const hoverProps = useCallback(
    (card: CardHit, directUrl?: string | null) => {
      if (!cardPreview) return {};
      const url = directUrl || resolveCardArt(card, preferredPrints).front;
      return {
        onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => {
          if (e.pointerType === "touch") return;
          cardPreview.showPreview(card.name, e.currentTarget.getBoundingClientRect(), url);
        },
        onPointerLeave: () => {
          cardPreview.hidePreview();
        },
        onFocus: (e: ReactFocusEvent<HTMLElement>) => {
          if (e.currentTarget.matches(":focus-visible")) {
            cardPreview.showPreview(card.name, e.currentTarget.getBoundingClientRect(), url);
          }
        },
        onBlur: () => {
          cardPreview.hidePreview();
        },
        onMouseDown: () => {
          cardPreview.hidePreview();
        },
      };
    },
    [cardPreview, preferredPrints]
  );

  useEffect(() => {
    if (!open) cardPreview?.hidePreview();
  }, [open, cardPreview]);

  const baseLibrary = useMemo<DeckInstance[]>(() => {
    const out: DeckInstance[] = [];
    for (const entry of committedDeck?.cards?.mainboard || []) {
      for (let i = 0; i < entry.qty; i++) {
        out.push({ uid: `${entry.card.name}#${i}`, card: entry.card });
      }
    }
    return out;
  }, [committedDeck]);

  const [mode, setMode] = useState<"hand" | "goldfish">("hand");
  const [hand, setHand] = useState<DeckInstance[]>([]);
  const [library, setLibrary] = useState<DeckInstance[]>([]);
  const [battlefield, setBattlefield] = useState<DeckInstance[]>([]);
  const [graveyard, setGraveyard] = useState<DeckInstance[]>([]);
  const [exile, setExile] = useState<DeckInstance[]>([]);
  const [cmdZone, setCmdZone] = useState<DeckInstance[]>([]);
  const [cmdCastCount, setCmdCastCount] = useState<Record<string, number>>({});
  const [turn, setTurn] = useState(1);
  const [life, setLife] = useState(40);
  const [mulligans, setMulligans] = useState(0);
  const [pendingBottom, setPendingBottom] = useState(0);
  const [selectedBottom, setSelectedBottom] = useState<Set<string>>(new Set());
  const [drawsTaken, setDrawsTaken] = useState(0);
  const [scryCard, setScryCard] = useState<DeckInstance | null>(null);
  const [tutorOpen, setTutorOpen] = useState(false);
  const [tutorQuery, setTutorQuery] = useState("");
  const [zoneDrawer, setZoneDrawer] = useState<"none" | "graveyard" | "exile">("none");

  const dealFresh = useCallback(
    (nextMulliganCount: number) => {
      const shuffled = shuffleArray(baseLibrary);
      setHand(shuffled.slice(0, 7));
      setLibrary(shuffled.slice(7));
      setBattlefield([]);
      setGraveyard([]);
      setExile([]);
      setCmdZone(
        commanders.map((c, idx) => ({ uid: `cmdr:${c.name}#${idx}`, card: c, isCommander: true }))
      );
      setCmdCastCount({});
      setTurn(1);
      setLife(40);
      setMulligans(nextMulliganCount);
      setPendingBottom(Math.max(0, nextMulliganCount - 1));
      setSelectedBottom(new Set());
      setDrawsTaken(0);
      setScryCard(null);
      setTutorOpen(false);
      setZoneDrawer("none");
    },
    [baseLibrary, commanders]
  );

  // Preserve live hand / goldfish state across CardDetailModal inspection; only reset when deck changes
  useEffect(() => {
    const deckKey = committedDeck?.text || "";
    if (!open || baseLibrary.length === 0) return;
    if (lastDeckTextRef.current !== deckKey || (hand.length === 0 && battlefield.length === 0 && library.length === 0)) {
      lastDeckTextRef.current = deckKey;
      dealFresh(0);
    }
  }, [open, baseLibrary.length, committedDeck?.text, dealFresh, hand.length, battlefield.length, library.length]);

  const deckOdds = useMemo(() => {
    const N = baseLibrary.length;
    if (N < 7) return null;
    const nLands = baseLibrary.filter((x) => isLandOrMdfc(x.card)).length;
    const nEarly = baseLibrary.filter((x) => !isTrueLand(x.card) && x.card.cmc <= 3).length;
    return {
      twoLandsIn7: Math.round(hypergeomAtLeast(N, nLands, 7, 2) * 100),
      threeLandsByT3: Math.round(hypergeomAtLeast(N, nLands, 10, 3) * 100),
      earlyPlayIn7: Math.round(hypergeomAtLeast(N, nEarly, 7, 1) * 100),
    };
  }, [baseLibrary]);

  const tutorMatches = useMemo(() => {
    const q = tutorQuery.trim().toLowerCase();
    return library
      .filter((x) => !q || x.card.name.toLowerCase().includes(q) || x.card.type_line.toLowerCase().includes(q))
      .slice(0, 24);
  }, [library, tutorQuery]);

  if (!committedDeck) return null;

  const toggleBottomSelection = (uid: string) => {
    if (pendingBottom <= 0) return;
    setSelectedBottom((prev) => {
      const next = new Set(prev);
      if (next.has(uid)) next.delete(uid);
      else if (next.size < pendingBottom) next.add(uid);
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

  const nextTurn = () => {
    if (pendingBottom > 0) return;
    setBattlefield((prev) => prev.map((c) => ({ ...c, tapped: false })));
    setTurn((t) => t + 1);
    if (library.length > 0) {
      const [top, ...rest] = library;
      setHand((prev) => [...prev, top]);
      setLibrary(rest);
      setDrawsTaken((n) => n + 1);
    }
  };

  const playFromHand = (inst: DeckInstance) => {
    cardPreview?.hidePreview();
    setHand((prev) => prev.filter((x) => x.uid !== inst.uid));
    if (isInstantOrSorcery(inst.card)) {
      setGraveyard((prev) => [inst, ...prev]);
    } else {
      setBattlefield((prev) => [...prev, { ...inst, tapped: false }]);
    }
  };

  const discardFromHand = (inst: DeckInstance) => {
    cardPreview?.hidePreview();
    setHand((prev) => prev.filter((x) => x.uid !== inst.uid));
    setGraveyard((prev) => [inst, ...prev]);
  };

  const castCommander = (inst: DeckInstance) => {
    cardPreview?.hidePreview();
    setCmdZone((prev) => prev.filter((x) => x.uid !== inst.uid));
    setCmdCastCount((prev) => ({ ...prev, [inst.uid]: (prev[inst.uid] || 0) + 1 }));
    setBattlefield((prev) => [...prev, { ...inst, tapped: false }]);
  };

  const toggleTap = (uid: string) => {
    setBattlefield((prev) => prev.map((c) => (c.uid === uid ? { ...c, tapped: !c.tapped } : c)));
  };

  const moveFromBattlefield = (inst: DeckInstance, dest: "graveyard" | "exile" | "hand" | "cmd") => {
    setBattlefield((prev) => prev.filter((x) => x.uid !== inst.uid));
    const clean = { ...inst, tapped: false };
    if (dest === "cmd") setCmdZone((prev) => [...prev, clean]);
    else if (dest === "hand") setHand((prev) => [...prev, clean]);
    else if (dest === "exile") setExile((prev) => [clean, ...prev]);
    else setGraveyard((prev) => [clean, ...prev]);
  };

  const startScry1 = () => {
    if (library.length === 0 || scryCard) return;
    setScryCard(library[0]);
    setLibrary((prev) => prev.slice(1));
  };

  const resolveScry = (pos: "top" | "bottom") => {
    if (!scryCard) return;
    setLibrary((prev) => (pos === "top" ? [scryCard, ...prev] : [...prev, scryCard]));
    setScryCard(null);
  };

  const millOne = () => {
    if (library.length === 0) return;
    const [top, ...rest] = library;
    setLibrary(rest);
    setGraveyard((prev) => [top, ...prev]);
  };

  const tutorCard = (inst: DeckInstance, dest: "hand" | "battlefield") => {
    setLibrary((prev) => shuffleArray(prev.filter((x) => x.uid !== inst.uid)));
    if (dest === "battlefield") setBattlefield((prev) => [...prev, { ...inst, tapped: false }]);
    else setHand((prev) => [...prev, inst]);
    setTutorOpen(false);
    setTutorQuery("");
  };

  const landCount = hand.filter((h) => isTrueLand(h.card)).length;
  const mdfcCount = hand.filter((h) => !isTrueLand(h.card) && isLandOrMdfc(h.card)).length;
  const earlyPlays = hand.filter((h) => !isTrueLand(h.card) && h.card.cmc <= 3).length;
  const nextMulliganBottoms = Math.max(0, mulligans);

  const bfLands = battlefield.filter((b) => isTrueLand(b.card));
  const bfNonlands = battlefield.filter((b) => !isTrueLand(b.card));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[94dvh] w-[97vw] max-w-[1440px] flex-col gap-3.5 overflow-hidden p-4 sm:max-w-[1440px] sm:p-5">
        <DialogHeader className="space-y-1 text-left">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <div className="flex flex-wrap items-center gap-2.5">
              <DialogTitle className="flex items-center gap-2 text-lg">
                <Dices className="size-4 text-primary" />
                {mode === "goldfish" ? `Goldfish Playtest · Turn ${turn}` : "Sample Opening Hand"}
              </DialogTitle>
              <ToggleGroup
                type="single"
                value={mode}
                onValueChange={(v) => {
                  if (v === "hand" || v === "goldfish") setMode(v);
                }}
                variant="outline"
                size="sm"
                aria-label="Playtest mode"
              >
                <ToggleGroupItem value="hand" className="h-7 px-2.5 text-xs">
                  Opening Hand
                </ToggleGroupItem>
                <ToggleGroupItem value="goldfish" className="h-7 gap-1 px-2.5 text-xs">
                  <Play className="size-3" />
                  Goldfish Table
                </ToggleGroupItem>
              </ToggleGroup>
            </div>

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
                <Layers className="mr-1 size-3" />
                {library.length} left
              </Badge>
            </div>
          </div>
          <DialogDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>
              Multiplayer Commander London Mulligan (first mulligan free). Switch to <strong>Goldfish Table</strong> to play lands, tap mana, track Commander Tax, scry, and tutor.
            </span>
            {deckOdds && (
              <span className="font-mono text-[11px] text-muted-foreground">
                Deck odds: {deckOdds.twoLandsIn7}% ≥2 lands in 7 · {deckOdds.threeLandsByT3}% ≥3 lands by T3 · {deckOdds.earlyPlayIn7}% ≤3-MV play
              </span>
            )}
          </DialogDescription>
        </DialogHeader>

        {/* Command Zone + Action Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border bg-muted/35 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="inline-flex items-center gap-1 font-semibold text-muted-foreground">
              <Crown className="size-3.5 text-amber-500" />
              Command Zone:
            </span>
            {cmdZone.length > 0 ? (
              cmdZone.map((inst) => {
                const art = resolveCardArt(inst.card, preferredPrints).front;
                const casts = cmdCastCount[inst.uid] || 0;
                const tax = casts * 2;
                return (
                  <div
                    key={inst.uid}
                    className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2 py-0.5 font-medium text-foreground"
                  >
                    <button
                      type="button"
                      onClick={(e) => onInspectCard?.([inst.card], 0, e.currentTarget)}
                      {...hoverProps(inst.card, art)}
                      className="inline-flex items-center gap-1.5 hover:underline"
                    >
                      {art && (
                        <span className="mtg-card-radius aspect-[488/680] h-5 overflow-hidden bg-[#14110f]">
                          <CardArtworkImg src={smallImageUrl(art) || art} alt="" imgClassName="h-full w-full object-cover" />
                        </span>
                      )}
                      <span>{inst.card.name}</span>
                    </button>
                    {tax > 0 && (
                      <Badge variant="outline" className="h-4 px-1 font-mono text-[10px] text-amber-600 dark:text-amber-400">
                        +{tax} tax
                      </Badge>
                    )}
                    {mode === "goldfish" && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        onClick={() => castCommander(inst)}
                        className="ml-0.5 h-5 px-1.5 text-[10px]"
                      >
                        Cast
                      </Button>
                    )}
                  </div>
                );
              })
            ) : (
              <span className="text-muted-foreground">On Battlefield</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {mode === "goldfish" && (
              <>
                <div className="inline-flex items-center gap-1 rounded-md border bg-background px-1.5 py-0.5 text-xs">
                  <Heart className="size-3 text-rose-500" />
                  <button type="button" onClick={() => setLife((l) => l - 1)} className="px-0.5 hover:text-foreground">
                    <Minus className="size-3" />
                  </button>
                  <span className="min-w-[22px] text-center font-mono font-semibold">{life}</span>
                  <button type="button" onClick={() => setLife((l) => l + 1)} className="px-0.5 hover:text-foreground">
                    <Plus className="size-3" />
                  </button>
                </div>
                <Button type="button" size="sm" disabled={pendingBottom > 0} onClick={nextTurn} className="h-8 gap-1.5 text-xs">
                  <SkipForward className="size-3.5" />
                  Next Turn
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={library.length === 0 || Boolean(scryCard)} onClick={startScry1} className="h-8 gap-1 text-xs">
                  <Eye className="size-3.5" />
                  Scry 1
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={library.length === 0} onClick={millOne} className="h-8 gap-1 text-xs">
                  <Skull className="size-3.5" />
                  Mill
                </Button>
                <Button type="button" variant="outline" size="sm" onClick={() => setTutorOpen((o) => !o)} className="h-8 gap-1 text-xs">
                  <Search className="size-3.5" />
                  Tutor
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setLibrary((l) => shuffleArray(l))} title="Shuffle library" className="h-8 px-2 text-xs">
                  <Shuffle className="size-3.5" />
                </Button>
              </>
            )}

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
                variant={mode === "goldfish" ? "outline" : "default"}
                size="sm"
                disabled={library.length === 0}
                onClick={drawNextCard}
                className="h-8 gap-1.5 text-xs"
              >
                <Plus className="size-3.5" />
                Draw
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
              {mulligans === 0 ? "Mulligan (Free)" : `Mulligan (-${nextMulliganBottoms})`}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => dealFresh(0)}
              className="h-8 gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              <Dices className="size-3.5" />
              Reset
            </Button>
          </div>
        </div>

        {/* Scry 1 Banner */}
        {scryCard && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs">
            <div className="flex items-center gap-2.5" {...hoverProps(scryCard.card)}>
              <Sparkles className="size-3.5 shrink-0 text-sky-500" />
              {resolveCardArt(scryCard.card, preferredPrints).front && (
                <span className="mtg-card-radius aspect-[488/680] h-10 shrink-0 overflow-hidden bg-[#14110f] ring-1 ring-border">
                  <CardArtworkImg
                    src={smallImageUrl(resolveCardArt(scryCard.card, preferredPrints).front) || resolveCardArt(scryCard.card, preferredPrints).front}
                    alt={scryCard.card.name}
                    imgClassName="h-full w-full object-cover"
                  />
                </span>
              )}
              <span>
                <strong>Scry 1:</strong> Top card is <strong>{scryCard.card.name}</strong> ({scryCard.card.type_line.split(" — ")[0]})
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <Button type="button" size="xs" onClick={() => resolveScry("top")} className="h-7 px-2.5 text-xs">
                Keep on Top
              </Button>
              <Button type="button" variant="outline" size="xs" onClick={() => resolveScry("bottom")} className="h-7 px-2.5 text-xs">
                Put on Bottom
              </Button>
            </div>
          </div>
        )}

        {/* Tutor / Library Search Bar */}
        {tutorOpen && (
          <div className="space-y-2 rounded-lg border bg-card p-2.5 text-xs">
            <div className="flex items-center gap-2">
              <Input
                value={tutorQuery}
                onChange={(e) => setTutorQuery(e.target.value)}
                placeholder="Search your remaining library (shuffles automatically)…"
                className="h-7 text-xs"
                autoFocus
              />
              <Button type="button" variant="ghost" size="xs" onClick={() => setTutorOpen(false)} className="h-7 text-xs">
                Close
              </Button>
            </div>
            <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
              {tutorMatches.map((inst) => (
                <div
                  key={inst.uid}
                  {...hoverProps(inst.card)}
                  className="inline-flex items-center gap-1 rounded-md border bg-muted/40 px-2 py-1"
                >
                  <span className="font-medium">{inst.card.name}</span>
                  <button
                    type="button"
                    onClick={() => tutorCard(inst, "hand")}
                    className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary hover:bg-primary/25"
                  >
                    Hand
                  </button>
                  <button
                    type="button"
                    onClick={() => tutorCard(inst, "battlefield")}
                    className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-500/25 dark:text-emerald-300"
                  >
                    Play
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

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

        {/* Main Scrollable Stage */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          {/* GOLDFISH BATTLEFIELD */}
          {mode === "goldfish" && (
            <div className="space-y-2.5 rounded-xl border bg-muted/20 p-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  Battlefield ({bfNonlands.length} {bfNonlands.length === 1 ? "permanent" : "permanents"} · {bfLands.length}{" "}
                  {bfLands.length === 1 ? "land" : "lands"})
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant={zoneDrawer === "graveyard" ? "secondary" : "outline"}
                    size="xs"
                    onClick={() => setZoneDrawer((z) => (z === "graveyard" ? "none" : "graveyard"))}
                    className="h-6 px-2 text-[11px]"
                  >
                    Graveyard ({graveyard.length})
                  </Button>
                  <Button
                    type="button"
                    variant={zoneDrawer === "exile" ? "secondary" : "outline"}
                    size="xs"
                    onClick={() => setZoneDrawer((z) => (z === "exile" ? "none" : "exile"))}
                    className="h-6 px-2 text-[11px]"
                  >
                    Exile ({exile.length})
                  </Button>
                </div>
              </div>

              {zoneDrawer !== "none" && (
                <div className="flex flex-wrap gap-1.5 rounded-lg border bg-background p-2 text-xs">
                  {(zoneDrawer === "graveyard" ? graveyard : exile).length === 0 ? (
                    <span className="text-muted-foreground">Empty.</span>
                  ) : (
                    (zoneDrawer === "graveyard" ? graveyard : exile).map((inst) => (
                      <Badge key={inst.uid} variant="secondary" className="gap-1.5" {...hoverProps(inst.card)}>
                        {inst.card.name}
                        <button
                          type="button"
                          onClick={() => {
                            if (zoneDrawer === "graveyard") setGraveyard((g) => g.filter((x) => x.uid !== inst.uid));
                            else setExile((ex) => ex.filter((x) => x.uid !== inst.uid));
                            setHand((h) => [...h, inst]);
                          }}
                          className="text-[10px] text-primary hover:underline"
                        >
                          → Hand
                        </button>
                      </Badge>
                    ))
                  )}
                </div>
              )}

              {battlefield.length === 0 ? (
                <p className="py-2.5 text-center text-xs text-muted-foreground">
                  Click <strong>Play</strong> on cards in your hand (or <strong>Cast</strong> on your Commander) to put them onto the battlefield. Click any permanent to tap/untap.
                </p>
              ) : (
                <div className="space-y-3">
                  {bfNonlands.length > 0 && (
                    <div className="flex flex-wrap gap-3">
                      {bfNonlands.map((inst) => {
                        const art = resolveCardArt(inst.card, preferredPrints).front;
                        return (
                          <div key={inst.uid} className="group relative flex w-36 flex-col gap-1.5 sm:w-44">
                            <button
                              type="button"
                              onClick={() => toggleTap(inst.uid)}
                              {...hoverProps(inst.card, art)}
                              title={`Click to ${inst.tapped ? "untap" : "tap"} ${inst.card.name}`}
                              className={cn(
                                "aspect-[488/680] w-full overflow-hidden bg-[#14110f] ring-1 ring-border/80 transition-transform duration-150 hover:ring-ring hover:shadow-lg",
                                MTG_CARD_RADIUS_CLS,
                                inst.tapped && "rotate-12 opacity-75 ring-amber-400"
                              )}
                            >
                              <CardArtworkImg src={art} alt={inst.card.name} loading="eager" imgClassName="h-full w-full scale-[1.012] object-cover" />
                            </button>
                            <div className="flex items-center justify-center gap-1">
                              {inst.isCommander ? (
                                <button type="button" onClick={() => moveFromBattlefield(inst, "cmd")} className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent">
                                  Cmd
                                </button>
                              ) : (
                                <button type="button" onClick={() => moveFromBattlefield(inst, "graveyard")} className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent">
                                  GY
                                </button>
                              )}
                              <button type="button" onClick={() => moveFromBattlefield(inst, "exile")} className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent">
                                Exile
                              </button>
                              <button type="button" onClick={() => moveFromBattlefield(inst, "hand")} className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent">
                                Hand
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {bfLands.length > 0 && (
                    <div className="flex flex-wrap gap-2.5 border-t border-border/50 pt-2.5">
                      {bfLands.map((inst) => {
                        const art = resolveCardArt(inst.card, preferredPrints).front;
                        return (
                          <button
                            key={inst.uid}
                            type="button"
                            onClick={() => toggleTap(inst.uid)}
                            {...hoverProps(inst.card, art)}
                            title={`Click to ${inst.tapped ? "untap" : "tap"} ${inst.card.name}`}
                            className={cn(
                              "aspect-[488/680] w-28 overflow-hidden bg-[#14110f] ring-1 ring-border/80 transition-transform duration-150 hover:ring-ring hover:shadow-lg sm:w-36",
                              MTG_CARD_RADIUS_CLS,
                              inst.tapped && "rotate-12 opacity-75 ring-amber-400"
                            )}
                          >
                            <CardArtworkImg src={art} alt={inst.card.name} loading="eager" imgClassName="h-full w-full scale-[1.012] object-cover" />
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* HAND */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">
                Hand ({hand.length})
              </span>
              <span className="hidden text-[11px] text-muted-foreground md:inline">
                Hover any card to zoom · Click to inspect details
              </span>
            </div>
            {hand.length === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">
                {mode === "goldfish" ? "Hand is empty — click Draw or Next Turn." : "Add cards to your decklist to simulate opening hands."}
              </p>
            ) : (
              <div
                className={cn(
                  "grid gap-4",
                  mode === "hand"
                    ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-4"
                    : "grid-cols-2 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5"
                )}
              >
                {hand.map((inst, idx) => {
                  const isBottomPick = selectedBottom.has(inst.uid);
                  const isNewlyDrawn =
                    idx >= 7 - Math.max(0, mulligans - 1) &&
                    drawsTaken > 0 &&
                    idx >= hand.length - drawsTaken;
                  const art = resolveCardArt(inst.card, preferredPrints).front;
                  return (
                    <div key={inst.uid} className="flex flex-col gap-1.5">
                      {mode === "goldfish" && pendingBottom === 0 && (
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            variant="secondary"
                            size="xs"
                            onClick={() => playFromHand(inst)}
                            className="h-6 flex-1 px-1.5 text-[11px] font-medium"
                          >
                            {isInstantOrSorcery(inst.card) ? "Cast" : "Play"}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            title="Discard to graveyard"
                            onClick={() => discardFromHand(inst)}
                            className="size-6 text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="size-3" />
                          </Button>
                        </div>
                      )}
                      <button
                        type="button"
                        {...hoverProps(inst.card, art)}
                        onClick={(e) => {
                          cardPreview?.hidePreview();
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
                          src={art}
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
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
