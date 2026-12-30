import { memo, useState } from "react";
import { Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCardPreview } from "@/components/CardHoverPreview";
import {
  CARD_GLASS_BTN_CLS,
  CARD_OVERLAY_BAR_BASE_CLS,
  CARD_RESTING_STRIP_CLS,
  CardFlipButton,
  CardSignalBadges,
  DeckToggleButton,
  FlipCardArt,
  hasCardSignalBadges,
  SaveCardButton,
} from "@/components/CardVisuals";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import { cardKey, formatChannelSummary, smallImageUrl } from "@/lib/deckCodec";
import type { CardHit, TriageDecision, TriageRecord, ViewMode } from "@/lib/types";
import { cn } from "@/lib/utils";

export { SaveCardButton };

/** Unified responsive full-width grid for readable card images across Discover and Decklist Visual view. */
export const UNIFIED_CARD_GRID_CLS =
  "grid grid-cols-2 gap-3.5 sm:grid-cols-[repeat(auto-fill,minmax(240px,1fr))]";

/**
 * Unified full-bleed MTG card tile shared across BOTH Find Upgrades and Decklist Grid view.
 * Always exposes the same 3 core controls on hover: Similar, Save, and +Deck / -Deck (+ Flip on DFCs).
 */
export function GridCardTile({
  card,
  index,
  isSaved,
  inDeck,
  hideInDeckBadge = false,
  isCommander = false,
  qty,
  customTag,
  onOpen,
  onSimilar,
  onToggleSave,
  onAddToDeck,
  onRemoveFromDeck,
}: {
  card: CardHit;
  index: number;
  isSaved: boolean;
  inDeck: boolean;
  hideInDeckBadge?: boolean;
  isCommander?: boolean;
  qty?: number;
  customTag?: string;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onToggleSave: (card: CardHit) => void;
  onAddToDeck?: (card: CardHit) => void;
  onRemoveFromDeck?: (card: CardHit) => void;
}) {
  const [back, setBack] = useState(false);

  const hasBackFace = Boolean(card.back_image_url);
  const hasSignalBadges = hasCardSignalBadges(card, inDeck, {
    qty,
    customTag,
    hideInDeck: hideInDeckBadge,
  });
  const hasRestingSignals = hasSignalBadges || isSaved;

  return (
    <FlipCardArt
      name={card.name}
      frontUrl={card.image_url}
      backUrl={card.back_image_url}
      flipped={back}
      sizing="aspect"
      imgLoading={index >= 12 ? "lazy" : "eager"}
      dataCardKey={cardKey(card.name)}
      buttonClassName="card-name-btn"
      ringClass={
        isSaved
          ? "ring-2 ring-emerald-500/90 shadow-md group-hover:shadow-xl"
          : "ring-1 ring-border/75 shadow-sm group-hover:ring-ring/75 group-hover:shadow-xl"
      }
      onClick={(e) => onOpen(index, e.currentTarget)}
    >
      {/* Resting bottom-edge signals ONLY when high-signal metadata or Saved state exists */}
      {hasRestingSignals && (
        <div className={CARD_RESTING_STRIP_CLS}>
          <CardSignalBadges
            card={card}
            inDeck={inDeck}
            hideInDeck={hideInDeckBadge}
            qty={qty}
            customTag={customTag}
            isSaved={isSaved}
            includeSaved
            appearance="glass"
          />
        </div>
      )}

      {/* Hover / focus-visible glass overlay (completely hidden at rest!) */}
      <div className={CARD_OVERLAY_BAR_BASE_CLS}>
        {hasSignalBadges && (
          <div className="pointer-events-auto flex flex-wrap gap-1">
            <CardSignalBadges
              card={card}
              inDeck={inDeck}
              hideInDeck={hideInDeckBadge}
              qty={qty}
              customTag={customTag}
              appearance="glass"
            />
          </div>
        )}
        <div className="pointer-events-auto flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            title={`Find cards similar to ${card.name}`}
            aria-label={`Find cards similar to ${card.name}`}
            onClick={(e) => {
              e.stopPropagation();
              if (e.detail > 0) e.currentTarget.blur();
              onSimilar(card.name);
            }}
            className={cn("h-7 flex-1 gap-1 px-1.5 text-[11px] font-medium", CARD_GLASS_BTN_CLS)}
          >
            <Sparkles className="size-3" />
            <span>Similar</span>
          </Button>
          <SaveCardButton card={card} isSaved={isSaved} onToggleSave={onToggleSave} appearance="glass" />
          <DeckToggleButton
            card={card}
            inDeck={inDeck}
            isCommander={isCommander}
            onAddToDeck={onAddToDeck}
            onRemoveFromDeck={onRemoveFromDeck}
            appearance="glass"
          />
          {hasBackFace && (
            <CardFlipButton cardName={card.name} flipped={back} onToggleFlip={() => setBack((b) => !b)} layout="icon" />
          )}
        </div>
      </div>
    </FlipCardArt>
  );
}

export function ListCardRow({
  card,
  index,
  isSaved,
  inDeck,
  hideInDeckBadge = false,
  isCommander = false,
  qty,
  customTag,
  onOpen,
  onSimilar,
  onToggleSave,
  onAddToDeck,
  onRemoveFromDeck,
  onAddTag,
}: {
  card: CardHit;
  index: number;
  isSaved: boolean;
  inDeck: boolean;
  hideInDeckBadge?: boolean;
  isCommander?: boolean;
  qty?: number;
  customTag?: string;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onToggleSave: (card: CardHit) => void;
  onAddToDeck?: (card: CardHit) => void;
  onRemoveFromDeck?: (card: CardHit) => void;
  onAddTag: (slug: string) => void;
}) {
  const preview = useCardPreview();
  const thumb = smallImageUrl(card.image_url) || card.image_url || "";
  const metaBits = [card.type_line];
  if (card.stats) metaBits.push(card.stats);
  if (card.edhrec_rank) metaBits.push(`Rank #${card.edhrec_rank.toLocaleString()}`);
  const matchLabel = formatChannelSummary(card.channel_groups);

  return (
    <Card
      data-card-key={cardKey(card.name)}
      className="grid grid-cols-[52px_minmax(0,1fr)] gap-3 border-border/80 bg-card p-3 transition-colors hover:border-ring/60 sm:grid-cols-[56px_minmax(0,1fr)_auto]"
    >
      <button
        type="button"
        aria-label={`Inspect ${card.name}`}
        onClick={(e) => {
          preview?.hidePreview();
          onOpen(index, e.currentTarget);
        }}
        onPointerEnter={(e) => {
          if (e.pointerType !== "touch") {
            preview?.showPreview(card.name, e.currentTarget.getBoundingClientRect(), card.image_url);
          }
        }}
        onPointerLeave={() => preview?.hidePreview()}
        className="mtg-card-radius aspect-[488/680] w-14 overflow-hidden bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {thumb && (
          <img
            src={thumb}
            alt={card.name}
            loading={index >= 12 ? "lazy" : "eager"}
            decoding="async"
            className="h-full w-full scale-[1.015] object-cover"
          />
        )}
      </button>

      <div className="min-w-0 space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={(e) => {
              preview?.hidePreview();
              onOpen(index, e.currentTarget);
            }}
            onPointerEnter={(e) => {
              if (e.pointerType !== "touch") {
                preview?.showPreview(card.name, e.currentTarget.getBoundingClientRect(), card.image_url);
              }
            }}
            onPointerLeave={() => preview?.hidePreview()}
            className="card-name-btn text-left text-sm font-semibold text-foreground hover:underline"
          >
            {card.name}
          </button>
          <ManaSymbols text={card.mana_cost} className="text-sm" />
          <span className="text-xs text-muted-foreground">{metaBits.join(" · ")}</span>
          <CardSignalBadges
            card={card}
            inDeck={inDeck}
            hideInDeck={hideInDeckBadge}
            qty={qty}
            customTag={customTag}
            appearance="surface"
          />
          {matchLabel && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">{matchLabel}</Badge>}
        </div>

        <OracleText text={card.oracle} className="text-xs text-foreground/85 sm:text-sm" />

        {card.functional_tags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {card.functional_tags.slice(0, 5).map((slug) => (
              <Badge
                key={slug}
                variant="secondary"
                asChild
                className="cursor-pointer rounded border border-border px-1.5 py-0.5 text-[11px] font-normal text-muted-foreground hover:border-ring hover:text-foreground"
              >
                <button type="button" onClick={() => onAddTag(slug)} title={`Filter by category: ${slug}`}>
                  {slug.replace(/-/g, " ")}
                </button>
              </Badge>
            ))}
          </div>
        )}
      </div>

      <div className="col-span-2 flex flex-row items-center gap-1.5 sm:col-span-1 sm:w-32 sm:flex-col sm:items-stretch">
        <DeckToggleButton
          card={card}
          inDeck={inDeck}
          isCommander={isCommander}
          onAddToDeck={onAddToDeck}
          onRemoveFromDeck={onRemoveFromDeck}
        />
        <SaveCardButton card={card} isSaved={isSaved} onToggleSave={onToggleSave} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur();
            onSimilar(card.name);
          }}
          className="h-7 gap-1 text-xs"
        >
          <Sparkles className="size-3" />
          Similar
        </Button>
      </div>
    </Card>
  );
}

export function CardGridSkeleton({ count = 12 }: { count?: number }) {
  return (
    <div className={UNIFIED_CARD_GRID_CLS}>
      {Array.from({ length: count }).map((_, i) => (
        <Skeleton key={i} className="aspect-[488/680] w-full rounded-xl" />
      ))}
    </div>
  );
}

export const CardResultsView = memo(function CardResultsView({
  cards,
  viewMode,
  getRecord,
  deckCardKeys,
  commanderKeys,
  onOpen,
  onSimilar,
  onDecide,
  onAddToDeck,
  onRemoveFromDeck,
  onAddTag,
  emptyState,
}: {
  cards: CardHit[];
  viewMode: ViewMode;
  getRecord: (name: string) => TriageRecord | undefined;
  deckCardKeys?: Set<string>;
  commanderKeys?: Set<string>;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onDecide: (card: CardHit, decision: TriageDecision) => void;
  onAddToDeck?: (card: CardHit) => void;
  onRemoveFromDeck?: (card: CardHit) => void;
  onAddTag: (slug: string) => void;
  emptyState?: React.ReactNode;
}) {
  if (!cards.length) {
    return (
      <>
        {emptyState || (
          <Card className="border-dashed p-8 text-center text-sm text-muted-foreground">
            No matching cards found.
          </Card>
        )}
      </>
    );
  }

  const handleToggleSave = (card: CardHit) => onDecide(card, "keep");

  const isCardSaved = (name: string) => {
    const rec = getRecord(name);
    return Boolean(rec && (rec.decision === "keep" || rec.decision === "spare"));
  };

  if (viewMode === "list") {
    return (
      <div className="flex flex-col gap-2">
        {cards.map((card, idx) => (
          <ListCardRow
            key={`${card.idx}-${card.name}`}
            card={card}
            index={idx}
            isSaved={isCardSaved(card.name)}
            inDeck={Boolean(deckCardKeys?.has(cardKey(card.name)))}
            isCommander={Boolean(commanderKeys?.has(cardKey(card.name)))}
            onOpen={onOpen}
            onSimilar={onSimilar}
            onToggleSave={handleToggleSave}
            onAddToDeck={onAddToDeck}
            onRemoveFromDeck={onRemoveFromDeck}
            onAddTag={onAddTag}
          />
        ))}
      </div>
    );
  }

  return (
    <div className={UNIFIED_CARD_GRID_CLS}>
      {cards.map((card, idx) => (
        <GridCardTile
          key={`${card.idx}-${card.name}`}
          card={card}
          index={idx}
          isSaved={isCardSaved(card.name)}
          inDeck={Boolean(deckCardKeys?.has(cardKey(card.name)))}
          isCommander={Boolean(commanderKeys?.has(cardKey(card.name)))}
          onOpen={onOpen}
          onSimilar={onSimilar}
          onToggleSave={handleToggleSave}
          onAddToDeck={onAddToDeck}
          onRemoveFromDeck={onRemoveFromDeck}
        />
      ))}
    </div>
  );
});
