import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, ExternalLink, Sparkles, X, ZoomIn } from "lucide-react";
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
import { Input } from "@/components/ui/input";
import {
  CARD_GLASS_BTN_CLS,
  CARD_OVERLAY_BAR_BASE_CLS,
  CardFlipButton,
  FlipCardArt,
  SaveCardButton,
} from "@/components/CardVisuals";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import { cardKey, copyToClipboard, formatChannelSummary, largeImageUrl } from "@/lib/deckCodec";
import { formatEdhrecBadge, slugifyCardName } from "@/lib/edhrec";
import type { CardHit, TriageDecision, TriageRecord } from "@/lib/types";
import { cn } from "@/lib/utils";

interface CardDetailModalProps {
  open: boolean;
  cards: CardHit[];
  index: number;
  deckCardKeys?: Set<string>;
  onIndexChange: (next: number) => void;
  onClose: () => void;
  getRecord: (name: string) => TriageRecord | undefined;
  onDecide: (card: CardHit, decision: TriageDecision, opts?: { reason?: string; toggleOff?: boolean }) => void;
  onAddTag: (slug: string) => void;
  onSimilar: (cardName: string) => void;
}

export function CardDetailModal({
  open,
  cards,
  index,
  deckCardKeys,
  onIndexChange,
  onClose,
  getRecord,
  onDecide,
  onAddTag,
  onSimilar,
}: CardDetailModalProps) {
  const card = cards[index];
  const [backFace, setBackFace] = useState(false);
  const [frontLargeFailed, setFrontLargeFailed] = useState(false);
  const [backLargeFailed, setBackLargeFailed] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const detailsRef = useRef<HTMLDivElement | null>(null);

  const rec = card ? getRecord(card.name) : undefined;
  const isSaved = Boolean(rec && rec.decision !== "reject");
  const [note, setNote] = useState(rec?.reason || "");

  // Reset face, large fallback, and details scroll position when stepping across cards
  useEffect(() => {
    setBackFace(false);
    setFrontLargeFailed(false);
    setBackLargeFailed(false);
    if (detailsRef.current) detailsRef.current.scrollTop = 0;
  }, [card?.name]);

  // Close zoom lightbox if main dialog closes
  useEffect(() => {
    if (!open) setZoomOpen(false);
  }, [open]);

  // Sync note whenever card or saved triage note changes
  useEffect(() => {
    setNote(rec?.reason || "");
  }, [card?.name, rec?.reason]);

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

  // Modal keyboard shortcuts: Left/Right, S/K to save, Z to toggle zoom, F to flip double-faced cards
  useEffect(() => {
    if (!open || !card) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.key === "ArrowLeft" && index > 0 && !zoomOpen) {
        e.preventDefault();
        onIndexChange(index - 1);
      } else if (e.key === "ArrowRight" && index < cards.length - 1 && !zoomOpen) {
        e.preventDefault();
        onIndexChange(index + 1);
      } else if ((e.key.toLowerCase() === "s" || e.key.toLowerCase() === "k") && !zoomOpen) {
        e.preventDefault();
        onDecide(card, "keep", { toggleOff: true });
      } else if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        setZoomOpen((z) => !z);
      } else if (e.key.toLowerCase() === "f" && card.back_image_url) {
        e.preventDefault();
        setBackFace((b) => !b);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [open, card, index, cards.length, zoomOpen, onIndexChange, onDecide]);

  if (!card) return null;

  const sfUrl = card.id
    ? `https://scryfall.com/card/${card.id}`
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
  const metaBits = [
    card.type_line,
    card.stats,
    card.edhrec_rank ? `EDHREC Popularity #${card.edhrec_rank.toLocaleString()}` : "",
    card.released_at
      ? card.is_new_release
        ? `First printed ${card.released_at.slice(0, 4)}`
        : `Latest print ${card.released_at.slice(0, 4)}`
      : "",
  ].filter(Boolean);

  const scoreBits: string[] = [];
  const whyMatch = formatChannelSummary(card.channel_groups);
  if (whyMatch) scoreBits.push(`Why it matched: ${whyMatch}`);
  if (card.sim != null) scoreBits.push(`Similarity: ${(card.sim * 100).toFixed(0)}%`);
  if (card.is_sleeper) {
    scoreBits.push(
      card.edhrec_rank
        ? `AI sleeper pick: EDHREC #${card.edhrec_rank.toLocaleString()} (outside top 3,500 staples) — matched by Synergy-192 to your full 99 instead of EDHREC popularity`
        : "AI sleeper pick: unranked on EDHREC (outside top 3,500 staples) — matched by Synergy-192 to your full 99 instead of EDHREC popularity"
    );
  }
  if (card.is_new_release && card.released_at) {
    scoreBits.push(
      `New in ${card.released_at.slice(0, 4)}: matched by Synergy-192 from rules text before EDHREC decklists catch up`
    );
  }
  const edhMeta = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);
  if (edhMeta) {
    const decksBit = card.edhrec_num_decks ? ` (${card.edhrec_num_decks.toLocaleString()} decks)` : "";
    scoreBits.push(`${edhMeta}${decksBit}`);
  }

  const frontBaseImg = card.image_url || "";
  const backBaseImg = card.back_image_url || "";
  const frontImgSrc = !frontLargeFailed && frontBaseImg ? largeImageUrl(frontBaseImg) || frontBaseImg : frontBaseImg;
  const backImgSrc = !backLargeFailed && backBaseImg ? largeImageUrl(backBaseImg) || backBaseImg : backBaseImg;
  const hasBackFace = Boolean(backImgSrc);

  const isInsideSonner = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest("[data-sonner-toaster]"));

  return (
    <>
      <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
        <DialogContent
          onEscapeKeyDown={(e) => {
            if (zoomOpen) {
              e.preventDefault();
              setZoomOpen(false);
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
            {/* Left column: responsive crisp high-res card art with animated 3D flip + minimalist hover controls */}
            <div className="flex min-h-0 flex-col items-center justify-center gap-2.5 border-b bg-muted/20 p-4 md:border-r md:border-b-0 md:p-5">
              {frontImgSrc && (
                <div className="flex min-h-0 max-h-full w-full max-w-[340px] flex-1 items-center justify-center md:max-w-[385px]">
                  <FlipCardArt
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
                        "flex-row items-center justify-center rounded-b-xl px-3 [@media(pointer:coarse)]:translate-y-0 [@media(pointer:coarse)]:opacity-100"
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
            </div>

            {/* Right column: independently scrollable details (resets scrollTop on card change) */}
            <div ref={detailsRef} className="flex min-h-0 flex-col gap-3.5 p-5 md:overflow-y-auto">
              <DialogHeader className="min-w-0 space-y-1 text-left">
                <DialogTitle className="flex flex-wrap items-center gap-2 pr-8 text-xl leading-tight">
                  <span>{card.name}</span>
                  <ManaSymbols text={card.mana_cost} className="text-base" />
                  {inActiveDeck && (
                    <Badge
                      variant="outline"
                      className="border-emerald-500/50 bg-emerald-500/15 px-2 py-0 text-[11px] font-medium text-emerald-700 dark:text-emerald-300"
                    >
                      In your deck
                    </Badge>
                  )}
                </DialogTitle>
                <DialogDescription className="text-xs text-muted-foreground">
                  {metaBits.join(" · ")}
                </DialogDescription>
              </DialogHeader>

              {/* Simple Save + Note */}
              <div className="flex flex-col gap-2 rounded-lg border bg-muted/35 p-2.5 sm:flex-row sm:items-center">
                <SaveCardButton
                  card={card}
                  isSaved={isSaved}
                  onToggleSave={(c) => onDecide(c, "keep", { toggleOff: true })}
                  className="h-8 shrink-0 px-3"
                />
                <Input
                  type="text"
                  value={note}
                  placeholder="Optional personal note about this card…"
                  onChange={(e) => setNote(e.target.value)}
                  onBlur={() => {
                    if (note !== (rec?.reason || "")) {
                      onDecide(card, rec?.decision && rec.decision !== "reject" ? rec.decision : "keep", {
                        reason: note,
                        toggleOff: false,
                      });
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      onDecide(card, rec?.decision && rec.decision !== "reject" ? rec.decision : "keep", {
                        reason: note,
                        toggleOff: false,
                      });
                      toast.success("Saved note.");
                    }
                  }}
                  className="h-8 flex-1 text-xs"
                />
              </div>

              {/* Oracle Text */}
              <div className="rounded-lg border bg-background/70 p-3.5">
                <OracleText text={card.oracle} className="text-sm leading-relaxed" />
              </div>

              {/* Tags */}
              {card.functional_tags.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {card.functional_tags.map((slug) => (
                    <Badge
                      key={slug}
                      variant="secondary"
                      asChild
                      className="cursor-pointer font-mono text-[11px] hover:bg-accent"
                    >
                      <button
                        type="button"
                        title={`Filter Discover by tag "${slug}"`}
                        onClick={() => {
                          onClose();
                          onAddTag(slug);
                        }}
                      >
                        + {slug}
                      </button>
                    </Badge>
                  ))}
                </div>
              )}

              {scoreBits.length > 0 && (
                <p className="text-xs text-muted-foreground">{scoreBits.join(" · ")}</p>
              )}

              {/* Quick actions & external links */}
              <div className="mt-auto space-y-2.5 pt-2">
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onSimilar(card.name);
                    }}
                    className="gap-1.5"
                  >
                    <Sparkles className="size-3.5" />
                    Find Similar
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={async () => {
                      if (await copyToClipboard(card.name)) toast.success(`Copied "${card.name}"`);
                    }}
                    className="gap-1.5"
                  >
                    <Copy className="size-3.5" />
                    Copy Name
                  </Button>
                </div>

                <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                  <div className="text-[11px] font-medium text-muted-foreground">Open card on</div>
                  <div className="flex flex-wrap gap-1.5">
                    {externalLinks.map((link) => (
                      <Button
                        key={link.label}
                        type="button"
                        variant="outline"
                        size="sm"
                        asChild
                        className="h-7 gap-1 px-2 text-xs"
                      >
                        <a href={link.href} target="_blank" rel="noopener noreferrer">
                          {link.label}
                          <ExternalLink className="size-3 text-muted-foreground" />
                        </a>
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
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
              name={card.name}
              frontUrl={frontImgSrc}
              backUrl={hasBackFace ? backImgSrc : null}
              flipped={backFace}
              sizing="intrinsic"
              imgLoading="eager"
              roundedClass="rounded-2xl"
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
                  "flex-row items-center justify-center gap-2 rounded-b-2xl px-4 pb-3 [@media(pointer:coarse)]:translate-y-0 [@media(pointer:coarse)]:opacity-100"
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
