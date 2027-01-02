import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  Compass,
  Copy,
  Crown,
  Gem,
  Heart,
  Layers,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Wand2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useCardPreview } from "@/components/CardHoverPreview";
import {
  BracketBadge,
  CardArtworkImg,
  MTG_CARD_RADIUS_CLS,
  ToneBadge,
  usePreferredPrints,
} from "@/components/CardVisuals";
import { CommanderDirectoryCard } from "@/components/DeckOverviewExtras";
import { ManaSymbols } from "@/components/ManaText";
import { TokenCombobox, type ComboOption } from "@/components/TokenCombobox";
import { smallImageUrl } from "@/lib/deckCodec";
import type { SavedDeckEntry } from "@/lib/deckLibrary";
import { resolveCardArt } from "@/lib/preferredPrints";
import { isCommanderWishlisted, type WishlistCommander } from "@/lib/wishlist";
import type {
  CardHit,
  CommanderDiscoveryResponse,
  SiteManifest,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export const VIBE_CHIPS: Array<{ id: string; label: string; slugs: string[] }> = [
  { id: "draw", label: "Card Draw", slugs: ["draw-engine", "repeatable-draw", "draw-matters"] },
  { id: "tokens", label: "Tokens", slugs: ["repeatable-creature-tokens", "synergy-token", "repeatable-token-generator"] },
  { id: "aristocrats", label: "Aristocrats", slugs: ["sacrifice-outlet-creature", "death-trigger", "repeatable-sacrifice-outlet"] },
  { id: "spellslinger", label: "Spellslinger", slugs: ["magecraft", "prowess-like", "synergy-instant", "synergy-sorcery", "synergy-noncreature"] },
  { id: "blink", label: "Blink / ETB", slugs: ["flicker", "flicker-creature", "flicker-slow"] },
  { id: "reanimator", label: "Reanimator", slugs: ["reanimate", "reanimate-creature", "repeatable-reanimate"] },
  { id: "artifacts", label: "Artifacts", slugs: ["synergy-artifact", "repeatable-artifact-tokens", "sacrifice-outlet-artifact"] },
  { id: "enchantress", label: "Enchantress", slugs: ["synergy-enchantment", "enchantmentfall", "enchantment-engine"] },
  { id: "landfall", label: "Landfall", slugs: ["landfall", "landfall-other"] },
  { id: "lifegain", label: "Lifegain", slugs: ["lifegain-matters", "repeatable-lifegain"] },
  { id: "wheels", label: "Wheels", slugs: ["wheel", "wheel-one-sided", "wheel-symmetrical"] },
  { id: "treasures", label: "Treasures", slugs: ["repeatable-treasures", "synergy-treasure"] },
  { id: "politics", label: "Politics / Hug", slugs: ["group-hug", "selective-group-hug"] },
  { id: "voltron", label: "Voltron", slugs: ["synergy-equipment", "synergy-aura", "quick-equip"] },
  { id: "counters", label: "+1/+1 Counters", slugs: ["repeatable-p1-p1-counters", "gives-p1-p1-counters", "counters-matter"] },
];

export type DiscoveryLane = "all" | "taste_match" | "fresh_colors" | "hidden_gem";

function toArtCrop(url?: string | null): string | null {
  if (!url) return null;
  if (url.includes("/normal/")) return url.replace("/normal/", "/art_crop/");
  if (url.includes("/small/")) return url.replace("/small/", "/art_crop/");
  if (url.includes("/large/")) return url.replace("/large/", "/art_crop/");
  return url;
}

function formatRelativeDate(ts: number): string {
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60000);
  if (mins < 2) return "Just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

interface HomeHubViewProps {
  engineReady: boolean;
  engineReadyCount: number;
  synergyReady: boolean;
  manifest?: SiteManifest | null;
  savedDecks: SavedDeckEntry[];
  activeDeckId: string | null;
  wishlist: WishlistCommander[];
  discoveryLane: DiscoveryLane;
  onDiscoveryLaneChange: (lane: DiscoveryLane) => void;
  discoveryVibeIds: string[];
  onDiscoveryVibeIdsChange: (next: string[]) => void;
  discoverySeed: number;
  discoveryExcluded: string[];
  onShuffleDiscovery: (currentPickNames: string[]) => void;
  onOpenImportDialog: (defaultTab?: "import" | "build") => void;
  onSelectSavedDeck: (entry: SavedDeckEntry) => Promise<void>;
  onDuplicateSavedDeck: (id: string) => void;
  onDeleteSavedDeck: (id: string) => void;
  onLoadSample: () => Promise<void>;
  onToggleWishlist: (name: string, meta?: { colorIdentity?: string }) => void;
  onUpdateWishlistNote: (name: string, note: string) => void;
  onBuildFromCommander: (
    commanders: string[],
    opts: { generateSkeleton: boolean; theme?: string; budgetEur?: number; budgetUsd?: number }
  ) => Promise<{ ok: boolean; error?: string }>;
  onExploreAllCards: () => void;
  onExploreCommander: (commanderName: string) => void;
  onExploreTheme: (themeSlug: string) => void;
  onInspectCards: (cards: CardHit[], idx: number, trigger: HTMLElement | null) => void;
  searchCommanders: (token: string) => Promise<ComboOption[]>;
  fetchCardHit: (name: string) => Promise<CardHit | null>;
  fetchDiscovery: (opts: {
    decks: string[];
    favorite_commanders: string[];
    vibe_tags: string[];
    exclude_commanders: string[];
    lane: DiscoveryLane;
    seed: number;
    limit: number;
  }) => Promise<CommanderDiscoveryResponse>;
  onWarmSynergy: () => void;
}

export function HomeHubView({
  engineReady,
  engineReadyCount,
  synergyReady,
  manifest,
  savedDecks,
  activeDeckId,
  wishlist,
  discoveryLane,
  onDiscoveryLaneChange,
  discoveryVibeIds,
  onDiscoveryVibeIdsChange,
  discoverySeed,
  discoveryExcluded,
  onShuffleDiscovery,
  onOpenImportDialog,
  onSelectSavedDeck,
  onDuplicateSavedDeck,
  onDeleteSavedDeck,
  onLoadSample,
  onToggleWishlist,
  onUpdateWishlistNote,
  onBuildFromCommander,
  onExploreAllCards,
  onExploreCommander,
  onExploreTheme,
  onInspectCards,
  searchCommanders,
  fetchCardHit,
  fetchDiscovery,
  onWarmSynergy,
}: HomeHubViewProps) {
  const preview = useCardPreview();
  const preferredPrints = usePreferredPrints();

  // Cached CardHits for saved deck commanders & wishlisted commanders (tracked with a ref so misses never loop!)
  const [cardCache, setCardCache] = useState<Record<string, CardHit>>({});
  const fetchedNamesRef = useRef<Set<string>>(new Set());
  const [wishlistQuery, setWishlistQuery] = useState("");
  const [editingNoteFor, setEditingNoteFor] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const cancelNoteEditRef = useRef(false);
  const [buildingName, setBuildingName] = useState<string | null>(null);

  // AI Commander Discovery state (lane, vibes, seed & exclusions are lifted in App so revisits preserve them)
  const [showVibePicker, setShowVibePicker] = useState(false);
  const [discovery, setDiscovery] = useState<CommanderDiscoveryResponse | null>(null);
  const [discoveryLoading, setDiscoveryLoading] = useState(false);

  const hasPersonalSignal = savedDecks.length > 0 || wishlist.length > 0;
  const effectiveLane: DiscoveryLane =
    discoveryLane === "fresh_colors" && !hasPersonalSignal ? "all" : discoveryLane;

  // Reset attempted card lookup cache when WASM worker restarts
  useEffect(() => {
    fetchedNamesRef.current.clear();
  }, [engineReadyCount]);

  // Warm ScryLens v4 Synergy weights on Home so AI Commander Discovery uses full 192-dim Set Transformer embeddings!
  useEffect(() => {
    if (engineReady) {
      onWarmSynergy();
    }
  }, [engineReady, onWarmSynergy]);

  // Hydrate crisp Scryfall CardHits for all saved deck commanders + wishlisted commanders from local WASM
  const neededCardNames = useMemo(() => {
    const names = new Set<string>();
    for (const d of savedDecks) {
      for (const c of d.commanders) names.add(c);
    }
    for (const w of wishlist) names.add(w.name);
    return Array.from(names);
  }, [savedDecks, wishlist]);

  useEffect(() => {
    if (!engineReady || neededCardNames.length === 0) return;
    const missing = neededCardNames.filter((nm) => !fetchedNamesRef.current.has(nm));
    if (missing.length === 0) return;
    for (const nm of missing) fetchedNamesRef.current.add(nm);
    let cancelled = false;
    Promise.all(
      missing.map(async (nm) => {
        const hit = await fetchCardHit(nm).catch(() => null);
        return hit ? ([nm, hit] as const) : null;
      })
    ).then((pairs) => {
      if (cancelled) return;
      const resolved = pairs.filter((p): p is readonly [string, CardHit] => p !== null);
      if (resolved.length === 0) return;
      setCardCache((prev) => {
        const next = { ...prev };
        for (const [nm, hit] of resolved) next[nm] = hit;
        return next;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [engineReady, engineReadyCount, neededCardNames, fetchCardHit]);

  // Expand selected Vibe Chip IDs to verified Scryfall functional tag slugs
  const resolvedVibeSlugs = useMemo(() => {
    const out: string[] = [];
    for (const id of discoveryVibeIds) {
      const chip = VIBE_CHIPS.find((c) => c.id === id);
      if (chip) out.push(...chip.slugs);
    }
    return out;
  }, [discoveryVibeIds]);

  // Run local WASM AI Commander Discovery whenever decks, wishlist, vibes, lane, seed, or Synergy model readiness changes
  const deckTextsKey = useMemo(
    () => savedDecks.map((d) => `${d.id}:${d.updatedAt}`).join("|"),
    [savedDecks]
  );
  const wishlistKey = useMemo(
    () => wishlist.map((w) => w.name).join("|"),
    [wishlist]
  );
  const vibesKey = discoveryVibeIds.join(",");
  const excludedKey = discoveryExcluded.join("|");

  useEffect(() => {
    if (!engineReady) return;
    let cancelled = false;
    setDiscoveryLoading(true);
    fetchDiscovery({
      decks: savedDecks.map((d) => d.text),
      favorite_commanders: wishlist.map((w) => w.name),
      vibe_tags: resolvedVibeSlugs,
      exclude_commanders: discoveryExcluded,
      lane: effectiveLane,
      seed: discoverySeed,
      limit: 12,
    })
      .then((res) => {
        if (!cancelled) setDiscovery(res);
      })
      .catch(() => {
        if (!cancelled) setDiscovery(null);
      })
      .finally(() => {
        if (!cancelled) setDiscoveryLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    engineReady,
    synergyReady,
    deckTextsKey,
    wishlistKey,
    vibesKey,
    excludedKey,
    effectiveLane,
    discoverySeed,
    fetchDiscovery,
  ]);

  const wishlistHits = useMemo(
    () => wishlist.map((w) => cardCache[w.name]).filter((c): c is CardHit => Boolean(c)),
    [wishlist, cardCache]
  );

  const discoveryCards = useMemo(
    () => (discovery?.picks || []).map((p) => p.card),
    [discovery]
  );

  const handleBuildStarter = async (commanderName: string, generateSkeleton: boolean) => {
    setBuildingName(commanderName);
    try {
      await onBuildFromCommander([commanderName], { generateSkeleton });
    } finally {
      setBuildingName(null);
    }
  };

  const resolveCommanderArtUrl = async (name: string): Promise<string | null> => {
    const cached = cardCache[name];
    if (cached?.image_url) return cached.image_url;
    const hit = await fetchCardHit(name);
    return hit?.image_url || null;
  };

  return (
    <div className="mx-auto w-full max-w-7xl space-y-8 pb-6">
      {/* HERO BAR */}
      <section className="flex flex-col gap-4 rounded-2xl border bg-gradient-to-br from-card via-card to-primary/[0.06] p-5 shadow-xs sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-extrabold tracking-tight text-foreground sm:text-3xl">
              {savedDecks.length > 0 ? "Your Commander Hub" : "Build & Upgrade Commander Decks"}
            </h1>
            <Badge variant="secondary" className="gap-1 text-[11px] font-medium">
              <Sparkles className="size-3 text-primary" />
              ScryLens v4 AI · 100% Local
            </Badge>
          </div>
          <p className="max-w-2xl text-xs text-muted-foreground sm:text-sm">
            {savedDecks.length > 0
              ? "Jump straight into any deck, track commanders you want to brew next, or explore AI-curated Commander Discovery tailored to your playstyle."
              : "Import a decklist, brew from any commander, and get personalized Commander recommendations powered by ScryLens v4 running privately in your browser."}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            type="button"
            size="default"
            disabled={!engineReady}
            onClick={() => onOpenImportDialog("import")}
            className="gap-2 font-semibold shadow-sm"
          >
            <Plus className="size-4" />
            Import / New Deck
          </Button>
          <Button
            type="button"
            variant="outline"
            size="default"
            disabled={!engineReady}
            onClick={() => onOpenImportDialog("build")}
            className="gap-2"
          >
            <Wand2 className="size-4 text-amber-500" />
            Build Around Commander
          </Button>
        </div>
      </section>

      {/* SECTION 1: MY DECKS (VISUAL COMMANDER SHOWCASE GRID) */}
      <section className="space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers className="size-4 text-primary" />
            <h2 className="text-lg font-bold tracking-tight text-foreground">
              My Decks {savedDecks.length > 0 && <span className="font-mono text-sm font-normal text-muted-foreground">({savedDecks.length})</span>}
            </h2>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!engineReady}
            onClick={onExploreAllCards}
            className="h-8 gap-1.5 text-xs text-muted-foreground hover:text-foreground"
          >
            <Search className="size-3.5 text-primary" />
            Explore {manifest?.n_cards ? manifest.n_cards.toLocaleString() : "32,650+"} Cards
          </Button>
        </div>

        {savedDecks.length === 0 ? (
          <div className="grid grid-cols-1 gap-3.5 md:grid-cols-3">
            <button
              type="button"
              disabled={!engineReady}
              onClick={() => onOpenImportDialog("import")}
              className="group flex flex-col items-start gap-2 rounded-xl border border-dashed border-primary/45 bg-primary/[0.04] p-5 text-left transition-all hover:border-primary hover:bg-primary/[0.08] disabled:opacity-60"
            >
              <div className="flex size-9 items-center justify-center rounded-lg bg-primary/15 text-primary">
                <Plus className="size-5" />
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">Import a Decklist</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Paste from Moxfield, Archidekt (text or URL), ManaBox, MTGO/Arena, or drop a CSV/TXT file.
                </p>
              </div>
            </button>

            <button
              type="button"
              disabled={!engineReady}
              onClick={() => onOpenImportDialog("build")}
              className="group flex flex-col items-start gap-2 rounded-xl border bg-card p-5 text-left transition-all hover:border-ring hover:bg-accent/30 disabled:opacity-60"
            >
              <div className="flex size-9 items-center justify-center rounded-lg bg-amber-500/15 text-amber-500">
                <Crown className="size-5" />
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">Build Around a Commander</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Pick 1 or 2 commanders and let ScryLens v4 generate a balanced 100-card starter skeleton.
                </p>
              </div>
            </button>

            <button
              type="button"
              disabled={!engineReady}
              onClick={onLoadSample}
              className="group flex flex-col items-start gap-2 rounded-xl border bg-card p-5 text-left transition-all hover:border-ring hover:bg-accent/30 disabled:opacity-60"
            >
              <div className="flex size-9 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-500">
                <Sparkles className="size-5" />
              </div>
              <div className="space-y-1">
                <div className="font-semibold text-foreground">Try a Sample Deck</div>
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Load Tymna + Sakashima (Esper) immediately to test Bracket audits, 2-axis Mana Curve, Combos &amp; AI Upgrades.
                </p>
              </div>
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {savedDecks.map((deck) => {
              const isLastActive = activeDeckId === deck.id;
              const cmdrHits = deck.commanders.map((c) => cardCache[c]).filter(Boolean);
              const primaryArt = cmdrHits[0]
                ? resolveCardArt(cmdrHits[0], preferredPrints).front
                : null;
              const bannerBg = toArtCrop(primaryArt);
              const bracketLabels: Record<number, string> = {
                1: "Bracket 1",
                2: "Bracket 2",
                3: "Bracket 3",
                4: "Bracket 4",
                5: "Bracket 5",
              };
              return (
                <div
                  key={deck.id}
                  onClick={() => {
                    if (engineReady) onSelectSavedDeck(deck);
                  }}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if ((e.key === "Enter" || e.key === " ") && engineReady) {
                      e.preventDefault();
                      onSelectSavedDeck(deck);
                    }
                  }}
                  className={cn(
                    "group relative flex min-h-[168px] cursor-pointer flex-col justify-between overflow-hidden rounded-xl border bg-zinc-950 text-left shadow-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/70 hover:shadow-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isLastActive ? "border-primary/60 ring-1 ring-primary/30" : "border-border/80"
                  )}
                >
                  {/* Atmospheric Commander Art Crop Backdrop */}
                  {bannerBg && (
                    <img
                      src={bannerBg}
                      alt=""
                      aria-hidden="true"
                      loading="lazy"
                      className="pointer-events-none absolute inset-0 h-full w-full scale-105 object-cover object-top opacity-40 transition-transform duration-300 group-hover:scale-110 group-hover:opacity-50"
                    />
                  )}
                  <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-zinc-950 via-zinc-950/75 to-zinc-950/35" />

                  {/* Top Row: Mana Pips + Hover Duplicate/Delete */}
                  <div className="relative z-10 flex items-start justify-between gap-2 p-3.5 pb-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {deck.colorIdentity && (
                        <span className="inline-flex items-center rounded-full border border-white/15 bg-zinc-950/75 px-2 py-0.5 backdrop-blur-md">
                          <ManaSymbols
                            text={deck.colorIdentity
                              .split("")
                              .map((c) => `{${c}}`)
                              .join("")}
                            className="text-xs"
                          />
                        </span>
                      )}
                      {deck.bracketLevel != null && (
                        <BracketBadge
                          level={deck.bracketLevel}
                          label={bracketLabels[deck.bracketLevel] || `Bracket ${deck.bracketLevel}`}
                          appearance="glass"
                          className="h-5 px-2 text-[10px]"
                        />
                      )}
                    </div>

                    <div
                      className="flex items-center gap-1 opacity-85 transition-opacity sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-within:opacity-100"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={`Duplicate "${deck.title}"`}
                        aria-label={`Duplicate ${deck.title}`}
                        onClick={() => onDuplicateSavedDeck(deck.id)}
                        className="size-7 rounded-md border border-white/15 bg-zinc-950/80 text-zinc-200 hover:bg-white/20 hover:text-white"
                      >
                        <Copy className="size-3" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        title={`Delete "${deck.title}"`}
                        aria-label={`Delete ${deck.title}`}
                        onClick={() => onDeleteSavedDeck(deck.id)}
                        className="size-7 rounded-md border border-white/15 bg-zinc-950/80 text-zinc-200 hover:border-rose-400/60 hover:bg-rose-600/90 hover:text-white"
                      >
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  </div>

                  {/* Bottom Row: Sharp Miniature Commander Portrait(s) + Title + Meta */}
                  <div className="relative z-10 flex items-end gap-3 p-3.5 pt-4">
                    {cmdrHits.length > 0 && (
                      <div className="flex shrink-0 -space-x-3.5">
                        {cmdrHits.slice(0, 2).map((hit) => {
                          const art = resolveCardArt(hit, preferredPrints).front;
                          return (
                            <div
                              key={hit.name}
                              className={cn(
                                "aspect-[488/680] w-12 overflow-hidden bg-[#14110f] shadow-lg ring-1 ring-white/25 sm:w-14",
                                MTG_CARD_RADIUS_CLS
                              )}
                            >
                              <CardArtworkImg
                                src={art ? smallImageUrl(art) || art : null}
                                alt={hit.name}
                                loading="lazy"
                                imgClassName="h-full w-full scale-[1.015] object-cover"
                              />
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <h3 className="truncate text-base font-bold leading-snug text-white group-hover:text-emerald-300">
                        {deck.title}
                      </h3>
                      {deck.commanders.length > 0 && deck.title !== deck.commanders.join(" + ") && (
                        <p className="truncate text-xs text-zinc-300/85">
                          {deck.commanders.join(" + ")}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] text-zinc-400">
                        <span className="font-mono">
                          {deck.cardCount} cards · {formatRelativeDate(deck.updatedAt)}
                        </span>
                        <span className="inline-flex items-center gap-0.5 font-medium text-emerald-400 opacity-0 transition-opacity group-hover:opacity-100">
                          Open
                          <ArrowRight className="size-3" />
                        </span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}

            {/* Always-Visible "+ Import / Build New Deck" Card right in the Deck Grid */}
            <button
              type="button"
              disabled={!engineReady}
              onClick={() => onOpenImportDialog("import")}
              className="group flex min-h-[168px] flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-border/80 bg-muted/20 p-5 text-center transition-all hover:border-primary/60 hover:bg-primary/[0.05] disabled:opacity-60"
            >
              <div className="flex size-10 items-center justify-center rounded-full border bg-background text-muted-foreground transition-colors group-hover:border-primary/50 group-hover:text-primary">
                <Plus className="size-5" />
              </div>
              <div className="space-y-0.5">
                <div className="text-sm font-semibold text-foreground">New or Import Deck</div>
                <div className="text-xs text-muted-foreground">
                  Paste list, Archidekt URL, CSV, or generate 100-card starter
                </div>
              </div>
            </button>
          </div>
        )}
      </section>

      {/* SECTION 2: COMMANDERS TO BUILD (WISHLIST / FAVORITES — VISUAL CARD-IMAGE GRID) */}
      <section className="space-y-3.5">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-0.5">
            <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight text-foreground">
              <Heart className="size-4 fill-rose-500/80 text-rose-500" />
              Commanders to Build
              {wishlist.length > 0 && (
                <span className="font-mono text-sm font-normal text-muted-foreground">({wishlist.length})</span>
              )}
            </h2>
            <p className="text-xs text-muted-foreground">
              Bookmark commanders you want to brew next — ScryLens AI also learns your tastes from this wishlist.
            </p>
          </div>

          <div className="w-full sm:w-72">
            <TokenCombobox
              value={wishlistQuery}
              onChange={setWishlistQuery}
              onCommit={(val) => {
                const clean = val.trim();
                if (!clean) return;
                if (!isCommanderWishlisted(wishlist, clean)) {
                  onToggleWishlist(clean);
                }
                setWishlistQuery("");
              }}
              fetchOptions={searchCommanders}
              separator=""
              minChars={2}
              debounceMs={70}
              placeholder="Add a commander to wishlist…"
              ariaLabel="Add commander to wishlist"
              inputClassName="h-9 pl-8 text-xs"
              leadingAddon={
                <Plus className="pointer-events-none absolute left-2.5 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
              }
            />
          </div>
        </div>

        {wishlist.length === 0 ? (
          <div className="rounded-xl border border-dashed bg-muted/15 px-4 py-3.5 text-center text-xs text-muted-foreground">
            <p className="leading-relaxed">
              No wishlisted commanders yet — search one above or tap{" "}
              <strong className="font-semibold text-foreground">♡</strong> on any Discovery card below to start your future brews shelf.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {wishlist.map((item) => {
              const hit = cardCache[item.name];
              const art = hit ? resolveCardArt(hit, preferredPrints).front : null;
              const isEditing = editingNoteFor === item.name;
              const busy = buildingName === item.name;
              return (
                <div key={item.name} className="group flex flex-col gap-2">
                  {/* Directly readable MTG card image with hover zoom */}
                  <div className="relative">
                    <button
                      type="button"
                      onClick={(e) => {
                        preview?.hidePreview();
                        if (hit) {
                          const idx = wishlistHits.findIndex((c) => c.name === hit.name);
                          onInspectCards(wishlistHits, Math.max(0, idx), e.currentTarget);
                        }
                      }}
                      onPointerEnter={(e) => {
                        if (e.pointerType !== "touch") {
                          preview?.showPreview(item.name, e.currentTarget.getBoundingClientRect(), art);
                        }
                      }}
                      onPointerLeave={() => preview?.hidePreview()}
                      className={cn(
                        "aspect-[488/680] w-full overflow-hidden bg-[#14110f] ring-1 ring-border/80 shadow-sm transition-all duration-150 hover:-translate-y-0.5 hover:ring-ring hover:shadow-xl",
                        MTG_CARD_RADIUS_CLS
                      )}
                    >
                      <CardArtworkImg
                        src={art}
                        alt={item.name}
                        loading="lazy"
                        imgClassName="h-full w-full scale-[1.015] object-cover"
                        fallback={
                          <span className="flex h-full w-full items-center justify-center p-2 text-center text-xs font-medium text-muted-foreground">
                            {item.name}
                          </span>
                        }
                      />
                    </button>

                    <button
                      type="button"
                      title={`Remove ${item.name} from wishlist`}
                      aria-label={`Remove ${item.name} from wishlist`}
                      onClick={() => onToggleWishlist(item.name)}
                      className="absolute right-1.5 top-1.5 flex size-7 items-center justify-center rounded-full border border-white/20 bg-zinc-950/80 text-rose-400 backdrop-blur-md transition-colors hover:bg-rose-600 hover:text-white"
                    >
                      <Heart className="size-3.5 fill-current" />
                    </button>
                  </div>

                  {/* Idea note + 1-click Build / Staples */}
                  <div className="space-y-1.5">
                    {isEditing ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          cancelNoteEditRef.current = false;
                          onUpdateWishlistNote(item.name, noteDraft);
                          setEditingNoteFor(null);
                        }}
                        className="flex items-center gap-1"
                      >
                        <Input
                          value={noteDraft}
                          onChange={(e) => setNoteDraft(e.target.value)}
                          placeholder="Idea note (e.g. Budget blink)…"
                          className="h-6 flex-1 px-2 text-[11px]"
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              cancelNoteEditRef.current = true;
                              setEditingNoteFor(null);
                            }
                          }}
                          onBlur={() => {
                            if (!cancelNoteEditRef.current) {
                              onUpdateWishlistNote(item.name, noteDraft);
                            }
                            cancelNoteEditRef.current = false;
                            setEditingNoteFor(null);
                          }}
                        />
                      </form>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingNoteFor(item.name);
                          setNoteDraft(item.note || "");
                        }}
                        className="flex w-full items-center gap-1 truncate text-left text-[11px] text-muted-foreground hover:text-foreground"
                        title={item.note || "Click to add a deck idea note"}
                      >
                        <Pencil className="size-2.5 shrink-0 opacity-60" />
                        <span className="truncate">{item.note || "Add brew idea…"}</span>
                      </button>
                    )}

                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={!engineReady || Boolean(buildingName)}
                        onClick={() => handleBuildStarter(item.name, true)}
                        className="h-6 flex-1 gap-1 px-1.5 text-[11px]"
                      >
                        {busy ? <Loader2 className="size-3 animate-spin" /> : <Wand2 className="size-3" />}
                        Build 100
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={!engineReady}
                        onClick={() => onExploreCommander(item.name)}
                        className="h-6 px-2 text-[11px]"
                      >
                        Staples
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* SECTION 3: AI COMMANDER DISCOVERY ("FOR YOU" — BROAD PLAYSTYLE RECOMMENDATIONS) */}
      <section className="space-y-4">
        <Card className="overflow-hidden border-primary/25 bg-gradient-to-b from-primary/[0.04] via-card to-card">
          <CardHeader className="space-y-3 pb-3">
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div className="space-y-1">
                <CardTitle className="flex flex-wrap items-center gap-2 text-lg">
                  <Sparkles className="size-4 text-primary" />
                  Discovery — Commanders For You
                  {discovery?.used_synergy_ai && (
                    <ToneBadge tone="emerald" className="px-2 py-0.5 text-[10px]">
                      ScryLens v4 AI
                    </ToneBadge>
                  )}
                </CardTitle>
                <CardDescription className="text-xs">
                  {hasPersonalSignal
                    ? "Broad-thinking recommendations learned from the engines inside your decks & wishlist — intentionally surfacing fresh colors, cross-deck bridges, and underplayed gems instead of clones."
                    : "Pick a few playstyles you enjoy below (or import your first deck) and ScryLens AI will surface creative commanders across the entire Commander catalog."}
                </CardDescription>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="xs"
                  variant={showVibePicker || !hasPersonalSignal ? "secondary" : "outline"}
                  onClick={() => setShowVibePicker((v) => !v)}
                  className="h-7 gap-1 px-2.5 text-xs"
                >
                  <Compass className="size-3" />
                  Steer by Vibe{discoveryVibeIds.length > 0 ? ` (${discoveryVibeIds.length})` : ""}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={!engineReady || discoveryLoading}
                  onClick={() =>
                    onShuffleDiscovery((discovery?.picks || []).map((p) => p.card.name))
                  }
                  title="Explore a fresh creative batch of commander suggestions"
                  className="h-7 gap-1 px-2.5 text-xs"
                >
                  <RefreshCw className={cn("size-3", discoveryLoading && "animate-spin")} />
                  Shuffle Ideas
                </Button>
              </div>
            </div>

            {/* Extracted Playstyle DNA from the user's library */}
            {discovery && discovery.taste_profile.length > 0 && hasPersonalSignal && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="font-medium text-muted-foreground">Your Playstyle DNA:</span>
                {discovery.taste_profile.map((tag) => (
                  <Badge key={tag} variant="secondary" className="h-5 px-2 text-[11px] font-normal">
                    {tag}
                  </Badge>
                ))}
              </div>
            )}

            {/* Interactive Lane Switcher */}
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "all", label: "All Picks (Balanced Mix)", icon: Sparkles, needsPersonal: false },
                  { id: "taste_match", label: "Matches Your Vibe", icon: Crown, needsPersonal: false },
                  { id: "fresh_colors", label: "Fresh Colors (Broad Stretch)", icon: Compass, needsPersonal: true },
                  { id: "hidden_gem", label: "Hidden Gem Commanders", icon: Gem, needsPersonal: false },
                ] as const
              ).map((item) => {
                const Icon = item.icon;
                const active = effectiveLane === item.id;
                const disabled = item.needsPersonal && !hasPersonalSignal;
                return (
                  <Button
                    key={item.id}
                    type="button"
                    size="xs"
                    variant={active ? "default" : "outline"}
                    disabled={disabled}
                    title={
                      disabled
                        ? "Import a deck or wishlist a commander to discover fresh color identities outside your current colors"
                        : undefined
                    }
                    onClick={() => onDiscoveryLaneChange(item.id)}
                    className="h-7 gap-1.5 rounded-full px-3 text-xs"
                  >
                    <Icon className="size-3" />
                    {item.label}
                  </Button>
                );
              })}
            </div>

            {/* Cold-start / Optional Vibe Steering Chips */}
            {(showVibePicker || !hasPersonalSignal) && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border bg-background/70 p-2.5">
                <span className="mr-1 text-[11px] font-medium text-muted-foreground">
                  Pick vibes to steer Discovery:
                </span>
                {VIBE_CHIPS.map((v) => {
                  const on = discoveryVibeIds.includes(v.id);
                  return (
                    <button
                      key={v.id}
                      type="button"
                      onClick={() =>
                        onDiscoveryVibeIdsChange(
                          on
                            ? discoveryVibeIds.filter((x) => x !== v.id)
                            : [...discoveryVibeIds, v.id]
                        )
                      }
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                        on
                          ? "border-primary bg-primary/15 text-foreground"
                          : "border-border bg-card text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {v.label}
                    </button>
                  );
                })}
                {discoveryVibeIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => onDiscoveryVibeIdsChange([])}
                    className="ml-auto text-[11px] text-primary hover:underline"
                  >
                    Clear vibes
                  </button>
                )}
              </div>
            )}
          </CardHeader>

          <CardContent>
            {!engineReady || (discoveryLoading && !discovery) ? (
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                {Array.from({ length: 8 }).map((_, i) => (
                  <div key={i} className="space-y-2">
                    <Skeleton className="aspect-[488/680] w-full rounded-xl" />
                    <Skeleton className="h-4 w-3/4" />
                    <Skeleton className="h-3 w-full" />
                  </div>
                ))}
              </div>
            ) : !discovery || discovery.picks.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                No commanders matched this lane — try switching to <strong>All Picks</strong> or shuffling ideas.
              </p>
            ) : (
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                {discovery.picks.map((pick, idx) => {
                  const art = resolveCardArt(pick.card, preferredPrints).front;
                  const wishlisted = isCommanderWishlisted(wishlist, pick.card.name);
                  const busy = buildingName === pick.card.name;
                  const laneBadge =
                    pick.lane === "fresh_colors"
                      ? { label: "Fresh Colors", tone: "violet" as const }
                      : pick.lane === "hidden_gem"
                      ? { label: "Hidden Gem", tone: "sky" as const }
                      : { label: "Matches Vibe", tone: "emerald" as const };

                  return (
                    <div
                      key={pick.card.name}
                      className="flex flex-col justify-between gap-2.5 rounded-xl border border-border/75 bg-card/90 p-2.5 transition-colors hover:border-ring/70"
                    >
                      <div className="space-y-2">
                        {/* Visual MTG Card Image with Hover Zoom */}
                        <div className="relative">
                          <button
                            type="button"
                            onClick={(e) => {
                              preview?.hidePreview();
                              onInspectCards(discoveryCards, idx, e.currentTarget);
                            }}
                            onPointerEnter={(e) => {
                              if (e.pointerType !== "touch") {
                                preview?.showPreview(
                                  pick.card.name,
                                  e.currentTarget.getBoundingClientRect(),
                                  art
                                );
                              }
                            }}
                            onPointerLeave={() => preview?.hidePreview()}
                            className={cn(
                              "aspect-[488/680] w-full overflow-hidden bg-[#14110f] ring-1 ring-border/75 shadow-sm transition-transform duration-150 hover:-translate-y-0.5 hover:ring-ring hover:shadow-lg",
                              MTG_CARD_RADIUS_CLS
                            )}
                          >
                            <CardArtworkImg
                              src={art}
                              alt={pick.card.name}
                              loading="eager"
                              imgClassName="h-full w-full scale-[1.015] object-cover"
                              fallback={
                                <span className="flex h-full w-full items-center justify-center p-2 text-center text-xs font-medium text-muted-foreground">
                                  {pick.card.name}
                                </span>
                              }
                            />
                          </button>

                          {/* Floating Wishlist Heart */}
                          <button
                            type="button"
                            title={
                              wishlisted
                                ? `Remove ${pick.card.name} from wishlist`
                                : `Save ${pick.card.name} to Commanders to Build`
                            }
                            aria-label={
                              wishlisted
                                ? `Remove ${pick.card.name} from wishlist`
                                : `Wishlist ${pick.card.name}`
                            }
                            onClick={() =>
                              onToggleWishlist(pick.card.name, {
                                colorIdentity: pick.card.color_identity,
                              })
                            }
                            className={cn(
                              "absolute right-1.5 top-1.5 flex size-7 items-center justify-center rounded-full border backdrop-blur-md transition-colors",
                              wishlisted
                                ? "border-rose-400/70 bg-rose-600/90 text-white"
                                : "border-white/20 bg-zinc-950/75 text-zinc-200 hover:bg-rose-600/80 hover:text-white"
                            )}
                          >
                            <Heart className={cn("size-3.5", wishlisted && "fill-current")} />
                          </button>
                        </div>

                        {/* Lane Badge + Partner indicator + Calibrated AI Fit */}
                        <div className="space-y-1 px-0.5">
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <div className="flex flex-wrap items-center gap-1">
                              <ToneBadge tone={laneBadge.tone} className="px-1.5 py-0.5 text-[10px]">
                                {laneBadge.label}
                              </ToneBadge>
                              {pick.card.is_partner_capable && (
                                <ToneBadge
                                  tone="amber"
                                  title="Can pair with a second Partner / Background commander"
                                  className="px-1.5 py-0.5 text-[10px]"
                                >
                                  Partner
                                </ToneBadge>
                              )}
                            </div>
                            {pick.match_pct != null && (
                              <span className="font-mono text-[10px] font-semibold text-muted-foreground">
                                {pick.match_pct}% fit
                              </span>
                            )}
                          </div>
                          <p className="text-[11px] leading-snug text-foreground/90">
                            {pick.reason}
                          </p>
                        </div>
                      </div>

                      {/* Clean Action Row */}
                      <div className="flex items-center gap-1 pt-0.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="secondary"
                          disabled={!engineReady || Boolean(buildingName)}
                          onClick={() => handleBuildStarter(pick.card.name, true)}
                          className="h-7 flex-1 gap-1 px-2 text-[11px]"
                        >
                          {busy ? <Loader2 className="size-3 animate-spin" /> : <Wand2 className="size-3" />}
                          Build 100
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={!engineReady}
                          onClick={() => onExploreCommander(pick.card.name)}
                          className="h-7 px-2 text-[11px]"
                        >
                          Staples
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* SECTION 4: COLLAPSIBLE POPULAR EDHREC DIRECTORY & THEMES */}
      <CommanderDirectoryCard
        engineReady={engineReady}
        onBuildCommander={async (commanderName, generateSkeleton) => {
          await handleBuildStarter(commanderName, generateSkeleton);
        }}
        onExploreCommander={onExploreCommander}
        onExploreTheme={onExploreTheme}
        resolveCommanderArt={resolveCommanderArtUrl}
      />
    </div>
  );
}
