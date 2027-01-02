import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowLeftRight,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Coins,
  Copy,
  Crown,
  ExternalLink,
  Heart,
  Images,
  Loader2,
  Sparkles,
  Tag,
  X,
  ZoomIn,
} from "lucide-react";
import { toast } from "sonner";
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
import { CardName, useCardPreview } from "@/components/CardHoverPreview";
import {
  CARD_GLASS_BTN_CLS,
  CARD_OVERLAY_BAR_BASE_CLS,
  CARD_SAVED_RING_CLS,
  CardArtworkImg,
  CardFlipButton,
  CardSignalBadge,
  DeckToggleButton,
  FlipCardArt,
  FunctionalTagBadge,
  MTG_CARD_RADIUS_CLS,
  MtgCardBack,
  SaveCardButton,
} from "@/components/CardVisuals";
import {
  fetchCardRulings,
  type ScryfallRuling,
} from "@/lib/scryfallExtras";
import { ownedQty, useCollection } from "@/lib/collection";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import {
  cardKey,
  copyToClipboard,
  formatCardPrice,
  formatChannelSummary,
  largeImageUrl,
  smallImageUrl,
} from "@/lib/deckCodec";
import { formatEdhrecBadge, slugifyCardName } from "@/lib/edhrec";
import {
  type CardPrinting,
  fetchCardPrintings,
  type PreferredPrint,
} from "@/lib/preferredPrints";
import { QUICK_DECK_TAGS } from "@/lib/deckEdit";
import type { CardHit, Currency, TriageDecision, TriageRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

interface CardDetailModalProps {
  open: boolean;
  cards: CardHit[];
  index: number;
  deckCardKeys?: Set<string>;
  commanderKeys?: Set<string>;
  currency?: Currency;
  preferredPrint?: (cardName: string) => PreferredPrint | null;
  onSelectPrinting?: (cardName: string, print: PreferredPrint | null) => void;
  onIndexChange: (next: number) => void;
  onClose: () => void;
  getRecord: (name: string) => TriageRecord | undefined;
  onDecide: (card: CardHit, decision: TriageDecision, opts?: { reason?: string; toggleOff?: boolean }) => void;
  onAddToDeck?: (card: CardHit) => void;
  onRemoveFromDeck?: (card: CardHit) => void;
  onSwapCard?: (card: CardHit) => void;
  onFindCheaper?: (card: CardHit) => void;
  onInspectDeckmate?: (cardName: string) => void;
  onSetAsCommander?: (card: CardHit) => void;
  isCommanderWishlisted?: (cardName: string) => boolean;
  onToggleCommanderWishlist?: (card: CardHit) => void;
  getCardTag?: (cardName: string) => string;
  onSetCardTag?: (cardName: string, tag: string) => void;
  onAddTag: (slug: string) => void;
  onSimilar: (cardName: string) => void;
  fetchSimilarCards?: (cardName: string) => Promise<CardHit[]>;
}

export function CardDetailModal({
  open,
  cards,
  index,
  deckCardKeys,
  commanderKeys,
  currency = "eur",
  preferredPrint,
  onSelectPrinting,
  onIndexChange,
  onClose,
  getRecord,
  onDecide,
  onAddToDeck,
  onRemoveFromDeck,
  onSwapCard,
  onFindCheaper,
  onInspectDeckmate,
  onSetAsCommander,
  isCommanderWishlisted,
  onToggleCommanderWishlist,
  getCardTag,
  onSetCardTag,
  onAddTag,
  onSimilar,
  fetchSimilarCards,
}: CardDetailModalProps) {
  const baseCard = cards[index];
  const [drillStack, setDrillStack] = useState<CardHit[]>([]);
  const card = drillStack.length > 0 ? drillStack[drillStack.length - 1] : baseCard;
  const [backFace, setBackFace] = useState(false);
  const [frontLargeFailed, setFrontLargeFailed] = useState(false);
  const [backLargeFailed, setBackLargeFailed] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [similarCards, setSimilarCards] = useState<CardHit[]>([]);
  const [similarLoading, setSimilarLoading] = useState(false);
  const [showSimilarBacks, setShowSimilarBacks] = useState(false);
  const [nameCopied, setNameCopied] = useState(false);

  // Lazy on-demand Scryfall printings picker state
  const [printsOpen, setPrintsOpen] = useState(false);
  const [prints, setPrints] = useState<CardPrinting[]>([]);
  const [printsLoading, setPrintsLoading] = useState(false);
  const [printsError, setPrintsError] = useState("");

  // Lazy on-demand official Scryfall rulings state
  const [rulingsOpen, setRulingsOpen] = useState(false);
  const [rulings, setRulings] = useState<ScryfallRuling[] | null>(null);
  const [rulingsLoading, setRulingsLoading] = useState(false);
  const [rulingsError, setRulingsError] = useState("");

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailsRef = useRef<HTMLDivElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const noteCancelRef = useRef(false);
  const preview = useCardPreview();
  const collection = useCollection();

  const rec = card ? getRecord(card.name) : undefined;
  const isSaved = Boolean(rec && (rec.decision === "keep" || rec.decision === "spare"));
  const [note, setNote] = useState(rec?.reason || "");
  const [noteOpen, setNoteOpen] = useState(Boolean(rec?.reason?.trim()));
  const [tagPopoverOpen, setTagPopoverOpen] = useState(false);
  const [tagDraft, setTagDraft] = useState("");

  // Clear similar drill-down stack when modal closes or outer index changes
  useEffect(() => {
    setDrillStack([]);
  }, [open, index, baseCard?.name]);

  // Reset face, large fallback, copy badge, prints drawer, and details scroll position when displayed card changes
  useEffect(() => {
    setBackFace(false);
    setFrontLargeFailed(false);
    setBackLargeFailed(false);
    setNameCopied(false);
    setPrintsOpen(false);
    setPrints([]);
    setPrintsLoading(false);
    setPrintsError("");
    setRulingsOpen(false);
    setRulings(null);
    setRulingsLoading(false);
    setRulingsError("");
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (detailsRef.current) detailsRef.current.scrollTop = 0;
  }, [card?.name]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    []
  );

  // Lazy fetch all printings from Scryfall only when user opens the Prints drawer
  useEffect(() => {
    if (!open || !printsOpen || !card?.name) return;
    const ctrl = new AbortController();
    setPrintsLoading(true);
    setPrintsError("");
    fetchCardPrintings(card.name, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted) setPrints(list);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setPrintsError(err instanceof Error ? err.message : "Could not load printings.");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setPrintsLoading(false);
      });
    return () => ctrl.abort();
  }, [open, printsOpen, card?.name]);

  // Lazy fetch official Scryfall rulings only when user opens Official Rulings
  useEffect(() => {
    if (!open || !rulingsOpen || !card?.id || rulings !== null) return;
    const ctrl = new AbortController();
    setRulingsLoading(true);
    setRulingsError("");
    fetchCardRulings(card.id, ctrl.signal)
      .then((list) => {
        if (!ctrl.signal.aborted) setRulings(list);
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setRulingsError(err instanceof Error ? err.message : "Could not load rulings.");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setRulingsLoading(false);
      });
    return () => ctrl.abort();
  }, [open, rulingsOpen, card?.id, rulings]);

  // Fetch inline Similar Cards directly inside the card overview (debounced & race-safe)
  useEffect(() => {
    if (!open || !card?.name || !fetchSimilarCards) {
      setSimilarCards([]);
      setSimilarLoading(false);
      return;
    }
    let cancelled = false;
    setSimilarLoading(true);
    const timer = setTimeout(async () => {
      try {
        const hits = await fetchSimilarCards(card.name);
        if (!cancelled) {
          setSimilarCards(hits);
        }
      } catch {
        if (!cancelled) setSimilarCards([]);
      } finally {
        if (!cancelled) setSimilarLoading(false);
      }
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, card?.name, fetchSimilarCards]);

  // Only show card-back placeholders for Similar Cards if loading genuinely takes >180ms
  useEffect(() => {
    if (!similarLoading || similarCards.length > 0) {
      setShowSimilarBacks(false);
      return;
    }
    const timer = setTimeout(() => setShowSimilarBacks(true), 180);
    return () => clearTimeout(timer);
  }, [similarLoading, similarCards.length]);

  // Close zoom lightbox if main dialog closes
  useEffect(() => {
    if (!open) setZoomOpen(false);
  }, [open]);

  // Sync note whenever modal opens or card / saved triage note changes
  useEffect(() => {
    const nextReason = rec?.reason || "";
    noteCancelRef.current = false;
    setNote(nextReason);
    setNoteOpen(Boolean(nextReason.trim()));
  }, [open, card?.name, rec?.reason]);

  // Preload neighboring high-res card images
  useEffect(() => {
    if (!open || !cards.length) return;
    for (const neighbor of [cards[index - 1], cards[index + 1]]) {
      if (neighbor?.image_url) {
        const img = new Image();
        img.src = largeImageUrl(neighbor.image_url) || neighbor.image_url;
      }
    }
  }, [open, cards, index]);

  // Modal keyboard shortcuts: Left/Right, D for deck, S/K to save, Z to toggle zoom, F to flip double-faced cards
  useEffect(() => {
    if (!open || !card) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.key === "ArrowLeft" && !zoomOpen) {
        if (drillStack.length > 0) {
          e.preventDefault();
          setDrillStack((s) => s.slice(0, -1));
        } else if (index > 0) {
          e.preventDefault();
          onIndexChange(index - 1);
        }
      } else if (e.key === "ArrowRight" && drillStack.length === 0 && index < cards.length - 1 && !zoomOpen) {
        e.preventDefault();
        onIndexChange(index + 1);
      } else if ((e.key.toLowerCase() === "s" || e.key.toLowerCase() === "k") && !zoomOpen) {
        e.preventDefault();
        onDecide(card, "keep", { toggleOff: true });
      } else if (e.key.toLowerCase() === "d" && !zoomOpen) {
        const isIn = Boolean(deckCardKeys?.has(cardKey(card.name)));
        const isCmd = Boolean(commanderKeys?.has(cardKey(card.name)));
        if (isIn && !isCmd && onRemoveFromDeck) {
          e.preventDefault();
          onRemoveFromDeck(card);
        } else if (!isIn && onAddToDeck) {
          e.preventDefault();
          onAddToDeck(card);
        }
      } else if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        setZoomOpen((z) => !z);
      } else if (e.key.toLowerCase() === "f" && (card.back_image_url || preferredPrint?.(card.name)?.back)) {
        e.preventDefault();
        setBackFace((b) => !b);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [
    open,
    card,
    index,
    cards.length,
    drillStack.length,
    zoomOpen,
    deckCardKeys,
    commanderKeys,
    onIndexChange,
    onDecide,
    onAddToDeck,
    onRemoveFromDeck,
    preferredPrint,
  ]);

  if (!card) return null;

  const activePrint = preferredPrint?.(card.name) ?? null;
  const activeSfId = activePrint?.id || card.id;
  const sfUrl = activeSfId
    ? `https://scryfall.com/card/${activeSfId}`
    : `https://scryfall.com/search?q=${encodeURIComponent(`!"${card.name}"`)}`;
  const edhrecSlug = slugifyCardName(card.name);
  const edhrecUrl = edhrecSlug
    ? `https://edhrec.com/cards/${edhrecSlug}`
    : `https://edhrec.com/search?q=${encodeURIComponent(card.name)}`;
  const spellbookUrl = `https://commanderspellbook.com/search/?q=${encodeURIComponent(`"${card.name}"`)}`;
  const frontName = card.name.split(" // ")[0];
  const cardmarketUrl = `https://www.cardmarket.com/en/Magic/Products/Search?searchString=${encodeURIComponent(frontName)}`;
  const tcgplayerUrl = `https://www.tcgplayer.com/search/magic/product?productLineName=magic&q=${encodeURIComponent(frontName)}&view=grid`;

  const externalLinks = [
    { label: "Scryfall", href: sfUrl },
    { label: "EDHREC", href: edhrecUrl },
    { label: "Spellbook", href: spellbookUrl },
    { label: "Cardmarket", href: cardmarketUrl },
    { label: "TCGplayer", href: tcgplayerUrl },
  ];

  const inActiveDeck = Boolean(deckCardKeys?.has(cardKey(card.name)));
  const isCommander = Boolean(commanderKeys?.has(cardKey(card.name)));
  const priceLabel = formatCardPrice(card, currency);
  const rarityLabel = card.rarity ? card.rarity.charAt(0).toUpperCase() + card.rarity.slice(1) : "";
  const metaBits = [
    card.type_line,
    card.stats,
    rarityLabel,
    priceLabel,
    card.edhrec_rank ? `EDHREC #${card.edhrec_rank.toLocaleString()}` : "",
    card.released_at
      ? card.is_new_release
        ? `First printed ${card.released_at.slice(0, 4)}`
        : `Latest print ${card.released_at.slice(0, 4)}`
      : "",
  ].filter(Boolean);

  const hasExplainPanel = Boolean(
    card.why &&
      (card.why.signal_source ||
        (card.why.top_deckmates && card.why.top_deckmates.length > 0) ||
        (card.why.shared_tags && card.why.shared_tags.length > 0))
  );

  const scoreBits: string[] = [];
  const whyMatch = formatChannelSummary(card.channel_groups);
  if (whyMatch && !hasExplainPanel) scoreBits.push(`Matched via: ${whyMatch}`);
  if (card.sim != null) scoreBits.push(`Similarity: ${(card.sim * 100).toFixed(0)}%`);
  if (card.is_sleeper) {
    scoreBits.push(
      card.edhrec_rank
        ? `AI sleeper pick: EDHREC #${card.edhrec_rank.toLocaleString()} (outside top 3,500 staples) — matched by ScryLens AI to your full 99 instead of EDHREC popularity`
        : "AI sleeper pick: unranked on EDHREC (outside top 3,500 staples) — matched by ScryLens AI to your full 99 instead of EDHREC popularity"
    );
  }
  if (card.is_new_release && card.released_at) {
    scoreBits.push(
      `New in ${card.released_at.slice(0, 4)}: matched by ScryLens AI from rules text before EDHREC decklists catch up`
    );
  }
  const edhMeta = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);
  if (edhMeta) {
    const decksBit = card.edhrec_num_decks ? ` (${card.edhrec_num_decks.toLocaleString()} decks)` : "";
    scoreBits.push(`${edhMeta}${decksBit}`);
  }

  const frontBaseImg = activePrint?.front || card.image_url || "";
  const backBaseImg = (activePrint ? activePrint.back : card.back_image_url) || "";
  const frontImgSrc = !frontLargeFailed && frontBaseImg ? largeImageUrl(frontBaseImg) || frontBaseImg : frontBaseImg;
  const backImgSrc = !backLargeFailed && backBaseImg ? largeImageUrl(backBaseImg) || backBaseImg : backBaseImg;
  const hasBackFace = Boolean(backImgSrc);

  const isInsideSonner = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest("[data-sonner-toaster]"));

  return (
    <>
      <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
        <DialogContent
          onOpenAutoFocus={(e) => e.preventDefault()}
          onEscapeKeyDown={(e) => {
            if (noteInputRef.current && document.activeElement === noteInputRef.current) {
              e.preventDefault();
              noteCancelRef.current = true;
              const saved = rec?.reason || "";
              setNote(saved);
              if (!saved.trim()) setNoteOpen(false);
              noteInputRef.current.blur();
              return;
            }
            if (zoomOpen) {
              e.preventDefault();
              setZoomOpen(false);
            } else if (drillStack.length > 0) {
              e.preventDefault();
              setDrillStack((s) => s.slice(0, -1));
            }
          }}
          onPointerDownOutside={(e) => {
            if (isInsideSonner(e.target) || zoomOpen) e.preventDefault();
          }}
          onInteractOutside={(e) => {
            if (isInsideSonner(e.target) || zoomOpen) e.preventDefault();
          }}
          // Fixed-height grid so Next/Prev buttons NEVER shift vertically or horizontally regardless of text length or viewport height!
          className="grid h-[min(90dvh,780px)] w-[96vw] max-w-5xl grid-rows-[minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-5xl"
        >
          {/* Main two-column body (bounded height so short screens never clip Zoom/Flip buttons!) */}
          <div className="grid min-h-0 grid-cols-1 overflow-y-auto md:grid-cols-[minmax(300px,420px)_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
            {/* Left column: responsive crisp high-res card art with animated 3D flip + Prints picker + external links */}
            <div className="flex min-h-0 flex-col items-center justify-center gap-3 border-b bg-muted/20 p-4 md:border-r md:border-b-0 md:p-5">
              {frontImgSrc && (
                <div
                  className={cn(
                    "flex min-h-0 w-full flex-1 items-center justify-center transition-[max-width] duration-200",
                    printsOpen ? "max-w-[300px] md:max-w-[340px]" : "max-w-[340px] md:max-w-[385px]"
                  )}
                >
                  <FlipCardArt
                    key={`${card.name}-${activePrint?.id || "default"}`}
                    name={card.name}
                    frontUrl={frontImgSrc}
                    backUrl={hasBackFace ? backImgSrc : null}
                    flipped={backFace}
                    sizing="intrinsic"
                    imgLoading="eager"
                    ringClass="border border-border/80 shadow-lg"
                    buttonClassName="cursor-zoom-in"
                    clickTitle="Click to zoom full-size card (Z)"
                    onClick={() => setZoomOpen(true)}
                    onFrontError={() => {
                      if (!frontLargeFailed) setFrontLargeFailed(true);
                    }}
                    onBackError={() => {
                      if (!backLargeFailed) setBackLargeFailed(true);
                    }}
                  >
                    <div
                      className={cn(
                        CARD_OVERLAY_BAR_BASE_CLS,
                        "flex-row items-center justify-center px-3 [@media(pointer:coarse)]:translate-y-0 [@media(pointer:coarse)]:opacity-100"
                      )}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          setZoomOpen(true);
                        }}
                        className={cn("pointer-events-auto h-7 gap-1.5 px-2.5 text-[11px] font-medium", CARD_GLASS_BTN_CLS)}
                      >
                        <ZoomIn className="size-3.5" />
                        Zoom
                      </Button>
                      {hasBackFace && (
                        <CardFlipButton
                          cardName={card.name}
                          flipped={backFace}
                          onToggleFlip={() => setBackFace((b) => !b)}
                          layout="label"
                          title="Flip double-faced card (F)"
                          className="pointer-events-auto"
                        />
                      )}
                    </div>
                  </FlipCardArt>
                </div>
              )}

              {/* External links + On-demand Prints Switcher docked cleanly beneath card artwork */}
              <div className="w-full max-w-[385px] shrink-0 space-y-2 pt-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    {printsOpen
                      ? `Select art / printing${prints.length ? ` (${prints.length})` : ""}${
                          /basic land/i.test(card.type_line) ? " · applies to all copies" : ""
                        }`
                      : "Open card on"}
                  </span>
                  <div className="flex items-center gap-1">
                    {printsOpen && prints.length > 1 && onSelectPrinting && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => {
                          let best = prints[0];
                          let bestVal = Infinity;
                          for (const p of prints) {
                            const v = currency === "usd" ? p.price_usd : p.price_eur;
                            if (v != null && v > 0 && v < bestVal) {
                              bestVal = v;
                              best = p;
                            }
                          }
                          if (best) {
                            setFrontLargeFailed(false);
                            setBackLargeFailed(false);
                            onSelectPrinting(card.name, {
                              id: best.id,
                              set: best.set,
                              collector_number: best.collector_number,
                              front: best.front,
                              back: best.back,
                            });
                            toast.success(`Selected cheapest printing (${best.set})`);
                          }
                        }}
                        className="h-6 px-1.5 text-[10px]"
                      >
                        Cheapest
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant={printsOpen ? "secondary" : "ghost"}
                      size="xs"
                      onClick={() => setPrintsOpen((o) => !o)}
                      className="h-6 gap-1 px-2 text-[11px]"
                    >
                      <Images className="size-3" />
                      {printsOpen ? "Done" : activePrint ? `Print: ${activePrint.set}` : "Prints"}
                    </Button>
                  </div>
                </div>

                {printsOpen ? (
                  <div className="rounded-lg border bg-background/80 p-2">
                    {printsLoading ? (
                      <div className="flex items-center justify-center gap-1.5 py-4 text-xs text-muted-foreground">
                        <Loader2 className="size-3.5 animate-spin" />
                        Loading Scryfall printings…
                      </div>
                    ) : printsError ? (
                      <p className="py-2 text-center text-xs text-destructive dark:text-rose-400">{printsError}</p>
                    ) : prints.length === 0 ? (
                      <p className="py-2 text-center text-xs text-muted-foreground">No alternate printings found.</p>
                    ) : (
                      <div className="flex gap-2 overflow-x-auto pb-1">
                        {prints.map((p) => {
                          const isSelected = (activePrint?.id || card.id) === p.id;
                          const pPrice = formatCardPrice(p, currency);
                          return (
                            <button
                              key={p.id}
                              type="button"
                              onClick={() => {
                                setFrontLargeFailed(false);
                                setBackLargeFailed(false);
                                onSelectPrinting?.(card.name, {
                                  id: p.id,
                                  set: p.set,
                                  collector_number: p.collector_number,
                                  front: p.front,
                                  back: p.back,
                                });
                              }}
                              title={`${p.set_name} (${p.set} #${p.collector_number}, ${p.released_at.slice(0, 4)})${pPrice ? ` · ${pPrice}` : ""}`}
                              className={cn(
                                "flex w-16 shrink-0 flex-col items-center gap-1 rounded-md p-1 transition-colors",
                                isSelected ? "bg-primary/15 ring-1 ring-primary" : "hover:bg-accent"
                              )}
                            >
                              <div className={cn("aspect-[488/680] w-full overflow-hidden bg-[#14110f]", MTG_CARD_RADIUS_CLS)}>
                                <CardArtworkImg
                                  src={smallImageUrl(p.front) || p.front}
                                  alt={`${card.name} (${p.set})`}
                                  loading="lazy"
                                  imgClassName="h-full w-full scale-[1.015] object-cover"
                                />
                              </div>
                              <span className="font-mono text-[10px] font-semibold leading-none text-foreground">
                                {p.set}
                              </span>
                              <span className="text-[9px] leading-none text-muted-foreground">
                                {pPrice || p.released_at.slice(0, 4)}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    {externalLinks.map((link) => (
                      <Button
                        key={link.label}
                        type="button"
                        variant="outline"
                        size="xs"
                        asChild
                        className="h-7 gap-1 px-2 text-[11px]"
                      >
                        <a href={link.href} target="_blank" rel="noopener noreferrer">
                          {link.label}
                          <ExternalLink className="size-2.5 text-muted-foreground" />
                        </a>
                      </Button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Right column: independently scrollable details (resets scrollTop on card change) */}
            <div ref={detailsRef} className="flex min-h-0 flex-col gap-3.5 p-5 md:overflow-y-auto">
              {drillStack.length > 0 && baseCard && (
                <div className="-mt-1 flex items-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setDrillStack((st) => st.slice(0, -1))}
                    className="-ml-2 h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <ArrowLeft className="size-3.5" />
                    Back to {drillStack.length > 1 ? drillStack[drillStack.length - 2].name : baseCard.name}
                  </Button>
                </div>
              )}
              <DialogHeader className="min-w-0 space-y-1 text-left">
                <DialogTitle className="flex flex-wrap items-center gap-2 pr-8 text-xl leading-tight">
                  <button
                    type="button"
                    onClick={async () => {
                      if (await copyToClipboard(card.name)) {
                        setNameCopied(true);
                        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
                        copyTimerRef.current = setTimeout(() => setNameCopied(false), 1600);
                        toast.success(`Copied "${card.name}"`);
                      }
                    }}
                    title="Click to copy card name"
                    aria-label={`Copy card name: ${card.name}`}
                    className="group/copy inline-flex cursor-pointer items-center gap-1.5 rounded-md text-left transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span>{card.name}</span>
                    {nameCopied ? (
                      <Check className="size-4 shrink-0 text-emerald-500" />
                    ) : (
                      <Copy className="size-3.5 shrink-0 text-muted-foreground/50 transition-colors group-hover/copy:text-primary" />
                    )}
                  </button>
                  <ManaSymbols text={card.mana_cost} className="text-base" />
                  {inActiveDeck && (
                    <CardSignalBadge tone="inDeck" appearance="surface" className="px-2 py-0.5 text-[11px]">
                      {isCommander ? "Commander" : "In your deck"}
                    </CardSignalBadge>
                  )}
                  {ownedQty(collection, card.name) > 0 && (
                    <CardSignalBadge
                      tone="inDeck"
                      appearance="surface"
                      title="Owned in your imported local collection"
                      className="px-2 py-0.5 text-[11px]"
                    >
                      ✓ Owned ×{ownedQty(collection, card.name)}
                    </CardSignalBadge>
                  )}
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground">
                  {metaBits.join(" · ")}
                </DialogDescription>
              </DialogHeader>

              {/* Unified Deck + Save + Set Commander + Note toolbar */}
              <div className="flex flex-col gap-2 rounded-lg border bg-muted/35 p-2.5">
                <div className="flex w-full flex-wrap items-center gap-1.5">
                  <DeckToggleButton
                    card={card}
                    inDeck={inActiveDeck}
                    isCommander={isCommander}
                    onAddToDeck={onAddToDeck}
                    onRemoveFromDeck={onRemoveFromDeck}
                    verbose
                    className="h-8 px-2.5"
                  />
                  <SaveCardButton
                    card={card}
                    isSaved={isSaved}
                    onToggleSave={(c) => onDecide(c, "keep", { toggleOff: true })}
                    className="h-8 shrink-0 px-2.5"
                  />
                  {card.can_be_commander && onToggleCommanderWishlist && (() => {
                    const wished = Boolean(isCommanderWishlisted?.(card.name));
                    return (
                      <Button
                        type="button"
                        variant={wished ? "secondary" : "outline"}
                        size="sm"
                        onClick={() => onToggleCommanderWishlist(card)}
                        title={
                          wished
                            ? `Remove ${card.name} from Commanders to Build wishlist`
                            : `Save ${card.name} to Commanders to Build wishlist on Home`
                        }
                        className={cn(
                          "h-8 shrink-0 gap-1.5 px-2.5 text-xs",
                          wished && "border-rose-500/50 bg-rose-500/15 text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                        )}
                      >
                        <Heart className={cn("size-3.5", wished && "fill-current")} />
                        {wished ? "Wishlisted" : "Wishlist"}
                      </Button>
                    );
                  })()}
                  {!inActiveDeck && onSwapCard && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        onClose();
                        onSwapCard(card);
                      }}
                      title={`Compare ${card.name} side-by-side against cards to cut in your 99`}
                      className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
                    >
                      <ArrowLeftRight className="size-3.5 text-primary" />
                      Swap…
                    </Button>
                  )}
                  {onFindCheaper &&
                    ((currency === "usd" ? card.price_usd : card.price_eur) ?? 0) >= 3 && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          onClose();
                          onFindCheaper(card);
                        }}
                        title={`Find mechanically similar budget alternatives under ${currency === "usd" ? "$2" : "€2"}`}
                        className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
                      >
                        <Coins className="size-3.5 text-amber-500" />
                        Cheaper Alt
                      </Button>
                    )}
                  {inActiveDeck && !isCommander && onSetCardTag && (
                    <Popover
                      open={tagPopoverOpen}
                      onOpenChange={(nextOpen) => {
                        setTagPopoverOpen(nextOpen);
                        if (nextOpen) setTagDraft(getCardTag?.(card.name) || "");
                      }}
                    >
                      <PopoverTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          title="Assign a custom Moxfield #Tag category to this card"
                          className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
                        >
                          <Tag className="size-3.5" />
                          {getCardTag?.(card.name) ? `#${getCardTag(card.name)}` : "Tag"}
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="start" className="w-60 space-y-2 p-2.5 text-xs">
                        <div className="font-medium text-foreground">Deck category tag</div>
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            onSetCardTag(card.name, tagDraft.trim());
                            setTagPopoverOpen(false);
                          }}
                          className="flex gap-1"
                        >
                          <Input
                            value={tagDraft}
                            onChange={(e) => setTagDraft(e.target.value)}
                            placeholder="e.g. Ramp, Wincon…"
                            className="h-7 text-xs"
                          />
                          <Button type="submit" size="xs" className="h-7 px-2 text-xs">
                            Save
                          </Button>
                        </form>
                        <div className="flex flex-wrap gap-1">
                          {QUICK_DECK_TAGS.map((t) => (
                            <Button
                              key={t}
                              type="button"
                              variant="secondary"
                              size="xs"
                              onClick={() => {
                                onSetCardTag(card.name, t);
                                setTagPopoverOpen(false);
                              }}
                              className="h-6 px-2 text-[11px]"
                            >
                              #{t}
                            </Button>
                          ))}
                          {getCardTag?.(card.name) && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              onClick={() => {
                                onSetCardTag(card.name, "");
                                setTagPopoverOpen(false);
                              }}
                              className="h-6 px-2 text-[11px] text-destructive"
                            >
                              Clear
                            </Button>
                          )}
                        </div>
                      </PopoverContent>
                    </Popover>
                  )}
                  {card.can_be_commander && !isCommander && onSetAsCommander && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onSetAsCommander(card)}
                      title={`Set ${card.name} as your deck's Commander`}
                      className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
                    >
                      <Crown className="size-3.5 text-amber-500" />
                      Set as Commander
                    </Button>
                  )}
                  {!noteOpen && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setNoteOpen(true)}
                      className="ml-auto h-8 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                    >
                      + Note
                    </Button>
                  )}
                </div>
                {noteOpen && (
                  <Input
                    key={card.name}
                    ref={noteInputRef}
                    type="text"
                    value={note}
                    autoFocus={!rec?.reason?.trim()}
                    placeholder="Personal note about this card (Enter to save, Esc to cancel)…"
                    onChange={(e) => setNote(e.target.value)}
                    onBlur={() => {
                      if (noteCancelRef.current) {
                        noteCancelRef.current = false;
                        return;
                      }
                      const trimmed = note.trim();
                      const saved = (rec?.reason || "").trim();
                      if (trimmed !== saved && (trimmed.length > 0 || Boolean(rec))) {
                        onDecide(card, rec?.decision && rec.decision !== "reject" ? rec.decision : "keep", {
                          reason: trimmed,
                          toggleOff: false,
                        });
                      }
                      if (!trimmed) setNoteOpen(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const trimmed = note.trim();
                        const saved = (rec?.reason || "").trim();
                        if (trimmed !== saved && (trimmed.length > 0 || Boolean(rec))) {
                          onDecide(card, rec?.decision && rec.decision !== "reject" ? rec.decision : "keep", {
                            reason: trimmed,
                            toggleOff: false,
                          });
                          toast.success(trimmed ? "Saved note." : "Cleared note.");
                        }
                        noteCancelRef.current = true;
                        if (!trimmed) setNoteOpen(false);
                        e.currentTarget.blur();
                      }
                    }}
                    className="h-8 w-full text-xs"
                  />
                )}
              </div>

              {/* ScryLens v4 Explainability ("Why ScryLens picked this card") */}
              {hasExplainPanel && card.why && (
                  <div className="space-y-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/[0.06] px-3 py-2.5 text-xs">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Sparkles className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span className="font-semibold text-foreground">Why ScryLens v4 picked this</span>
                      {card.why.signal_source && (
                        <CardSignalBadge
                          tone={
                            card.why.signal_source === "your_99"
                              ? "inDeck"
                              : card.why.signal_source === "commander"
                              ? "saved"
                              : "sleeper"
                          }
                          appearance="surface"
                        >
                          {card.why.signal_source === "your_99"
                            ? "Matches your 99"
                            : card.why.signal_source === "commander"
                            ? "Commander staple"
                            : "Commander + your 99"}
                        </CardSignalBadge>
                      )}
                    </div>
                    {card.why.top_deckmates && card.why.top_deckmates.length > 0 && (
                      <div className="text-muted-foreground">
                        Strongest synergy with{" "}
                        {card.why.top_deckmates.map((mate, mi) => (
                          <span key={mate}>
                            {mi > 0 && (mi === card.why!.top_deckmates!.length - 1 ? " & " : ", ")}
                            <CardName
                              name={mate}
                              onInspect={onInspectDeckmate ? () => onInspectDeckmate(mate) : undefined}
                              className="font-medium text-foreground"
                            />
                          </span>
                        ))}
                      </div>
                    )}
                    {card.why.shared_tags && card.why.shared_tags.length > 0 && (
                      <div className="text-[11px] text-muted-foreground">
                        Shared themes:{" "}
                        <span className="font-medium text-foreground/90">
                          {card.why.shared_tags.map((slug) => slug.replace(/-/g, " ")).join(" · ")}
                        </span>
                      </div>
                    )}
                  </div>
                )}

              {/* Oracle Text */}
              <div className="rounded-lg border bg-background/70 p-3.5">
                <OracleText text={card.oracle} className="text-sm leading-relaxed" />
              </div>

              {/* Tags (hover any tag for its Scryfall description + card count) */}
              {card.functional_tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {card.functional_tags.map((slug) => (
                    <FunctionalTagBadge
                      key={slug}
                      slug={slug}
                      label={`+ ${slug}`}
                      variant="secondary"
                      className="font-mono hover:bg-accent"
                      onClick={() => {
                        onClose();
                        onAddTag(slug);
                      }}
                    />
                  ))}
                </div>
              )}

              {scoreBits.length > 0 && (
                <p className="text-xs text-muted-foreground">{scoreBits.join(" · ")}</p>
              )}

              {/* Lazy On-Demand Official Scryfall Rulings */}
              {card.id && card.id.length >= 32 && (
                <div className="rounded-lg border border-border/70 bg-muted/20">
                  <button
                    type="button"
                    onClick={() => setRulingsOpen((o) => !o)}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground hover:bg-muted/40"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <BookOpen className="size-3.5 text-primary" />
                      Official Rulings
                      {rulings !== null && (
                        <span className="font-mono text-[11px] text-muted-foreground">({rulings.length})</span>
                      )}
                    </span>
                    <ChevronDown
                      className={cn(
                        "size-3.5 text-muted-foreground transition-transform",
                        rulingsOpen && "rotate-180"
                      )}
                    />
                  </button>
                  {rulingsOpen && (
                    <div className="space-y-2 border-t border-border/60 px-3 py-2.5 text-xs">
                      {rulingsLoading ? (
                        <div className="flex items-center gap-1.5 text-muted-foreground">
                          <Loader2 className="size-3.5 animate-spin" />
                          Loading Gatherer / Scryfall rulings…
                        </div>
                      ) : rulingsError ? (
                        <p className="text-destructive dark:text-rose-400">{rulingsError}</p>
                      ) : !rulings || rulings.length === 0 ? (
                        <p className="text-muted-foreground">No special rulings recorded for this card.</p>
                      ) : (
                        <ul className="space-y-2">
                          {rulings.map((r, ri) => (
                            <li key={`${r.published_at}-${ri}`} className="space-y-0.5 border-b border-border/40 pb-2 last:border-b-0 last:pb-0">
                              <OracleText text={r.comment} className="text-xs leading-relaxed text-foreground/95" />
                              <div className="font-mono text-[10px] text-muted-foreground">
                                {r.published_at} · {r.source === "scryfall" ? "Scryfall" : "WotC Gatherer"}
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Inline Similar Cards directly inside the card overview */}
              {fetchSimilarCards && (
                <div className="space-y-2 border-t border-border/60 pt-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Sparkles className="size-3.5 text-primary" />
                      <span>Similar Cards</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        preview?.hidePreview();
                        onClose();
                        onSimilar(card.name);
                      }}
                      className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      Browse all in grid
                      <ChevronRight className="size-3" />
                    </Button>
                  </div>

                  {similarLoading && similarCards.length === 0 ? (
                    showSimilarBacks ? (
                      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                        {Array.from({ length: 4 }).map((_, i) => (
                          <MtgCardBack key={i} loading className="ring-1 ring-border/60" />
                        ))}
                      </div>
                    ) : (
                      <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
                        {Array.from({ length: 4 }).map((_, i) => (
                          <div key={i} className="aspect-[488/680] w-full" />
                        ))}
                      </div>
                    )
                  ) : similarCards.length > 0 ? (
                    <div
                      className={cn(
                        "grid grid-cols-3 gap-2 sm:grid-cols-4",
                        similarLoading && "opacity-60 transition-opacity"
                      )}
                    >
                      {similarCards.slice(0, 8).map((simCard) => {
                        const simThumb = smallImageUrl(simCard.image_url) || simCard.image_url || "";
                        const simInDeck = Boolean(deckCardKeys?.has(cardKey(simCard.name)));
                        const simRec = getRecord(simCard.name);
                        const simSaved = Boolean(simRec && (simRec.decision === "keep" || simRec.decision === "spare"));
                        return (
                          <button
                            key={simCard.name}
                            type="button"
                            onClick={() => {
                              preview?.hidePreview();
                              setDrillStack((st) => [...st, simCard]);
                            }}
                            onPointerEnter={(e) => {
                              if (e.pointerType !== "touch") {
                                preview?.showPreview(
                                  simCard.name,
                                  e.currentTarget.getBoundingClientRect(),
                                  simCard.image_url
                                );
                              }
                            }}
                            onPointerLeave={() => preview?.hidePreview()}
                            aria-label={`Inspect similar card ${simCard.name}`}
                            className={cn(
                              "group relative aspect-[488/680] w-full overflow-hidden bg-[#14110f] text-left transition-all duration-150 hover:-translate-y-0.5 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                              MTG_CARD_RADIUS_CLS,
                              simSaved ? CARD_SAVED_RING_CLS : "ring-1 ring-border/75 hover:ring-ring/75"
                            )}
                          >
                            <CardArtworkImg
                              src={simThumb}
                              alt={simCard.name}
                              loading="lazy"
                              imgClassName="h-full w-full scale-[1.01] object-cover"
                              fallback={
                                <span className="flex h-full w-full items-center justify-center bg-muted p-2 text-center text-[11px] font-medium text-muted-foreground">
                                  {simCard.name}
                                </span>
                              }
                            />
                            {(simCard.sim != null || simInDeck) && (
                              <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-wrap items-end gap-1 bg-gradient-to-t from-black/85 via-black/40 to-transparent px-1.5 pb-1 pt-4">
                                {simCard.sim != null && (
                                  <CardSignalBadge tone="sim" appearance="glass" className="px-1 py-0 text-[9px]">
                                    {Math.round(simCard.sim * 100)}%
                                  </CardSignalBadge>
                                )}
                                {simInDeck && (
                                  <CardSignalBadge tone="inDeck" appearance="glass" className="px-1 py-0 text-[9px]">
                                    In Deck
                                  </CardSignalBadge>
                                )}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-muted-foreground">No close matches found in your deck's colors.</p>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Permanent 3-column fixed-height footer: Prev (left), tabular counter (center), Next (right) NEVER shift */}
          {cards.length > 1 && (
            <div className="grid h-14 shrink-0 grid-cols-[1fr_auto_1fr] items-center border-t bg-muted/40 px-4 sm:px-5">
              <div className="flex justify-start">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={index === 0}
                  onClick={() => onIndexChange(index - 1)}
                  className="h-8 w-24 gap-1 text-xs"
                >
                  <ChevronLeft className="size-4" />
                  Previous
                </Button>
              </div>
              <span className="whitespace-nowrap px-2 text-center text-xs font-medium text-muted-foreground tabular-nums">
                {index + 1} / {cards.length}
                <span className="hidden sm:inline">
                  {" "}· ← / → · S Save · Z Zoom{hasBackFace ? " · F Flip" : ""}
                </span>
              </span>
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={index >= cards.length - 1}
                  onClick={() => onIndexChange(index + 1)}
                  className="h-8 w-24 gap-1 text-xs"
                >
                  Next
                  <ChevronRight className="size-4" />
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* Portaled full-viewport high-resolution zoom dialog (never clipped by parent dialog; Escape closes ONLY zoom!) */}
      {frontImgSrc && (
        <Dialog open={open && zoomOpen} onOpenChange={setZoomOpen}>
          <DialogContent
            showCloseButton={false}
            className="flex max-h-[96dvh] w-auto max-w-[96vw] flex-col items-center justify-center gap-3 border-0 bg-transparent p-2 shadow-none sm:max-w-[96vw]"
          >
            <DialogHeader className="sr-only">
              <DialogTitle>{card.name} full-size zoom</DialogTitle>
              <DialogDescription>High-resolution card artwork view</DialogDescription>
            </DialogHeader>
            <FlipCardArt
              key={`zoom-${card.name}-${activePrint?.id || "default"}`}
              name={card.name}
              frontUrl={frontImgSrc}
              backUrl={hasBackFace ? backImgSrc : null}
              flipped={backFace}
              sizing="intrinsic"
              imgLoading="eager"
              ringClass="border border-white/15 shadow-2xl"
              sizerClassName="max-h-[85dvh] w-auto max-w-[92vw]"
              buttonClassName="cursor-zoom-out"
              clickTitle="Close zoom"
              onClick={() => setZoomOpen(false)}
              onFrontError={() => {
                if (!frontLargeFailed) setFrontLargeFailed(true);
              }}
              onBackError={() => {
                if (!backLargeFailed) setBackLargeFailed(true);
              }}
            >
              <div
                className={cn(
                  CARD_OVERLAY_BAR_BASE_CLS,
                  "flex-row items-center justify-center gap-2 px-4 pb-3 [@media(pointer:coarse)]:translate-y-0 [@media(pointer:coarse)]:opacity-100"
                )}
              >
                {hasBackFace && (
                  <CardFlipButton
                    cardName={card.name}
                    flipped={backFace}
                    onToggleFlip={() => setBackFace((b) => !b)}
                    layout="label"
                    label="Flip Face (F)"
                    title="Flip double-faced card (F)"
                    className="pointer-events-auto h-8 px-3 text-xs"
                  />
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    setZoomOpen(false);
                  }}
                  className={cn("pointer-events-auto h-8 gap-1.5 px-3 text-xs", CARD_GLASS_BTN_CLS)}
                >
                  <X className="size-3.5" />
                  Close Zoom (Esc)
                </Button>
              </div>
            </FlipCardArt>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
