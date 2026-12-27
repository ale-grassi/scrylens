import { memo, useState } from "react";
import { RotateCw, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ManaSymbols, OracleText } from "@/components/ManaText";
import { cardKey, formatChannelSummary, smallImageUrl } from "@/lib/deckCodec";
import { formatEdhrecBadge } from "@/lib/edhrec";
import type { CardHit, TriageDecision, TriageRecord, ViewMode } from "@/lib/types";
import { cn } from "@/lib/utils";

interface DecisionButtonsProps {
  card: CardHit;
  currentDecision?: TriageDecision;
  compact?: boolean;
  onDecide: (card: CardHit, decision: TriageDecision) => void;
}

export function DecisionButtons({
  card,
  currentDecision,
  compact = false,
  responsiveCompact = false,
  onDecide,
}: DecisionButtonsProps & { responsiveCompact?: boolean }) {
  const buttons: { id: TriageDecision; shortLabel: string; fullLabel: string; title: string; activeCls: string }[] = [
    {
      id: "keep",
      shortLabel: "K",
      fullLabel: "Keep",
      title: "Keep",
      activeCls:
        "border-emerald-500/70 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 hover:text-emerald-800 dark:text-emerald-400 dark:hover:text-emerald-300",
    },
    {
      id: "spare",
      shortLabel: "S",
      fullLabel: "Spare",
      title: "Spare / Maybe",
      activeCls:
        "border-amber-500/70 bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 hover:text-amber-800 dark:text-amber-400 dark:hover:text-amber-300",
    },
    {
      id: "reject",
      shortLabel: "R",
      fullLabel: "Reject",
      title: "Reject",
      activeCls:
        "border-rose-500/70 bg-rose-500/15 text-rose-700 hover:bg-rose-500/25 hover:text-rose-800 dark:text-rose-400 dark:hover:text-rose-300",
    },
  ];

  return (
    <>
      {buttons.map((b) => {
        const isOn = currentDecision === b.id;
        return (
          <Button
            key={b.id}
            type="button"
            variant="outline"
            size="sm"
            title={b.title}
            aria-label={`${b.title} ${card.name}`}
            aria-pressed={isOn}
            data-dec={b.id}
            onClick={(e) => {
              e.stopPropagation();
              onDecide(card, b.id);
            }}
            className={cn(
              "h-7 min-w-0 px-1.5 text-xs font-medium",
              isOn ? b.activeCls : "text-muted-foreground hover:text-foreground"
            )}
          >
            {compact ? (
              b.shortLabel
            ) : responsiveCompact ? (
              <>
                <span className="hidden xl:inline">{b.fullLabel}</span>
                <span className="xl:hidden">{b.shortLabel}</span>
              </>
            ) : (
              b.fullLabel
            )}
          </Button>
        );
      })}
    </>
  );
}

function GridCardTile({
  card,
  index,
  decision,
  onOpen,
  onSimilar,
  onDecide,
}: {
  card: CardHit;
  index: number;
  decision?: TriageDecision;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onDecide: (card: CardHit, decision: TriageDecision) => void;
}) {
  const [back, setBack] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);

  const imgSrc = back && card.back_image_url ? card.back_image_url : card.image_url || "";
  const subBits = [card.type_line.split(" — ")[0]];
  if (card.stats) subBits.push(card.stats);
  if (card.edhrec_rank) subBits.push(`#${card.edhrec_rank.toLocaleString()}`);
  const matchLabel = formatChannelSummary(card.channel_groups);
  const edhBadge = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);

  return (
    <Card
      data-card-key={cardKey(card.name)}
      className="group flex flex-col gap-0 overflow-hidden border-border/80 bg-card p-0 transition-all duration-150 hover:-translate-y-0.5 hover:border-ring/60 hover:shadow-lg motion-reduce:hover:translate-y-0"
    >
      <button
        type="button"
        aria-label={`Inspect ${card.name}`}
        onClick={(e) => onOpen(index, e.currentTarget)}
        className="relative aspect-[488/680] w-full overflow-hidden bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {imgSrc && !imgFailed ? (
          <img
            src={imgSrc}
            alt={card.name}
            loading={index >= 10 ? "lazy" : "eager"}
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

      <div className="flex flex-1 flex-col gap-1.5 p-2.5 sm:p-3">
        <div className="flex items-start justify-between gap-1.5">
          <button
            type="button"
            onClick={(e) => onOpen(index, e.currentTarget)}
            className="card-name-btn text-left text-xs font-semibold leading-snug text-foreground hover:text-primary hover:underline sm:text-sm"
          >
            {card.name}
          </button>
          <ManaSymbols text={card.mana_cost} className="shrink-0 text-sm" />
        </div>

        <div className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
          <span className="truncate">{subBits.join(" · ")}</span>
          {card.back_image_url && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              title="Flip double-faced card"
              onClick={(e) => {
                e.stopPropagation();
                setImgFailed(false);
                setBack((b) => !b);
              }}
              className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
            >
              <RotateCw className="size-3" />
              Flip
            </Button>
          )}
        </div>

        <div className="flex flex-wrap gap-1">
          {matchLabel && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
              {matchLabel}
            </Badge>
          )}
          {card.sim != null && (
            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-medium">
              Sim {Math.round(card.sim * 100)}%
            </Badge>
          )}
          {edhBadge && (
            <Badge
              variant="outline"
              className="border-violet-500/40 bg-violet-500/10 px-1.5 py-0 text-[10px] text-violet-700 dark:text-violet-300"
            >
              {edhBadge}
            </Badge>
          )}
          {card.game_changer && (
            <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">
              GC
            </Badge>
          )}
          {card.is_new_release && (
            <Badge
              variant="outline"
              className="border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-400"
            >
              NEW {card.released_at.slice(0, 4)}
            </Badge>
          )}
          {card.is_sleeper && (
            <Badge
              variant="outline"
              className="border-sky-500/40 bg-sky-500/10 px-1.5 py-0 text-[10px] text-sky-700 dark:text-sky-400"
            >
              SLEEPER
            </Badge>
          )}
          {card.two_card_combo_with && card.two_card_combo_with.length > 0 && (
            <Badge
              variant="outline"
              title={`Completes a known 2-card Spellbook combo with: ${card.two_card_combo_with.join(", ")}`}
              className="border-amber-500/50 bg-amber-500/15 px-1.5 py-0 text-[10px] text-amber-800 dark:text-amber-300"
            >
              2-card w/ {card.two_card_combo_with[0].split(",")[0].split(" // ")[0]}
            </Badge>
          )}
        </div>

        <div className="mt-auto hidden grid-cols-4 gap-1 pt-1.5 sm:grid">
          <Button
            type="button"
            variant="outline"
            size="sm"
            title="Find similar cards"
            onClick={(e) => {
              e.stopPropagation();
              onSimilar(card.name);
            }}
            className="h-7 min-w-0 px-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            Sim
          </Button>
          <DecisionButtons card={card} currentDecision={decision} responsiveCompact onDecide={onDecide} />
        </div>
      </div>
    </Card>
  );
}

function ListCardRow({
  card,
  index,
  decision,
  onOpen,
  onSimilar,
  onDecide,
  onAddTag,
}: {
  card: CardHit;
  index: number;
  decision?: TriageDecision;
  onOpen: (index: number, trigger: HTMLElement | null) => void;
  onSimilar: (cardName: string) => void;
  onDecide: (card: CardHit, decision: TriageDecision) => void;
  onAddTag: (slug: string) => void;
}) {
  const thumb = smallImageUrl(card.image_url) || card.image_url || "";
  const metaBits = [card.type_line];
  if (card.stats) metaBits.push(card.stats);
  if (card.edhrec_rank) metaBits.push(`#${card.edhrec_rank.toLocaleString()}`);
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
        onClick={(e) => onOpen(index, e.currentTarget)}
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
            onClick={(e) => onOpen(index, e.currentTarget)}
            className="card-name-btn text-left text-sm font-semibold text-foreground hover:underline"
          >
            {card.name}
          </button>
          <ManaSymbols text={card.mana_cost} className="text-sm" />
          <span className="text-xs text-muted-foreground">{metaBits.join(" · ")}</span>
          {card.game_changer && <Badge variant="destructive" className="px-1.5 py-0 text-[10px]">GC</Badge>}
          {card.is_new_release && (
            <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 px-1.5 py-0 text-[10px] text-emerald-700 dark:text-emerald-400">
              NEW {card.released_at.slice(0, 4)}
            </Badge>
          )}
          {card.is_sleeper && (
            <Badge variant="outline" className="border-sky-500/40 bg-sky-500/10 px-1.5 py-0 text-[10px] text-sky-700 dark:text-sky-400">
              SLEEPER
            </Badge>
          )}
          {matchLabel && <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">{matchLabel}</Badge>}
          {edhBadge && (
            <Badge
              variant="outline"
              className="border-violet-500/40 bg-violet-500/10 px-1.5 py-0 text-[10px] text-violet-700 dark:text-violet-300"
            >
              {edhBadge}
            </Badge>
          )}
          {card.two_card_combo_with && card.two_card_combo_with.length > 0 && (
            <Badge
              variant="outline"
              title={`Completes a known 2-card Spellbook combo with: ${card.two_card_combo_with.join(", ")}`}
              className="border-amber-500/50 bg-amber-500/15 px-1.5 py-0 text-[10px] text-amber-800 dark:text-amber-300"
            >
              2-card w/ {card.two_card_combo_with[0].split(",")[0].split(" // ")[0]}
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
                title={`Add tag filter: ${slug}`}
                className="rounded border border-border bg-secondary/70 px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground hover:border-ring hover:text-foreground"
              >
                {slug}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="col-span-2 flex flex-row items-center gap-1.5 sm:col-span-1 sm:w-32 sm:flex-col sm:items-stretch">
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
        <div className="grid grid-cols-3 gap-1">
          <DecisionButtons card={card} currentDecision={decision} compact onDecide={onDecide} />
        </div>
      </div>
    </Card>
  );
}

export function CardGridSkeleton({ count = 10 }: { count?: number }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
      {Array.from({ length: count }).map((_, i) => (
        <Card key={i} className="overflow-hidden border-border/60 p-0">
          <Skeleton className="aspect-[488/680] w-full rounded-none" />
          <div className="space-y-2 p-3">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-3 w-1/2" />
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
  onOpen,
  onSimilar,
  onDecide,
  onAddTag,
  emptyState,
}: {
  cards: CardHit[];
  viewMode: ViewMode;
  getRecord: (name: string) => TriageRecord | undefined;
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

  if (viewMode === "list") {
    return (
      <div className="flex flex-col gap-2">
        {cards.map((card, idx) => (
          <ListCardRow
            key={`${card.idx}-${card.name}`}
            card={card}
            index={idx}
            decision={getRecord(card.name)?.decision}
            onOpen={onOpen}
            onSimilar={onSimilar}
            onDecide={onDecide}
            onAddTag={onAddTag}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 sm:gap-3.5 md:grid-cols-4 lg:grid-cols-5">
      {cards.map((card, idx) => (
        <GridCardTile
          key={`${card.idx}-${card.name}`}
          card={card}
          index={idx}
          decision={getRecord(card.name)?.decision}
          onOpen={onOpen}
          onSimilar={onSimilar}
          onDecide={onDecide}
        />
      ))}
    </div>
  );
});
