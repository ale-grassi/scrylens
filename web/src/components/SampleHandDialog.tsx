import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent as ReactFocusEvent, type PointerEvent as ReactPointerEvent } from "react";
import {
  ArrowDownToLine,
  Crown,
  Dices,
  Droplets,
  Eye,
  Heart,
  Layers,
  Minus,
  Play,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Shuffle,
  SkipForward,
  Skull,
  Sparkles,
  Trash2,
  X,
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  CardArtworkImg,
  CardSignalBadge,
  MTG_CARD_RADIUS_CLS,
  ToneBadge,
  usePreferredPrints,
} from "@/components/CardVisuals";
import { useCardPreview } from "@/components/CardHoverPreview";
import { ManaSymbols } from "@/components/ManaText";
import { hypergeomAtLeast, smallImageUrl } from "@/lib/deckCodec";
import { resolveCardArt } from "@/lib/preferredPrints";
import type { CardHit, CommittedDeck } from "@/lib/types";
import { cn } from "@/lib/utils";

interface DeckInstance {
  uid: string;
  card: CardHit;
  tapped?: boolean;
  isCommander?: boolean;
  isToken?: boolean;
  counters?: number;
}

type ManaColorKey = "W" | "U" | "B" | "R" | "G" | "C";
const MANA_KEYS: ManaColorKey[] = ["W", "U", "B", "R", "G", "C"];
const EMPTY_MANA_POOL: Record<ManaColorKey, number> = { W: 0, U: 0, B: 0, R: 0, G: 0, C: 0 };
const UNIVERSAL_TOKENS = ["Treasure", "Clue", "Food", "Blood", "1/1 Spirit", "1/1 Soldier", "2/2 Zombie"];

function makeTokenInstance(label: string): DeckInstance {
  const uid = `tok:${label}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 6)}`;
  return {
    uid,
    isToken: true,
    tapped: false,
    counters: 0,
    card: {
      idx: -1,
      id: uid,
      name: `${label} Token`,
      mana_cost: "",
      cmc: 0,
      type_line: "Token",
      color_identity: "",
      oracle: `Created token: ${label}`,
      stats: "",
      layout_label: "token",
      set: "",
      edhrec_rank: null,
      rarity: "common",
      released_at: "",
      is_new_release: false,
      is_sleeper: false,
      game_changer: false,
      image_url: "",
      back_image_url: null,
      functional_tags: [],
    },
  };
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
  const [cmdDamage, setCmdDamage] = useState(0);
  const [poison, setPoison] = useState(0);
  const [manaPool, setManaPool] = useState<Record<ManaColorKey, number>>({ ...EMPTY_MANA_POOL });
  const [mulligans, setMulligans] = useState(0);
  const [pendingBottom, setPendingBottom] = useState(0);
  const [selectedBottom, setSelectedBottom] = useState<Set<string>>(new Set());
  const [drawsTaken, setDrawsTaken] = useState(0);
  const [peekCards, setPeekCards] = useState<DeckInstance[]>([]);
  const [peekTopQueue, setPeekTopQueue] = useState<DeckInstance[]>([]);
  const [peekMode, setPeekMode] = useState<"scry" | "surveil">("scry");
  const [scryMenuOpen, setScryMenuOpen] = useState(false);
  const [revealTop, setRevealTop] = useState(false);
  const [tokenPopoverOpen, setTokenPopoverOpen] = useState(false);
  const [customTokenLabel, setCustomTokenLabel] = useState("");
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
      setCmdDamage(0);
      setPoison(0);
      setManaPool({ ...EMPTY_MANA_POOL });
      setMulligans(nextMulliganCount);
      setPendingBottom(Math.max(0, nextMulliganCount - 1));
      setSelectedBottom(new Set());
      setDrawsTaken(0);
      setPeekCards([]);
      setPeekTopQueue([]);
      setScryMenuOpen(false);
      setRevealTop(false);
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

  const tokenSuggestions = useMemo(() => {
    const deckTokens = committedDeck?.report.composition.tokens_needed || [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of [...deckTokens, ...UNIVERSAL_TOKENS]) {
      const k = t.trim().toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(t.trim());
    }
    return out.slice(0, 14);
  }, [committedDeck]);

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
    if (pendingBottom > 0 || peekCards.length > 0 || library.length === 0) return;
    const [top, ...rest] = library;
    setHand((prev) => [...prev, top]);
    setLibrary(rest);
    setDrawsTaken((n) => n + 1);
  };

  const nextTurn = () => {
    if (pendingBottom > 0 || peekCards.length > 0) return;
    setBattlefield((prev) => prev.map((c) => ({ ...c, tapped: false })));
    setManaPool({ ...EMPTY_MANA_POOL });
    setTurn((t) => t + 1);
    if (library.length > 0) {
      const [top, ...rest] = library;
      setHand((prev) => [...prev, top]);
      setLibrary(rest);
      setDrawsTaken((n) => n + 1);
    }
  };

  const adjustMana = (color: ManaColorKey, delta: number) => {
    setManaPool((prev) => ({ ...prev, [color]: Math.max(0, Math.min(99, prev[color] + delta)) }));
  };

  const totalFloatingMana = MANA_KEYS.reduce((s, k) => s + manaPool[k], 0);

  const spawnToken = (label: string) => {
    const clean = label.trim();
    if (!clean) return;
    setBattlefield((prev) => [...prev, makeTokenInstance(clean)]);
    setCustomTokenLabel("");
  };

  const adjustPermanentCounter = (uid: string, delta: number) => {
    setBattlefield((prev) =>
      prev.map((c) =>
        c.uid === uid ? { ...c, counters: Math.max(-99, Math.min(99, (c.counters || 0) + delta)) } : c
      )
    );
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

  const moveFromBattlefield = (inst: DeckInstance, dest: "graveyard" | "exile" | "hand" | "cmd" | "remove") => {
    setBattlefield((prev) => prev.filter((x) => x.uid !== inst.uid));
    if (inst.isToken || dest === "remove") return;
    const clean = { ...inst, tapped: false, counters: 0 };
    if (dest === "cmd") setCmdZone((prev) => [...prev, clean]);
    else if (dest === "hand") setHand((prev) => [...prev, clean]);
    else if (dest === "exile") setExile((prev) => [clean, ...prev]);
    else setGraveyard((prev) => [clean, ...prev]);
  };

  const startPeek = (kind: "scry" | "surveil", count: number) => {
    if (library.length === 0 || peekCards.length > 0) return;
    const n = Math.min(count, library.length);
    setScryMenuOpen(false);
    setPeekMode(kind);
    setPeekTopQueue([]);
    setPeekCards(library.slice(0, n));
    setLibrary((prev) => prev.slice(n));
  };

  const resolvePeekCard = (inst: DeckInstance, dest: "top" | "bottom" | "graveyard") => {
    const remaining = peekCards.filter((x) => x.uid !== inst.uid);
    const nextTop = dest === "top" ? [...peekTopQueue, inst] : peekTopQueue;
    if (dest === "bottom") {
      setLibrary((prev) => [...prev, inst]);
    } else if (dest === "graveyard") {
      setGraveyard((prev) => [inst, ...prev]);
    }
    setPeekCards(remaining);
    if (remaining.length === 0) {
      // Preserve exact top-to-bottom order chosen by the player (1st Keep Top is next draw!)
      if (nextTop.length > 0) {
        setLibrary((prev) => [...nextTop, ...prev]);
      }
      setPeekTopQueue([]);
    } else {
      setPeekTopQueue(nextTop);
    }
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
                <div className="inline-flex items-center gap-1 rounded-md border bg-background px-1.5 py-0.5 text-xs" title="Life total">
                  <Heart className="size-3 text-rose-500" />
                  <button type="button" aria-label="Decrease life" onClick={() => setLife((l) => l - 1)} className="px-0.5 hover:text-foreground">
                    <Minus className="size-3" />
                  </button>
                  <span className="min-w-[22px] text-center font-mono font-semibold">{life}</span>
                  <button type="button" aria-label="Increase life" onClick={() => setLife((l) => l + 1)} className="px-0.5 hover:text-foreground">
                    <Plus className="size-3" />
                  </button>
                </div>
                <div className="inline-flex items-center gap-1 rounded-md border bg-background px-1.5 py-0.5 text-xs" title="Commander damage (21 lethal)">
                  <ShieldAlert className="size-3 text-amber-500" />
                  <button type="button" aria-label="Decrease commander damage" onClick={() => setCmdDamage((d) => Math.max(0, d - 1))} className="px-0.5 hover:text-foreground">
                    <Minus className="size-2.5" />
                  </button>
                  <span className={cn("min-w-[24px] text-center font-mono text-[11px] font-semibold", cmdDamage >= 21 && "text-rose-500")}>
                    {cmdDamage}/21
                  </span>
                  <button type="button" aria-label="Increase commander damage" onClick={() => setCmdDamage((d) => d + 1)} className="px-0.5 hover:text-foreground">
                    <Plus className="size-2.5" />
                  </button>
                </div>
                <div className="inline-flex items-center gap-1 rounded-md border bg-background px-1.5 py-0.5 text-xs" title="Poison counters (10 lethal)">
                  <Droplets className="size-3 text-emerald-500" />
                  <button type="button" aria-label="Decrease poison" onClick={() => setPoison((p) => Math.max(0, p - 1))} className="px-0.5 hover:text-foreground">
                    <Minus className="size-2.5" />
                  </button>
                  <span className={cn("min-w-[24px] text-center font-mono text-[11px] font-semibold", poison >= 10 && "text-rose-500")}>
                    {poison}/10
                  </span>
                  <button type="button" aria-label="Increase poison" onClick={() => setPoison((p) => p + 1)} className="px-0.5 hover:text-foreground">
                    <Plus className="size-2.5" />
                  </button>
                </div>
                <Button type="button" size="sm" disabled={pendingBottom > 0 || peekCards.length > 0} onClick={nextTurn} className="h-8 gap-1.5 text-xs">
                  <SkipForward className="size-3.5" />
                  Next Turn
                </Button>
                <Popover open={scryMenuOpen} onOpenChange={setScryMenuOpen}>
                  <PopoverTrigger asChild>
                    <Button type="button" variant="outline" size="sm" disabled={library.length === 0 || peekCards.length > 0} className="h-8 gap-1 text-xs">
                      <Eye className="size-3.5" />
                      Scry / Surveil
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-48 space-y-1 p-1.5 text-xs">
                    <Button type="button" variant="ghost" size="xs" onClick={() => startPeek("scry", 1)} className="h-7 w-full justify-start text-xs">
                      Scry 1 (Top / Bottom)
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => startPeek("scry", 2)} className="h-7 w-full justify-start text-xs">
                      Scry 2 (Top / Bottom)
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => startPeek("scry", 3)} className="h-7 w-full justify-start text-xs">
                      Scry 3 (Top / Bottom)
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => startPeek("surveil", 1)} className="h-7 w-full justify-start text-xs">
                      Surveil 1 (Top / GY)
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => startPeek("surveil", 2)} className="h-7 w-full justify-start text-xs">
                      Surveil 2 (Top / GY)
                    </Button>
                  </PopoverContent>
                </Popover>
                <Button
                  type="button"
                  variant={revealTop ? "secondary" : "outline"}
                  size="sm"
                  disabled={library.length === 0}
                  onClick={() => setRevealTop((r) => !r)}
                  title="Reveal the top card of your library"
                  className="h-8 gap-1 text-xs"
                >
                  <Eye className="size-3.5" />
                  {revealTop ? "Hide Top" : "Top"}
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
                disabled={library.length === 0 || peekCards.length > 0}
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

        {/* Floating Mana Pool & Revealed Top Card Strip (Goldfish mode) */}
        {mode === "goldfish" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-background/70 px-3 py-1.5 text-xs">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-semibold text-muted-foreground">Mana Pool:</span>
              {MANA_KEYS.map((mk) => (
                <div
                  key={mk}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5",
                    manaPool[mk] > 0 ? "border-primary/50 bg-primary/10" : "border-border/70 bg-muted/20"
                  )}
                >
                  <button
                    type="button"
                    aria-label={`Add ${mk} mana`}
                    onClick={() => adjustMana(mk, 1)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      adjustMana(mk, -1);
                    }}
                    title={`Click to add {${mk}} (right-click or − to spend)`}
                    className="inline-flex items-center gap-1"
                  >
                    <ManaSymbols text={`{${mk}}`} className="text-xs" />
                    <span className="min-w-[12px] font-mono font-semibold">{manaPool[mk]}</span>
                  </button>
                  {manaPool[mk] > 0 && (
                    <button
                      type="button"
                      aria-label={`Spend ${mk} mana`}
                      onClick={() => adjustMana(mk, -1)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <Minus className="size-2.5" />
                    </button>
                  )}
                </div>
              ))}
              {totalFloatingMana > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setManaPool({ ...EMPTY_MANA_POOL })}
                  className="h-6 px-1.5 text-[11px] text-muted-foreground"
                >
                  Clear ({totalFloatingMana})
                </Button>
              )}
            </div>

            {revealTop && library[0] && (
              <div
                className="inline-flex items-center gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px]"
                {...hoverProps(library[0].card)}
              >
                <Eye className="size-3 text-sky-500" />
                <span className="text-muted-foreground">Top of library:</span>
                <strong className="text-foreground">{library[0].card.name}</strong>
              </div>
            )}
          </div>
        )}

        {/* Scry X / Surveil X Banner */}
        {peekCards.length > 0 && (
          <div className="space-y-2 rounded-lg border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-foreground">
              <Sparkles className="size-3.5 shrink-0 text-sky-500" />
              <span>
                {peekMode === "surveil" ? "Surveil" : "Scry"} ({peekCards.length} remaining): choose where to place each card
              </span>
            </div>
            <div className="space-y-1.5">
              {peekCards.map((inst) => (
                <div key={inst.uid} className="flex flex-wrap items-center justify-between gap-2 rounded-md border bg-background/85 px-2.5 py-1.5">
                  <div className="flex items-center gap-2" {...hoverProps(inst.card)}>
                    {resolveCardArt(inst.card, preferredPrints).front && (
                      <span className="mtg-card-radius aspect-[488/680] h-9 shrink-0 overflow-hidden bg-[#14110f] ring-1 ring-border">
                        <CardArtworkImg
                          src={smallImageUrl(resolveCardArt(inst.card, preferredPrints).front) || resolveCardArt(inst.card, preferredPrints).front}
                          alt={inst.card.name}
                          imgClassName="h-full w-full object-cover"
                        />
                      </span>
                    )}
                    <span>
                      <strong>{inst.card.name}</strong>{" "}
                      <span className="text-muted-foreground">({inst.card.type_line.split(" — ")[0]})</span>
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button type="button" size="xs" onClick={() => resolvePeekCard(inst, "top")} className="h-6 px-2 text-[11px]">
                      Keep Top #{peekTopQueue.length + 1}
                    </Button>
                    {peekMode === "surveil" ? (
                      <Button type="button" variant="outline" size="xs" onClick={() => resolvePeekCard(inst, "graveyard")} className="h-6 px-2 text-[11px]">
                        Graveyard
                      </Button>
                    ) : (
                      <Button type="button" variant="outline" size="xs" onClick={() => resolvePeekCard(inst, "bottom")} className="h-6 px-2 text-[11px]">
                        Bottom
                      </Button>
                    )}
                  </div>
                </div>
              ))}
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
                <div className="flex flex-wrap items-center gap-1.5">
                  <Popover open={tokenPopoverOpen} onOpenChange={setTokenPopoverOpen}>
                    <PopoverTrigger asChild>
                      <Button type="button" variant="outline" size="xs" className="h-6 gap-1 px-2 text-[11px]">
                        <Plus className="size-3" />
                        Spawn Token
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-72 space-y-2.5 p-3 text-xs">
                      <div className="font-semibold text-foreground">Spawn Token onto Battlefield</div>
                      <div className="flex flex-wrap gap-1">
                        {tokenSuggestions.map((tok) => (
                          <Button
                            key={tok}
                            type="button"
                            variant="secondary"
                            size="xs"
                            onClick={() => spawnToken(tok)}
                            className="h-6 px-2 text-[11px]"
                          >
                            + {tok}
                          </Button>
                        ))}
                      </div>
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          spawnToken(customTokenLabel);
                        }}
                        className="flex items-center gap-1.5"
                      >
                        <Input
                          value={customTokenLabel}
                          onChange={(e) => setCustomTokenLabel(e.target.value)}
                          placeholder="Custom token (e.g. 4/4 Angel)…"
                          className="h-7 flex-1 text-xs"
                        />
                        <Button type="submit" size="xs" className="h-7 px-2 text-xs">
                          Add
                        </Button>
                      </form>
                    </PopoverContent>
                  </Popover>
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
                        <button
                          type="button"
                          onClick={() => {
                            if (zoneDrawer === "graveyard") setGraveyard((g) => g.filter((x) => x.uid !== inst.uid));
                            else setExile((ex) => ex.filter((x) => x.uid !== inst.uid));
                            setBattlefield((bf) => [...bf, { ...inst, tapped: false }]);
                          }}
                          className="text-[10px] text-emerald-600 hover:underline dark:text-emerald-400"
                        >
                          → Play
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
                        const art = inst.isToken ? null : resolveCardArt(inst.card, preferredPrints).front;
                        const cnt = inst.counters || 0;
                        return (
                          <div key={inst.uid} className="group relative flex w-36 flex-col gap-1.5 sm:w-44">
                            <div className="relative">
                              <button
                                type="button"
                                onClick={() => toggleTap(inst.uid)}
                                {...(inst.isToken ? {} : hoverProps(inst.card, art))}
                                title={`Click to ${inst.tapped ? "untap" : "tap"} ${inst.card.name}`}
                                className={cn(
                                  "aspect-[488/680] w-full overflow-hidden ring-1 ring-border/80 transition-transform duration-150 hover:ring-ring hover:shadow-lg",
                                  MTG_CARD_RADIUS_CLS,
                                  inst.isToken
                                    ? "flex flex-col items-center justify-center gap-2 bg-gradient-to-b from-amber-950/90 via-zinc-900 to-zinc-950 p-3 text-center text-amber-100"
                                    : "bg-[#14110f]",
                                  inst.tapped && "rotate-12 opacity-75 ring-amber-400"
                                )}
                              >
                                {inst.isToken ? (
                                  <>
                                    <Badge variant="outline" className="border-amber-400/50 bg-amber-500/15 text-[10px] text-amber-200">
                                      TOKEN
                                    </Badge>
                                    <span className="text-sm font-bold leading-snug">{inst.card.name.replace(/\s+Token$/, "")}</span>
                                  </>
                                ) : (
                                  <CardArtworkImg src={art} alt={inst.card.name} loading="eager" imgClassName="h-full w-full scale-[1.012] object-cover" />
                                )}
                              </button>
                              {cnt !== 0 && (
                                <span
                                  title="Counters (+1/+1, loyalty, charge)"
                                  className="pointer-events-none absolute right-1.5 top-1.5 rounded-full border border-emerald-400/60 bg-zinc-950/90 px-1.5 py-0.5 font-mono text-[11px] font-bold text-emerald-300 shadow"
                                >
                                  {cnt > 0 ? `+${cnt}` : cnt}
                                </span>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center justify-center gap-1">
                              <button
                                type="button"
                                title="Remove counter"
                                onClick={() => adjustPermanentCounter(inst.uid, -1)}
                                className="rounded border px-1 py-0.5 font-mono text-[10px] hover:bg-accent"
                              >
                                −1
                              </button>
                              <button
                                type="button"
                                title="Add +1/+1 or loyalty counter"
                                onClick={() => adjustPermanentCounter(inst.uid, 1)}
                                className="rounded border px-1 py-0.5 font-mono text-[10px] text-emerald-600 hover:bg-accent dark:text-emerald-400"
                              >
                                +1
                              </button>
                              {inst.isToken ? (
                                <button
                                  type="button"
                                  onClick={() => moveFromBattlefield(inst, "remove")}
                                  className="inline-flex items-center gap-0.5 rounded border px-1.5 py-0.5 text-[10px] text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                                >
                                  <X className="size-2.5" />
                                  Remove
                                </button>
                              ) : (
                                <>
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
                                </>
                              )}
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
                          <div key={inst.uid} className="flex w-28 flex-col gap-1 sm:w-36">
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
                              <button
                                type="button"
                                title="Sacrifice / send land to graveyard"
                                onClick={() => moveFromBattlefield(inst, "graveyard")}
                                className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                              >
                                GY
                              </button>
                              <button
                                type="button"
                                onClick={() => moveFromBattlefield(inst, "exile")}
                                className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                              >
                                Exile
                              </button>
                              <button
                                type="button"
                                onClick={() => moveFromBattlefield(inst, "hand")}
                                className="rounded border px-1.5 py-0.5 text-[10px] hover:bg-accent"
                              >
                                Hand
                              </button>
                            </div>
                          </div>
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
