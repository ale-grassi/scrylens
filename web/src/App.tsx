import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  Bookmark,
  Bot,
  Check,
  ChevronDown,
  Compass,
  Dices,
  Download,
  ExternalLink,
  Gem,
  HelpCircle,
  Home,
  Info,
  Loader2,
  Moon,
  PackageCheck,
  Pencil,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Tag,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Toaster } from "@/components/ui/sonner";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AskAiDialog } from "@/components/AskAiDialog";
import { CardDetailModal } from "@/components/CardDetailModal";
import { CollectionDialog } from "@/components/CollectionDialog";
import { CardGridSkeleton, CardResultsView } from "@/components/CardGrid";
import { CardName, CardPreviewProvider } from "@/components/CardHoverPreview";
import {
  BracketBadge,
  formatTagDescriptionPlain,
  MtgCardBack,
  PreferredPrintsProvider,
  TagCatalogProvider,
  ViewModeToggle,
} from "@/components/CardVisuals";
import { computeEffectiveBracket, DeckGapsView, ROLE_GROUP_PRIORITY } from "@/components/DeckGapsView";
import { ExportDeckDialog } from "@/components/ExportDeckDialog";
import { HomeHubView, type DiscoveryLane } from "@/components/HomeHubView";
import { ImportDeckDialog } from "@/components/ImportDeckDialog";
import { ManaSymbols } from "@/components/ManaText";
import { SampleHandDialog } from "@/components/SampleHandDialog";
import { SwapWorkbenchDialog } from "@/components/SwapWorkbenchDialog";
import { TagsView } from "@/components/TagsView";
import { type ComboOption, TokenCombobox } from "@/components/TokenCombobox";
import { TriageSheet } from "@/components/TriageSheet";
import { useScrylensWorker } from "@/hooks/useScrylensWorker";
import { useTriageStore } from "@/hooks/useTriageStore";
import {
  cardKey,
  clearDeckHashFromUrl,
  colorIdentityWithin,
  decodeDeckFragment,
  EXCLUDABLE_TYPES,
  formatCardPrice,
  parseFiniteNumber,
  readStateFromUrl,
  sanitizeIsoDate,
  sanitizeNumParam,
  SEARCH_DEFAULTS,
  splitList,
  validateRegex,
  writeStateToUrl,
} from "@/lib/deckCodec";
import { buildCommanderEdhrecSpec, edhrecSpecsMatch, fetchEdhrecInput, MAX_EDHREC_PAGES } from "@/lib/edhrec";
import {
  CARD_TYPE_SLUGS,
  extractQueryAutocompleteToken,
  formatSimilarToken,
  formatUnifiedQuery,
  parseUnifiedQuery,
  QUERY_SYNTAX_EXAMPLES,
  RARITY_SLUGS,
} from "@/lib/querySyntax";
import { detectDeckUrl, normalizeImportedDeckText } from "@/lib/deckImport";
import {
  addCardToDeckText,
  autoFixLegalityInDeckText,
  computeDeckDiff,
  deduplicateDeckText,
  extractDeckCustomTags,
  type LegalitySummary,
  parseLegalitySummary,
  removeCardFromDeckText,
  removeCardsFromDeckText,
  setCardTagInDeckText,
  setCommandersInDeckText,
} from "@/lib/deckEdit";
import {
  deckIdentityKey,
  duplicateSavedDeck,
  loadDeckLibrary,
  removeSavedDeck,
  type SavedDeckEntry,
  upsertSavedDeck,
} from "@/lib/deckLibrary";
import {
  CollectionContext,
  collectionStats,
  loadCollection,
  saveCollection,
  type CollectionMap,
} from "@/lib/collection";
import {
  loadPreferredPrints,
  persistPreferredPrints,
  type PreferredPrint,
} from "@/lib/preferredPrints";
import {
  isCommanderWishlisted,
  loadWishlistCommanders,
  toggleWishlistCommander,
  updateWishlistCommanderNote,
  type WishlistCommander,
} from "@/lib/wishlist";
import type {
  CardHit,
  CommanderDiscoveryResponse,
  CommittedDeck,
  Currency,
  DeckCardsResponse,
  DeckCombosReport,
  DeckCutsReport,
  EdhrecPageData,
  GapQuerySpec,
  GapReport,
  SearchResponse,
  SearchState,
  SkeletonResponse,
  TabId,
  TriageDecision,
  ViewMode,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const VIEW_KEY = "scrylens-view-v1";
const THEME_KEY = "scrylens-theme-v1";
const CURRENCY_KEY = "scrylens-currency-v1";
const LAST_DECK_KEY = "scrylens-last-deck-v1";
const DISCOVER_PAGE_SIZE = 48;

interface UpgradePreset {
  label: string;
  patch: Partial<SearchState>;
  reset?: boolean;
  isActive: (s: SearchState) => boolean;
}

const PRESET_RESET: Partial<SearchState> = {
  type: "",
  tags: [],
  any: [],
  notTags: [],
  mv: "",
  usdMin: "",
  usdMax: "",
  eurMin: "",
  eurMax: "",
  rarities: [],
  notRarities: [],
  colors: "",
  colorMode: "",
  ciFilter: "",
  ciMode: "",
  notOracle: [],
  newOnly: false,
  noLands: true,
  sort: "rrf",
};

const DECK_UPGRADE_CHIPS: UpgradePreset[] = [
  {
    label: "All Roles",
    patch: { ...PRESET_RESET, q: "", sort: undefined, newOnly: undefined },
    isActive: (s) =>
      !s.q &&
      s.like.length === 0 &&
      !s.name &&
      !s.rx &&
      !s.type &&
      s.notTypes.length === 0 &&
      s.tags.length === 0 &&
      s.any.length === 0 &&
      s.notTags.length === 0 &&
      !s.mv &&
      !s.mvMin,
  },
  {
    label: "Card Draw",
    patch: { ...PRESET_RESET, tags: ["draw-engine"], sort: undefined, newOnly: undefined },
    isActive: (s) => s.tags.length === 1 && s.tags[0] === "draw-engine" && !s.type,
  },
  {
    label: "Ramp ≤3",
    patch: { ...PRESET_RESET, tags: ["ramp"], notTags: ["spot-removal"], mv: "3", sort: undefined, newOnly: undefined },
    isActive: (s) => s.tags.length === 1 && s.tags[0] === "ramp" && s.mv === "3",
  },
  {
    label: "Removal",
    patch: { ...PRESET_RESET, tags: ["spot-removal"], sort: undefined, newOnly: undefined },
    isActive: (s) => s.tags.length === 1 && s.tags[0] === "spot-removal",
  },
  {
    label: "Board Wipes",
    patch: { ...PRESET_RESET, tags: ["sweeper"], sort: undefined, newOnly: undefined },
    isActive: (s) => s.tags.length === 1 && s.tags[0] === "sweeper",
  },
  {
    label: "Protection",
    patch: { ...PRESET_RESET, any: [["protects-all", "protects-creature", "phasing"]], sort: undefined, newOnly: undefined },
    isActive: (s) =>
      s.any.length === 1 && s.any[0].includes("protects-all") && s.any[0].includes("protects-creature"),
  },
  {
    label: "Creatures",
    patch: { ...PRESET_RESET, type: "creature", sort: undefined, newOnly: undefined },
    isActive: (s) => s.type === "creature" && s.tags.length === 0 && s.any.length === 0,
  },
];

function loadSavedCurrency(): Currency {
  try {
    return localStorage.getItem(CURRENCY_KEY) === "usd" ? "usd" : "eur";
  } catch {
    return "eur";
  }
}

function getSortOptions(currency: Currency): { value: string; label: string }[] {
  return [
    { value: "default", label: "Best Match (Default)" },
    { value: "mv", label: "Lowest Mana Cost" },
    { value: currency === "usd" ? "price_usd" : "price_eur", label: "Cheapest First" },
    { value: "agreement", label: "Multi-Signal Match" },
  ];
}

const CARD_TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: "__any__", label: "Any type" },
  { value: "permanent", label: "Permanent" },
  { value: "creature", label: "Creature" },
  { value: "instant", label: "Instant" },
  { value: "sorcery", label: "Sorcery" },
  { value: "artifact", label: "Artifact" },
  { value: "enchantment", label: "Enchantment" },
  { value: "planeswalker", label: "Planeswalker" },
  { value: "land", label: "Land" },
  { value: "noncreature", label: "Noncreature" },
];

function loadSavedView(): ViewMode {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function loadSavedTheme(): "dark" | "light" {
  try {
    return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

function formatModelLabel(id: string, isV4 = false): string {
  if (id === "synergy") return isV4 ? "ScryLens v4" : "ScryLens AI";
  return id;
}

const TACTICAL_FOCUS_PRESETS: { value: number; label: string; short: string; desc: string }[] = [
  {
    value: -0.2,
    label: "Commander staples",
    short: "Commander staples",
    desc: "Lean toward proven payoffs most players run with this commander.",
  },
  {
    value: 0,
    label: "Balanced",
    short: "Balanced",
    desc: "Mix your commander's staples with synergies from the rest of your deck.",
  },
  {
    value: 0.25,
    label: "My deck's strategy",
    short: "My deck's strategy",
    desc: "Favor cards that fit your specific 99 and sub-themes over generic staples.",
  },
  {
    value: 0.5,
    label: "Deep deck synergy",
    short: "Deep deck synergy",
    desc: "Strongly prioritize your 99's unique packages and downplay generic staples.",
  },
];

function formatTacticalFocusLabel(gamma: number): string {
  const exact = TACTICAL_FOCUS_PRESETS.find((p) => Math.abs(p.value - gamma) < 0.015);
  if (exact) return exact.short;
  return gamma > 0 ? "Custom (deck-focused)" : "Custom (commander-focused)";
}

/** Plain-English recommendation focus popover for ScryLens v4 (commander staples vs. your 99's synergies). */
function TacticalFocusPopover({
  value,
  onChange,
}: {
  value: number;
  onChange: (next: number) => void;
}) {
  const isCustom = Math.abs(value) >= 0.01;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={isCustom ? "secondary" : "outline"}
          size="xs"
          title="Choose whether ScryLens prioritizes commander staples or your specific 99"
          className={cn(
            "h-7 w-[208px] shrink-0 justify-between gap-1.5 rounded-md px-2.5 text-[11px]",
            isCustom
              ? "border-emerald-500/50 bg-emerald-500/15 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
              : "font-normal text-muted-foreground hover:text-foreground"
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <Sparkles className="size-3 shrink-0" />
            <span className="truncate">Match: {formatTacticalFocusLabel(value)}</span>
          </span>
          <ChevronDown className="size-3 shrink-0 opacity-65" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-2.5 p-3 text-xs">
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-foreground">What should ScryLens match?</span>
            {isCustom && (
              <button
                type="button"
                onClick={() => onChange(0)}
                className="text-[11px] text-primary hover:underline"
              >
                Reset
              </button>
            )}
          </div>
          <p className="text-[11px] leading-snug text-muted-foreground">
            Balance classic cards for your commander against synergies tailored to the rest of your deck.
          </p>
        </div>

        <div className="space-y-1.5" role="radiogroup" aria-label="Recommendation focus">
          {TACTICAL_FOCUS_PRESETS.map((p) => {
            const active = Math.abs(p.value - value) < 0.015;
            return (
              <button
                key={p.label}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => onChange(p.value)}
                className={cn(
                  "flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors",
                  active
                    ? "border-primary/50 bg-accent/70"
                    : "border-border/70 bg-background hover:bg-accent/40"
                )}
              >
                <span
                  className={cn(
                    "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border",
                    active
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-muted-foreground/40"
                  )}
                >
                  {active && <Check className="size-2.5 stroke-[3]" />}
                </span>
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-foreground">{p.label}</span>
                    {p.value === 0 && (
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px] font-normal">
                        Default
                      </Badge>
                    )}
                  </span>
                  <span className="block text-[11px] leading-snug text-muted-foreground">
                    {p.desc}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** Centralized EDHREC blend toggle + AI-vs-EDHREC info popover (reused across mobile & desktop toolbars). */
function EdhrecControlGroup({
  showToggle,
  isActive,
  onToggle,
  compact = false,
}: {
  showToggle: boolean;
  isActive: boolean;
  onToggle: () => void;
  compact?: boolean;
}) {
  return (
    <div className="flex items-center gap-1">
      {showToggle && (
        <Button
          type="button"
          variant={isActive ? "secondary" : "outline"}
          size="sm"
          aria-pressed={isActive}
          title="Blend live community picks from EDHREC.com for your commander into these AI results"
          onClick={onToggle}
          className={cn(
            "h-8 shrink-0 text-xs",
            compact ? "gap-1 px-2" : "w-[144px] justify-center gap-1.5 px-2.5",
            isActive &&
              "border-violet-500/50 bg-violet-500/15 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
          )}
        >
          <Compass className="size-3.5" />
          <span>{compact ? "EDHREC" : isActive ? "EDHREC Blended" : "Include EDHREC"}</span>
        </Button>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="icon-sm"
            aria-label="How ScryLens AI compares to EDHREC"
            title="How ScryLens AI compares to EDHREC"
            className="size-8 text-muted-foreground hover:text-foreground"
          >
            <Info className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80 space-y-2.5 p-3.5 text-xs">
          <div className="font-semibold text-foreground">ScryLens AI vs. EDHREC</div>
          <ul className="space-y-2 text-muted-foreground">
            <li>
              <strong className="text-foreground">Reads all 100 cards, not just your commander:</strong>{" "}
              EDHREC averages generic decks for one commander. ScryLens AI scores all 32,654 legal cards against your entire 99 to match your exact sub-themes.
            </li>
            <li>
              <strong className="text-foreground">Surfaces Rare · EDHREC #3,500+ gems:</strong>{" "}
              Popularity pages bury deep cuts below staples. Badges like{" "}
              <span className="font-mono text-[11px] text-sky-600 dark:text-sky-400">Rare · EDHREC #14,332</span>{" "}
              show the exact EDHREC rank of overlooked fits ScryLens AI pulled up.
            </li>
            <li>
              <strong className="text-foreground">Zero wait on brand-new sets:</strong>{" "}
              <span className="font-mono text-[11px] text-fuchsia-600 dark:text-fuchsia-400">New card (2026)</span>{" "}
              releases match immediately from rules text without waiting months for EDHREC deck counts.
            </li>
          </ul>
          <p className="border-t pt-2 text-[11px] text-muted-foreground">
            Switch to the <strong>EDHREC Staples</strong> lens above to blend live community staples alongside ScryLens AI (or add custom EDHREC themes under <strong>More Filters</strong>).
          </p>
        </PopoverContent>
      </Popover>
    </div>
  );
}

export function App() {
  const onSynergyReadyRef = useRef<() => void>(() => {});
  const hasSearchedOnceRef = useRef(false);

  const handleSynergyReady = useCallback(() => {
    onSynergyReadyRef.current();
  }, []);

  const engine = useScrylensWorker({ onSynergyReady: handleSynergyReady });
  const [activeDeckId, setActiveDeckId] = useState<string | null>(null);
  const triage = useTriageStore(activeDeckId);

  const [theme, setTheme] = useState<"dark" | "light">(loadSavedTheme);
  const [currency, setCurrency] = useState<Currency>(loadSavedCurrency);
  const [preferredPrints, setPreferredPrints] = useState<Record<string, PreferredPrint>>(loadPreferredPrints);
  const [collection, setCollection] = useState<CollectionMap>(loadCollection);
  const [collectionOpen, setCollectionOpen] = useState(false);
  const [wishlist, setWishlist] = useState<WishlistCommander[]>(loadWishlistCommanders);
  const [homeDiscoveryLane, setHomeDiscoveryLane] = useState<DiscoveryLane>("all");
  const [homeDiscoveryVibeIds, setHomeDiscoveryVibeIds] = useState<string[]>([]);
  const [homeDiscoverySeed, setHomeDiscoverySeed] = useState(0);
  const [homeDiscoveryExcluded, setHomeDiscoveryExcluded] = useState<string[]>([]);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importDialogTab, setImportDialogTab] = useState<"import" | "build">("import");
  const [activeTab, setActiveTab] = useState<TabId>("home");
  const [deckEditorOpen, setDeckEditorOpen] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>(loadSavedView);
  const [triageOpen, setTriageOpen] = useState(false);
  const [askAiOpen, setAskAiOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [sampleHandOpen, setSampleHandOpen] = useState(false);
  const [swapTarget, setSwapTarget] = useState<CardHit | null>(null);
  const [deckCuts, setDeckCuts] = useState<DeckCutsReport | null>(null);
  const cutsSeqRef = useRef(0);
  const [deckBaselineText, setDeckBaselineText] = useState<string>("");
  const [deckUndoStack, setDeckUndoStack] = useState<string[]>([]);
  const [deckRedoStack, setDeckRedoStack] = useState<string[]>([]);
  const [mobileQuickFiltersOpen, setMobileQuickFiltersOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [tagsDialogOpen, setTagsDialogOpen] = useState(false);

  // Unified Scryfall-style query bar (`draftQ`) + optional More Filters panel drafts
  const [search, setSearchState] = useState<SearchState>(SEARCH_DEFAULTS);
  const [draftQ, setDraftQ] = useState("");
  const [draftTags, setDraftTags] = useState("");
  const [draftAny, setDraftAny] = useState("");
  const [draftNotTags, setDraftNotTags] = useState("");
  const [draftEdhrec, setDraftEdhrec] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftRx, setDraftRx] = useState("");
  const [draftMvMin, setDraftMvMin] = useState("");
  const [draftPowerMin, setDraftPowerMin] = useState("");
  const [draftPowerMax, setDraftPowerMax] = useState("");
  const [draftToughMin, setDraftToughMin] = useState("");
  const [draftReleasedAfter, setDraftReleasedAfter] = useState("");
  const moreFiltersRef = useRef<HTMLDivElement | null>(null);

  // Discover results
  const [discoverItems, setDiscoverItems] = useState<CardHit[]>([]);
  const sleeperResultCount = useMemo(
    () => discoverItems.reduce((acc, card) => acc + (card.is_sleeper ? 1 : 0), 0),
    [discoverItems]
  );
  const [discoverMeta, setDiscoverMeta] = useState<{
    total: number;
    shown: number;
    ms: number;
    inferred: string[];
    boost: boolean;
    edhrecPages: string[];
    activeModels: string[];
  } | null>(null);
  const [discoverLimit, setDiscoverLimit] = useState(DISCOVER_PAGE_SIZE);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [showDiscoverBusy, setShowDiscoverBusy] = useState(false);
  const [discoverLoadingMore, setDiscoverLoadingMore] = useState(false);
  const [discoverLoadingLabel, setDiscoverLoadingLabel] = useState("");
  useEffect(() => {
    if (!discoverLoading) {
      setShowDiscoverBusy(false);
      return;
    }
    const id = window.setTimeout(() => setShowDiscoverBusy(true), 140);
    return () => window.clearTimeout(id);
  }, [discoverLoading]);
  const [discoverError, setDiscoverError] = useState("");
  const [edhrecWarning, setEdhrecWarning] = useState("");
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const [hasSearchedOnce, setHasSearchedOnce] = useState(false);
  hasSearchedOnceRef.current = hasSearchedOnce;

  // Deck state + local multi-deck library
  const [deckText, setDeckText] = useState("");
  const [committedDeck, setCommittedDeck] = useState<CommittedDeck | null>(null);
  const [restoringDeck, setRestoringDeck] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    if (window.location.hash.startsWith("#deck=")) return true;
    const params = new URLSearchParams(window.location.search);
    const rawTab = params.get("tab");
    const wantsDeckTab =
      rawTab === "overview" ||
      rawTab === "deck" ||
      rawTab === "cards" ||
      rawTab === "combos" ||
      ((rawTab === "upgrades" || rawTab === "discover") && params.get("deck") !== "0");
    if (wantsDeckTab) {
      try {
        return Boolean((localStorage.getItem(LAST_DECK_KEY) || "").trim());
      } catch {
        return false;
      }
    }
    return false;
  });
  const [savedDecks, setSavedDecks] = useState<SavedDeckEntry[]>(loadDeckLibrary);
  const savedDecksRef = useRef<SavedDeckEntry[]>(savedDecks);
  savedDecksRef.current = savedDecks;
  const activeDeckIdRef = useRef<string | null>(activeDeckId);
  activeDeckIdRef.current = activeDeckId;
  const [deckCombos, setDeckCombos] = useState<DeckCombosReport | null>(null);
  const [combosLoading, setCombosLoading] = useState(false);
  const [combosError, setCombosError] = useState("");
  const combosSeqRef = useRef(0);
  const deckAnalysisSeqRef = useRef(0);
  const lastHashDeckRef = useRef<string | null>(null);
  const lastAppliedHashRef = useRef<string>("");

  // Tag browser dialog query
  const [tagsQuery, setTagsQuery] = useState("");

  // Modal state (snapshots list on open so background searches never swap cards underneath the user! U5)
  const [modalOpen, setModalOpen] = useState(false);
  const [modalCards, setModalCards] = useState<CardHit[]>([]);
  const [modalIndex, setModalIndex] = useState(0);
  const modalTriggerRef = useRef<HTMLElement | null>(null);
  const suppressModalFocusRestoreRef = useRef(false);

  // Refs for keyboard focus, initial boot, queued searches during restart, and stale-response cancellation
  const conceptInputRef = useRef<HTMLInputElement | null>(null);
  const tagsInputRef = useRef<HTMLInputElement | null>(null);
  const triageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const initialBootDoneRef = useRef(false);
  const pendingRunRef = useRef<"discover" | null>(null);
  const discoverSeqRef = useRef(0);
  const discoverAbortRef = useRef<AbortController | null>(null);
  const committedDeckRef = useRef<CommittedDeck | null>(null);
  committedDeckRef.current = committedDeck;
  const deckCommanderEdhSpec =
    committedDeck && committedDeck.report.commanders.length > 0
      ? buildCommanderEdhrecSpec(committedDeck.report.commanders)
      : "";
  const deckCommanderEdhSpecRef = useRef<string>("");
  deckCommanderEdhSpecRef.current = deckCommanderEdhSpec;
  const triageItemsRef = useRef(triage.items);
  triageItemsRef.current = triage.items;
  const searchRef = useRef<SearchState>(search);
  searchRef.current = search;

  // Apply light/dark class on <html>
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const syncDraftsFromState = useCallback((s: SearchState) => {
    const cmdSpec = deckCommanderEdhSpecRef.current;
    setDraftQ(formatUnifiedQuery(s, { commanderEdhrecSpec: cmdSpec }));
    setDraftTags(s.tags.join(", "));
    setDraftAny(s.any.map((g) => g.join(", ")).join("; "));
    setDraftNotTags(s.notTags.join(", "));
    setDraftEdhrec(
      s.edhrec
        .map((spec) => (cmdSpec && edhrecSpecsMatch(spec, cmdSpec) ? "commander" : spec))
        .join("; ")
    );
    setDraftName(s.name);
    setDraftRx(s.rx);
    setDraftMvMin(s.mvMin);
    setDraftPowerMin(s.powerMin);
    setDraftPowerMax(s.powerMax);
    setDraftToughMin(s.toughMin);
    setDraftReleasedAfter(s.releasedAfter);
  }, []);

  const readDraftOverlay = useCallback(
    (base: SearchState, rawOverride?: string, includePanelDrafts = false): SearchState => {
      const cmdSpec = deckCommanderEdhSpecRef.current;
      const parsed = parseUnifiedQuery(rawOverride ?? draftQ, base, { commanderEdhrecSpec: cmdSpec });
      if (!includePanelDrafts) return parsed;
      const edhSpecs = splitList(draftEdhrec, ";")
        .map((s) => (s.toLowerCase() === "commander" && cmdSpec ? cmdSpec : s))
        .slice(0, MAX_EDHREC_PAGES);
      return {
        ...parsed,
        tags: splitList(draftTags, ","),
        any: splitList(draftAny, ";")
          .map((g) => splitList(g, ","))
          .filter((g) => g.length > 0),
        notTags: splitList(draftNotTags, ","),
        edhrec: edhSpecs,
        name: draftName.trim(),
        rx: draftRx.trim(),
        mvMin: sanitizeNumParam(draftMvMin, { min: 0 }),
        powerMin: sanitizeNumParam(draftPowerMin),
        powerMax: sanitizeNumParam(draftPowerMax),
        toughMin: sanitizeNumParam(draftToughMin),
        releasedAfter: sanitizeIsoDate(draftReleasedAfter),
      };
    },
    [
      draftQ,
      draftTags,
      draftAny,
      draftNotTags,
      draftEdhrec,
      draftName,
      draftRx,
      draftMvMin,
      draftPowerMin,
      draftPowerMax,
      draftToughMin,
      draftReleasedAfter,
    ]
  );

  const rxError = useMemo(() => {
    const parsedRx = parseUnifiedQuery(draftQ, search, { commanderEdhrecSpec: deckCommanderEdhSpec }).rx;
    return validateRegex(draftRx) || validateRegex(parsedRx);
  }, [draftQ, draftRx, search, deckCommanderEdhSpec]);

  // Execute Discover / Find in WASM (with optional live client-side EDHREC fetch)
  const executeDiscover = useCallback(
    async (
      st: SearchState,
      limit: number,
      opts: { clearError?: boolean; deckOverride?: CommittedDeck | null; append?: boolean } = {}
    ) => {
      const { clearError = true, deckOverride, append = false } = opts;
      // Bump sequence & cancel any in-flight EDHREC fetch BEFORE validation so stale results can never overwrite errors
      const seq = ++discoverSeqRef.current;
      if (discoverAbortRef.current) {
        discoverAbortRef.current.abort();
        discoverAbortRef.current = null;
      }
      if (clearError) engine.setEngineError("");
      setEdhrecWarning("");

      const rxErr = validateRegex(st.rx);
      if (rxErr) {
        setDiscoverLoading(false);
        setDiscoverLoadingMore(false);
        setDiscoverLoadingLabel("");
        setDiscoverError(rxErr);
        setDiscoverItems([]);
        setDiscoverMeta(null);
        setFiltersOpen(true);
        setHasSearchedOnce(true);
        return;
      }

      setDiscoverError("");
      if (append) {
        setDiscoverLoadingMore(true);
      } else {
        setDiscoverLoadingMore(false);
        setDiscoverLoading(true);
        setDiscoverLoadingLabel(st.edhrec.length > 0 ? "Fetching EDHREC…" : "Searching…");
      }
      const t0 = performance.now();

      const activeDeck = deckOverride !== undefined ? deckOverride : committedDeckRef.current;
      const useDeck = Boolean(activeDeck?.text && st.useDeck);

      // Fetch any requested EDHREC pages on the main thread (CORS *, capped, deduped by resolved page)
      const fetchedEdhrec: EdhrecPageData[] = [];
      const seenResolvedPages = new Set<string>();
      const edhrecErrors: string[] = [];
      const edhSpecs = st.edhrec.slice(0, MAX_EDHREC_PAGES);
      if (edhSpecs.length > 0) {
        const abortCtrl = new AbortController();
        discoverAbortRef.current = abortCtrl;
        const settled = await Promise.allSettled(
          edhSpecs.map((spec) => fetchEdhrecInput(spec, abortCtrl.signal))
        );
        if (seq !== discoverSeqRef.current) return;
        for (const r of settled) {
          if (r.status === "fulfilled") {
            if (!seenResolvedPages.has(r.value.page)) {
              seenResolvedPages.add(r.value.page);
              fetchedEdhrec.push(r.value);
            }
          } else {
            const err = r.reason;
            if (err instanceof DOMException && err.name === "AbortError") continue;
            edhrecErrors.push(err instanceof Error ? err.message : String(err));
          }
        }
      }

      const hasNonEdhrecRank = Boolean(st.q || st.like.length || useDeck);
      if (edhrecErrors.length > 0) {
        const combinedWarn = edhrecErrors.join(" · ");
        if (fetchedEdhrec.length === 0 && !hasNonEdhrecRank) {
          setDiscoverError(combinedWarn);
          setDiscoverItems([]);
          setDiscoverMeta(null);
          engine.setEngineError(combinedWarn);
          setDiscoverLoading(false);
          setDiscoverLoadingLabel("");
          setHasSearchedOnce(true);
          return;
        }
        setEdhrecWarning(combinedWarn);
        toast.warning(edhrecErrors[0]);
      }

      setDiscoverLoadingLabel("Searching…");
      const hasRankChannel = Boolean(hasNonEdhrecRank || fetchedEdhrec.length > 0);
      const mvMinVal = parseFiniteNumber(st.mvMin);
      const mvMaxVal = parseFiniteNumber(st.mv);
      const pMinVal = parseFiniteNumber(st.powerMin);
      const pMaxVal = parseFiniteNumber(st.powerMax);
      const tMinVal = parseFiniteNumber(st.toughMin);
      const tMaxVal = parseFiniteNumber(st.toughMax);

      const effectiveExcludeLands = st.type === "land" ? null : st.noLands ? true : null;
      const rejectedInDeck = useDeck
        ? triageItemsRef.current.filter((it) => it.decision === "reject").map((it) => it.name)
        : [];
      const effectiveSleeperOnly = st.lens === "sleeper";
      const effectiveNewOnly = st.lens === "newest" || st.newOnly;
      const effectiveSort =
        st.sort === "rrf"
          ? st.lens === "sleeper"
            ? "sleeper"
            : st.lens === "newest"
            ? "newest"
            : hasRankChannel
            ? "rrf"
            : "edhrec"
          : st.sort;

      const payload = {
        concept: st.q || null,
        tags: st.tags.length ? st.tags : null,
        any_tags: st.any.length ? st.any : null,
        not_tags: st.notTags.length ? st.notTags : null,
        like: st.like.length ? st.like : null,
        for_deck_text: useDeck && activeDeck ? activeDeck.text : null,
        combo_deck_text: useDeck && activeDeck ? activeDeck.text : null,
        exclude_two_card_combos: Boolean(useDeck && activeDeck && st.no2c),
        exclude_all_combos: Boolean(useDeck && activeDeck && st.noAllCombos),
        previously_cut: rejectedInDeck.length ? rejectedInDeck : null,
        edhrec: fetchedEdhrec.length ? fetchedEdhrec : null,
        edhrec_top: 60,
        oracle_regex: st.rx || null,
        name_contains: st.name || null,
        ci: useDeck && activeDeck ? activeDeck.report.color_identity || null : st.ci || null,
        ci_filter: st.ciFilter || null,
        ci_mode: st.ciMode || null,
        colors: st.colors || null,
        color_mode: st.colorMode || null,
        mv_min: mvMinVal,
        mv_max: mvMaxVal,
        usd_min: parseFiniteNumber(st.usdMin),
        usd_max: parseFiniteNumber(st.usdMax),
        eur_min: parseFiniteNumber(st.eurMin),
        eur_max: parseFiniteNumber(st.eurMax),
        rarities: st.rarities.length ? st.rarities : null,
        not_rarities: st.notRarities.length ? st.notRarities : null,
        not_oracle_contains: st.notOracle.length ? st.notOracle : null,
        any_oracle_contains: st.anyOracle.length ? st.anyOracle : null,
        keywords: st.keywords.length ? st.keywords : null,
        not_keywords: st.notKeywords.length ? st.notKeywords : null,
        sets: st.sets.length ? st.sets : null,
        not_sets: st.notSets.length ? st.notSets : null,
        is_commander: st.isCommander,
        is_partner: st.isPartner,
        is_mdfc: st.isMdfc,
        is_dfc: st.isDfc,
        is_transform: st.isTransform,
        is_reprint: st.isReprint,
        power_min: pMinVal,
        power_max: pMaxVal,
        toughness_min: tMinVal,
        toughness_max: tMaxVal,
        card_types: st.type ? [st.type] : null,
        not_types: st.notTypes.length ? st.notTypes : null,
        type_terms: st.typeTerms.length ? st.typeTerms : null,
        not_type_terms: st.notTypeTerms.length ? st.notTypeTerms : null,
        any_type_terms: st.anyTypeTerms.length ? st.anyTypeTerms : null,
        trigger_subject: st.trig || null,
        released_after: sanitizeIsoDate(st.releasedAfter) || null,
        released_before: sanitizeIsoDate(st.releasedBefore) || null,
        no_gc: st.noGc,
        exclude_lands: effectiveExcludeLands,
        new_only: effectiveNewOnly,
        sleeper_only: effectiveSleeperOnly,
        no_pop_tiebreak: st.noPop,
        strict_structured: !st.boost,
        synergy_cfg_gamma: Math.abs(st.cfgGamma) >= 0.01 ? st.cfgGamma : null,
        sort: effectiveSort,
        top: limit,
      };

      const isPureSimilar =
        st.like.length > 0 &&
        !st.q &&
        st.tags.length === 0 &&
        st.any.length === 0 &&
        st.notTags.length === 0 &&
        fetchedEdhrec.length === 0 &&
        !st.rx &&
        !st.name &&
        !useDeck &&
        !st.newOnly &&
        !st.releasedAfter &&
        !st.releasedBefore &&
        !st.trig &&
        mvMinVal === null &&
        pMinVal === null &&
        pMaxVal === null &&
        tMinVal === null &&
        tMaxVal === null &&
        st.notTypes.length === 0 &&
        st.typeTerms.length === 0 &&
        st.notTypeTerms.length === 0 &&
        st.anyTypeTerms.length === 0 &&
        st.anyOracle.length === 0 &&
        st.keywords.length === 0 &&
        st.notKeywords.length === 0 &&
        st.sets.length === 0 &&
        st.notSets.length === 0 &&
        st.isCommander === null &&
        st.isPartner === null &&
        st.isMdfc === null &&
        st.isDfc === null &&
        st.isTransform === null &&
        st.isReprint === null &&
        !st.no2c &&
        !st.noAllCombos &&
        st.sort === "rrf";

      const op = isPureSimilar ? "similar" : hasRankChannel ? "discover" : "find";
      try {
        if (st.no2c && activeDeck) {
          setDiscoverLoadingLabel("Loading local combos…");
          await engine.ensureCombos();
          if (seq !== discoverSeqRef.current) return;
          setDiscoverLoadingLabel("Searching…");
        }
        const res = await engine.call<SearchResponse>(op, payload);
        if (seq !== discoverSeqRef.current) return;
        const ms = Math.round(performance.now() - t0);
        setDiscoverItems(res.top || []);
        setDiscoverMeta({
          total: res.total_matches,
          shown: res.shown,
          ms,
          inferred: res.inferred_tags || [],
          boost: op === "discover" && st.boost,
          edhrecPages: fetchedEdhrec.map((p) => p.page),
          activeModels: res.active_models || [],
        });
      } catch (err) {
        if (seq !== discoverSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (append) {
          toast.error(msg);
        } else {
          setDiscoverItems([]);
          setDiscoverMeta(null);
          setDiscoverError(msg);
          engine.setEngineError(msg);
        }
      } finally {
        if (seq === discoverSeqRef.current) {
          setDiscoverLoading(false);
          setDiscoverLoadingMore(false);
          setDiscoverLoadingLabel("");
          setHasSearchedOnce(true);
        }
      }
    },
    [engine]
  );

  // Unified search updater: parses the Scryfall-style query bar (plus optional More Filters drafts) unless reset=true
  const updateSearch = useCallback(
    (
      patch: Partial<SearchState>,
      opts: {
        reset?: boolean;
        push?: boolean;
        run?: boolean;
        tab?: TabId;
        rawQuery?: string;
        includePanelDrafts?: boolean;
        scrollToTop?: boolean;
      } = {}
    ) => {
      const {
        reset = false,
        push = false,
        run = true,
        tab,
        rawQuery,
        includePanelDrafts = false,
        scrollToTop = false,
      } = opts;
      const base = reset
        ? SEARCH_DEFAULTS
        : readDraftOverlay(searchRef.current, rawQuery, includePanelDrafts);
      const next: SearchState = { ...base, ...patch };
      const targetTab = tab ?? activeTab;
      if (tab) setActiveTab(tab);
      setSearchState(next);
      syncDraftsFromState(next);
      setDiscoverLimit(DISCOVER_PAGE_SIZE);
      writeStateToUrl(next, targetTab, viewMode, [], push);
      if (scrollToTop) {
        suppressModalFocusRestoreRef.current = true;
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
      }
      if (run) {
        if (engine.isReady) {
          pendingRunRef.current = null;
          executeDiscover(next, DISCOVER_PAGE_SIZE);
        } else {
          pendingRunRef.current = "discover";
        }
      }
    },
    [activeTab, engine.isReady, executeDiscover, readDraftOverlay, syncDraftsFromState, viewMode]
  );

  // Lazy local Commander Spellbook combo scan (0 bytes until a deck is analyzed)
  const runDeckCombos = useCallback(
    async (textToScan: string) => {
      if (!engine.manifest?.combos) {
        setDeckCombos(null);
        setCombosLoading(false);
        setCombosError("");
        return;
      }
      const seq = ++combosSeqRef.current;
      setDeckCombos(null);
      setCombosLoading(true);
      setCombosError("");
      try {
        await engine.ensureCombos();
        if (seq !== combosSeqRef.current) return;
        const rep = await engine.call<DeckCombosReport>("check_combos", { deck: textToScan, limit: 200 });
        if (seq !== combosSeqRef.current) return;
        setDeckCombos(rep);
      } catch (err) {
        if (seq !== combosSeqRef.current) return;
        setCombosError(err instanceof Error ? err.message : String(err));
        setDeckCombos(null);
      } finally {
        if (seq === combosSeqRef.current) {
          setCombosLoading(false);
        }
      }
    },
    [engine]
  );

  // Analyze deck text
  const analyzeDeckText = useCallback(
    async (
      textToAnalyze: string,
      {
        fromHash = false,
        silentEdit = false,
        filename,
        preferredTitle,
        targetDeckId,
      }: {
        fromHash?: boolean;
        silentEdit?: boolean;
        filename?: string;
        preferredTitle?: string;
        targetDeckId?: string | null;
      } = {}
    ): Promise<{ ok: boolean; err: string | null; deck: CommittedDeck | null }> => {
      const trimmed = textToAnalyze.trim();
      if (!trimmed) {
        const msg = "Paste a decklist, try the sample deck, or load a file first.";
        engine.setEngineError(msg);
        return { ok: false, err: msg, deck: null };
      }
      if (detectDeckUrl(trimmed)) {
        engine.setEngineError("");
        return { ok: false, err: null, deck: null };
      }
      const normalized = normalizeImportedDeckText(trimmed, filename);
      const finalText = normalized.text.trim();
      if (normalized.detectedFormat && !silentEdit) {
        setDeckText(finalText);
        const mbCount = normalized.maybeboard?.length || 0;
        toast.success(
          mbCount > 0
            ? `Imported ${normalized.detectedFormat} decklist (+ ${mbCount} Maybeboard card${mbCount === 1 ? "" : "s"} saved to Considering).`
            : `Imported ${normalized.detectedFormat} decklist.`
        );
      }
      engine.setEngineError("");
      const analysisSeq = ++deckAnalysisSeqRef.current;
      try {
        const [rep, cards] = await Promise.all([
          engine.call<GapReport>("gaps", { deck: finalText }),
          engine.call<DeckCardsResponse>("deck_cards", { deck: finalText }).catch(() => null),
        ]);
        if (analysisSeq !== deckAnalysisSeqRef.current) {
          return { ok: false, err: null, deck: null };
        }
        const prevCi = committedDeckRef.current?.report.color_identity || "";
        const prevCommanders = (committedDeckRef.current?.report.commanders || []).join("|").toLowerCase();
        const committed: CommittedDeck = { text: finalText, report: rep, cards };
        setCommittedDeck(committed);
        committedDeckRef.current = committed;
        if (!silentEdit) {
          setDeckBaselineText(finalText);
          setDeckUndoStack([]);
          setDeckRedoStack([]);
        }
        const { list: nextSavedList, entry: savedEntry } = upsertSavedDeck(savedDecksRef.current, {
          commanders: rep.commanders,
          colorIdentity: rep.color_identity,
          cardCount: rep.composition.total,
          bracketLevel: rep.bracket?.level,
          text: finalText,
          preferredTitle,
          activeId: targetDeckId ?? (silentEdit ? activeDeckIdRef.current : undefined),
        });
        savedDecksRef.current = nextSavedList;
        setSavedDecks(nextSavedList);
        activeDeckIdRef.current = savedEntry.id;
        setActiveDeckId(savedEntry.id);
        if (normalized.maybeboard && normalized.maybeboard.length > 0 && !silentEdit) {
          for (const mbName of normalized.maybeboard.slice(0, 60)) {
            triage.setDecision({ name: mbName }, "spare", { toggleOff: false });
          }
        }
        try {
          localStorage.setItem(LAST_DECK_KEY, finalText);
        } catch {
          // ignore storage quota errors
        }
        if (!fromHash && lastHashDeckRef.current !== null && finalText !== lastHashDeckRef.current) {
          clearDeckHashFromUrl();
          lastHashDeckRef.current = null;
          lastAppliedHashRef.current = "";
        }
        runDeckCombos(finalText);
        const cutSeq = ++cutsSeqRef.current;
        engine
          .call<DeckCutsReport>("deck_cuts", { deck: finalText, limit: 15 })
          .then((cr) => {
            if (cutSeq === cutsSeqRef.current) setDeckCuts(cr);
          })
          .catch(() => {});
        // Load ScryLens v4 & pre-warm deck-matched Find Upgrades immediately so switching tabs is instant!
        engine.loadSynergyBackground();
        if (!fromHash) {
          const bracketLevel = rep.bracket?.level ?? 2;
          const nextCommanders = (rep.commanders || []).join("|").toLowerCase();
          const deckChanged = prevCi !== (rep.color_identity || "") || prevCommanders !== nextCommanders;
          const nextSearch: SearchState = deckChanged
            ? { ...SEARCH_DEFAULTS, noGc: bracketLevel < 4, noLands: true, useDeck: true }
            : { ...searchRef.current, useDeck: true };
          if (deckChanged) {
            setSearchState(nextSearch);
            syncDraftsFromState(nextSearch);
          }
          executeDiscover(
            nextSearch,
            silentEdit ? Math.max(DISCOVER_PAGE_SIZE, discoverLimit) : DISCOVER_PAGE_SIZE,
            { deckOverride: committed, append: silentEdit }
          );
        }
        return { ok: true, err: null, deck: committed };
      } catch (err) {
        if (analysisSeq !== deckAnalysisSeqRef.current) {
          return { ok: false, err: null, deck: null };
        }
        const msg = err instanceof Error ? err.message : String(err);
        engine.setEngineError(msg);
        return { ok: false, err: msg, deck: null };
      }
    },
    [discoverLimit, engine, executeDiscover, runDeckCombos, syncDraftsFromState]
  );

  // Load #deck=... fragment (deduplicated against popstate + hashchange double-fire)
  const loadDeckFromHash = useCallback(
    async ({ switchTab = true, force = false }: { switchTab?: boolean; force?: boolean } = {}) => {
      const hash = window.location.hash || "";
      if (!hash.startsWith("#deck=")) return { attempted: false, ok: false, deck: null as CommittedDeck | null };
      if (!force && hash === lastAppliedHashRef.current && committedDeckRef.current) {
        if (switchTab) setActiveTab("overview");
        return { attempted: true, ok: true, deck: committedDeckRef.current };
      }
      try {
        const txt = await decodeDeckFragment(hash.slice("#deck=".length));
        lastAppliedHashRef.current = hash;
        lastHashDeckRef.current = txt.trim();
        setDeckText(txt);
        if (switchTab) setActiveTab("overview");
        const res = await analyzeDeckText(txt, { fromHash: true });
        return { attempted: true, ok: res.ok, deck: res.deck };
      } catch (err) {
        engine.setEngineError(`Could not decode #deck= URL fragment: ${err instanceof Error ? err.message : String(err)}`);
        return { attempted: true, ok: false, deck: null as CommittedDeck | null };
      }
    },
    [analyzeDeckText, engine]
  );

  // If the card pack fails to load before boot completes, release the restoring skeleton so errors are visible
  useEffect(() => {
    if (engine.status === "error") setRestoringDeck(false);
  }, [engine.status]);

  // Initial boot once WASM is ready (runs ONCE per page load; restores URL hash OR last saved local deck!)
  useEffect(() => {
    if (engine.readyCount === 0 || initialBootDoneRef.current) return;
    initialBootDoneRef.current = true;

    (async () => {
      try {
        const { next, explicitTab, legacyTagsOpen, simParam, viewParam } = readStateFromUrl();
        if (draftQ.trim() && !next.q) next.q = draftQ.trim();
        if (draftName.trim() && !next.name) next.name = draftName.trim();

        if (viewParam) setViewMode(viewParam);
        if (simParam && next.like.length === 0) {
          next.like = splitList(simParam, ";");
        }
        if (legacyTagsOpen) {
          setTagsDialogOpen(true);
        }
        setSearchState(next);
        syncDraftsFromState(next);

        const hashRes = await loadDeckFromHash({ switchTab: !explicitTab, force: true });
        let restoredDeck = hashRes.deck;
        const wantsDeckOnBoot =
          hashRes.attempted ||
          explicitTab === "overview" ||
          explicitTab === "cards" ||
          explicitTab === "combos" ||
          (explicitTab === "upgrades" && next.useDeck);

        if (!hashRes.attempted && wantsDeckOnBoot) {
          try {
            const savedDeck = localStorage.getItem(LAST_DECK_KEY) || "";
            if (savedDeck.trim()) {
              setDeckText(savedDeck);
              const r = await analyzeDeckText(savedDeck, { fromHash: true });
              if (r.ok) restoredDeck = r.deck;
            }
          } catch {
            // ignore storage errors
          }
        }
        const targetTab: TabId =
          explicitTab ?? (hashRes.attempted ? "overview" : "home");
        setActiveTab(targetTab);
        setRestoringDeck(false);

        if (restoredDeck) {
          const bracketLevel = restoredDeck.report.bracket?.level ?? 2;
          const bootSearch: SearchState =
            !window.location.search && !next.q && next.tags.length === 0
              ? { ...next, noGc: bracketLevel < 4, noLands: true, useDeck: true }
              : { ...next, useDeck: true };
          setSearchState(bootSearch);
          syncDraftsFromState(bootSearch);
          await executeDiscover(bootSearch, DISCOVER_PAGE_SIZE, {
            clearError: !(hashRes.attempted && !hashRes.ok),
            deckOverride: restoredDeck,
          });
          // Silently load our custom built-in ScryLens v4 model in the background
          engine.loadSynergyBackground();
        } else if (targetTab === "upgrades") {
          const exploreSearch: SearchState = { ...next, useDeck: false };
          setSearchState(exploreSearch);
          syncDraftsFromState(exploreSearch);
          await executeDiscover(exploreSearch, DISCOVER_PAGE_SIZE, { deckOverride: null });
        } else {
          // Warm ScryLens v4 in the background on Home so Commander Discovery uses full AI embeddings!
          engine.loadSynergyBackground();
        }
      } finally {
        setRestoringDeck(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine.readyCount]);

  onSynergyReadyRef.current = () => {
    const cur = committedDeckRef.current;
    if (cur) {
      if (hasSearchedOnceRef.current) {
        executeDiscover(searchRef.current, discoverLimit);
      }
      const cutSeq = ++cutsSeqRef.current;
      engine
        .call<DeckCutsReport>("deck_cuts", { deck: cur.text, limit: 15 })
        .then((cr) => {
          if (cutSeq === cutsSeqRef.current) setDeckCuts(cr);
        })
        .catch(() => {});
    }
  };

  // Flush any search queued while the WASM worker was restarting (and reload ScryLens v4)
  useEffect(() => {
    if (engine.readyCount <= 1 || !initialBootDoneRef.current) return;
    engine.loadSynergyBackground();
    const pending = pendingRunRef.current;
    if (!pending) return;
    pendingRunRef.current = null;
    if (pending === "discover") {
      executeDiscover(searchRef.current, DISCOVER_PAGE_SIZE);
    }
  }, [engine.readyCount, executeDiscover]);

  // Browser back/forward & hashchange listeners
  useEffect(() => {
    const onPopState = () => {
      const { next, explicitTab, legacyTagsOpen, simParam, viewParam } = readStateFromUrl();
      if (viewParam) setViewMode(viewParam);
      if (simParam && next.like.length === 0) {
        next.like = splitList(simParam, ";");
      }
      const hasDeckHash = (window.location.hash || "").startsWith("#deck=");
      const tab: TabId = explicitTab ?? (hasDeckHash ? "overview" : "home");
      setActiveTab(tab);
      if (legacyTagsOpen) setTagsDialogOpen(true);
      setSearchState(next);
      syncDraftsFromState(next);
      setDiscoverLimit(DISCOVER_PAGE_SIZE);
      if (!engine.isReady) {
        if (tab === "upgrades") pendingRunRef.current = "discover";
        return;
      }
      if (hasDeckHash) {
        loadDeckFromHash({ switchTab: !explicitTab });
      } else if (tab === "upgrades") {
        executeDiscover(next, DISCOVER_PAGE_SIZE);
      }
    };

    const onHashChange = () => {
      if (engine.isReady) loadDeckFromHash({ switchTab: true });
    };

    window.addEventListener("popstate", onPopState);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [engine.isReady, executeDiscover, loadDeckFromHash, syncDraftsFromState]);

  // Global shortcuts: `/` focuses search/filter, `Ctrl/Cmd+Z` undoes deck edits, `Ctrl/Cmd+Shift+Z` redoes
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || modalOpen) return;
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "z") {
        if (!committedDeckRef.current) return;
        if (e.shiftKey) {
          if (deckRedoStack.length > 0) {
            e.preventDefault();
            const nextText = deckRedoStack[deckRedoStack.length - 1];
            const curText = committedDeckRef.current.text;
            setDeckRedoStack((st) => st.slice(0, -1));
            setDeckUndoStack((st) => [...st.slice(-24), curText]);
            setDeckText(nextText);
            analyzeDeckText(nextText, { silentEdit: true });
            toast.info("Redid deck change.");
          }
        } else if (deckUndoStack.length > 0) {
          e.preventDefault();
          const prevText = deckUndoStack[deckUndoStack.length - 1];
          const curText = committedDeckRef.current.text;
          setDeckUndoStack((st) => st.slice(0, -1));
          setDeckRedoStack((st) => [...st.slice(-24), curText]);
          setDeckText(prevText);
          analyzeDeckText(prevText, { silentEdit: true });
          toast.info("Undid last deck change.");
        }
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "/") {
        e.preventDefault();
        if (tagsDialogOpen) tagsInputRef.current?.focus();
        else if (activeTab === "upgrades") conceptInputRef.current?.focus();
        else if (activeTab === "cards" || activeTab === "combos") {
          const el = document.querySelector<HTMLInputElement>(`[data-deck-filter="${activeTab}"]`);
          el?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeTab, analyzeDeckText, deckRedoStack, deckUndoStack, modalOpen, tagsDialogOpen]);

  // Helpers for comboboxes
  const searchTagsCombo = useCallback(
    (tok: string) => {
      const q = tok.toLowerCase();
      const prefix = [];
      const sub = [];
      for (const t of engine.allTags) {
        if (t.slug.startsWith(q)) prefix.push(t);
        else if (t.slug.includes(q)) sub.push(t);
      }
      return [...prefix, ...sub].slice(0, 12).map((t) => ({
        value: t.slug,
        label: t.slug,
        meta: `${t.cards.toLocaleString()} cards`,
        description: formatTagDescriptionPlain(t.description) || undefined,
      }));
    },
    [engine.allTags]
  );

  const searchCardNamesCombo = useCallback(
    async (tok: string): Promise<ComboOption[]> => {
      if (!engine.isReady || tok.length < 2) return [];
      const res = await engine.call<SearchResponse>("find", { name_contains: tok, top: 40, sort: "edhrec" });
      const q = tok.toLowerCase();
      const score = (s: string) => (s === q ? 0 : s.startsWith(q) ? 1 : s.includes(` ${q}`) ? 2 : 3);
      return (res.top || [])
        .slice()
        .sort((a, b) => {
          const d = score(a.name.toLowerCase()) - score(b.name.toLowerCase());
          return d !== 0 ? d : (a.edhrec_rank || 999999) - (b.edhrec_rank || 999999);
        })
        .slice(0, 10)
        .map((c) => ({
          value: c.name,
          label: c.name,
          meta: c.mana_cost || c.type_line.split(" — ")[0],
          imageUrl: c.image_url || undefined,
        }));
    },
    [engine]
  );

  const searchDeckQuickAddCombo = useCallback(
    async (tok: string): Promise<ComboOption[]> => {
      if (!engine.isReady || tok.length < 2) return [];
      const res = await engine.call<SearchResponse>("find", { name_contains: tok, top: 50, sort: "edhrec" });
      const q = tok.toLowerCase();
      const deckCi = committedDeckRef.current?.report.color_identity || "";
      const curDeckKeys = new Set<string>();
      for (const nm of committedDeckRef.current?.report.commanders || []) curDeckKeys.add(cardKey(nm));
      for (const e of committedDeckRef.current?.cards?.mainboard || []) curDeckKeys.add(cardKey(e.card.name));

      const score = (s: string) => (s === q ? 0 : s.startsWith(q) ? 1 : s.includes(` ${q}`) ? 2 : 3);
      return (res.top || [])
        .slice()
        .sort((a, b) => {
          const ds = score(a.name.toLowerCase()) - score(b.name.toLowerCase());
          if (ds !== 0) return ds;
          if (deckCi) {
            const aIn = colorIdentityWithin(a.color_identity, deckCi) ? 0 : 1;
            const bIn = colorIdentityWithin(b.color_identity, deckCi) ? 0 : 1;
            if (aIn !== bIn) return aIn - bIn;
          }
          return (a.edhrec_rank || 999999) - (b.edhrec_rank || 999999);
        })
        .slice(0, 10)
        .map((c) => {
          const badges: NonNullable<ComboOption["badges"]> = [];
          if (curDeckKeys.has(cardKey(c.name))) {
            badges.push({ label: "In Deck", tone: "emerald", title: "Already in your decklist" });
          }
          if (deckCi && !colorIdentityWithin(c.color_identity, deckCi)) {
            badges.push({
              label: "Off-color",
              tone: "rose",
              title: `Color identity ${c.color_identity || "C"} is outside your commander's ${deckCi} identity`,
            });
          }
          const price = formatCardPrice(c, currency);
          const desc = [c.type_line.split(" — ")[0], price].filter(Boolean).join(" · ");
          return {
            value: c.name,
            label: c.name,
            meta: c.mana_cost || "",
            description: desc || undefined,
            imageUrl: c.image_url || undefined,
            badges: badges.length ? badges : undefined,
          };
        });
    },
    [engine, currency]
  );

  const searchCommandersCombo = useCallback(
    async (tok: string): Promise<ComboOption[]> => {
      if (!engine.isReady || tok.length < 2) return [];
      const res = await engine.call<SearchResponse>("find", {
        name_contains: tok,
        commander_only: true,
        top: 35,
        sort: "edhrec",
      });
      const q = tok.toLowerCase();
      const score = (s: string) => (s === q ? 0 : s.startsWith(q) ? 1 : s.includes(` ${q}`) ? 2 : 3);
      return (res.top || [])
        .slice()
        .sort((a, b) => {
          const ds = score(a.name.toLowerCase()) - score(b.name.toLowerCase());
          return ds !== 0 ? ds : (a.edhrec_rank || 999999) - (b.edhrec_rank || 999999);
        })
        .slice(0, 10)
        .map((c) => {
          const badges: NonNullable<ComboOption["badges"]> = [];
          if (c.is_partner_capable) {
            badges.push({ label: "Partner", tone: "sky", title: "Can pair with another Partner / Background" });
          }
          const price = formatCardPrice(c, currency);
          const desc = [c.color_identity || "Colorless", price].filter(Boolean).join(" · ");
          return {
            value: c.name,
            label: c.name,
            meta: c.mana_cost || "",
            description: desc || undefined,
            imageUrl: c.image_url || undefined,
            badges: badges.length ? badges : undefined,
          };
        });
    },
    [engine, currency]
  );

  // Navigation & cross-tab actions
  const handleViewModeChange = (mode: string) => {
    if (mode !== "grid" && mode !== "list") return;
    setViewMode(mode);
    try {
      localStorage.setItem(VIEW_KEY, mode);
    } catch {
      // ignore
    }
    writeStateToUrl(search, activeTab, mode, [], false);
  };

  const handleTabChange = (nextTab: string) => {
    if (
      nextTab !== "home" &&
      nextTab !== "overview" &&
      nextTab !== "cards" &&
      nextTab !== "combos" &&
      nextTab !== "upgrades"
    )
      return;
    const crossingHome = (activeTab === "home") !== (nextTab === "home");
    // Clicking "Explore Cards" from Home always opens the full catalog (never trapped in an active deck's colors!)
    if (activeTab === "home" && nextTab === "upgrades") {
      updateSearch(
        { noLands: false, useDeck: false, lens: "ai", edhrec: [] },
        { reset: true, push: true, tab: "upgrades", scrollToTop: true }
      );
      return;
    }
    setActiveTab(nextTab);
    writeStateToUrl(searchRef.current, nextTab, viewMode, [], crossingHome);
    window.scrollTo({ top: 0, behavior: "auto" });
    if (nextTab === "upgrades" && engine.isReady) {
      if (committedDeckRef.current && !hasSearchedOnceRef.current) {
        executeDiscover(searchRef.current, DISCOVER_PAGE_SIZE);
      } else if (!committedDeckRef.current && !hasSearchedOnceRef.current) {
        const exploreState: SearchState = { ...searchRef.current, useDeck: false, noLands: false };
        setSearchState(exploreState);
        syncDraftsFromState(exploreState);
        executeDiscover(exploreState, DISCOVER_PAGE_SIZE, { deckOverride: null });
      }
    }
  };

  const extractMainQueryToken = useCallback((rawVal: string) => {
    const ext = extractQueryAutocompleteToken(rawVal);
    if (!ext) return null;
    return {
      token: ext.token,
      replaceStart: ext.replaceStart,
      replaceEnd: ext.replaceEnd,
      minChars: ext.kind === "card" ? 2 : ext.kind === "tag" ? 1 : 0,
    };
  }, []);

  const fetchMainQueryOptions = useCallback(
    async (_tok: string, rawVal: string) => {
      const ext = extractQueryAutocompleteToken(rawVal);
      if (!ext) return [];
      const q = ext.token.toLowerCase();

      if (ext.kind === "card") {
        const cards = await searchCardNamesCombo(ext.token);
        return cards.map((c) => ({
          value: `${formatSimilarToken(c.value)} `,
          label: c.label,
          meta: c.meta,
          imageUrl: c.imageUrl,
        }));
      }

      if (ext.kind === "tag") {
        return searchTagsCombo(ext.token).map((t) => ({
          value: `${ext.prefix}${t.value} `,
          label: `${ext.prefix}${t.label}`,
          meta: t.meta,
          description: t.description,
        }));
      }

      if (ext.kind === "type") {
        const pool: readonly string[] = ext.prefix.startsWith("-") ? EXCLUDABLE_TYPES : CARD_TYPE_SLUGS;
        return pool
          .filter((t) => !q || t.startsWith(q))
          .map((t) => ({
            value: `${ext.prefix}${t} `,
            label: `${ext.prefix}${t}`,
            meta: ext.prefix.startsWith("-") ? "exclude type" : "card type",
          }));
      }

      if (ext.kind === "rarity") {
        return RARITY_SLUGS.filter((r) => !q || r.startsWith(q)).map((r) => ({
          value: `${ext.prefix}${r} `,
          label: `${ext.prefix}${r}`,
          meta: ext.prefix.startsWith("-") ? "exclude rarity" : "card rarity",
        }));
      }

      if (ext.kind === "flag") {
        const neg = ext.prefix.startsWith("-");
        const flags = neg
          ? [
              { slug: "gamechanger", meta: "Exclude Game Changers (Scryfall)" },
              { slug: "combo", meta: "Hide 2-card combos (ScryLens)" },
              { slug: "lands", meta: "Exclude lands" },
            ]
          : [
              { slug: "firstprint", meta: "First printings only (Scryfall)" },
              { slug: "lands", meta: "Include lands" },
            ];
        return flags
          .filter((f) => !q || f.slug.startsWith(q))
          .map((f) => ({
            value: `${ext.prefix}${f.slug} `,
            label: `${ext.prefix}${f.slug}`,
            meta: f.meta,
          }));
      }

      if (ext.kind === "sort") {
        const sorts = [
          { slug: "ai", meta: "ScryLens AI" },
          { slug: "rare", meta: "Rare Gems (EDHREC #3,500+)" },
          { slug: "newest", meta: "Newest Releases" },
          { slug: "mv", meta: "Lowest Mana Cost" },
          { slug: "price", meta: "Cheapest First" },
          { slug: "agreement", meta: "Multi-Signal Match" },
        ];
        return sorts
          .filter((s) => !q || s.slug.startsWith(q))
          .map((s) => ({
            value: `${ext.prefix}${s.slug} `,
            label: `${ext.prefix}${s.slug}`,
            meta: s.meta,
          }));
      }

      return [];
    },
    [searchCardNamesCombo, searchTagsCombo]
  );

  const similarCacheRef = useRef<Map<string, CardHit[]>>(new Map());

  const fetchModalSimilarCards = useCallback(
    async (cardName: string): Promise<CardHit[]> => {
      if (!engine.isReady || !cardName.trim()) return [];
      const ci = committedDeckRef.current?.report.color_identity || "";
      const cacheKey = `${cardKey(cardName)}::${ci}`;
      const cached = similarCacheRef.current.get(cacheKey);
      if (cached) return cached;
      const res = await engine.call<SearchResponse>("similar", {
        like: [cardName],
        ci: ci || null,
        top: 8,
      });
      const hits = (res.top || []).filter((c) => cardKey(c.name) !== cardKey(cardName));
      if (similarCacheRef.current.size > 80) {
        similarCacheRef.current.clear();
      }
      similarCacheRef.current.set(cacheKey, hits);
      return hits;
    },
    [engine]
  );

  const applyLiveDeckEdit = useCallback(
    async (nextText: string, message: string, opts: { pushUndo?: boolean } = {}) => {
      const prevText = committedDeckRef.current?.text || "";
      if (opts.pushUndo !== false && prevText && prevText !== nextText) {
        setDeckUndoStack((st) => [...st.slice(-24), prevText]);
        setDeckRedoStack([]);
      }
      setDeckText(nextText);
      const res = await analyzeDeckText(nextText, { silentEdit: true });
      if (res.ok && message) {
        toast.success(message, {
          action:
            opts.pushUndo !== false && prevText
              ? {
                  label: "Undo",
                  onClick: () => {
                    setDeckUndoStack((st) => (st.length > 0 && st[st.length - 1] === prevText ? st.slice(0, -1) : st));
                    setDeckText(prevText);
                    analyzeDeckText(prevText, { silentEdit: true });
                  },
                }
              : undefined,
        });
      }
    },
    [analyzeDeckText]
  );

  const handleAddCardToDeck = useCallback(
    (cardOrName: CardHit | string, qty = 1) => {
      const cur = committedDeckRef.current;
      if (!cur) return;
      const name = typeof cardOrName === "string" ? cardOrName.trim() : cardOrName.name;
      if (!name) return;
      const nextText = addCardToDeckText(cur.text, name, qty);
      applyLiveDeckEdit(nextText, `Added ${name} to deck`);
    },
    [applyLiveDeckEdit]
  );

  const handleApplySwap = useCallback(
    (cutCardName: string, addCard: CardHit) => {
      const cur = committedDeckRef.current;
      if (!cur) return;
      const { text: withoutCut } = removeCardFromDeckText(cur.text, cutCardName, cur.report.commanders);
      const nextText = addCardToDeckText(withoutCut, addCard.name, 1);
      applyLiveDeckEdit(nextText, `Swapped: Cut ${cutCardName} → Add ${addCard.name}`);
    },
    [applyLiveDeckEdit]
  );

  const handleOpenSwapByName = useCallback(
    async (cardName: string) => {
      if (!engine.isReady || !committedDeckRef.current) return;
      try {
        const hit = await engine.call<CardHit>("card_detail", { name: cardName });
        setSwapTarget(hit);
      } catch {
        toast.error(`Could not load details for ${cardName}.`);
      }
    },
    [engine]
  );

  const handleFindCheaper = useCallback(
    (card: CardHit) => {
      const priceCap = "2";
      const patch: Partial<SearchState> =
        currency === "usd"
          ? { like: [card.name], usdMax: priceCap, noLands: true, sort: "rrf" }
          : { like: [card.name], eurMax: priceCap, noLands: true, sort: "rrf" };
      updateSearch(patch, { reset: true, push: true, tab: "upgrades", scrollToTop: true });
    },
    [currency, updateSearch]
  );

  const handleFindManaUpgrades = useCallback(
    (maxPrice: number | null) => {
      const pricePatch: Partial<SearchState> =
        maxPrice == null
          ? {}
          : currency === "usd"
          ? { usdMax: String(maxPrice) }
          : { eurMax: String(maxPrice) };
      updateSearch(
        {
          type: "land",
          noLands: false,
          notOracle: ["enters tapped"],
          ...pricePatch,
          sort: "rrf",
        },
        { reset: true, push: true, tab: "upgrades", scrollToTop: true }
      );
    },
    [currency, updateSearch]
  );

  const handleBuildFromCommander = useCallback(
    async (
      commanders: string[],
      opts: { generateSkeleton: boolean; theme?: string; budgetEur?: number; budgetUsd?: number }
    ): Promise<{ ok: boolean; error?: string }> => {
      if (!engine.isReady || commanders.length === 0) {
        return { ok: false, error: "Engine not ready or no commander selected." };
      }
      if (!opts.generateSkeleton) {
        const emptyText = `Commander\n${commanders.map((c) => `1 ${c}`).join("\n")}\n\nDeck\n`;
        setDeckText(emptyText);
        clearDeckHashFromUrl();
        const res = await analyzeDeckText(emptyText);
        if (res.ok) {
          setActiveTab("upgrades");
          writeStateToUrl(searchRef.current, "upgrades", viewMode, [], true);
          window.scrollTo({ top: 0, behavior: "auto" });
          toast.success(`Started new deck around ${commanders.join(" + ")} — browse ScryLens v4 picks!`);
          return { ok: true };
        }
        return { ok: false, error: res.err || "Could not create deck." };
      }
      try {
        const skel = await engine.call<SkeletonResponse>("build_skeleton", {
          commanders,
          theme: opts.theme || null,
          budget_eur: opts.budgetEur ?? null,
          budget_usd: opts.budgetUsd ?? null,
          no_gc: true,
        });
        setDeckText(skel.deck_text);
        clearDeckHashFromUrl();
        const res = await analyzeDeckText(skel.deck_text);
        if (res.ok) {
          setActiveTab("overview");
          writeStateToUrl(searchRef.current, "overview", viewMode, [], true);
          window.scrollTo({ top: 0, behavior: "auto" });
          toast.success(
            `Generated ${skel.total_cards}-card starter deck (${skel.nonlands} spells + ${skel.lands} lands) with ScryLens v4!`
          );
          return { ok: true };
        }
        return { ok: false, error: res.err || "Could not analyze generated deck." };
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Could not generate starter deck.";
        toast.error(msg);
        return { ok: false, error: msg };
      }
    },
    [analyzeDeckText, engine.call, engine.isReady, viewMode]
  );

  const handleDuplicateSavedDeck = useCallback(
    (id: string) => {
      const { list, entry } = duplicateSavedDeck(savedDecksRef.current, id);
      savedDecksRef.current = list;
      setSavedDecks(list);
      if (entry) {
        toast.success(`Duplicated deck as "${entry.title}".`);
      }
    },
    []
  );

  const handleRemoveCardFromDeck = useCallback(
    (cardOrName: CardHit | string) => {
      const cur = committedDeckRef.current;
      if (!cur) return;
      const name = typeof cardOrName === "string" ? cardOrName.trim() : cardOrName.name;
      if (!name) return;
      const { text: nextText, removedQty, wasCommander } = removeCardFromDeckText(
        cur.text,
        name,
        cur.report.commanders
      );
      if (wasCommander) {
        toast.info(`${name} is your Commander — switch commanders under Edit Text.`);
        return;
      }
      if (removedQty === 0) return;
      applyLiveDeckEdit(nextText, `Removed ${name} from deck`);
    },
    [applyLiveDeckEdit]
  );

  const handleSetCardTag = useCallback(
    (cardName: string, tag: string) => {
      const cur = committedDeckRef.current;
      if (!cur) return;
      const nextText = setCardTagInDeckText(cur.text, cardName, tag);
      applyLiveDeckEdit(
        nextText,
        tag ? `Tagged ${cardName} as #${tag}` : `Cleared custom tag on ${cardName}`
      );
    },
    [applyLiveDeckEdit]
  );

  const handleUndoDeckEdit = useCallback(() => {
    const curText = committedDeckRef.current?.text || "";
    setDeckUndoStack((st) => {
      if (st.length === 0) return st;
      const prevText = st[st.length - 1];
      if (curText) setDeckRedoStack((rd) => [...rd.slice(-24), curText]);
      setDeckText(prevText);
      analyzeDeckText(prevText, { silentEdit: true });
      toast.info("Undid last deck change.");
      return st.slice(0, -1);
    });
  }, [analyzeDeckText]);

  const handleBulkRemoveCards = useCallback(
    (cardNames: string[], label: string) => {
      const cur = committedDeckRef.current;
      if (!cur || cardNames.length === 0) return;
      const { text: nextText, removedCopies } = removeCardsFromDeckText(
        cur.text,
        cardNames,
        cur.report.commanders
      );
      if (removedCopies === 0) return;
      applyLiveDeckEdit(nextText, label);
    },
    [applyLiveDeckEdit]
  );

  const handleDeduplicateCards = useCallback(
    (cardNames: string[]) => {
      const cur = committedDeckRef.current;
      if (!cur || cardNames.length === 0) return;
      const { text: nextText, trimmedCopies } = deduplicateDeckText(
        cur.text,
        cardNames,
        cur.report.commanders
      );
      if (trimmedCopies === 0) return;
      applyLiveDeckEdit(
        nextText,
        `Deduplicated ${trimmedCopies} extra cop${trimmedCopies === 1 ? "y" : "ies"} to 1× each.`
      );
    },
    [applyLiveDeckEdit]
  );

  const handleFastFixLegality = useCallback(
    (summary: LegalitySummary) => {
      const cur = committedDeckRef.current;
      if (!cur) return;
      const { text: nextText, summaryMessage, changed } = autoFixLegalityInDeckText(
        cur.text,
        summary,
        cur.report.commanders
      );
      if (!changed) return;
      applyLiveDeckEdit(nextText, summaryMessage);
    },
    [applyLiveDeckEdit]
  );

  const handleUpdateCommanders = useCallback(
    async (
      nextCommanders: string[],
      opts: { moveOldToMainboard?: boolean; cutOffColor?: boolean } = {}
    ) => {
      const cur = committedDeckRef.current;
      if (!cur || nextCommanders.length === 0) return;
      const prevText = cur.text;
      let nextText = setCommandersInDeckText(cur.text, nextCommanders, {
        moveOldToMainboard: opts.moveOldToMainboard,
      });

      if (opts.cutOffColor && engine.isReady) {
        try {
          const probe = await engine.call<GapReport>("gaps", { deck: nextText });
          const summary = parseLegalitySummary(
            probe.legality_issues,
            probe.missing_from_oracle,
            probe.color_identity,
            probe.commanders
          );
          if (summary.offColorCards.length > 0) {
            const cutRes = removeCardsFromDeckText(nextText, summary.offColorCards, nextCommanders);
            nextText = cutRes.text;
            await applyLiveDeckEdit(
              nextText,
              `Updated commander to ${nextCommanders.join(" + ")} · Cut ${cutRes.removedCopies} off-color card${cutRes.removedCopies === 1 ? "" : "s"}`
            );
            return;
          }
        } catch {
          // fallback to standard commander update
        }
      }

      setDeckUndoStack((st) => [...st.slice(-24), prevText]);
      setDeckText(nextText);
      const res = await analyzeDeckText(nextText, { silentEdit: true });
      if (!res.ok || !res.deck) return;

      const summary = parseLegalitySummary(
        res.deck.report.legality_issues,
        res.deck.report.missing_from_oracle,
        res.deck.report.color_identity,
        res.deck.report.commanders
      );

      if (summary.offColorCards.length > 0) {
        const offCount = summary.offColorCards.length;
        const offList = summary.offColorCards;
        const newCmdrs = res.deck.report.commanders;
        const currentSwitchedText = res.deck.text;
        toast.warning(
          `Commander changed to ${nextCommanders.join(" + ")} (${res.deck.report.color_identity || "Colorless"}) — ${offCount} card${offCount === 1 ? "" : "s"} outside new colors.`,
          {
            duration: 9000,
            action: {
              label: `Cut ${offCount} Off-Color`,
              onClick: () => {
                const cutRes = removeCardsFromDeckText(currentSwitchedText, offList, newCmdrs);
                if (cutRes.removedCopies > 0) {
                  applyLiveDeckEdit(
                    cutRes.text,
                    `Cut ${cutRes.removedCopies} off-color card${cutRes.removedCopies === 1 ? "" : "s"}`
                  );
                }
              },
            },
          }
        );
      } else {
        toast.success(`Updated commander to ${nextCommanders.join(" + ")}`, {
          action: {
            label: "Undo",
            onClick: () => {
              setDeckUndoStack((st) => (st.length > 0 && st[st.length - 1] === prevText ? st.slice(0, -1) : st));
              setDeckText(prevText);
              analyzeDeckText(prevText, { silentEdit: true });
            },
          },
        });
      }
    },
    [analyzeDeckText, applyLiveDeckEdit, engine]
  );

  const handleSetAsCommander = useCallback(
    (card: CardHit) => {
      handleUpdateCommanders([card.name], { moveOldToMainboard: true });
    },
    [handleUpdateCommanders]
  );

  const handleResetDeckToBaseline = useCallback(() => {
    if (!deckBaselineText || !committedDeckRef.current) return;
    if (deckBaselineText === committedDeckRef.current.text) return;
    applyLiveDeckEdit(deckBaselineText, "Reset deck to original loaded list.");
  }, [applyLiveDeckEdit, deckBaselineText]);

  const toggleCurrency = useCallback(() => {
    setCurrency((prev) => {
      const next: Currency = prev === "eur" ? "usd" : "eur";
      try {
        localStorage.setItem(CURRENCY_KEY, next);
      } catch {
        // ignore
      }
      if (searchRef.current.sort === "price_eur" || searchRef.current.sort === "price_usd") {
        updateSearch({ sort: next === "usd" ? "price_usd" : "price_eur" });
      }
      return next;
    });
  }, [updateSearch]);

  const getPreferredPrint = useCallback(
    (cardName: string): PreferredPrint | null => preferredPrints[cardKey(cardName)] ?? null,
    [preferredPrints]
  );

  const handleSelectPrinting = useCallback((cardName: string, print: PreferredPrint | null) => {
    const k = cardKey(cardName);
    setPreferredPrints((prev) => {
      const next = { ...prev };
      if (print) next[k] = print;
      else delete next[k];
      persistPreferredPrints(next);
      return next;
    });
  }, []);

  const handleBatchUpdatePrints = useCallback((updates: Record<string, PreferredPrint>) => {
    setPreferredPrints((prev) => {
      const next = { ...prev, ...updates };
      persistPreferredPrints(next);
      return next;
    });
  }, []);

  const handleResetAllPrints = useCallback(() => {
    setPreferredPrints((prev) => {
      const snapshot = { ...prev };
      persistPreferredPrints({});
      if (Object.keys(snapshot).length > 0) {
        toast.info("Reset all custom card printings to defaults.", {
          action: {
            label: "Undo",
            onClick: () => {
              setPreferredPrints(snapshot);
              persistPreferredPrints(snapshot);
            },
          },
        });
      }
      return {};
    });
  }, []);

  const handleUpdateCollection = useCallback((next: CollectionMap) => {
    setCollection(next);
    saveCollection(next);
  }, []);

  const handleMoveToConsidering = useCallback(
    (card: CardHit) => {
      const cur = committedDeckRef.current;
      if (!cur) return;
      const { text: nextText, removedQty, wasCommander } = removeCardFromDeckText(
        cur.text,
        card.name,
        cur.report.commanders
      );
      if (wasCommander) {
        toast.info(`${card.name} is your Commander.`);
        return;
      }
      if (removedQty === 0) return;
      const prevRec = triage.getRecord(card.name);
      const prevText = cur.text;
      triage.setDecision(card, "spare", { toggleOff: false });
      setDeckUndoStack((st) => [...st.slice(-24), prevText]);
      setDeckRedoStack([]);
      setDeckText(nextText);
      analyzeDeckText(nextText, { silentEdit: true }).then((res) => {
        if (res.ok) {
          toast.success(`Moved ${card.name} to Considering / Saved`, {
            action: {
              label: "Undo",
              onClick: () => {
                triage.setDecision(card, prevRec ? prevRec.decision : null, {
                  reason: prevRec?.reason,
                  toggleOff: false,
                });
                setDeckUndoStack((st) => (st.length > 0 && st[st.length - 1] === prevText ? st.slice(0, -1) : st));
                setDeckText(prevText);
                analyzeDeckText(prevText, { silentEdit: true });
              },
            },
          });
        }
      });
    },
    [analyzeDeckText, triage]
  );

  const handleRestoreSnapshotText = useCallback(
    (text: string, snapshotName: string) => {
      applyLiveDeckEdit(text, `Restored checkpoint "${snapshotName}"`);
    },
    [applyLiveDeckEdit]
  );

  const handleExploreCommander = useCallback(
    (commanderName: string) => {
      const spec = buildCommanderEdhrecSpec([commanderName]);
      if (!spec) return;
      updateSearch(
        { edhrec: [spec], noLands: true, useDeck: false },
        { reset: true, push: true, tab: "upgrades", scrollToTop: true }
      );
    },
    [updateSearch]
  );

  const handleExploreTheme = useCallback(
    (themeSlug: string) => {
      updateSearch(
        { edhrec: [`tags/${themeSlug}`], noLands: true, useDeck: false },
        { reset: true, push: true, tab: "upgrades", scrollToTop: true }
      );
    },
    [updateSearch]
  );

  const engineCall = engine.call;
  const engineIsReady = engine.isReady;

  const resolveCommanderArt = useCallback(
    async (commanderName: string): Promise<string | null> => {
      if (!engineIsReady || !commanderName.trim()) return null;
      try {
        const hit = await engineCall<CardHit>("card_detail", { card: commanderName });
        return hit.image_url || null;
      } catch {
        return null;
      }
    },
    [engineCall, engineIsReady]
  );

  const fetchCardHitByName = useCallback(
    async (cardName: string): Promise<CardHit | null> => {
      if (!engineIsReady || !cardName.trim()) return null;
      try {
        return await engineCall<CardHit>("card_detail", { card: cardName });
      } catch {
        return null;
      }
    },
    [engineCall, engineIsReady]
  );

  const handleFetchCommanderDiscovery = useCallback(
    async (req: {
      decks: string[];
      favorite_commanders: string[];
      vibe_tags: string[];
      exclude_commanders: string[];
      lane: "all" | "taste_match" | "fresh_colors" | "hidden_gem";
      seed: number;
      limit: number;
    }): Promise<CommanderDiscoveryResponse> => {
      return engineCall<CommanderDiscoveryResponse>("discover_commanders", req);
    },
    [engineCall]
  );

  const wishlistRef = useRef(wishlist);
  wishlistRef.current = wishlist;

  const handleToggleWishlist = useCallback(
    (name: string, meta?: { colorIdentity?: string }) => {
      const { list, added, limitReached } = toggleWishlistCommander(wishlistRef.current, name, meta);
      if (limitReached) {
        toast.warning("Wishlist limit reached (200 commanders) — remove one before adding more.");
        return;
      }
      wishlistRef.current = list;
      setWishlist(list);
      toast.success(
        added ? `Saved ${name} to Commanders to Build` : `Removed ${name} from wishlist`
      );
    },
    []
  );

  const handleUpdateWishlistNote = useCallback((name: string, note: string) => {
    setWishlist((prev) => updateWishlistCommanderNote(prev, name, note));
  }, []);

  const handleOpenImportDialog = useCallback((tab: "import" | "build" = "import") => {
    setImportDialogTab(tab);
    setImportDialogOpen(true);
  }, []);

  const jumpToSimilar = useCallback(
    (cardName: string) => {
      updateSearch(
        {
          ...SEARCH_DEFAULTS,
          like: [cardName],
          useDeck: true,
          noLands: true,
          sort: "rrf",
        },
        { reset: true, push: true, tab: "upgrades", scrollToTop: true }
      );
    },
    [updateSearch]
  );

  const addTagToSearch = useCallback(
    (slug: string) => {
      const cur = searchRef.current;
      const nextTags = cur.tags.includes(slug) ? cur.tags : [...cur.tags, slug];
      setTagsDialogOpen(false);
      updateSearch({ tags: nextTags }, { push: true, tab: "upgrades", scrollToTop: true });
    },
    [updateSearch]
  );

  const searchOnlyTag = useCallback(
    (slug: string) => {
      setTagsDialogOpen(false);
      updateSearch({ tags: [slug] }, { reset: true, push: true, tab: "upgrades", scrollToTop: true });
    },
    [updateSearch]
  );

  const handleCardDecide = useCallback(
    (card: CardHit, dec: TriageDecision) => {
      triage.setDecision(card, dec);
    },
    [triage.setDecision]
  );

  const handleOpenDiscoverCard = useCallback(
    (idx: number, el: HTMLElement | null) => {
      suppressModalFocusRestoreRef.current = false;
      modalTriggerRef.current = el;
      setModalCards(discoverItems.slice());
      setModalIndex(idx);
      setModalOpen(true);
    },
    [discoverItems]
  );

  const handleLoadDeckFile = async (text: string, filename?: string, preferredTitle?: string): Promise<string | null> => {
    setDeckText(text);
    clearDeckHashFromUrl();
    lastHashDeckRef.current = null;
    const res = await analyzeDeckText(text, { filename, preferredTitle });
    if (res.ok) {
      setActiveTab("overview");
      writeStateToUrl(searchRef.current, "overview", viewMode, [], true);
      window.scrollTo({ top: 0, behavior: "auto" });
    }
    return res.err;
  };

  const handleSelectSavedDeck = async (entry: SavedDeckEntry) => {
    const stayTab: TabId = activeTab === "home" ? "overview" : activeTab;
    if (
      committedDeckRef.current &&
      activeDeckIdRef.current === entry.id &&
      committedDeckRef.current.text.trim() === entry.text.trim()
    ) {
      setActiveTab(stayTab);
      writeStateToUrl(searchRef.current, stayTab, viewMode, [], activeTab === "home");
      window.scrollTo({ top: 0, behavior: "auto" });
      return;
    }
    setDeckText(entry.text);
    clearDeckHashFromUrl();
    lastHashDeckRef.current = null;
    const res = await analyzeDeckText(entry.text, {
      preferredTitle: entry.title,
      targetDeckId: entry.id,
    });
    if (res.ok) {
      setActiveTab(stayTab);
      writeStateToUrl(searchRef.current, stayTab, viewMode, [], activeTab === "home");
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  };

  const resetActiveDeckState = useCallback(() => {
    deckAnalysisSeqRef.current += 1;
    combosSeqRef.current += 1;
    setDeckText("");
    setDeckBaselineText("");
    setDeckUndoStack([]);
    setCommittedDeck(null);
    setActiveDeckId(null);
    setDeckCombos(null);
    setCombosLoading(false);
    setCombosError("");
    setDiscoverItems([]);
    setDiscoverMeta(null);
    setHasSearchedOnce(false);
    setActiveTab("home");
    setDeckEditorOpen(false);
    committedDeckRef.current = null;
    lastHashDeckRef.current = null;
    lastAppliedHashRef.current = "";
    try {
      localStorage.removeItem(LAST_DECK_KEY);
    } catch {
      // ignore
    }
    clearDeckHashFromUrl();
    writeStateToUrl(SEARCH_DEFAULTS, "home", viewMode, [], false);
  }, [viewMode]);

  const handleDeleteSavedDeck = (id: string) => {
    const removed = savedDecks.find((d) => d.id === id) || null;
    const wasActive =
      activeDeckId === id ||
      Boolean(committedDeckRef.current && deckIdentityKey(committedDeckRef.current.report.commanders, "") === id);

    setSavedDecks((prev) => removeSavedDeck(prev, id));
    if (wasActive) {
      resetActiveDeckState();
    }
    toast.success(removed ? `Removed "${removed.title}".` : "Removed deck.", {
      action: removed
        ? {
            label: "Undo",
            onClick: () => {
              setDeckText(removed.text);
              analyzeDeckText(removed.text, { preferredTitle: removed.title });
            },
          }
        : undefined,
    });
  };

  const handleAddSavedToDeck = async (names: string[]) => {
    const cur = committedDeckRef.current;
    if (!cur || names.length === 0) return;
    let nextText = cur.text;
    for (const nm of names) {
      nextText = addCardToDeckText(nextText, nm, 1);
    }
    setActiveTab("overview");
    await applyLiveDeckEdit(
      nextText,
      `Added ${names.length} saved card${names.length === 1 ? "" : "s"} to deck.`
    );
  };

  const handleLoadSampleDeck = async () => {
    try {
      const resp = await fetch("./sample-deck.txt");
      if (!resp.ok) throw new Error(`HTTP ${resp.status} loading sample deck`);
      const text = await resp.text();
      setDeckText(text);
      clearDeckHashFromUrl();
      lastHashDeckRef.current = null;
      const res = await analyzeDeckText(text);
      if (res.ok) {
        setActiveTab("overview");
        writeStateToUrl(searchRef.current, "overview", viewMode, [], true);
        window.scrollTo({ top: 0, behavior: "auto" });
      }
    } catch (err) {
      engine.setEngineError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearDeck = () => {
    const cur = committedDeckRef.current;
    const targetId =
      activeDeckId || (cur ? deckIdentityKey(cur.report.commanders, "") : null);
    const removed = targetId ? savedDecks.find((d) => d.id === targetId) || null : null;

    if (targetId) {
      setSavedDecks((prev) => removeSavedDeck(prev, targetId));
    }
    resetActiveDeckState();

    if (cur) {
      const prevText = cur.text;
      const prevTitle = removed?.title;
      toast.success(prevTitle ? `Removed "${prevTitle}".` : "Removed deck.", {
        action: {
          label: "Undo",
          onClick: () => {
            setDeckText(prevText);
            analyzeDeckText(prevText, { preferredTitle: prevTitle });
          },
        },
      });
    }
  };

  const handleApplyGapQuery = (q: GapQuerySpec) => {
    updateSearch(
      {
        tags: q.tags_all || [],
        any: q.any_tag_groups || [],
        mv: q.mv_max != null ? String(q.mv_max) : "",
        type: q.card_types?.[0] || "",
        noGc: Boolean(q.no_gc),
        noLands: Boolean(q.exclude_lands),
        useDeck: true,
        boost: false,
        sort: "rrf",
      },
      { reset: true, push: true, tab: "upgrades", scrollToTop: true }
    );
  };

  const handleDeckDiscoveryShortcut = async (sortMode: string, newOnly: boolean) => {
    let deck = committedDeck;
    if (!deck && deckText.trim()) {
      const res = await analyzeDeckText(deckText);
      if (!res.ok) return;
      deck = res.deck;
    }
    if (!deck) {
      engine.setEngineError("Analyze a decklist first.");
      return;
    }
    const bracketLevel = deck.report.bracket?.level ?? 2;
    const targetLens =
      newOnly || sortMode === "newest"
        ? "newest"
        : sortMode === "sleeper"
        ? "sleeper"
        : "ai";
    updateSearch(
      {
        noGc: bracketLevel < 4,
        noLands: true,
        newOnly: targetLens === "newest",
        lens: targetLens,
        useDeck: true,
        sort: "rrf",
      },
      { reset: true, push: true, tab: "upgrades", scrollToTop: true }
    );
  };

  const handleDeckEdhrecShortcut = async () => {
    let deck = committedDeck;
    if (!deck && deckText.trim()) {
      const res = await analyzeDeckText(deckText);
      if (!res.ok) return;
      deck = res.deck;
    }
    if (!deck || !deck.report.commanders.length) {
      engine.setEngineError("Analyze a deck with a detected commander first.");
      return;
    }
    const spec = buildCommanderEdhrecSpec(deck.report.commanders);
    if (!spec) {
      engine.setEngineError("Could not build an EDHREC slug for the deck's commander.");
      return;
    }
    const bracketLevel = deck.report.bracket?.level ?? 2;
    updateSearch(
      {
        edhrec: [spec],
        lens: "edhrec",
        useDeck: true,
        noGc: bracketLevel < 4,
        noLands: true,
        sort: "rrf",
      },
      { reset: true, push: true, tab: "upgrades", scrollToTop: true }
    );
  };

  const handleDeckEdhrecTheme = (themeSlug: string) => {
    const deck = committedDeck;
    if (!deck) return;
    const bracketLevel = deck.report.bracket?.level ?? 2;
    updateSearch(
      {
        edhrec: [`tags/${themeSlug}`],
        lens: "edhrec",
        useDeck: true,
        noGc: bracketLevel < 4,
        noLands: true,
        sort: "rrf",
      },
      { reset: true, push: true, tab: "upgrades", scrollToTop: true }
    );
  };

  const openModalFrom = (source: "discover" | "custom", idx: number, trigger: HTMLElement | null, customList?: CardHit[]) => {
    suppressModalFocusRestoreRef.current = false;
    modalTriggerRef.current = trigger;
    // Snapshot the list on open so background searches can NEVER swap cards under the user (U5 / Opus 2)
    setModalCards(source === "discover" ? discoverItems.slice() : (customList || []).slice());
    setModalIndex(idx);
    setModalOpen(true);
  };

  const activeModalCards = modalCards;

  const closeModalAndRestoreFocus = () => {
    const cur = activeModalCards[modalIndex];
    setModalOpen(false);
    setTimeout(() => {
      if (suppressModalFocusRestoreRef.current) {
        suppressModalFocusRestoreRef.current = false;
        return;
      }
      if (cur) {
        const el = document.querySelector<HTMLElement>(
          `[data-card-key="${CSS.escape(cardKey(cur.name))}"] .card-name-btn`
        );
        if (el) {
          el.scrollIntoView({ block: "nearest" });
          el.focus();
          return;
        }
      }
      if (modalTriggerRef.current && document.contains(modalTriggerRef.current)) {
        modalTriggerRef.current.focus();
      }
    }, 30);
  };

  const inspectCardNames = async (names: string[], clickedIndex: number, trigger: HTMLElement | null = null) => {
    try {
      const details = await Promise.all(
        names.map((nm) => engine.call<CardHit>("card_detail", { card: nm }).catch(() => null))
      );
      const valid = details.filter((c): c is CardHit => c !== null);
      if (!valid.length) return;
      const target = names[clickedIndex];
      const startIdx = Math.max(0, valid.findIndex((c) => cardKey(c.name) === cardKey(target)));
      openModalFrom("custom", startIdx, trigger, valid);
    } catch (err) {
      engine.setEngineError(err instanceof Error ? err.message : String(err));
    }
  };

  // Compact pills ONLY for non-text ranking preferences without a dedicated toolbar control
  const activePills = useMemo(() => {
    const list: { key: string; label: string; clear: () => void }[] = [];
    if (search.noPop) list.push({ key: "nopop", label: "Ignore popularity", clear: () => updateSearch({ noPop: false }) });
    if (search.boost) list.push({ key: "boost", label: "Soft tag ranking", clear: () => updateSearch({ boost: false }) });
    return list;
  }, [search.noPop, search.boost, updateSearch]);

  const advancedCount =
    search.any.length +
    search.notTags.length +
    search.like.length +
    search.edhrec.filter((s) => !deckCommanderEdhSpec || !edhrecSpecsMatch(s, deckCommanderEdhSpec)).length +
    (search.rx ? 1 : 0) +
    (search.name ? 1 : 0) +
    (search.mvMin ? 1 : 0) +
    (search.eurMin || search.usdMin ? 1 : 0) +
    search.rarities.length +
    search.notRarities.length +
    (search.colors ? 1 : 0) +
    (search.ciFilter ? 1 : 0) +
    search.notOracle.length +
    search.anyOracle.length +
    search.keywords.length +
    search.notKeywords.length +
    search.sets.length +
    search.notSets.length +
    (search.isCommander !== null ? 1 : 0) +
    (search.isPartner !== null ? 1 : 0) +
    (search.isMdfc !== null ? 1 : 0) +
    (search.isDfc !== null ? 1 : 0) +
    (search.isTransform !== null ? 1 : 0) +
    (search.isReprint !== null ? 1 : 0) +
    (search.powerMin || search.powerMax ? 1 : 0) +
    (search.toughMin || search.toughMax ? 1 : 0) +
    search.notTypes.length +
    search.typeTerms.length +
    search.notTypeTerms.length +
    search.anyTypeTerms.length +
    (search.trig ? 1 : 0) +
    (search.releasedAfter || search.releasedBefore ? 1 : 0) +
    (search.noAllCombos ? 1 : 0) +
    (search.noPop ? 1 : 0) +
    (search.boost ? 1 : 0);

  const deckDiff = useMemo(
    () => (committedDeck && deckBaselineText ? computeDeckDiff(deckBaselineText, committedDeck.text) : null),
    [committedDeck, deckBaselineText]
  );

  const sortOptions = useMemo(() => getSortOptions(currency), [currency]);

  const activeBudgetMax = currency === "usd" ? search.usdMax : search.eurMax;
  const currencySymbol = currency === "usd" ? "$" : "€";

  const deckCardKeys = useMemo(() => {
    const set = new Set<string>();
    if (!committedDeck) return set;
    for (const nm of committedDeck.report.commanders) set.add(cardKey(nm));
    if (committedDeck.cards) {
      for (const c of committedDeck.cards.commanders) set.add(cardKey(c.name));
      for (const e of committedDeck.cards.mainboard) set.add(cardKey(e.card.name));
    }
    return set;
  }, [committedDeck]);

  const commanderKeys = useMemo(() => {
    const set = new Set<string>();
    if (!committedDeck) return set;
    for (const nm of committedDeck.report.commanders) set.add(cardKey(nm));
    if (committedDeck.cards) {
      for (const c of committedDeck.cards.commanders) set.add(cardKey(c.name));
    }
    return set;
  }, [committedDeck]);

  const deckRoleByName = useMemo(() => {
    const map = new Map<string, string>();
    if (!committedDeck) return map;
    for (const r of ROLE_GROUP_PRIORITY) {
      for (const nm of committedDeck.report.roles[r.key] || []) {
        if (!map.has(nm)) map.set(nm, r.label);
      }
    }
    if (committedDeck.cards) {
      for (const entry of committedDeck.cards.mainboard) {
        if (!map.has(entry.card.name) && entry.card.functional_tags?.includes("tutor")) {
          map.set(entry.card.name, "Tutors");
        }
      }
    }
    return map;
  }, [committedDeck]);

  const effectiveBracket = useMemo(
    () => computeEffectiveBracket(committedDeck?.report ?? null, deckCombos, combosLoading, combosError),
    [committedDeck, deckCombos, combosLoading, combosError]
  );

  const basicQuickFilterCount =
    (search.type ? 1 : 0) +
    (search.mv ? 1 : 0) +
    (search.eurMax || search.usdMax ? 1 : 0) +
    (search.noGc ? 1 : 0) +
    (search.noLands ? 1 : 0) +
    (search.no2c ? 1 : 0);

  const hasActiveRankingChannel = Boolean(committedDeck && search.useDeck);
  const activeCommanderShort =
    committedDeck?.report.commanders.map((c) => c.split(",")[0].split(" // ")[0]).join(" + ") || "your deck";

  const hasMoreDiscover =
    discoverMeta !== null &&
    discoverItems.length >= discoverLimit &&
    discoverItems.length < discoverMeta.total;

  const loadMoreDiscover = useCallback(() => {
    if (discoverLoading || discoverLoadingMore || !hasMoreDiscover) return;
    const nextLim = discoverLimit + DISCOVER_PAGE_SIZE;
    setDiscoverLimit(nextLim);
    executeDiscover(searchRef.current, nextLim, { append: true });
  }, [discoverLimit, discoverLoading, discoverLoadingMore, executeDiscover, hasMoreDiscover]);

  // Seamless infinite scroll: prefetch next batch ~700px before reaching the bottom of the grid
  useEffect(() => {
    if (activeTab !== "upgrades" || !hasMoreDiscover || discoverLoading || discoverLoadingMore) return;
    const sentinel = loadMoreSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          loadMoreDiscover();
        }
      },
      { rootMargin: "700px 0px" }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [activeTab, hasMoreDiscover, discoverLoading, discoverLoadingMore, loadMoreDiscover]);

  const discoverEmptyState = useMemo(() => {
    if (rxError) {
      return (
        <Card className="border-dashed border-destructive/40 p-8 text-center">
          <p className="text-sm font-medium text-destructive dark:text-rose-400">Invalid oracle regex</p>
          <p className="mt-1 text-xs text-muted-foreground">{rxError}</p>
          <div className="mt-3 flex justify-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => updateSearch({ rx: "" })}>
              Clear regex filter
            </Button>
          </div>
        </Card>
      );
    }
    if (discoverError) {
      return (
        <Card className="border-dashed border-destructive/40 p-8 text-center">
          <p className="text-sm font-medium text-destructive dark:text-rose-400">Search could not complete</p>
          <p className="mt-1 text-xs text-muted-foreground">{discoverError}</p>
          <div className="mt-3 flex justify-center gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => executeDiscover(searchRef.current, DISCOVER_PAGE_SIZE)}>
              Retry search
            </Button>
          </div>
        </Card>
      );
    }
    return (
      <Card className="border-dashed p-8 text-center">
        <p className="text-sm font-medium">No cards matched all active filters</p>
        <p className="mt-1 text-xs text-muted-foreground">
          Try relaxing one constraint or switching tags from Require to Boost.
        </p>
        <div className="mt-3 flex flex-wrap justify-center gap-2">
          {(search.mvMin || search.mv) && (
            <Button type="button" variant="secondary" size="sm" onClick={() => updateSearch({ mvMin: "", mv: "" })}>
              Remove MV filter
            </Button>
          )}
          {(search.powerMin || search.powerMax) && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => updateSearch({ powerMin: "", powerMax: "" })}
            >
              Remove Power filter
            </Button>
          )}
          {!search.boost && (search.tags.length > 0 || search.any.length > 0 || search.rx) && (
            <Button type="button" variant="secondary" size="sm" onClick={() => updateSearch({ boost: true })}>
              Switch tags to Boost
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={() => updateSearch({}, { reset: true })}>
            Clear all filters
          </Button>
        </div>
      </Card>
    );
  }, [discoverError, executeDiscover, rxError, search, updateSearch]);

  const resolveHoverCard = useCallback(
    async (name: string): Promise<CardHit | null> => {
      if (!engine.isReady) return null;
      try {
        return await engine.call<CardHit>("card_detail", { card: name });
      } catch {
        return null;
      }
    },
    [engine]
  );

  const ownedSummary = useMemo(() => collectionStats(collection), [collection]);

  return (
    <TooltipProvider delayDuration={180}>
      <TagCatalogProvider tags={engine.allTags}>
        <CollectionContext.Provider value={collection}>
        <PreferredPrintsProvider prints={preferredPrints}>
        <CardPreviewProvider resolveCardDetail={resolveHoverCard}>
      <Tabs
        value={activeTab}
        onValueChange={handleTabChange}
        className="flex min-h-screen flex-col gap-0 bg-background text-foreground"
      >
        {/* Sticky Full-Width Topbar */}
        <header className="sticky top-0 z-30 border-b bg-background/90 backdrop-blur supports-[backdrop-filter]:bg-background/75">
          <div className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-6 lg:px-8">
            <div className="flex min-w-0 shrink-0 items-center gap-2 sm:gap-2.5">
              <button
                type="button"
                onClick={() => handleTabChange("home")}
                title="Go to Commander Hub (Home)"
                className="text-lg font-extrabold tracking-tight text-foreground hover:opacity-80"
              >
                scrylens
              </button>
              <span
                id="status-pill"
                aria-live="polite"
                title={
                  engine.status === "ready"
                    ? `${engine.statusText} · ${engine.statusDetail}`
                    : engine.statusText
                }
                className="inline-flex shrink-0 items-center gap-1.5 rounded-full border bg-secondary/70 px-1.5 py-1 text-xs font-medium text-muted-foreground sm:px-2.5 sm:py-0.5"
              >
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    engine.status === "ready"
                      ? "bg-emerald-500"
                      : engine.status === "indexing"
                      ? "animate-pulse bg-emerald-400"
                      : engine.status === "error"
                      ? "bg-destructive"
                      : "bg-amber-400"
                  )}
                />
                <span id="status-text" className="hidden truncate sm:inline">
                  {engine.status === "ready" || engine.status === "indexing" ? "Ready" : engine.statusText}
                </span>
              </span>
            </div>

            {/* Clean Top-Level Navigation: Home Hub OR Active Deck Studio with clear Home button */}
            {committedDeck && activeTab !== "home" ? (
              <div className="order-3 flex w-full items-center gap-1.5 sm:order-2 sm:w-auto">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Back to Home Hub"
                  onClick={() => handleTabChange("home")}
                  title="Back to Home Hub (All Decks, Wishlist & Discovery)"
                  className="inline-flex h-9 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground md:px-2.5"
                >
                  <ArrowLeft className="size-3.5" />
                  <span className="hidden md:inline">Home</span>
                </Button>
                <TabsList className="grid min-w-0 flex-1 grid-cols-4 sm:w-auto sm:flex-initial">
                  <TabsTrigger value="overview" data-tab="overview" className="px-1 text-[11px] sm:px-3.5 sm:text-sm">
                    Overview
                  </TabsTrigger>
                  <TabsTrigger value="cards" data-tab="cards" className="gap-1 px-1 text-[11px] sm:px-3.5 sm:text-sm">
                    <span>Decklist</span>
                    <span className="hidden font-mono text-[11px] text-muted-foreground sm:inline">
                      {committedDeck.report.composition.total}
                    </span>
                  </TabsTrigger>
                  <TabsTrigger value="combos" data-tab="combos" className="gap-1 px-1 text-[11px] sm:px-3.5 sm:text-sm">
                    <Zap className="hidden size-3.5 text-amber-500 sm:inline" />
                    <span>Combos</span>
                    {deckCombos && deckCombos.present_count > 0 && (
                      <Badge
                        variant={deckCombos.two_card_present_count > 0 ? "destructive" : "secondary"}
                        className="h-4 px-1 text-[10px]"
                      >
                        {deckCombos.present_count}
                      </Badge>
                    )}
                  </TabsTrigger>
                  <TabsTrigger value="upgrades" data-tab="upgrades" className="gap-1 px-1 text-[11px] sm:px-3.5 sm:text-sm">
                    <Sparkles className="hidden size-3.5 text-primary sm:inline" />
                    <span className="hidden sm:inline">Find Upgrades</span>
                    <span className="sm:hidden">Upgrades</span>
                  </TabsTrigger>
                </TabsList>
              </div>
            ) : restoringDeck ? (
              <Skeleton className="order-3 h-9 w-full rounded-lg sm:order-2 sm:w-[340px]" />
            ) : (
              <div className="order-3 flex w-full items-center gap-1.5 sm:order-2 sm:w-auto">
                <TabsList className="grid w-full grid-cols-2 sm:w-auto">
                  <TabsTrigger value="home" data-tab="home" className="gap-1.5 px-3.5 text-xs sm:text-sm">
                    <Home className="size-3.5" />
                    <span>Home</span>
                  </TabsTrigger>
                  <TabsTrigger value="upgrades" data-tab="upgrades" className="gap-1.5 px-3.5 text-xs sm:text-sm">
                    <Search className="size-3.5 text-primary" />
                    <span>Explore Cards</span>
                  </TabsTrigger>
                </TabsList>
                {committedDeck && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => handleTabChange("overview")}
                    className="hidden h-9 max-w-[200px] shrink-0 gap-1.5 truncate px-3 text-xs md:inline-flex"
                    title={`Return to ${activeCommanderShort}`}
                  >
                    <span className="truncate">Resume: {activeCommanderShort}</span>
                  </Button>
                )}
              </div>
            )}

            {/* Right actions */}
            <div className="order-2 flex items-center gap-1 sm:order-3 sm:gap-1.5">
              <Button
                id="ai-mcp-toggle"
                type="button"
                variant="outline"
                size="sm"
                title="Connect Antigravity (AGY), Claude, ChatGPT, or Gemini via live ScryLens MCP"
                onClick={() => setAskAiOpen(true)}
                className="h-8 gap-1 px-2 sm:gap-1.5 sm:px-2.5"
              >
                <Bot className="size-3.5 text-primary" />
                <span className="hidden sm:inline">{committedDeck || restoringDeck ? "Ask AI" : "AI / MCP"}</span>
                <span className="sm:hidden">AI</span>
              </Button>
              <Button
                ref={triageTriggerRef}
                id="triage-toggle"
                type="button"
                variant="outline"
                size="sm"
                aria-label={triage.counts.all > 0 ? `Saved cards (${triage.counts.all})` : "Saved cards"}
                title="View saved / considering cards shortlist"
                onClick={() => setTriageOpen(true)}
                className="h-8 gap-1 px-2 sm:gap-1.5 sm:px-2.5"
              >
                <Bookmark className="size-3.5" />
                <span className="hidden sm:inline">Saved</span>
                {triage.counts.all > 0 && (
                  <Badge id="triage-count" variant="secondary" className="h-4 px-1.5 text-[10px]">
                    {triage.counts.all}
                  </Badge>
                )}
              </Button>
              <Button
                id="collection-toggle"
                type="button"
                variant="outline"
                size="sm"
                aria-label={ownedSummary.unique > 0 ? `Collection (${ownedSummary.unique} owned)` : "Collection and backup"}
                title="Import owned cards (ManaBox / Moxfield / Archidekt CSV) & portable workspace backup"
                onClick={() => setCollectionOpen(true)}
                className="h-8 gap-1 px-2 sm:gap-1.5 sm:px-2.5"
              >
                <PackageCheck
                  className={cn(
                    "size-3.5",
                    ownedSummary.unique > 0 ? "text-emerald-500" : "text-muted-foreground"
                  )}
                />
                <span className="hidden md:inline">Collection</span>
                {ownedSummary.unique > 0 && (
                  <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                    {ownedSummary.unique > 999
                      ? `${(ownedSummary.unique / 1000).toFixed(1)}k`
                      : ownedSummary.unique}
                  </Badge>
                )}
              </Button>
              <div className="inline-flex h-8 items-center rounded-md border bg-background/60 p-0.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label={`Switch price currency (currently ${currency.toUpperCase()})`}
                  title={`Showing ${currency.toUpperCase()} prices — click to switch to ${currency === "eur" ? "USD" : "EUR"}`}
                  onClick={toggleCurrency}
                  className="h-7 px-2 font-mono text-xs font-semibold text-muted-foreground hover:text-foreground"
                >
                  {currency === "usd" ? "$" : "€"}
                </Button>
                <Separator orientation="vertical" className="h-4" />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Toggle color theme"
                  onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
                  className="size-7 text-muted-foreground hover:text-foreground"
                >
                  {theme === "dark" ? <Sun className="size-3.5" /> : <Moon className="size-3.5" />}
                </Button>
              </div>
            </div>
          </div>
        </header>

        {/* Dismissible error banner */}
        {engine.engineError && (
          <div
            id="banner-error"
            role="alert"
            className="border-b border-destructive/40 bg-destructive/15 px-3 py-2 text-sm font-medium text-destructive sm:px-6 lg:px-8 dark:text-rose-300"
          >
            <div className="flex w-full items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertCircle className="size-4 shrink-0" />
                <span>{engine.engineError}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss error"
                onClick={() => engine.setEngineError("")}
                className="rounded p-1 hover:bg-destructive/20"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Compact Active Deck Context Strip on Find Upgrades (or Explore All Cards notice when useDeck is off) */}
        {committedDeck && activeTab === "upgrades" && search.useDeck && (
          <div id="active-deck-bar" className="border-b bg-secondary/40 px-3 py-2 text-xs sm:px-6 lg:px-8">
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="flex flex-wrap items-center gap-1 text-foreground">
                  {committedDeck.report.commanders.length > 0
                    ? committedDeck.report.commanders.map((nm, ci) => (
                        <span key={nm} className="inline-flex items-center gap-1">
                          {ci > 0 && <span className="text-muted-foreground">+</span>}
                          <CardName
                            name={nm}
                            onInspect={() => inspectCardNames(committedDeck.report.commanders, ci, null)}
                            className="font-semibold"
                          />
                        </span>
                      ))
                    : "Active Deck"}
                </strong>
                <ManaSymbols
                  text={committedDeck.report.color_identity.split("").map((c) => `{${c}}`).join("")}
                />
                <BracketBadge
                  level={effectiveBracket.level}
                  label={effectiveBracket.label}
                  title={effectiveBracket.reasons.join(" ")}
                  className="hidden h-5 px-2 text-[10px] sm:inline-flex"
                />
                <span className="hidden text-muted-foreground md:inline">
                  · Locked to deck colors · Current cards hidden
                </span>
              </div>
              <div className="flex items-center gap-1">
                {savedDecks.length > 1 && (
                  <Select
                    value={activeDeckId || "__current__"}
                    onValueChange={(id) => {
                      const target = savedDecks.find((d) => d.id === id);
                      if (target) handleSelectSavedDeck(target);
                    }}
                  >
                    <SelectTrigger
                      className="hidden h-7 w-[170px] bg-background/70 text-xs md:inline-flex"
                      aria-label="Switch saved deck"
                    >
                      <SelectValue placeholder="Switch deck…" />
                    </SelectTrigger>
                    <SelectContent>
                      {savedDecks.map((d) => (
                        <SelectItem key={d.id} value={d.id}>
                          {d.title} ({d.cardCount})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Open sample opening hand simulator"
                  title="Draw a sample opening hand and practice London mulligans"
                  onClick={() => setSampleHandOpen(true)}
                  disabled={!committedDeck.cards || committedDeck.cards.mainboard.length < 7}
                  className="hidden h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground md:inline-flex"
                >
                  <Dices className="size-3" />
                  <span>Sample Hand</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Export deck"
                  title="Export decklist"
                  onClick={() => setExportOpen(true)}
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <Download className="size-3" />
                  <span className="hidden sm:inline">Export</span>
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="Edit deck text"
                  title="Edit decklist text"
                  onClick={() => {
                    setDeckEditorOpen(true);
                    handleTabChange("overview");
                  }}
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                >
                  <Pencil className="size-3" />
                  <span className="hidden sm:inline">Edit Text</span>
                  <span className="sm:hidden">Edit</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        {committedDeck && activeTab === "upgrades" && !search.useDeck && (
          <div className="border-b bg-muted/40 px-3 py-1.5 text-xs sm:px-6 lg:px-8">
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <span className="text-muted-foreground">
                Exploring full Commander catalog (not filtered to <strong className="text-foreground">{activeCommanderShort}</strong>).
              </span>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                onClick={() =>
                  updateSearch(
                    { useDeck: true, lens: "ai", edhrec: [], noLands: true, sort: "rrf" },
                    { reset: true, push: true }
                  )
                }
                className="h-6 gap-1 px-2.5 text-[11px]"
              >
                <Sparkles className="size-3 text-primary" />
                Back to Deck Upgrades
              </Button>
            </div>
          </div>
        )}

        {/* Main Full-Width Content */}
        <main className="w-full flex-1 px-3 py-4 sm:px-6 sm:py-5 lg:px-8">
          {/* SMOOTH RESTORE SKELETON (when a saved deck or #deck= share link is booting — never flashes "Load Your Decklist"!) */}
          {!committedDeck && restoringDeck ? (
            <div className="space-y-4" aria-busy="true" aria-live="polite">
              <Card className="p-4 sm:p-5">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5">
                    <div className="w-16 shrink-0 sm:w-[74px]">
                      <MtgCardBack loading className="border border-border/80 shadow-md" />
                    </div>
                    <div className="space-y-2">
                      <Skeleton className="h-6 w-56 sm:w-80" />
                      <div className="flex items-center gap-2">
                        <Skeleton className="h-5 w-28 rounded-full" />
                        <Skeleton className="h-5 w-32 rounded-full" />
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="size-3.5 animate-spin text-primary" />
                    <span>{engine.isReady ? "Analyzing your deck…" : engine.statusText || "Loading card database…"}</span>
                  </div>
                </div>
                <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  {Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className="h-20 rounded-lg" />
                  ))}
                </div>
              </Card>
              <Card className="space-y-3 p-4 sm:p-5">
                <Skeleton className="h-5 w-48" />
                <Skeleton className="h-4 w-full max-w-2xl" />
                <Skeleton className="h-4 w-3/4 max-w-xl" />
              </Card>
            </div>
          ) : (
            activeTab === "home" ? (
              <HomeHubView
                engineReady={engine.isReady}
                engineReadyCount={engine.readyCount}
                synergyReady={engine.synergyReady}
                manifest={engine.manifest}
                savedDecks={savedDecks}
                activeDeckId={activeDeckId}
                wishlist={wishlist}
                discoveryLane={homeDiscoveryLane}
                onDiscoveryLaneChange={(nextLane) => {
                  setHomeDiscoveryLane(nextLane);
                  setHomeDiscoveryExcluded([]);
                }}
                discoveryVibeIds={homeDiscoveryVibeIds}
                onDiscoveryVibeIdsChange={(nextVibes) => {
                  setHomeDiscoveryVibeIds(nextVibes);
                  setHomeDiscoveryExcluded([]);
                }}
                discoverySeed={homeDiscoverySeed}
                discoveryExcluded={homeDiscoveryExcluded}
                onShuffleDiscovery={(currentPickNames) => {
                  setHomeDiscoverySeed((s) => s + 1);
                  setHomeDiscoveryExcluded((prev) => {
                    const merged = Array.from(new Set([...prev, ...currentPickNames]));
                    return merged.length >= 48 ? currentPickNames : merged;
                  });
                }}
                onOpenImportDialog={handleOpenImportDialog}
                onSelectSavedDeck={handleSelectSavedDeck}
                onDuplicateSavedDeck={handleDuplicateSavedDeck}
                onDeleteSavedDeck={handleDeleteSavedDeck}
                onLoadSample={handleLoadSampleDeck}
                onToggleWishlist={handleToggleWishlist}
                onUpdateWishlistNote={handleUpdateWishlistNote}
                onBuildFromCommander={handleBuildFromCommander}
                onExploreAllCards={() => {
                  updateSearch(
                    { noLands: false, useDeck: false, lens: "ai", edhrec: [] },
                    { reset: true, push: true, tab: "upgrades", scrollToTop: true }
                  );
                }}
                onExploreCommander={handleExploreCommander}
                onExploreTheme={handleExploreTheme}
                onInspectCards={(cards, idx, el) => openModalFrom("custom", idx, el, cards)}
                searchCommanders={searchCommandersCombo}
                fetchCardHit={fetchCardHitByName}
                fetchDiscovery={handleFetchCommanderDiscovery}
                onWarmSynergy={engine.loadSynergyBackground}
              />
            ) : activeTab !== "upgrades" ? (
              <DeckGapsView
              activeSection={activeTab === "cards" || activeTab === "combos" ? activeTab : "overview"}
              onSectionChange={(sec) => handleTabChange(sec)}
              editorOpen={deckEditorOpen}
              onEditorOpenChange={setDeckEditorOpen}
              deckText={deckText}
              onDeckTextChange={setDeckText}
              committedDeck={committedDeck}
              deckCombos={deckCombos}
              deckCuts={deckCuts}
              savedCards={triage.items}
              savedDecks={savedDecks}
              activeDeckId={activeDeckId}
              engineReady={engine.isReady}
              manifest={engine.manifest}
              combosLoading={combosLoading}
              combosError={combosError}
              hasCombosManifest={Boolean(engine.manifest?.combos)}
              onRetryCombos={() => {
                if (committedDeck) runDeckCombos(committedDeck.text);
              }}
              onAnalyze={async () => {
                const res = await analyzeDeckText(deckText);
                return res.err;
              }}
              onLoadFile={handleLoadDeckFile}
              onLoadSample={handleLoadSampleDeck}
              onBuildFromCommander={handleBuildFromCommander}
              onExploreAllCards={() => {
                updateSearch(
                  { noLands: false, useDeck: false },
                  { reset: true, push: true, tab: "upgrades", scrollToTop: true }
                );
              }}
              onSelectSavedDeck={handleSelectSavedDeck}
              onDuplicateSavedDeck={handleDuplicateSavedDeck}
              onDeleteSavedDeck={handleDeleteSavedDeck}
              onClearDeck={handleClearDeck}
              onOpenExport={() => setExportOpen(true)}
              onOpenSampleHand={() => setSampleHandOpen(true)}
              currency={currency}
              onToggleCurrency={toggleCurrency}
              deckDiff={deckDiff}
              onResetDeckToBaseline={handleResetDeckToBaseline}
              onUpdateCommanders={handleUpdateCommanders}
              onFastFixLegality={handleFastFixLegality}
              onBulkRemoveCards={handleBulkRemoveCards}
              onDeduplicateCards={handleDeduplicateCards}
              onApplyGapQuery={handleApplyGapQuery}
              onDeckDiscoveryShortcut={handleDeckDiscoveryShortcut}
              onDeckEdhrecShortcut={handleDeckEdhrecShortcut}
              onDeckEdhrecTheme={handleDeckEdhrecTheme}
              onFindCheaper={handleFindCheaper}
              onFindManaUpgrades={handleFindManaUpgrades}
              onInspectRoleCards={inspectCardNames}
              onInspectCardHits={(cards, idx, el) => openModalFrom("custom", idx, el, cards)}
              getRecord={triage.getRecord}
              onToggleSave={(card) => handleCardDecide(card, "keep")}
              onSimilar={jumpToSimilar}
              onAddCardToDeck={handleAddCardToDeck}
              onRemoveCardFromDeck={handleRemoveCardFromDeck}
              onMoveToConsidering={handleMoveToConsidering}
              onSetCardTag={handleSetCardTag}
              onRestoreSnapshotText={handleRestoreSnapshotText}
              onBatchUpdatePrints={handleBatchUpdatePrints}
              onResetAllPrints={handleResetAllPrints}
              onOpenCollection={() => setCollectionOpen(true)}
              onOpenImportDialog={handleOpenImportDialog}
              onExploreCommander={handleExploreCommander}
              onExploreTheme={handleExploreTheme}
              resolveCommanderArt={resolveCommanderArt}
              onUndoDeckEdit={handleUndoDeckEdit}
              canUndoDeckEdit={deckUndoStack.length > 0}
              searchCardNames={searchDeckQuickAddCombo}
              searchCommanders={searchCommandersCombo}
            />
            ) : null
          )}

          {/* FIND UPGRADES (deck-matched with ScryLens v4) OR EXPLORE ALL CARDS (no-deck standalone search!) */}
          {activeTab === "upgrades" && (
            <div className="space-y-4">
              <Card className="p-3.5 sm:p-4">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const insideFilters = Boolean(
                      filtersOpen &&
                        moreFiltersRef.current &&
                        document.activeElement &&
                        moreFiltersRef.current.contains(document.activeElement)
                    );
                    updateSearch({}, { push: true, includePanelDrafts: insideFilters });
                  }}
                  className="space-y-3"
                  noValidate
                >
                  {/* 1. Unified Scryfall-style Search Bar (semantic concepts + similar:"Card" + t: + mv<= + otag: + live autocomplete!) */}
                  <div className="flex items-center gap-2">
                    <TokenCombobox
                      id="q-concept"
                      type="search"
                      inputRef={conceptInputRef}
                      value={draftQ}
                      onChange={setDraftQ}
                      onCommit={(nextVal) => updateSearch({}, { push: true, rawQuery: nextVal })}
                      extractToken={extractMainQueryToken}
                      fetchOptions={fetchMainQueryOptions}
                      minChars={0}
                      debounceMs={60}
                      placeholder={
                        committedDeck && search.useDeck
                          ? `Search upgrades for ${activeCommanderShort} — e.g. draw engine, t:creature mv<=3, similar:"Rhystic Study"`
                          : `Search all ${engine.manifest?.n_cards ? engine.manifest.n_cards.toLocaleString() : "32,650+"} Commander cards — e.g. t:dragon mv<=5, ${currency}<=2, similar:"Rhystic Study"`
                      }
                      ariaLabel="Search upgrades using concepts or Scryfall syntax"
                      className="min-w-0 flex-1"
                      inputClassName="h-10 pl-9 pr-10 text-sm [&::-webkit-search-cancel-button]:hidden"
                      leadingAddon={
                        <Search className="pointer-events-none absolute left-3 top-1/2 z-10 size-4 -translate-y-1/2 text-muted-foreground" />
                      }
                      trailingAddon={
                        draftQ ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label="Clear search query"
                            onClick={() => updateSearch({}, { reset: true, push: true })}
                            className="absolute right-2 top-1/2 z-10 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                          >
                            <X className="size-3.5" />
                          </Button>
                        ) : (
                          <kbd className="pointer-events-none absolute right-2.5 top-1/2 z-10 hidden -translate-y-1/2 rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-block">
                            /
                          </kbd>
                        )
                      }
                    />
                    <Popover>
                      <PopoverTrigger asChild>
                        <Button
                          type="button"
                          variant="outline"
                          size="icon"
                          aria-label="Search syntax reference"
                          title="Scryfall search syntax reference"
                          className="h-10 w-10 shrink-0 text-muted-foreground hover:text-foreground"
                        >
                          <HelpCircle className="size-4" />
                        </Button>
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-80 space-y-2.5 p-3.5 text-xs sm:w-96">
                        <div className="space-y-0.5">
                          <div className="font-semibold text-foreground">Search Syntax</div>
                          <p className="text-[11px] text-muted-foreground">
                            Standard Scryfall filters plus ScryLens AI operators. Type{" "}
                            <code className="font-mono text-foreground">similar:</code>,{" "}
                            <code className="font-mono text-foreground">otag:</code>, or{" "}
                            <code className="font-mono text-foreground">t:</code> for live autocomplete — or click an example:
                          </p>
                        </div>
                        {(["scryfall", "scrylens"] as const).map((grp) => (
                          <div key={grp} className="space-y-1">
                            <div className="px-2 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase">
                              {grp === "scryfall" ? "Standard Scryfall" : "ScryLens AI Extensions"}
                            </div>
                            {QUERY_SYNTAX_EXAMPLES.filter((e) => e.group === grp).map((ex) => (
                              <Button
                                key={ex.syntax}
                                type="button"
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  const nextVal = draftQ.trim() ? `${draftQ.trim()} ${ex.syntax}` : ex.syntax;
                                  updateSearch({}, { push: true, rawQuery: nextVal });
                                }}
                                className="h-auto w-full justify-between gap-2 px-2 py-1 text-left font-normal"
                              >
                                <code className="shrink-0 font-mono text-[11px] font-medium text-primary">
                                  {ex.syntax}
                                </code>
                                <span className="truncate text-[11px] text-muted-foreground">
                                  {ex.description}
                                </span>
                              </Button>
                            ))}
                          </div>
                        ))}
                      </PopoverContent>
                    </Popover>
                    <Button type="submit" id="btn-discover" className="h-10 shrink-0 px-4 sm:px-5">
                      Search
                    </Button>
                  </div>

                  {/* 2. Crystal-Clear Visual Discovery Lens Strip (decoupled from secondary Order sort!) */}
                  <div className="flex items-stretch gap-2">
                    <div
                      className={cn(
                        "grid flex-1 gap-2",
                        committedDeck && search.useDeck ? "grid-cols-2 lg:grid-cols-4" : "grid-cols-3"
                      )}
                      role="radiogroup"
                      aria-label="Discovery mode"
                    >
                      {(() => {
                        const inDeckMode = Boolean(committedDeck && search.useDeck);
                        const activeLens = search.lens;
                        const lenses = [
                          {
                            id: "ai" as const,
                            title: inDeckMode ? "ScryLens AI" : "All Cards",
                            desc: inDeckMode
                              ? "Best fits for your full 99"
                              : "Full catalog ranked by relevance",
                            icon: Sparkles,
                            iconCls: "text-primary",
                            activeCls: "border-primary/60 bg-primary/10 ring-1 ring-primary/30",
                            disabled: false,
                            onClick: () =>
                              updateSearch(
                                {
                                  lens: "ai",
                                  newOnly: false,
                                  edhrec: [],
                                  useDeck: inDeckMode,
                                },
                                { push: true }
                              ),
                          },
                          ...(inDeckMode
                            ? [
                                {
                                  id: "edhrec" as const,
                                  title: "EDHREC Staples",
                                  desc: deckCommanderEdhSpec
                                    ? "Blend live EDHREC picks for your commander"
                                    : "Requires a detected commander",
                                  icon: Compass,
                                  iconCls: "text-violet-500",
                                  activeCls: "border-violet-500/60 bg-violet-500/10 ring-1 ring-violet-500/30",
                                  disabled: !deckCommanderEdhSpec,
                                  onClick: () => {
                                    if (!deckCommanderEdhSpec) return;
                                    updateSearch(
                                      {
                                        lens: "edhrec",
                                        newOnly: false,
                                        edhrec: [deckCommanderEdhSpec],
                                        useDeck: true,
                                      },
                                      { push: true }
                                    );
                                  },
                                },
                              ]
                            : []),
                          {
                            id: "sleeper" as const,
                            title: "Underplayed Gems",
                            desc: "Hidden fits (EDHREC #3,500+)",
                            icon: Gem,
                            iconCls: "text-sky-500",
                            activeCls: "border-sky-500/60 bg-sky-500/10 ring-1 ring-sky-500/30",
                            disabled: false,
                            onClick: () =>
                              updateSearch(
                                {
                                  lens: "sleeper",
                                  newOnly: false,
                                  edhrec: inDeckMode ? [] : search.edhrec,
                                  useDeck: inDeckMode,
                                },
                                { push: true }
                              ),
                          },
                          {
                            id: "newest" as const,
                            title: "New Releases",
                            desc: "Recent first-time printings",
                            icon: Zap,
                            iconCls: "text-emerald-500",
                            activeCls: "border-emerald-500/60 bg-emerald-500/10 ring-1 ring-emerald-500/30",
                            disabled: false,
                            onClick: () =>
                              updateSearch(
                                {
                                  lens: "newest",
                                  newOnly: true,
                                  edhrec: inDeckMode ? [] : search.edhrec,
                                  useDeck: inDeckMode,
                                },
                                { push: true }
                              ),
                          },
                        ];
                        return lenses.map((lens) => {
                          const Icon = lens.icon;
                          const isOn = activeLens === lens.id;
                          return (
                            <button
                              key={lens.id}
                              type="button"
                              role="radio"
                              aria-checked={isOn}
                              disabled={lens.disabled}
                              onClick={lens.onClick}
                              className={cn(
                                "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-all disabled:cursor-not-allowed disabled:opacity-45",
                                isOn
                                  ? lens.activeCls
                                  : "border-border/80 bg-background/60 hover:border-ring/60 hover:bg-secondary/40"
                              )}
                            >
                              <span className="flex w-full items-center justify-between gap-1.5">
                                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                                  <Icon className={cn("size-3.5 shrink-0", lens.iconCls)} />
                                  <span className="truncate">{lens.title}</span>
                                </span>
                                {isOn && (
                                  <span className="size-1.5 shrink-0 rounded-full bg-primary" />
                                )}
                              </span>
                              <span className="line-clamp-1 text-[11px] text-muted-foreground">
                                {lens.desc}
                              </span>
                            </button>
                          );
                        });
                      })()}
                    </div>
                    {committedDeck && search.useDeck && (
                      <div className="hidden items-center sm:flex">
                        <EdhrecControlGroup
                          showToggle={false}
                          isActive={false}
                          onToggle={() => {}}
                        />
                      </div>
                    )}
                  </div>

                  {/* 3. Quick Role Filter Chips */}
                  <div
                    id="example-chips"
                    className="flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0"
                  >
                    <span className="shrink-0 text-xs font-medium text-muted-foreground">Role:</span>
                    {DECK_UPGRADE_CHIPS.map((ex) => {
                      const active = ex.isActive(search);
                      return (
                        <Button
                          key={ex.label}
                          type="button"
                          variant={active ? "secondary" : "outline"}
                          size="xs"
                          aria-pressed={active}
                          onClick={() => {
                            const patch: Partial<SearchState> = { ...ex.patch };
                            if (patch.sort === undefined) delete patch.sort;
                            if (patch.newOnly === undefined) delete patch.newOnly;
                            updateSearch({ ...patch, useDeck: Boolean(committedDeck && search.useDeck) }, { push: true });
                          }}
                          className={cn(
                            "chip-example h-6 shrink-0 rounded-full px-2.5 text-xs",
                            active
                              ? "border-primary/40 font-medium text-foreground"
                              : "font-normal text-muted-foreground hover:text-foreground"
                          )}
                        >
                          {ex.label}
                        </Button>
                      );
                    })}
                  </div>

                  <Separator className="opacity-60" />

                  {/* Mobile compact bar: Filters + Secondary Sort cleanly on 1 row */}
                  <div className="flex items-center gap-1.5 sm:hidden">
                    <Button
                      type="button"
                      variant={mobileQuickFiltersOpen || basicQuickFilterCount + advancedCount > 0 ? "secondary" : "outline"}
                      size="sm"
                      aria-expanded={mobileQuickFiltersOpen}
                      onClick={() => setMobileQuickFiltersOpen((o) => !o)}
                      className="h-8 shrink-0 gap-1 px-2 text-xs"
                    >
                      <SlidersHorizontal className="size-3.5" />
                      <span>Filters</span>
                      {basicQuickFilterCount + advancedCount > 0 && (
                        <Badge variant="default" className="h-4 px-1 text-[10px]">
                          {basicQuickFilterCount + advancedCount}
                        </Badge>
                      )}
                    </Button>

                    <Select
                      value={
                        search.sort === "mv" ||
                        search.sort === "price_eur" ||
                        search.sort === "price_usd" ||
                        search.sort === "agreement"
                          ? search.sort
                          : "default"
                      }
                      onValueChange={(v) => updateSearch({ sort: v === "default" ? "rrf" : v })}
                    >
                      <SelectTrigger className="h-8 min-w-0 flex-1 px-2 text-xs" aria-label="Sort order mobile">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {sortOptions.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>

                    <EdhrecControlGroup
                      showToggle={false}
                      isActive={false}
                      onToggle={() => {}}
                      compact
                    />
                  </div>

                  {/* 3. Unified Controls Row: Filters (left) + Ranking & EDHREC (right) */}
                  <div className={cn("flex-wrap items-center justify-between gap-2", mobileQuickFiltersOpen ? "flex" : "hidden sm:flex")}>
                    {/* Left: Filter controls */}
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-muted-foreground">Type</span>
                        <Select
                          value={search.type || "__any__"}
                          onValueChange={(v) => {
                            const nextType = v === "__any__" ? "" : v;
                            updateSearch({
                              type: nextType,
                              ...(nextType === "land" ? { noLands: false } : {}),
                            });
                          }}
                        >
                          <SelectTrigger className="h-8 w-[104px] text-xs" aria-label="Card type">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {CARD_TYPE_OPTIONS.map((opt) => (
                              <SelectItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-muted-foreground">Max MV</span>
                        <Select
                          value={search.mv || "__any__"}
                          onValueChange={(v) => updateSearch({ mv: v === "__any__" ? "" : v })}
                        >
                          <SelectTrigger className="h-8 w-[74px] text-xs" aria-label="Maximum mana value">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__any__">Any</SelectItem>
                            {["1", "2", "3", "4", "5", "6", "7"].map((n) => (
                              <SelectItem key={n} value={n}>≤ {n}</SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-muted-foreground">Budget</span>
                        <Select
                          value={
                            ["1", "2", "5", "10", "20"].includes(activeBudgetMax)
                              ? activeBudgetMax
                              : "__any__"
                          }
                          onValueChange={(v) => {
                            const nextVal = v === "__any__" ? "" : v;
                            updateSearch(
                              currency === "usd"
                                ? { usdMax: nextVal, eurMax: "" }
                                : { eurMax: nextVal, usdMax: "" }
                            );
                          }}
                        >
                          <SelectTrigger className="h-8 w-[80px] text-xs" aria-label="Maximum card budget">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="__any__">Any</SelectItem>
                            {["1", "2", "5", "10", "20"].map((n) => (
                              <SelectItem key={n} value={n}>
                                ≤ {currencySymbol}
                                {n}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>

                      <Button
                        type="button"
                        variant={search.tags.length > 0 ? "secondary" : "outline"}
                        size="sm"
                        onClick={() => setTagsDialogOpen(true)}
                        className="h-8 w-[88px] shrink-0 justify-center gap-1.5 px-2 text-xs"
                      >
                        <Tag className="size-3.5 shrink-0" />
                        <span>Tags</span>
                        {search.tags.length > 0 && (
                          <Badge variant="default" className="h-4 px-1 text-[10px] tabular-nums">
                            {search.tags.length}
                          </Badge>
                        )}
                      </Button>

                      <Button
                        id="filters-toggle"
                        type="button"
                        variant={filtersOpen || advancedCount > 0 ? "secondary" : "outline"}
                        size="sm"
                        aria-expanded={filtersOpen}
                        onClick={() => setFiltersOpen((o) => !o)}
                        className="h-8 w-[128px] shrink-0 justify-center gap-1.5 px-2 text-xs"
                      >
                        <SlidersHorizontal className="size-3.5 shrink-0" />
                        <span>More Filters</span>
                        {advancedCount > 0 && (
                          <Badge variant="default" className="h-4 px-1 text-[10px] tabular-nums">
                            {advancedCount}
                          </Badge>
                        )}
                      </Button>

                      <Separator orientation="vertical" className="hidden h-4 xl:block" />

                      <div className="flex flex-wrap items-center gap-3">
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                          <Checkbox
                            checked={search.noLands}
                            onCheckedChange={(v) => {
                              const nextNoLands = v === true;
                              updateSearch({
                                noLands: nextNoLands,
                                ...(nextNoLands && search.type === "land" ? { type: "" } : {}),
                              });
                            }}
                          />
                          No Lands
                        </label>
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                          <Checkbox
                            checked={search.noGc}
                            onCheckedChange={(v) => updateSearch({ noGc: v === true })}
                          />
                          No Game Changers
                        </label>
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                          <Checkbox
                            id="chk-no-2c-combos"
                            checked={search.no2c}
                            onCheckedChange={(v) => updateSearch({ no2c: v === true })}
                          />
                          Hide 2-Card Combos
                        </label>
                      </div>
                    </div>

                    {/* Right: Secondary Sort Order (desktop) */}
                    <div className="hidden flex-wrap items-center gap-2 sm:flex">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-muted-foreground">Order</span>
                        <Select
                          value={
                            search.sort === "mv" ||
                            search.sort === "price_eur" ||
                            search.sort === "price_usd" ||
                            search.sort === "agreement"
                              ? search.sort
                              : "default"
                          }
                          onValueChange={(v) => updateSearch({ sort: v === "default" ? "rrf" : v })}
                        >
                          <SelectTrigger className="h-8 w-[176px] text-xs" aria-label="Sort order">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {sortOptions.map((opt) => (
                              <SelectItem key={opt.value} value={opt.value}>
                                {opt.label}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </div>
                    </div>
                  </div>

                  {/* Clean Flat 3-Column Advanced Filters (syncs directly into Scryfall search bar!) */}
                  {filtersOpen && (
                    <div ref={moreFiltersRef} className="space-y-4 border-t pt-4">
                      <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                        {/* Column 1: Card Properties */}
                        <div className="space-y-3">
                          <div className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Card Properties
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="q-name" className="text-xs text-muted-foreground">
                              Card name contains
                            </Label>
                            <Input
                              id="q-name"
                              value={draftName}
                              onChange={(e) => setDraftName(e.target.value)}
                              placeholder="e.g. Sheoldred, Deluge"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <Label htmlFor="q-mv-min" className="text-xs text-muted-foreground">
                                Min mana cost
                              </Label>
                              <Input
                                id="q-mv-min"
                                type="number"
                                min={0}
                                step={1}
                                value={draftMvMin}
                                onChange={(e) => setDraftMvMin(e.target.value)}
                                placeholder="0"
                                className="h-8 px-2.5 text-xs"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor="q-released-after" className="text-xs text-muted-foreground">
                                Released after
                              </Label>
                              <Input
                                id="q-released-after"
                                type="date"
                                value={draftReleasedAfter}
                                onChange={(e) => setDraftReleasedAfter(e.target.value)}
                                className="h-8 text-xs"
                              />
                            </div>
                          </div>
                          <div className="grid grid-cols-3 gap-2">
                            <div className="space-y-1">
                              <Label htmlFor="q-pow-min" className="text-xs text-muted-foreground">
                                Power min
                              </Label>
                              <Input
                                id="q-pow-min"
                                type="number"
                                step={1}
                                value={draftPowerMin}
                                onChange={(e) => setDraftPowerMin(e.target.value)}
                                placeholder="—"
                                className="h-8 px-2 text-xs"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor="q-pow-max" className="text-xs text-muted-foreground">
                                Power max
                              </Label>
                              <Input
                                id="q-pow-max"
                                type="number"
                                step={1}
                                value={draftPowerMax}
                                onChange={(e) => setDraftPowerMax(e.target.value)}
                                placeholder="—"
                                className="h-8 px-2 text-xs"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor="q-tou-min" className="text-xs text-muted-foreground">
                                Tough min
                              </Label>
                              <Input
                                id="q-tou-min"
                                type="number"
                                step={1}
                                value={draftToughMin}
                                onChange={(e) => setDraftToughMin(e.target.value)}
                                placeholder="—"
                                className="h-8 px-2 text-xs"
                              />
                            </div>
                          </div>
                          <div className="space-y-1.5">
                            <span className="block text-xs font-medium text-muted-foreground">Exclude card types</span>
                            <div className="flex flex-wrap gap-1" role="group" aria-label="Exclude card types">
                              {EXCLUDABLE_TYPES.map((t) => {
                                const on = t === "land" ? search.noLands : search.notTypes.includes(t);
                                return (
                                  <Button
                                    key={t}
                                    type="button"
                                    variant="outline"
                                    size="xs"
                                    aria-pressed={on}
                                    onClick={() => {
                                      if (t === "land") {
                                        const nextNoLands = !search.noLands;
                                        updateSearch({
                                          noLands: nextNoLands,
                                          ...(nextNoLands && search.type === "land" ? { type: "" } : {}),
                                        });
                                        return;
                                      }
                                      const nextTypes = on
                                        ? search.notTypes.filter((x) => x !== t)
                                        : [...search.notTypes, t];
                                      updateSearch({ notTypes: nextTypes });
                                    }}
                                    className={cn(
                                      "h-6 px-2 text-[11px] capitalize",
                                      on
                                        ? "border-rose-600/70 bg-rose-500/15 text-rose-800 hover:bg-rose-500/20 hover:text-rose-900 dark:border-rose-500/60 dark:bg-rose-500/15 dark:text-rose-300 dark:hover:text-rose-200"
                                        : "text-muted-foreground hover:text-foreground"
                                    )}
                                  >
                                    {t}
                                  </Button>
                                );
                              })}
                            </div>
                          </div>
                          <div className="space-y-1.5">
                            <span className="block text-xs font-medium text-muted-foreground">Rarity</span>
                            <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by rarity">
                              {RARITY_SLUGS.map((r) => {
                                const on = search.rarities.includes(r);
                                return (
                                  <Button
                                    key={r}
                                    type="button"
                                    variant={on ? "secondary" : "outline"}
                                    size="xs"
                                    aria-pressed={on}
                                    onClick={() => {
                                      const nextR = on
                                        ? search.rarities.filter((x) => x !== r)
                                        : [...search.rarities, r];
                                      updateSearch({ rarities: nextR });
                                    }}
                                    className="h-6 px-2 text-[11px] capitalize"
                                  >
                                    {r}
                                  </Button>
                                );
                              })}
                            </div>
                          </div>
                          <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-xs">
                            <Checkbox
                              checked={search.newOnly}
                              onCheckedChange={(v) => updateSearch({ newOnly: v === true })}
                            />
                            First printings only (skip reprints)
                          </label>
                        </div>

                        {/* Column 2: Tags & Rules Text */}
                        <div className="space-y-3">
                          <div className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Tags & Rules Text
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="q-tags" className="text-xs text-muted-foreground">
                              Require Scryfall tags (comma-sep)
                            </Label>
                            <TokenCombobox
                              id="q-tags"
                              value={draftTags}
                              onChange={setDraftTags}
                              onCommit={(val) => updateSearch({ tags: splitList(val, ",") })}
                              placeholder="e.g. draw-matters, sweeper"
                              fetchOptions={searchTagsCombo}
                              debounceMs={30}
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="q-any-tags" className="text-xs text-muted-foreground">
                              Any tag OR-groups (comma OR, semicolon AND)
                            </Label>
                            <TokenCombobox
                              id="q-any-tags"
                              value={draftAny}
                              onChange={setDraftAny}
                              onCommit={(val) =>
                                updateSearch({
                                  any: splitList(val, ";")
                                    .map((g) => splitList(g, ","))
                                    .filter((g) => g.length > 0),
                                })
                              }
                              placeholder="e.g. opponent-loses-life, repeatable-creature-tokens"
                              multiSep
                              fetchOptions={searchTagsCombo}
                              debounceMs={30}
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="q-not-tags" className="text-xs text-muted-foreground">
                              Exclude tags (comma-sep)
                            </Label>
                            <TokenCombobox
                              id="q-not-tags"
                              value={draftNotTags}
                              onChange={setDraftNotTags}
                              onCommit={(val) => updateSearch({ notTags: splitList(val, ",") })}
                              placeholder="e.g. tutor, extra-turn"
                              fetchOptions={searchTagsCombo}
                              debounceMs={30}
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="q-regex" className="text-xs text-muted-foreground">
                              Oracle text regex
                            </Label>
                            <Input
                              id="q-regex"
                              value={draftRx}
                              onChange={(e) => setDraftRx(e.target.value)}
                              placeholder="e.g. second card each turn"
                            />
                            {rxError && (
                              <p role="alert" className="text-xs font-medium text-destructive dark:text-rose-400">
                                {rxError}
                              </p>
                            )}
                          </div>
                          <div className="space-y-1">
                            <Label className="text-xs text-muted-foreground">Trigger subject</Label>
                            <Select
                              value={search.trig || "__any__"}
                              onValueChange={(v) => updateSearch({ trig: v === "__any__" ? "" : v })}
                            >
                              <SelectTrigger className="h-8 text-xs" aria-label="Trigger subject">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="__any__">Any</SelectItem>
                                <SelectItem value="you">You</SelectItem>
                                <SelectItem value="opponent">Opponent</SelectItem>
                                <SelectItem value="any">A player / each player</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                        </div>

                        {/* Column 3: Ranking & EDHREC */}
                        <div className="min-w-0 space-y-3">
                          <div className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                            Ranking & EDHREC Blending
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="q-edhrec" className="text-xs text-muted-foreground">
                              Blend custom EDHREC.com page(s)
                            </Label>
                            <Input
                              id="q-edhrec"
                              value={draftEdhrec}
                              onChange={(e) => setDraftEdhrec(e.target.value)}
                              placeholder="e.g. Kaalia of the Vast or tags/wheels"
                            />
                            <p className="text-[11px] text-muted-foreground">
                              Mixes live community picks from any EDHREC commander or theme page into your AI ranking.
                            </p>
                          </div>
                          <div className="space-y-1">
                            <Label className="text-xs text-muted-foreground">Tag/regex matching mode</Label>
                            <Select
                              value={search.boost ? "boost" : "require"}
                              onValueChange={(v) => updateSearch({ boost: v === "boost" })}
                            >
                              <SelectTrigger className="h-8 w-full text-xs" aria-label="Structured tags and regex mode">
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="require">Require exact match</SelectItem>
                                <SelectItem value="boost">Soft boost (rank higher)</SelectItem>
                              </SelectContent>
                            </Select>
                          </div>
                          {engine.manifest?.models?.synergy?.set_tx_v4 && (() => {
                            const activePreset = TACTICAL_FOCUS_PRESETS.find(
                              (p) => Math.abs(p.value - search.cfgGamma) < 0.015
                            );
                            return (
                              <div className="space-y-1">
                                <Label className="text-xs text-muted-foreground">Recommendation focus</Label>
                                <Select
                                  value={activePreset ? String(activePreset.value) : "__custom__"}
                                  onValueChange={(v) => {
                                    if (v !== "__custom__") updateSearch({ cfgGamma: Number(v) });
                                  }}
                                >
                                  <SelectTrigger className="h-8 w-full text-xs" aria-label="Recommendation focus">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {TACTICAL_FOCUS_PRESETS.map((p) => (
                                      <SelectItem key={p.label} value={String(p.value)}>
                                        {p.label}{p.value === 0 ? " (Default)" : ""}
                                      </SelectItem>
                                    ))}
                                    {!activePreset && (
                                      <SelectItem value="__custom__">
                                        {formatTacticalFocusLabel(search.cfgGamma)}
                                      </SelectItem>
                                    )}
                                  </SelectContent>
                                </Select>
                                <p className="text-[11px] text-muted-foreground">
                                  {activePreset
                                    ? activePreset.desc
                                    : "Custom balance between commander staples and your 99."}
                                </p>
                              </div>
                            );
                          })()}
                          <label
                            className={cn(
                              "flex items-center gap-2 pt-1 text-xs",
                              hasActiveRankingChannel || search.noPop ? "cursor-pointer" : "cursor-not-allowed opacity-55"
                            )}
                          >
                            <Checkbox
                              checked={search.noPop}
                              disabled={!hasActiveRankingChannel && !search.noPop}
                              onCheckedChange={(v) => updateSearch({ noPop: v === true })}
                            />
                            <span>Ignore popularity tiebreak</span>
                          </label>
                        </div>
                      </div>

                      <Separator />
                      <div className="flex justify-end gap-2">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => updateSearch({}, { reset: true })}
                        >
                          Reset all filters
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          onClick={() => updateSearch({}, { push: true, includePanelDrafts: true })}
                        >
                          Apply filters
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Active Filter Pills */}
                  {activePills.length > 0 && (
                    <div id="active-pills" className="flex flex-wrap items-center gap-1.5 pt-1">
                      {activePills.map((p) => (
                        <Badge key={p.key} variant="secondary" className="gap-1 pr-1 font-medium">
                          <span>{p.label}</span>
                          <button
                            type="button"
                            onClick={p.clear}
                            aria-label={`Remove filter ${p.label}`}
                            className="rounded-full p-0.5 hover:bg-background/60"
                          >
                            <X className="size-3" />
                          </button>
                        </Badge>
                      ))}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => updateSearch({}, { reset: true })}
                        className="h-6 px-2 text-xs text-muted-foreground"
                      >
                        Clear all
                      </Button>
                    </div>
                  )}
                </form>
              </Card>

              {/* Persistent partial EDHREC warning */}
              {edhrecWarning && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-medium text-amber-800 dark:text-amber-300"
                >
                  <div className="flex items-center gap-2">
                    <AlertCircle className="size-3.5 shrink-0" />
                    <span>{edhrecWarning}</span>
                  </div>
                  <button
                    type="button"
                    aria-label="Dismiss EDHREC warning"
                    onClick={() => setEdhrecWarning("")}
                    className="rounded p-0.5 hover:bg-background/50"
                  >
                    <X className="size-3.5" />
                  </button>
                </div>
              )}

              {/* Results toolbar (fixed slot widths & positions on desktop to prevent layout flicker during re-ranks) */}
              <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
                <div
                  id="discover-meta"
                  aria-live="polite"
                  className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
                >
                  {discoverMeta ? (
                    <>
                      <span className="inline-block shrink-0 tabular-nums whitespace-nowrap sm:w-[168px]">
                        {discoverMeta.boost
                          ? `Top ${discoverMeta.shown.toLocaleString()} cards`
                          : `Showing ${discoverMeta.shown.toLocaleString()} of ${discoverMeta.total.toLocaleString()} cards`}
                      </span>
                      {discoverMeta.activeModels.length > 0 && (
                        <span
                          id="discover-active-models"
                          title={`ScryLens AI reads all 100 cards in your deck and scores all ${engine.manifest?.n_cards ? engine.manifest.n_cards.toLocaleString() : "32,650+"} Commander-legal cards — not just generic commander staples.`}
                          className="inline-block shrink-0 whitespace-nowrap font-medium text-emerald-700 dark:text-emerald-400 sm:w-[148px]"
                        >
                          ·{" "}
                          {discoverMeta.activeModels
                            .map((m) => formatModelLabel(m, Boolean(engine.manifest?.models?.synergy?.set_tx_v4)))
                            .join(" + ")}{" "}
                          (your 99)
                        </span>
                      )}
                      {engine.manifest?.models?.synergy?.set_tx_v4 &&
                        discoverMeta.activeModels.includes("synergy") && (
                          <TacticalFocusPopover
                            value={search.cfgGamma}
                            onChange={(nextGamma) => updateSearch({ cfgGamma: nextGamma })}
                          />
                        )}
                      {search.sort === "sleeper" ? (
                        <span className="inline-block shrink-0 whitespace-nowrap font-medium text-sky-700 dark:text-sky-400 sm:w-[240px]">
                          · Rare gems first (EDHREC #3,500+)
                        </span>
                      ) : (
                        <span
                          title={
                            sleeperResultCount > 0
                              ? "Cards in these results ranked #3,500+ or unranked on EDHREC, surfaced by ScryLens AI from your full 99."
                              : undefined
                          }
                          className={cn(
                            "inline-block shrink-0 tabular-nums whitespace-nowrap font-medium text-sky-700 dark:text-sky-400 sm:w-[240px]",
                            sleeperResultCount === 0 && "hidden sm:invisible sm:inline-block"
                          )}
                        >
                          · {sleeperResultCount} rare {sleeperResultCount === 1 ? "gem" : "gems"} (EDHREC #3,500+)
                        </span>
                      )}
                      {discoverMeta.edhrecPages.length > 0 && (
                        <a
                          href={`https://edhrec.com/${discoverMeta.edhrecPages[0]}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`Live EDHREC.com blended (${discoverMeta.edhrecPages.join(", ")}) — click to open on EDHREC`}
                          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap font-medium text-violet-700 hover:underline dark:text-violet-400"
                        >
                          <span>· EDHREC blended</span>
                          <ExternalLink className="size-3" />
                        </a>
                      )}
                    </>
                  ) : showDiscoverBusy ? (
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <Loader2 className="size-3.5 animate-spin" />
                      {discoverLoadingLabel || "Searching…"}
                    </span>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <span
                    className="inline-flex size-5 items-center justify-center"
                    title={showDiscoverBusy ? discoverLoadingLabel || "Searching…" : undefined}
                    aria-hidden={!showDiscoverBusy}
                  >
                    {showDiscoverBusy && discoverMeta && (
                      <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
                    )}
                  </span>
                  <ViewModeToggle
                    value={viewMode}
                    onChange={handleViewModeChange}
                    ariaLabel="Result view layout"
                  />
                </div>
              </div>

              {/* Results Grid / List / Skeletons */}
              <div
                id="discover-grid"
                aria-busy={discoverLoading}
                className={cn(showDiscoverBusy && hasSearchedOnce && "opacity-60 transition-opacity")}
              >
                {!hasSearchedOnce ? (
                  <div className="space-y-3">
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin text-primary" />
                      <span>
                        {engine.status === "loading"
                          ? `Loading ${engine.manifest?.n_cards ? engine.manifest.n_cards.toLocaleString() : "32,650+"} Commander cards…`
                          : "Preparing your card results…"}
                      </span>
                    </div>
                    <CardGridSkeleton count={10} />
                  </div>
                ) : (
                  <CardResultsView
                    cards={discoverItems}
                    viewMode={viewMode}
                    getRecord={triage.getRecord}
                    deckCardKeys={deckCardKeys}
                    commanderKeys={commanderKeys}
                    currency={currency}
                    onOpen={handleOpenDiscoverCard}
                    onSimilar={jumpToSimilar}
                    onDecide={handleCardDecide}
                    onAddToDeck={committedDeck ? handleAddCardToDeck : undefined}
                    onRemoveFromDeck={committedDeck ? handleRemoveCardFromDeck : undefined}
                    onSwapCard={committedDeck ? (c) => setSwapTarget(c) : undefined}
                    onAddTag={addTagToSearch}
                    emptyState={discoverEmptyState}
                  />
                )}
              </div>

              {hasMoreDiscover && (
                <div
                  ref={loadMoreSentinelRef}
                  className="flex min-h-12 items-center justify-center pt-2"
                >
                  {discoverLoadingMore ? (
                    <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
                      <Loader2 className="size-3.5 animate-spin" />
                      Loading more cards…
                    </span>
                  ) : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={discoverLoading}
                      onClick={loadMoreDiscover}
                      className="text-xs text-muted-foreground hover:text-foreground"
                    >
                      Load {DISCOVER_PAGE_SIZE} more cards
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </main>

        {/* Unified Tag Browser Dialog (accessible directly inside Discover) */}
        <Dialog open={tagsDialogOpen} onOpenChange={setTagsDialogOpen}>
          <DialogContent className="flex h-[min(86vh,760px)] w-[95vw] max-w-5xl flex-col gap-3 overflow-hidden p-5 sm:max-w-5xl">
            <DialogHeader className="shrink-0 space-y-1 text-left">
              <DialogTitle className="flex items-center gap-2 text-lg">
                <Tag className="size-4 text-primary" />
                Browse Scryfall Functional Tags
              </DialogTitle>
              <DialogDescription className="text-xs">
                Add any tag straight into your active search, or click Search only to browse just that tag.
              </DialogDescription>
            </DialogHeader>
            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              <TagsView
                query={tagsQuery}
                onQueryChange={setTagsQuery}
                allTags={engine.allTags}
                onAddTag={addTagToSearch}
                onSearchOnlyTag={searchOnlyTag}
                inputRef={tagsInputRef}
              />
            </div>
          </DialogContent>
        </Dialog>

        {/* Footer */}
        <footer className="border-t px-3 py-3 text-xs text-muted-foreground sm:px-6 lg:px-8">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <span>
              Runs 100% locally in your browser · Unofficial Fan Content · Card data &amp; art © Scryfall / Wizards of the Coast.
            </span>
            <div className="flex flex-wrap items-center gap-3">
              {engine.manifest && (
                <span id="footer-meta">
                  Cards updated {(engine.manifest.oracle_updated_at || engine.manifest.built_at || "").slice(0, 10)}
                </span>
              )}
              <a
                href="https://github.com/ale-grassi/scrylens"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 hover:text-foreground"
              >
                GitHub
                <ExternalLink className="size-3" />
              </a>
            </div>
          </div>
        </footer>

        {/* Card Detail Dialog */}
        <CardDetailModal
          open={modalOpen}
          cards={activeModalCards}
          index={modalIndex}
          deckCardKeys={deckCardKeys}
          commanderKeys={commanderKeys}
          currency={currency}
          preferredPrint={getPreferredPrint}
          onSelectPrinting={handleSelectPrinting}
          onIndexChange={setModalIndex}
          onClose={closeModalAndRestoreFocus}
          getRecord={triage.getRecord}
          onDecide={(card, dec, opts) => triage.setDecision(card, dec, opts)}
          onAddToDeck={committedDeck ? handleAddCardToDeck : undefined}
          onRemoveFromDeck={committedDeck ? handleRemoveCardFromDeck : undefined}
          onSwapCard={committedDeck ? (c) => setSwapTarget(c) : undefined}
          onFindCheaper={handleFindCheaper}
          onInspectDeckmate={(nm) => inspectCardNames([nm], 0, null)}
          onSetAsCommander={committedDeck ? handleSetAsCommander : undefined}
          isCommanderWishlisted={(nm) => isCommanderWishlisted(wishlist, nm)}
          onToggleCommanderWishlist={(c) =>
            handleToggleWishlist(c.name, { colorIdentity: c.color_identity })
          }
          getCardTag={committedDeck ? (nm) => extractDeckCustomTags(committedDeck.text).get(cardKey(nm))?.[0] || "" : undefined}
          onSetCardTag={committedDeck ? handleSetCardTag : undefined}
          onAddTag={addTagToSearch}
          onSimilar={jumpToSimilar}
          fetchSimilarCards={fetchModalSimilarCards}
        />

        {/* Side-by-Side Swap Workbench (Cut -> Add) */}
        <SwapWorkbenchDialog
          open={Boolean(swapTarget)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setSwapTarget(null);
          }}
          incomingCard={swapTarget}
          committedDeck={committedDeck}
          deckCuts={deckCuts}
          currency={currency}
          onApplySwap={handleApplySwap}
          onAddWithoutCut={handleAddCardToDeck}
        />

        {/* Sample Opening Hand & London Mulligan Simulator */}
        <SampleHandDialog
          open={sampleHandOpen}
          onOpenChange={setSampleHandOpen}
          committedDeck={committedDeck}
          onInspectCard={(cards, idx, el) => {
            openModalFrom("custom", idx, el, cards);
          }}
        />

        {/* Multi-Platform Deck Export Dialog (Moxfield, Archidekt, Plain/MTGO, Arena, Share Link, Buy List) */}
        <ExportDeckDialog
          open={exportOpen}
          onOpenChange={setExportOpen}
          committedDeck={committedDeck}
          roleByName={deckRoleByName}
          diff={deckDiff}
          currency={currency}
        />

        {/* Dedicated Import / Build New Deck Dialog */}
        <ImportDeckDialog
          open={importDialogOpen}
          onOpenChange={setImportDialogOpen}
          engineReady={engine.isReady}
          currency={currency}
          defaultTab={importDialogTab}
          onLoadDeckText={handleLoadDeckFile}
          onLoadSample={handleLoadSampleDeck}
          onBuildFromCommander={handleBuildFromCommander}
          searchCommanders={searchCommandersCombo}
        />

        {/* Local Collection CSV Importer & Portable Workspace Backup Dialog */}
        <CollectionDialog
          open={collectionOpen}
          onOpenChange={setCollectionOpen}
          collection={collection}
          onUpdateCollection={handleUpdateCollection}
          onWorkspaceRestored={() => {
            // Reload cleanly so every localStorage-backed hook (triage, snapshots, primers, library, prints) hydrates atomically
            window.setTimeout(() => window.location.reload(), 150);
          }}
        />

        {/* Unified AI / MCP Connect Dialog (accessible from topbar AND My Deck!) */}
        <AskAiDialog
          open={askAiOpen}
          onOpenChange={setAskAiOpen}
          committedDeck={committedDeck}
          deckCombos={deckCombos}
          effectiveBracket={committedDeck ? effectiveBracket : null}
          savedCards={triage.items}
          manifest={engine.manifest}
          onGoToDeck={() => handleTabChange("overview")}
        />

        {/* Triage Sheet Drawer */}
        <TriageSheet
          open={triageOpen}
          onOpenChange={setTriageOpen}
          items={triage.items}
          allItems={triage.allItems}
          counts={triage.counts}
          undoClearCount={triage.undoClearCount}
          onUndoClear={triage.undoClear}
          hasActiveDeck={Boolean(committedDeck)}
          activeDeckLabel={activeCommanderShort}
          currency={currency}
          deckCardKeys={deckCardKeys}
          deckCuts={deckCuts}
          onAddSavedToDeck={handleAddSavedToDeck}
          onSwapSavedCard={handleOpenSwapByName}
          onCutCardFromDeck={handleRemoveCardFromDeck}
          onDecide={(card, dec, opts) => triage.setDecision(card, dec, opts)}
          onClearAll={triage.clearAll}
          onClearScoped={triage.clearScoped}
          onImportJson={triage.importJsonText}
          onExportJson={triage.exportJson}
          onExportMd={triage.exportMarkdown}
          onInspectCard={(name, trigger) => inspectCardNames([name], 0, trigger)}
          restoreFocusRef={triageTriggerRef}
        />

        <Toaster theme={theme} position="bottom-center" />
      </Tabs>
    </CardPreviewProvider>
    </PreferredPrintsProvider>
    </CollectionContext.Provider>
    </TagCatalogProvider>
    </TooltipProvider>
  );
}

export default App;
