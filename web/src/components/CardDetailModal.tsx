import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, Copy, ExternalLink, RotateCw, Sparkles } from "lucide-react";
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
import { SaveCardButton } from "@/components/CardGrid";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import { copyToClipboard, formatChannelSummary } from "@/lib/deckCodec";
import { formatEdhrecBadge, slugifyCardName } from "@/lib/edhrec";
import type { CardHit, TriageDecision, TriageRecord } from "@/lib/types";

interface CardDetailModalProps {
  open: boolean;
  cards: CardHit[];
  index: number;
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
  onIndexChange,
  onClose,
  getRecord,
  onDecide,
  onAddTag,
  onSimilar,
}: CardDetailModalProps) {
  const card = cards[index];
  const [backFace, setBackFace] = useState(false);

  const rec = card ? getRecord(card.name) : undefined;
  const [note, setNote] = useState(rec?.reason || "");

  // Reset face only when switching to a different card
  useEffect(() => {
    setBackFace(false);
  }, [card?.name]);

  // Sync note whenever card or saved triage note changes
  useEffect(() => {
    setNote(rec?.reason || "");
  }, [card?.name, rec?.reason]);

  // Preload neighboring card images
  useEffect(() => {
    if (!open || !cards.length) return;
    for (const neighbor of [cards[index - 1], cards[index + 1]]) {
      if (neighbor?.image_url) {
        const img = new Image();
        img.src = neighbor.image_url;
      }
    }
  }, [open, cards, index]);

  // Modal keyboard shortcuts: Left/Right, K/S/R (idempotent, ignore repeats & input focus)
  useEffect(() => {
    if (!open || !card) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;

      if (e.key === "ArrowLeft" && index > 0) {
        e.preventDefault();
        onIndexChange(index - 1);
      } else if (e.key === "ArrowRight" && index < cards.length - 1) {
        e.preventDefault();
        onIndexChange(index + 1);
      } else if (e.key.toLowerCase() === "s" || e.key.toLowerCase() === "k") {
        e.preventDefault();
        onDecide(card, "keep", { toggleOff: true });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, card, index, cards.length, onIndexChange, onDecide]);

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

  const metaBits = [
    card.type_line,
    card.stats,
    card.edhrec_rank ? `EDHREC #${card.edhrec_rank.toLocaleString()}` : "",
    card.released_at ? `Released ${card.released_at.slice(0, 4)}` : "",
  ].filter(Boolean);

  const scoreBits: string[] = [];
  const whyMatch = formatChannelSummary(card.channel_groups);
  if (whyMatch) scoreBits.push(`Why it matched: ${whyMatch}`);
  if (card.sim != null) scoreBits.push(`Similarity: ${(card.sim * 100).toFixed(0)}%`);
  if (card.is_sleeper) {
    scoreBits.push(
      card.edhrec_rank
        ? `Underplayed Gem: ranked #${card.edhrec_rank.toLocaleString()} on EDHREC (outside top 3,500 staples)`
        : "Underplayed Gem: unranked on EDHREC (outside top 3,500 staples)"
    );
  }
  const edhMeta = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);
  if (edhMeta) {
    const decksBit = card.edhrec_num_decks ? ` (${card.edhrec_num_decks.toLocaleString()} decks)` : "";
    scoreBits.push(`${edhMeta}${decksBit}`);
  }

  const imgSrc = backFace && card.back_image_url ? card.back_image_url : card.image_url || "";

  const isInsideSonner = (target: EventTarget | null) =>
    target instanceof Element && Boolean(target.closest("[data-sonner-toaster]"));

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent
        onPointerDownOutside={(e) => {
          if (isInsideSonner(e.target)) e.preventDefault();
        }}
        onInteractOutside={(e) => {
          if (isInsideSonner(e.target)) e.preventDefault();
        }}
        className="max-h-[92vh] max-w-3xl overflow-y-auto p-5 sm:max-w-3xl"
      >
        <div className="grid grid-cols-1 gap-5 sm:grid-cols-[260px_minmax(0,1fr)]">
          {/* Left column: card image + flip + Prev/Next */}
          <div className="mx-auto flex w-full max-w-[260px] flex-col gap-2">
            {imgSrc && (
              <img
                src={imgSrc}
                alt={card.name}
                className="aspect-[488/680] w-full rounded-lg border border-border/70 object-cover shadow-md"
              />
            )}
            {card.back_image_url && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setBackFace((b) => !b)}
                className="w-full gap-1.5"
              >
                <RotateCw className="size-3.5" />
                Flip Card Face
              </Button>
            )}
            {cards.length > 1 && (
              <div className="flex items-center justify-between gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={index === 0}
                  onClick={() => onIndexChange(index - 1)}
                  className="h-7 gap-1 px-2 text-xs"
                >
                  <ChevronLeft className="size-3.5" />
                  Prev
                </Button>
                <span className="text-xs text-muted-foreground">
                  {index + 1} / {cards.length}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={index >= cards.length - 1}
                  onClick={() => onIndexChange(index + 1)}
                  className="h-7 gap-1 px-2 text-xs"
                >
                  Next
                  <ChevronRight className="size-3.5" />
                </Button>
              </div>
            )}
          </div>

          {/* Right column: title, inline triage, oracle, tags, actions */}
          <div className="flex min-w-0 flex-col gap-3">
            <DialogHeader className="space-y-1 text-left">
              <DialogTitle className="flex flex-wrap items-center gap-2 pr-6 text-xl leading-tight">
                <span>{card.name}</span>
                <ManaSymbols text={card.mana_cost} className="text-base" />
              </DialogTitle>
              <DialogDescription className="text-xs text-muted-foreground">
                {metaBits.join(" · ")}
              </DialogDescription>
            </DialogHeader>

            {/* Simple Save + Note */}
            <div className="flex flex-col gap-2 rounded-lg border bg-muted/35 p-2.5 sm:flex-row sm:items-center">
              <SaveCardButton
                card={card}
                isSaved={Boolean(rec)}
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
                    onDecide(card, rec?.decision || "keep", { reason: note, toggleOff: false });
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    onDecide(card, rec?.decision || "keep", { reason: note, toggleOff: false });
                    toast.success("Saved note.");
                  }
                }}
                className="h-8 flex-1 text-xs"
              />
            </div>

            {/* Oracle Text */}
            <div className="rounded-lg border bg-background/70 p-3">
              <OracleText text={card.oracle} />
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

            {/* Footer actions & external links */}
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
      </DialogContent>
    </Dialog>
  );
}
