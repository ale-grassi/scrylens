import { memo, useState } from "react";
import { Bookmark, BookmarkCheck, RotateCw, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useCardPreview } from "@/components/CardHoverPreview";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import { cardKey, formatChannelSummary, smallImageUrl } from "@/lib/deckCodec";
import { formatEdhrecBadge } from "@/lib/edhrec";
import type { CardHit, TriageDecision, TriageRecord, ViewMode } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Unified responsive full-width grid for readable card images across Discover and My Deck Visual view. */
export const UNIFIED_CARD_GRID_CLS =
  "grid grid-cols-2 gap-3.5 sm:grid-cols-[repeat(auto-fill,minmax(240px,1fr))]";

interface SaveButtonProps {
  card: CardHit;
  isSaved: boolean;
  onToggleSave: (card: CardHit) => void;
  className?: string;
}

export function SaveCardButton({ card, isSaved, onToggleSave, className }: SaveButtonProps) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      title={isSaved ? `Remove ${card.name} from Saved` : `Save ${card.name} to your Saved list`}
      aria-label={isSaved ? `Remove ${card.name} from Saved` : `Save ${card.name}`}
      aria-pressed={isSaved}
      data-dec="keep"
      onClick={(e) => {
        e.stopPropagation();
        onToggleSave(card);
      }}
      className={cn(
        "h-7 gap-1 px-2 text-xs font-medium",
        isSaved
          ? "border-emerald-500/70 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 hover:text-emerald-800 dark:text-emerald-400 dark:hover:text-emerald-300"
          : "text-muted-foreground hover:text-foreground",
        className
      )}
    >
      {isSaved ? <BookmarkCheck className="size-3.5 shrink-0" /> : <Bookmark className="size-3.5 shrink-0" />}
      <span>{isSaved ? "Saved" : "Save"}</span>
    </Button>
  );
}

function edhrecTooltip(card: CardHit): string {
  const parts: string[] = [];
  if (card.edhrec_synergy != null && Number.isFinite(card.edhrec_synergy) && Math.round(card.edhrec_synergy) !== 0) {
    const r = Math.round(card.edhrec_synergy);
    parts.push(
      r > 0
        ? `Played ${r}% more often on this EDHREC page than in average decks of the same colors`
        : `Played ${Math.abs(r)}% less often on this EDHREC page than average`
    );
  }
  if (card.edhrec_num_decks && card.edhrec_num_decks > 0) {
    parts.push(`Seen in ${card.edhrec_num_decks.toLocaleString()} EDHREC decks`);
  }
  return parts.join(" · ") || "Live EDHREC.com community synergy";
}

function GridCardTile({
  card,
  index,
  isSaved,
  inDeck,
  onOpen,
  onSimilar,
  onToggleSave,
}: {
  card: CardHit;
  index: number;
  isSaved: boolean;
  inDeck: boolean;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onToggleSave: (card: CardHit) => void;
}) {
  const [back, setBack] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  const imgSrc = back && card.back_image_url ? card.back_image_url : card.image_url || "";
  const edhBadge = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);

  // Only render metadata that is NOT already printed on the card image itself
  const hasOverlayBadges = Boolean(
    inDeck ||
      card.sim != null ||
      edhBadge ||
      card.game_changer ||
      card.is_new_release ||
      card.is_sleeper ||
      (card.two_card_combo_with && card.two_card_combo_with.length > 0)
  );

  return (
    <Card
      data-card-key={cardKey(card.name)}
      className="group flex flex-col gap-0 overflow-hidden border-border/75 bg-card p-0 transition-all duration-150 hover:-translate-y-0.5 hover:border-ring/70 hover:shadow-lg motion-reduce:hover:translate-y-0"
    >
      {/* Full-bleed readable card image (no redundant card name / cost / P&T repeated underneath) */}
      <div className="relative aspect-[488/680] w-full overflow-hidden bg-muted">
        <button
          type="button"
          aria-label={`Inspect ${card.name}`}
          onClick={(e) => onOpen(index, e.currentTarget)}
          className="card-name-btn block h-full w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {imgSrc && !imgFailed ? (
            <img
              src={imgSrc}
              alt={card.name}
              loading={index >= 12 ? "lazy" : "eager"}
              decoding="async"
              onError={() => setImgFailed(true)}
              className="h-full w-full object-cover"
            />
          ) : (
            <span className="flex h-full w-full items-center justify-center p-4 text-center text-sm font-semibold text-muted-foreground">
              {card.name}
            </span>
          )}
        </button>

        {card.back_image_url && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            title="Flip double-faced card"
            onClick={(e) => {
              e.stopPropagation();
              setImgFailed(false);
              setBack((b) => !b);
            }}
            className="absolute right-2 top-2 h-7 gap-1 bg-background/90 px-2 text-[11px] shadow-md backdrop-blur-xs hover:bg-background"
          >
            <RotateCw className="size-3" />
            Flip
          </Button>
        )}
      </div>

      {/* Compact non-redundant signal strip + 1-row action buttons */}
      <div className="flex flex-col gap-1.5 p-2">
        {hasOverlayBadges && (
          <div className="flex flex-wrap gap-1">
            {inDeck && (
              <Badge
                variant="outline"
                title="Already in your loaded Commander deck"
                className="border-emerald-500/50 bg-emerald-500/15 px-1.5 py-0 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
              >
                In Deck
              </Badge>
            )}
            {card.sim != null && (
              <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
                {Math.round(card.sim * 100)}% similar
              </Badge>
            )}
            {edhBadge && (
              <Badge
                variant="outline"
                title={edhrecTooltip(card)}
                className="border-violet-500/40 bg-violet-500/10 px-1.5 py-0 text-[10px] text-violet-700 dark:text-violet-300"
              >
                {edhBadge}
              </Badge>
            )}
            {card.game_changer && (
              <Badge
                variant="destructive"
                title="Official Commander Game Changer (Bracket 3 allows up to 3; Bracket 4 allows up to 6)"
                className="px-1.5 py-0 text-[10px]"
              >
                Game Changer
              </Badge>
            )}
            {card.is_new_release && (
              <Badge
                variant="outline"
                title={`First-ever Magic printing in ${card.released_at.slice(0, 4)} (recently released, not a reprint)`}
                className="border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-400"
              >
                New card ({card.released_at.slice(0, 4)})
              </Badge>
            )}
            {card.is_sleeper && (
              <Badge
                variant="outline"
                title={
                  card.edhrec_rank
                    ? `Rarely played in Commander — EDHREC popularity rank #${card.edhrec_rank.toLocaleString()} (outside top 3,500 staples)`
                    : "Rarely played in Commander — unranked on EDHREC (outside top 3,500 staples)"
                }
                className="border-sky-500/40 bg-sky-500/10 px-1.5 py-0 text-[10px] text-sky-700 dark:text-sky-400"
              >
                Underplayed
              </Badge>
            )}
            {card.two_card_combo_with && card.two_card_combo_with.length > 0 && (
              <Badge
                variant="outline"
                title={`Completes a known 2-card Commander Spellbook combo with: ${card.two_card_combo_with.join(", ")}`}
                className="border-amber-500/50 bg-amber-500/15 px-1.5 py-0 text-[10px] text-amber-800 dark:text-amber-300"
              >
                2-card combo w/ {card.two_card_combo_with[0].split(",")[0].split(" // ")[0]}
              </Badge>
            )}
          </div>
        )}

        <div className="grid grid-cols-2 gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            title={`Find cards similar to ${card.name}`}
            aria-label={`Find cards similar to ${card.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onSimilar(card.name);
            }}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <Sparkles className="size-3 shrink-0" />
            <span>Similar</span>
          </Button>
          <SaveCardButton card={card} isSaved={isSaved} onToggleSave={onToggleSave} />
        </div>
      </div>
    </Card>
  );
}

function ListCardRow({
  card,
  index,
  isSaved,
  inDeck,
  onOpen,
  onSimilar,
  onToggleSave,
  onAddTag,
}: {
  card: CardHit;
  index: number;
  isSaved: boolean;
  inDeck: boolean;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onToggleSave: (card: CardHit) => void;
  onAddTag: (slug: string) => void;
}) {
  const preview = useCardPreview();
  const thumb = smallImageUrl(card.image_url) || card.image_url || "";
  const metaBits = [card.type_line];
  if (card.stats) metaBits.push(card.stats);
  if (card.edhrec_rank) metaBits.push(`Rank #${card.edhrec_rank.toLocaleString()}`);
  const matchLabel = formatChannelSummary(card.channel_groups);
  const edhBadge = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);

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
        className="aspect-[488/680] w-14 overflow-hidden rounded bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {thumb && (
          <img
            src={thumb}
            alt={card.name}
            loading={index >= 12 ? "lazy" : "eager"}
            decoding="async"
            className="h-full w-full object-cover"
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
          {inDeck && (
            <Badge
              variant="outline"
              title="Already in your loaded Commander deck"
              className="border-emerald-500/50 bg-emerald-500/15 px-1.5 py-0 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
            >
              In Deck
            </Badge>
          )}
          {card.game_changer && (
            <Badge
              variant="destructive"
              title="Official Commander Game Changer (Bracket 3 allows up to 3; Bracket 4 allows up to 6)"
              className="px-1.5 py-0 text-[10px]"
            >
              Game Changer
            </Badge>
          )}
          {card.is_new_release && (
            <Badge
              variant="outline"
              title={`First-ever Magic printing in ${card.released_at.slice(0, 4)} (recently released, not a reprint)`}
              className="border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-400"
            >
              New card ({card.released_at.slice(0, 4)})
            </Badge>
          )}
          {card.is_sleeper && (
            <Badge
              variant="outline"
              title={
                card.edhrec_rank
                  ? `Rarely played in Commander — EDHREC popularity rank #${card.edhrec_rank.toLocaleString()} (outside top 3,500 staples)`
                  : "Rarely played in Commander — unranked on EDHREC (outside top 3,500 staples)"
              }
              className="border-sky-500/40 bg-sky-500/10 px-1.5 py-0 text-[10px] text-sky-700 dark:text-sky-400"
            >
              Underplayed
            </Badge>
          )}
          {matchLabel && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">{matchLabel}</Badge>}
          {edhBadge && (
            <Badge
              variant="outline"
              title={edhrecTooltip(card)}
              className="border-violet-500/40 bg-violet-500/10 px-1.5 py-0 text-[10px] text-violet-700 dark:text-violet-300"
            >
              {edhBadge}
            </Badge>
          )}
          {card.two_card_combo_with && card.two_card_combo_with.length > 0 && (
            <Badge
              variant="outline"
              title={`Completes a known 2-card Commander Spellbook combo with: ${card.two_card_combo_with.join(", ")}`}
              className="border-amber-500/50 bg-amber-500/15 px-1.5 py-0 text-[10px] text-amber-800 dark:text-amber-300"
            >
              2-card combo w/ {card.two_card_combo_with[0].split(",")[0].split(" // ")[0]}
            </Badge>
          )}
        </div>

        <OracleText text={card.oracle} className="text-xs text-foreground/85 sm:text-sm" />

        {card.functional_tags.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {card.functional_tags.slice(0, 5).map((slug) => (
              <button
                key={slug}
                type="button"
                onClick={() => onAddTag(slug)}
                title={`Filter by category: ${slug}`}
                className="rounded border border-border bg-secondary/70 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:border-ring hover:text-foreground"
              >
                {slug.replace(/-/g, " ")}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="col-span-2 flex flex-row items-center gap-1.5 sm:col-span-1 sm:w-28 sm:flex-col sm:items-stretch">
        <SaveCardButton card={card} isSaved={isSaved} onToggleSave={onToggleSave} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onSimilar(card.name)}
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
        <Card key={i} className="overflow-hidden border-border/60 p-0">
          <Skeleton className="aspect-[488/680] w-full rounded-none" />
          <div className="grid grid-cols-2 gap-1.5 p-2">
            <Skeleton className="h-7 w-full" />
            <Skeleton className="h-7 w-full" />
          </div>
        </Card>
      ))}
    </div>
  );
}

export const CardResultsView = memo(function CardResultsView({
  cards,
  viewMode,
  getRecord,
  deckCardKeys,
  onOpen,
  onSimilar,
  onDecide,
  onAddTag,
  emptyState,
}: {
  cards: CardHit[];
  viewMode: ViewMode;
  getRecord: (name: string) => TriageRecord | undefined;
  deckCardKeys?: Set<string>;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onDecide: (card: CardHit, decision: TriageDecision) => void;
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
            onOpen={onOpen}
            onSimilar={onSimilar}
            onToggleSave={handleToggleSave}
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
          onOpen={onOpen}
          onSimilar={onSimilar}
          onToggleSave={handleToggleSave}
        />
      ))}
    </div>
  );
});
