import { createContext, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Bookmark, BookmarkCheck, Crown, LayoutGrid, List, Minus, Plus, RotateCw, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatEdhrecBadge } from "@/lib/edhrec";
import { isCardOwned, useCollection } from "@/lib/collection";
import { type PreferredPrint, resolveCardArt } from "@/lib/preferredPrints";
import type { CardHit, TagItem, ViewMode } from "@/lib/types";
import { cn } from "@/lib/utils";

const PreferredPrintsContext = createContext<Record<string, PreferredPrint>>({});

export function PreferredPrintsProvider({
  prints,
  children,
}: {
  prints: Record<string, PreferredPrint>;
  children: ReactNode;
}) {
  return <PreferredPrintsContext.Provider value={prints}>{children}</PreferredPrintsContext.Provider>;
}

export function usePreferredPrints(): Record<string, PreferredPrint> {
  return useContext(PreferredPrintsContext);
}

export function useResolvedCardArt(card: {
  name: string;
  image_url?: string | null;
  back_image_url?: string | null;
}) {
  const prints = usePreferredPrints();
  return resolveCardArt(card, prints);
}

/** Matches official physical MTG / Scryfall card corner geometry at every size (clips baked-in white JPEG corners). */
export const MTG_CARD_RADIUS_CLS = "mtg-card-radius";

/** Shared translucent frosted-glass styling layered onto shadcn `<Button>` over card artwork. */
export const CARD_GLASS_BTN_CLS =
  "border border-white/20 bg-zinc-950/75 text-white shadow-sm backdrop-blur-md hover:border-white/35 hover:bg-white/20 hover:text-white dark:hover:bg-white/20 focus-visible:ring-white/75";

export const CARD_GLASS_BTN_SAVED_CLS =
  "border border-amber-400/70 bg-amber-500/90 text-zinc-950 shadow-sm backdrop-blur-md hover:bg-amber-400 hover:text-zinc-950 dark:hover:bg-amber-400 focus-visible:ring-white/75";

export const CARD_GLASS_BTN_ADD_CLS =
  "border border-emerald-400/70 bg-emerald-600/85 text-white shadow-sm backdrop-blur-md hover:border-emerald-300/80 hover:bg-emerald-500/90 hover:text-white dark:hover:bg-emerald-500/90 focus-visible:ring-white/75";

export const CARD_GLASS_BTN_REMOVE_CLS =
  "border border-rose-400/55 bg-rose-950/80 text-rose-100 shadow-sm backdrop-blur-md hover:border-rose-400/80 hover:bg-rose-600/90 hover:text-white dark:hover:bg-rose-600/90 focus-visible:ring-white/75";

/** Centralized Saved/Bookmarked card outline rings (gold — never collides with green Deck actions). */
export const CARD_SAVED_RING_CLS = "ring-2 ring-amber-400/90 shadow-md group-hover:shadow-xl";
export const CARD_SAVED_RING_SUBTLE_CLS = "ring-1 ring-amber-500/70";

/**
 * Hover/keyboard-focus-visible bottom overlay bar.
 * Uses `group-has-[:focus-visible]` instead of `group-focus-within` so mouse-clicking a button
 * never leaves the card stuck in hover state after the cursor moves away.
 */
export const CARD_OVERLAY_BAR_BASE_CLS =
  "pointer-events-none absolute inset-x-0 bottom-0 z-20 flex min-w-0 translate-y-1 flex-col gap-1.5 bg-gradient-to-t from-black/95 via-black/80 to-transparent px-3 pb-3 pt-10 opacity-0 transition-all duration-150 group-hover:translate-y-0 group-hover:opacity-100 group-has-[:focus-visible]:translate-y-0 group-has-[:focus-visible]:opacity-100 [@media(pointer:coarse)]:translate-y-0 [@media(pointer:coarse)]:opacity-100 sm:px-3.5 sm:pb-3.5";

export const CARD_RESTING_STRIP_CLS =
  "pointer-events-none absolute inset-x-0 bottom-0 z-10 flex min-w-0 flex-wrap items-end gap-1 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-3 pb-3 pt-5 transition-opacity duration-150 group-hover:opacity-0 group-has-[:focus-visible]:opacity-0 [@media(pointer:coarse)]:opacity-0 sm:px-3.5 sm:pb-3.5";

export type SemanticTone = "emerald" | "rose" | "amber" | "orange" | "sky" | "violet" | "fuchsia" | "neutral";

/** Single source of truth for tinted shadcn `<Badge>` surfaces across Grid, List, Decklist, Overview, Combos & Modal. */
export const SEMANTIC_SURFACE_CLS: Record<SemanticTone, string> = {
  emerald: "border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  rose: "border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300",
  amber: "border-amber-500/50 bg-amber-500/15 text-amber-800 dark:text-amber-300",
  orange: "border-orange-500/45 bg-orange-500/15 text-orange-700 dark:text-orange-300",
  sky: "border-sky-500/45 bg-sky-500/15 text-sky-800 dark:text-sky-300",
  violet: "border-violet-500/45 bg-violet-500/15 text-violet-700 dark:text-violet-300",
  fuchsia: "border-fuchsia-500/45 bg-fuchsia-500/15 text-fuchsia-700 dark:text-fuchsia-300",
  neutral: "border-border bg-secondary text-secondary-foreground",
};

/** Matching dark frosted-glass equivalents layered directly over MTG card artwork in Grid view. */
export const SEMANTIC_GLASS_CLS: Record<SemanticTone, string> = {
  emerald: "border-emerald-400/55 bg-emerald-950/85 text-emerald-200",
  rose: "border-rose-400/60 bg-rose-950/90 text-rose-200",
  amber: "border-amber-400/65 bg-amber-950/90 text-amber-200",
  orange: "border-orange-400/60 bg-orange-950/90 text-orange-200",
  sky: "border-sky-400/50 bg-sky-950/85 text-sky-200",
  violet: "border-violet-400/50 bg-violet-950/85 text-violet-200",
  fuchsia: "border-fuchsia-400/55 bg-fuchsia-950/85 text-fuchsia-200",
  neutral: "border-white/25 bg-zinc-950/85 text-zinc-100",
};

export type CardSignalTone =
  | "saved"
  | "inDeck"
  | "sim"
  | "edhrec"
  | "gameChanger"
  | "newRelease"
  | "sleeper"
  | "combo"
  | "neutral";

const SIGNAL_TO_SEMANTIC: Record<CardSignalTone, SemanticTone> = {
  saved: "amber",
  inDeck: "emerald",
  sim: "neutral",
  edhrec: "violet",
  gameChanger: "rose",
  newRelease: "fuchsia",
  sleeper: "sky",
  combo: "orange",
  neutral: "neutral",
};

export function edhrecTooltip(card: CardHit): string {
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

export function formatSleeperBadge(card: CardHit): string {
  return card.edhrec_rank
    ? `Rare · EDHREC #${card.edhrec_rank.toLocaleString()}`
    : "Rare · Unranked";
}

export function sleeperTooltip(card: CardHit): string {
  return card.edhrec_rank
    ? `AI sleeper find — EDHREC popularity rank #${card.edhrec_rank.toLocaleString()} (outside top 3,500 staples). ScryLens AI matched this card to your whole 99 even though EDHREC staple lists bury it.`
    : "AI sleeper find — unranked on EDHREC (outside top 3,500 staples). ScryLens AI matched this card to your whole 99 even though EDHREC rarely shows it.";
}

export function newReleaseTooltip(card: CardHit): string {
  const year = card.released_at.slice(0, 4);
  return `First-ever Magic printing in ${year} — matched by ScryLens AI from its rules text before EDHREC decklists catch up.`;
}

export function hasCardSignalBadges(
  card: CardHit,
  inDeck: boolean,
  opts: { qty?: number; customTag?: string; hideInDeck?: boolean; isOwned?: boolean } = {}
): boolean {
  const edhBadge = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);
  return Boolean(
    (!opts.hideInDeck && inDeck) ||
      opts.isOwned ||
      (opts.qty && opts.qty > 1) ||
      opts.customTag ||
      card.sim != null ||
      edhBadge ||
      card.game_changer ||
      card.is_new_release ||
      card.is_sleeper ||
      (card.two_card_combo_with && card.two_card_combo_with.length > 0) ||
      (card.guardrail_warnings && card.guardrail_warnings.length > 0)
  );
}

/** Centralized semantic badge built on shadcn `<Badge>` so Grid, List, Decklist, Overview & Modal never diverge. */
export function ToneBadge({
  tone,
  appearance = "surface",
  title,
  className,
  children,
}: {
  tone: SemanticTone;
  appearance?: "glass" | "surface";
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Badge
      variant="outline"
      title={title}
      className={cn(
        "max-w-full rounded-md px-1.5 py-0.5 text-[10px] leading-none font-medium",
        appearance === "glass"
          ? cn("truncate shadow-sm backdrop-blur-md", SEMANTIC_GLASS_CLS[tone])
          : SEMANTIC_SURFACE_CLS[tone],
        className
      )}
    >
      {children}
    </Badge>
  );
}

/** Centralized signal badge built on `<ToneBadge>` so Grid (`glass`) and List (`surface`) always share the same hue. */
export function CardSignalBadge({
  tone,
  appearance = "glass",
  title,
  className,
  children,
}: {
  tone: CardSignalTone;
  appearance?: "glass" | "surface";
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <ToneBadge tone={SIGNAL_TO_SEMANTIC[tone]} appearance={appearance} title={title} className={className}>
      {children}
    </ToneBadge>
  );
}

/** Strips Scryfall Tagger markdown links `[label](https://...)` into clean readable prose for tooltips & dropdowns. */
export function formatTagDescriptionPlain(raw?: string | null): string {
  const s = (raw || "").trim();
  if (!s) return "";
  return s.replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/g, "$1").replace(/\s+/g, " ").trim();
}

const TagCatalogContext = createContext<Map<string, TagItem>>(new Map());

/** Provides O(1) Scryfall functional-tag descriptions and card counts to any `<FunctionalTagBadge>` in the app. */
export function TagCatalogProvider({ tags, children }: { tags: TagItem[]; children: ReactNode }) {
  const bySlug = useMemo(() => {
    const map = new Map<string, TagItem>();
    for (const t of tags) {
      map.set(t.slug.toLowerCase(), t);
    }
    return map;
  }, [tags]);
  return <TagCatalogContext.Provider value={bySlug}>{children}</TagCatalogContext.Provider>;
}

/**
 * Centralized clickable Scryfall functional-tag pill with a shadcn `<Tooltip>` hover card showing
 * the tag's description and card count. Reused across Card Detail Modal and Find Upgrades List view.
 */
export function FunctionalTagBadge({
  slug,
  label,
  variant = "outline",
  onClick,
  className,
}: {
  slug: string;
  label?: string;
  variant?: "outline" | "secondary";
  onClick: () => void;
  className?: string;
}) {
  const catalog = useContext(TagCatalogContext);
  const info = catalog.get(slug.toLowerCase());
  const desc = formatTagDescriptionPlain(info?.description);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge
          variant={variant}
          asChild
          className={cn(
            "cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-normal hover:border-ring hover:text-foreground",
            variant === "outline" && "text-muted-foreground",
            className
          )}
        >
          <button type="button" onClick={onClick}>
            {label ?? slug}
          </button>
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="top" className="space-y-1 text-left">
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-[11px] font-semibold text-foreground">{slug}</span>
          {info && info.cards > 0 && (
            <span className="shrink-0 text-[10px] text-muted-foreground tabular-nums">
              {info.cards.toLocaleString()} cards
            </span>
          )}
        </div>
        <p className="text-[11px] leading-snug text-muted-foreground">
          {desc || "Scryfall functional tag grouping cards with this mechanical role."}
        </p>
        <p className="text-[10px] text-muted-foreground/75">Click to filter upgrades by this tag</p>
      </TooltipContent>
    </Tooltip>
  );
}

/** Centralized Commander Bracket badge reused identically across Overview, Bracket card, and Find Upgrades header. */
export function BracketBadge({
  level,
  label,
  title,
  appearance = "surface",
  className,
}: {
  level: number;
  label: string;
  title?: string;
  appearance?: "glass" | "surface";
  className?: string;
}) {
  const tone: SemanticTone = level >= 4 ? "rose" : level === 3 ? "amber" : "sky";
  return (
    <ToneBadge tone={tone} appearance={appearance} title={title} className={cn("rounded-full px-2.5 py-0.5 text-xs font-semibold", className)}>
      {label}
    </ToneBadge>
  );
}

/** Centralized shadcn `<ToggleGroup>` Grid / List layout switcher shared across Find Upgrades and Decklist. */
export function ViewModeToggle({
  value,
  onChange,
  ariaLabel = "View layout",
}: {
  value: ViewMode;
  onChange: (next: ViewMode) => void;
  ariaLabel?: string;
}) {
  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(v) => {
        if (v === "grid" || v === "list") onChange(v);
      }}
      variant="outline"
      size="sm"
      aria-label={ariaLabel}
    >
      <ToggleGroupItem value="grid" aria-label="Grid view" className="h-7 gap-1 px-2 text-xs">
        <LayoutGrid className="size-3.5" />
        Grid
      </ToggleGroupItem>
      <ToggleGroupItem value="list" aria-label="List view" className="h-7 gap-1 px-2 text-xs">
        <List className="size-3.5" />
        List
      </ToggleGroupItem>
    </ToggleGroup>
  );
}

/** Renders all non-redundant card signals (sleeper rank, new release, Game Changer, combo, EDHREC, etc.). */
export function CardSignalBadges({
  card,
  inDeck = false,
  hideInDeck = false,
  qty,
  customTag,
  isSaved = false,
  includeSaved = false,
  appearance = "glass",
}: {
  card: CardHit;
  inDeck?: boolean;
  hideInDeck?: boolean;
  qty?: number;
  customTag?: string;
  isSaved?: boolean;
  includeSaved?: boolean;
  appearance?: "glass" | "surface";
}) {
  const collection = useCollection();
  const owned = isCardOwned(collection, card.name);
  const edhBadge = formatEdhrecBadge(card.edhrec_synergy, card.edhrec_num_decks);
  const comboPartner = card.two_card_combo_with?.[0]?.split(",")[0].split(" // ")[0];

  return (
    <>
      {qty && qty > 1 && (
        <CardSignalBadge tone="neutral" appearance={appearance} className="font-mono">
          {qty}×
        </CardSignalBadge>
      )}
      {includeSaved && isSaved && (
        <CardSignalBadge tone="saved" appearance={appearance} title="Saved to your shortlist">
          <BookmarkCheck className="!size-2.5" />
          Saved
        </CardSignalBadge>
      )}
      {!hideInDeck && inDeck && (
        <CardSignalBadge tone="inDeck" appearance={appearance} title="Already in your loaded Commander deck">
          In Deck
        </CardSignalBadge>
      )}
      {owned && !inDeck && (
        <ToneBadge
          tone="emerald"
          appearance={appearance}
          title="In your imported local card collection"
        >
          ✓ Owned
        </ToneBadge>
      )}
      {customTag && (
        <CardSignalBadge tone="neutral" appearance={appearance} title={`Deck tag: ${customTag}`}>
          #{customTag}
        </CardSignalBadge>
      )}
      {card.sim != null && (
        <CardSignalBadge tone="sim" appearance={appearance}>
          {Math.round(card.sim * 100)}% similar
        </CardSignalBadge>
      )}
      {edhBadge && (
        <CardSignalBadge tone="edhrec" appearance={appearance} title={edhrecTooltip(card)}>
          {edhBadge}
        </CardSignalBadge>
      )}
      {card.game_changer && (
        <CardSignalBadge
          tone="gameChanger"
          appearance={appearance}
          title="Official Commander Game Changer (Bracket 3 allows up to 3; Bracket 4 allows up to 6)"
        >
          Game Changer
        </CardSignalBadge>
      )}
      {card.is_new_release && (
        <CardSignalBadge tone="newRelease" appearance={appearance} title={newReleaseTooltip(card)}>
          New card ({card.released_at.slice(0, 4)})
        </CardSignalBadge>
      )}
      {card.is_sleeper && (
        <CardSignalBadge tone="sleeper" appearance={appearance} title={sleeperTooltip(card)}>
          {formatSleeperBadge(card)}
        </CardSignalBadge>
      )}
      {comboPartner && card.two_card_combo_with && (
        <CardSignalBadge
          tone="combo"
          appearance={appearance}
          title={`Completes a known 2-card Commander Spellbook combo with: ${card.two_card_combo_with.join(", ")}`}
        >
          2-card combo w/ {comboPartner}
        </CardSignalBadge>
      )}
      {card.guardrail_warnings && card.guardrail_warnings.length > 0 && (
        <ToneBadge
          tone="amber"
          appearance={appearance}
          title={card.guardrail_warnings.join(" · ")}
        >
          ⚠ {card.guardrail_warnings[0].split(" (")[0]}
        </ToneBadge>
      )}
    </>
  );
}

/** Centralized Find-Similar action built on shadcn `<Button>`, unified across Grid, List, and Decklist rows. */
export function SimilarCardButton({
  cardName,
  onSimilar,
  appearance = "outline",
  className,
}: {
  cardName: string;
  onSimilar: (cardName: string) => void;
  appearance?: "outline" | "glass" | "compact";
  className?: string;
}) {
  const label = `Find cards similar to ${cardName}`;

  if (appearance === "compact") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          onSimilar(cardName);
        }}
        className={cn("h-6 gap-1 px-1.5 text-[11px] font-medium text-muted-foreground hover:text-foreground", className)}
      >
        <Sparkles className="size-3" />
        <span>Similar</span>
      </Button>
    );
  }

  if (appearance === "glass") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          onSimilar(cardName);
        }}
        className={cn("h-7 min-w-0 shrink-0 gap-1 px-1.5 text-[11px] font-medium @[220px]:flex-1", CARD_GLASS_BTN_CLS, className)}
      >
        <Sparkles className="size-3 shrink-0" />
        <span className="hidden truncate @[220px]:inline">Similar</span>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        if (e.detail > 0) e.currentTarget.blur();
        onSimilar(cardName);
      }}
      className={cn("h-7 gap-1 px-2 text-xs font-medium", className)}
    >
      <Sparkles className="size-3" />
      <span>Similar</span>
    </Button>
  );
}

/** Centralized Save / Saved action built on shadcn `<Button>`, unified across Grid, List, Decklist & Modal. */
export function SaveCardButton({
  card,
  isSaved,
  onToggleSave,
  appearance = "outline",
  className,
}: {
  card: CardHit;
  isSaved: boolean;
  onToggleSave: (card: CardHit) => void;
  appearance?: "outline" | "glass" | "compact";
  className?: string;
}) {
  const label = isSaved ? `Remove ${card.name} from Saved` : `Save ${card.name}`;
  const title = isSaved ? label : `Save ${card.name} to your Saved list`;

  if (appearance === "compact") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={title}
        aria-label={label}
        aria-pressed={isSaved}
        data-dec="keep"
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          onToggleSave(card);
        }}
        className={cn(
          "h-6 gap-1 px-1.5 text-[11px] font-medium",
          isSaved
            ? "text-amber-600 hover:bg-amber-500/15 hover:text-amber-500 dark:text-amber-400"
            : "text-muted-foreground hover:text-foreground",
          className
        )}
      >
        {isSaved ? <BookmarkCheck className="size-3" /> : <Bookmark className="size-3" />}
        <span>{isSaved ? "Saved" : "Save"}</span>
      </Button>
    );
  }

  if (appearance === "glass") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={title}
        aria-label={label}
        aria-pressed={isSaved}
        data-dec="keep"
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          onToggleSave(card);
        }}
        className={cn(
          "h-7 min-w-0 shrink-0 gap-1 px-1.5 text-[11px] font-medium @[220px]:flex-1",
          isSaved ? CARD_GLASS_BTN_SAVED_CLS : CARD_GLASS_BTN_CLS,
          className
        )}
      >
        {isSaved ? <BookmarkCheck className="size-3.5 shrink-0" /> : <Bookmark className="size-3.5 shrink-0" />}
        <span className="hidden truncate @[220px]:inline">{isSaved ? "Saved" : "Save"}</span>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      title={title}
      aria-label={label}
      aria-pressed={isSaved}
      data-dec="keep"
      onClick={(e) => {
        e.stopPropagation();
        if (e.detail > 0) e.currentTarget.blur();
        onToggleSave(card);
      }}
      className={cn(
        "h-7 gap-1 px-2 text-xs font-medium",
        isSaved
          ? "border-amber-500/65 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 hover:text-amber-900 dark:text-amber-300 dark:hover:text-amber-200"
          : "text-muted-foreground hover:text-foreground",
        className
      )}
    >
      {isSaved ? <BookmarkCheck className="size-3.5" /> : <Bookmark className="size-3.5" />}
      <span>{isSaved ? "Saved" : "Save"}</span>
    </Button>
  );
}

/** Centralized Add-to-Deck / Remove-from-Deck action built on shadcn `<Button>`, unified across every view. */
export function DeckToggleButton({
  card,
  inDeck,
  isCommander = false,
  onAddToDeck,
  onRemoveFromDeck,
  appearance = "outline",
  verbose = false,
  className,
}: {
  card: CardHit;
  inDeck: boolean;
  isCommander?: boolean;
  onAddToDeck?: (card: CardHit) => void;
  onRemoveFromDeck?: (card: CardHit) => void;
  appearance?: "outline" | "glass" | "compact";
  verbose?: boolean;
  className?: string;
}) {
  if (inDeck && isCommander) {
    if (appearance === "compact") {
      return (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled
          title={`${card.name} is your Commander (change commander in Edit Deck)`}
          aria-label={`${card.name} is your Commander`}
          className={cn("h-6 gap-1 px-1.5 text-[11px] font-medium text-amber-500", className)}
        >
          <Crown className="size-3" />
          <span>Cmdr</span>
        </Button>
      );
    }
    if (appearance === "glass") {
      return (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled
          title={`${card.name} is your Commander (change commander in Edit Deck)`}
          aria-label={`${card.name} is your Commander`}
          className={cn("h-7 min-w-0 flex-1 gap-1 px-1.5 text-[11px] font-medium opacity-75", CARD_GLASS_BTN_CLS, className)}
        >
          <Crown className="size-3 shrink-0" />
          <span className="truncate">Cmdr</span>
        </Button>
      );
    }
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled
        title={`${card.name} is your Commander (change commander in Edit Deck)`}
        className={cn("h-7 gap-1 px-2 text-xs font-medium", className)}
      >
        <Crown className="size-3" />
        <span>Commander</span>
      </Button>
    );
  }

  const canAct = inDeck ? Boolean(onRemoveFromDeck) : Boolean(onAddToDeck);
  if (!canAct) return null;

  const title = inDeck
    ? `Remove ${card.name} from your active deck`
    : `Add ${card.name} to your active deck`;
  const text = inDeck
    ? verbose
      ? "Remove from Deck"
      : "Deck"
    : verbose
      ? "Add to Deck"
      : "Deck";

  if (appearance === "compact") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={title}
        aria-label={title}
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          if (inDeck) onRemoveFromDeck?.(card);
          else onAddToDeck?.(card);
        }}
        className={cn(
          "h-6 gap-1 px-1.5 text-[11px] font-medium text-muted-foreground",
          inDeck
            ? "hover:bg-rose-500/15 hover:text-rose-600 dark:hover:text-rose-400"
            : "hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400",
          className
        )}
      >
        {inDeck ? <Minus className="size-3" /> : <Plus className="size-3" />}
        <span>{inDeck ? "Remove" : "Add"}</span>
      </Button>
    );
  }

  if (appearance === "glass") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={title}
        aria-label={title}
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          if (inDeck) onRemoveFromDeck?.(card);
          else onAddToDeck?.(card);
        }}
        className={cn(
          "h-7 min-w-0 flex-1 gap-0.5 px-1.5 text-[11px] font-medium",
          inDeck ? CARD_GLASS_BTN_REMOVE_CLS : CARD_GLASS_BTN_ADD_CLS,
          className
        )}
      >
        {inDeck ? <Minus className="size-3 shrink-0" /> : <Plus className="size-3 shrink-0" />}
        <span className="truncate">{text}</span>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        if (e.detail > 0) e.currentTarget.blur();
        if (inDeck) onRemoveFromDeck?.(card);
        else onAddToDeck?.(card);
      }}
      className={cn(
        "h-7 gap-1 px-2 text-xs font-medium",
        inDeck
          ? "border-rose-500/45 text-rose-700 hover:bg-rose-500/15 hover:text-rose-800 dark:text-rose-400 dark:hover:text-rose-300"
          : "border-emerald-500/55 bg-emerald-500/15 text-emerald-700 hover:bg-emerald-500/25 hover:text-emerald-800 dark:text-emerald-300 dark:hover:text-emerald-200",
        className
      )}
    >
      {inDeck ? <Minus className="size-3.5" /> : <Plus className="size-3.5" />}
      <span>{text}</span>
    </Button>
  );
}

/** Centralized animated Flip button built on shadcn `<Button>`. */
export function CardFlipButton({
  cardName,
  flipped,
  onToggleFlip,
  layout = "icon",
  label,
  title,
  className,
}: {
  cardName: string;
  flipped: boolean;
  onToggleFlip: () => void;
  layout?: "icon" | "label";
  label?: string;
  title?: string;
  className?: string;
}) {
  const defaultTitle = flipped
    ? `Flip ${cardName} to front face`
    : `Flip ${cardName} to back face`;

  if (layout === "label") {
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        title={title || defaultTitle}
        aria-label={defaultTitle}
        aria-pressed={flipped}
        onClick={(e) => {
          e.stopPropagation();
          if (e.detail > 0) e.currentTarget.blur();
          onToggleFlip();
        }}
        className={cn("h-7 gap-1.5 px-2.5 text-[11px] font-medium", CARD_GLASS_BTN_CLS, className)}
      >
        <RotateCw className={cn("size-3.5 transition-transform duration-300", flipped && "rotate-180")} />
        <span>{label || "Flip"}</span>
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      title={title || defaultTitle}
      aria-label={defaultTitle}
      aria-pressed={flipped}
      onClick={(e) => {
        e.stopPropagation();
        if (e.detail > 0) e.currentTarget.blur();
        onToggleFlip();
      }}
      className={cn("size-7 shrink-0", CARD_GLASS_BTN_CLS, className)}
    >
      <RotateCw className={cn("size-3.5 transition-transform duration-300", flipped && "rotate-180")} />
    </Button>
  );
}

/**
 * Stylized MTG-inspired card back placeholder rendered instantly (inline SVG, 0ms latency)
 * whenever a card image or card grid slot is loading.
 */
export function MtgCardBack({
  loading = true,
  className,
}: {
  loading?: boolean;
  className?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const bgId = `cb-bg-${uid}`;
  const ovalId = `cb-ov-${uid}`;

  return (
    <div
      aria-hidden="true"
      data-slot="mtg-card-back"
      className={cn(
        "mtg-card-radius relative aspect-[488/680] h-full w-full overflow-hidden bg-[#14110f] select-none",
        className
      )}
    >
      <svg
        viewBox="0 0 244 340"
        preserveAspectRatio="xMidYMid slice"
        className={cn("block h-full w-full", loading && "animate-pulse")}
      >
        <defs>
          <radialGradient id={bgId} cx="50%" cy="46%" r="68%">
            <stop offset="0%" stopColor="#5a3822" />
            <stop offset="58%" stopColor="#351f13" />
            <stop offset="100%" stopColor="#1b110b" />
          </radialGradient>
          <radialGradient id={ovalId} cx="50%" cy="48%" r="55%">
            <stop offset="0%" stopColor="#3d2719" />
            <stop offset="72%" stopColor="#21140d" />
            <stop offset="100%" stopColor="#150d08" />
          </radialGradient>
        </defs>

        {/* Outer dark obsidian border */}
        <rect x="0" y="0" width="244" height="340" fill="#14110f" />
        {/* Warm mahogany inner field */}
        <rect x="11" y="11" width="222" height="318" rx="8" fill={`url(#${bgId})`} />
        {/* Ornamental double bronze frame */}
        <rect x="15" y="15" width="214" height="310" rx="6" fill="none" stroke="#b3884c" strokeWidth="1.8" strokeOpacity="0.85" />
        <rect x="20" y="20" width="204" height="300" rx="4" fill="none" stroke="#7d5c2f" strokeWidth="1" strokeOpacity="0.7" />
        {/* Corner bronze accent diamonds */}
        <path d="M24 24 L31 24 L24 31 Z M220 24 L213 24 L220 31 Z M24 316 L31 316 L24 309 Z M220 316 L213 316 L220 309 Z" fill="#c49a5a" fillOpacity="0.75" />

        {/* Central oval medallion */}
        <ellipse cx="122" cy="170" rx="76" ry="112" fill={`url(#${ovalId})`} stroke="#b3884c" strokeWidth="2.2" strokeOpacity="0.9" />
        <ellipse cx="122" cy="170" rx="69" ry="104" fill="none" stroke="#6f5129" strokeWidth="1" strokeOpacity="0.65" />

        {/* Subtle geometric pentagon ring connecting the 5 mana pips */}
        <circle cx="122" cy="170" r="34" fill="none" stroke="#a88047" strokeWidth="1" strokeOpacity="0.35" />

        {/* Iconic 5-color WUBRG mana pentagon */}
        <g stroke="#14110f" strokeWidth="1.6">
          {/* W — top */}
          <circle cx="122" cy="136" r="8.5" fill="#f4edc6" />
          {/* U — upper right */}
          <circle cx="154.3" cy="159.5" r="8.5" fill="#82b8f0" />
          {/* B — lower right */}
          <circle cx="142" cy="197.5" r="8.5" fill="#9c8fa8" />
          {/* R — lower left */}
          <circle cx="102" cy="197.5" r="8.5" fill="#e87f5d" />
          {/* G — upper left */}
          <circle cx="89.7" cy="159.5" r="8.5" fill="#74c485" />
        </g>
      </svg>
    </div>
  );
}

const CARD_BACK_DELAY_MS = 180;

/**
 * Centralized MTG card artwork `<img>` that only reveals `<MtgCardBack loading />` when loading takes
 * longer than `delayMs` (default 180ms), preventing glitchy sub-frame flashes on fast or cached images.
 */
export function CardArtworkImg({
  src,
  alt,
  loading = "lazy",
  delayMs = CARD_BACK_DELAY_MS,
  imgClassName = "h-full w-full scale-[1.008] object-cover",
  onError,
  onVisualStateChange,
  fallback,
}: {
  src: string | null | undefined;
  alt: string;
  loading?: "eager" | "lazy";
  delayMs?: number;
  imgClassName?: string;
  onError?: () => void;
  onVisualStateChange?: (visible: boolean) => void;
  fallback?: ReactNode;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [showBack, setShowBack] = useState(false);
  const imgNodeRef = useRef<HTMLImageElement | null>(null);

  // Synchronously check browser cache when `src` changes so already-cached images render with zero flicker
  useLayoutEffect(() => {
    setFailed(false);
    setShowBack(false);
    const el = imgNodeRef.current;
    if (src && el && el.complete && el.naturalWidth > 0) {
      setLoaded(true);
    } else {
      setLoaded(false);
    }
  }, [src]);

  // Only show the MTG card back if loading genuinely exceeds `delayMs`
  useEffect(() => {
    if (loaded || failed) {
      setShowBack(false);
      return;
    }
    const timer = setTimeout(() => setShowBack(true), delayMs);
    return () => clearTimeout(timer);
  }, [src, loaded, failed, delayMs]);

  useEffect(() => {
    onVisualStateChange?.(loaded || showBack || failed);
  }, [src, loaded, showBack, failed, onVisualStateChange]);

  const setImgRef = useCallback((el: HTMLImageElement | null) => {
    imgNodeRef.current = el;
    if (el && el.complete && el.naturalWidth > 0) {
      setLoaded(true);
    }
  }, []);

  if (!src) {
    return showBack ? <MtgCardBack loading /> : <span className="block h-full w-full" />;
  }

  if (failed) {
    return <>{fallback ?? <MtgCardBack loading={false} />}</>;
  }

  return (
    <span className="relative block h-full w-full">
      {!loaded && showBack && (
        <MtgCardBack loading className="pointer-events-none absolute inset-0 rounded-none animate-in fade-in-0 duration-150" />
      )}
      <img
        ref={setImgRef}
        src={src}
        alt={alt}
        loading={loading}
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => {
          if (onError) {
            onError();
          } else {
            setFailed(true);
          }
        }}
        className={cn(
          showBack && "transition-opacity duration-200",
          loaded ? "opacity-100" : "opacity-0",
          imgClassName
        )}
      />
    </span>
  );
}

/**
 * Centralized 3D animated card artwork renderer supporting both single- and double-faced MTG cards.
 * - `sizing="aspect"` fills an `aspect-[488/680]` grid tile.
 * - `sizing="intrinsic"` wraps an invisible sizer `<img>` so modal/lightbox bounds match the exact aspect ratio at any viewport height.
 */
export function FlipCardArt({
  name,
  frontUrl,
  backUrl,
  flipped,
  sizing = "aspect",
  roundedClass = MTG_CARD_RADIUS_CLS,
  ringClass = "ring-1 ring-border/75 shadow-sm group-hover:ring-ring/75 group-hover:shadow-xl",
  imgLoading = "lazy",
  sizerClassName = "max-h-full max-w-full",
  className,
  buttonClassName,
  clickTitle,
  onClick,
  onFrontError,
  onBackError,
  dataCardKey,
  children,
}: {
  name: string;
  frontUrl: string | null | undefined;
  backUrl?: string | null;
  flipped: boolean;
  sizing?: "aspect" | "intrinsic";
  roundedClass?: string;
  ringClass?: string;
  imgLoading?: "eager" | "lazy";
  sizerClassName?: string;
  className?: string;
  buttonClassName?: string;
  clickTitle?: string;
  onClick?: (e: MouseEvent<HTMLButtonElement>) => void;
  onFrontError?: () => void;
  onBackError?: () => void;
  dataCardKey?: string;
  children?: ReactNode;
}) {
  const hasBackFace = Boolean(backUrl);

  const faceButtonCls = cn(
    "block h-full w-full overflow-hidden bg-muted/40 transition-shadow duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
    roundedClass,
    ringClass,
    buttonClassName
  );

  const fallbackText = (
    <span className="flex h-full w-full items-center justify-center bg-muted p-4 text-center text-sm font-semibold text-muted-foreground">
      {name}
    </span>
  );

  const scene = (
    <div className="card-flip-inner" data-flipped={flipped && hasBackFace ? "true" : "false"}>
      {/* Front face */}
      <div className="card-flip-face card-flip-front">
        <button
          type="button"
          tabIndex={flipped && hasBackFace ? -1 : 0}
          title={clickTitle}
          aria-label={clickTitle ? `${clickTitle}: ${name}` : `Inspect ${name}`}
          onClick={onClick}
          className={faceButtonCls}
        >
          {frontUrl ? (
            <CardArtworkImg
              src={frontUrl}
              alt={name}
              loading={imgLoading}
              onError={onFrontError}
              fallback={fallbackText}
            />
          ) : (
            fallbackText
          )}
        </button>
      </div>

      {/* Back face */}
      {hasBackFace && backUrl && (
        <div className="card-flip-face card-flip-back">
          <button
            type="button"
            tabIndex={flipped ? 0 : -1}
            title={clickTitle}
            aria-label={clickTitle ? `${clickTitle}: ${name} (back face)` : `Inspect ${name} (back face)`}
            onClick={onClick}
            className={faceButtonCls}
          >
            <CardArtworkImg
              src={backUrl}
              alt={`${name} (back face)`}
              loading="lazy"
              onError={onBackError}
              fallback={fallbackText}
            />
          </button>
        </div>
      )}
    </div>
  );

  if (sizing === "intrinsic") {
    return (
      <div
        data-card-key={dataCardKey}
        className={cn("group relative inline-flex max-h-full max-w-full items-center justify-center", className)}
      >
        {frontUrl && (
          <img
            src={frontUrl}
            alt=""
            width={488}
            height={680}
            aria-hidden="true"
            className={cn("pointer-events-none block h-auto w-auto select-none object-contain opacity-0", roundedClass, sizerClassName)}
          />
        )}
        <div className="card-flip-scene absolute inset-0">{scene}</div>
        {children && (
          <div className={cn("pointer-events-none absolute inset-0 overflow-hidden", roundedClass)}>
            {children}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      data-card-key={dataCardKey}
      className={cn(
        "@container card-flip-scene group relative aspect-[488/680] w-full transition-transform duration-200 hover:-translate-y-1 motion-reduce:hover:translate-y-0",
        className
      )}
    >
      {scene}
      {children && (
        <div className={cn("pointer-events-none absolute inset-0 overflow-hidden", roundedClass)}>
          {children}
        </div>
      )}
    </div>
  );
}
