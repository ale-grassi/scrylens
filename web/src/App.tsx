import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Compass,
  ExternalLink,
  LayoutGrid,
  List,
  Loader2,
  Moon,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Toaster } from "@/components/ui/sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CardDetailModal } from "@/components/CardDetailModal";
import { CardGridSkeleton, CardResultsView } from "@/components/CardGrid";
import { DeckGapsView } from "@/components/DeckGapsView";
import { ManaSymbols } from "@/components/ManaText";
import { ModelsPopover } from "@/components/ModelsPopover";
import { TagsView } from "@/components/TagsView";
import { TokenCombobox } from "@/components/TokenCombobox";
import { TriageSheet } from "@/components/TriageSheet";
import { type ModelReadyEvent, useScrylensWorker } from "@/hooks/useScrylensWorker";
import { useTriageStore } from "@/hooks/useTriageStore";
import {
  cardKey,
  clearDeckHashFromUrl,
  decodeDeckFragment,
  EXCLUDABLE_TYPES,
  parseFiniteNumber,
  readStateFromUrl,
  resolveCiAlias,
  sanitizeIsoDate,
  sanitizeNumParam,
  SEARCH_DEFAULTS,
  splitList,
  validateRegex,
  writeStateToUrl,
} from "@/lib/deckCodec";
import { buildCommanderEdhrecSpec, edhrecSpecsMatch, fetchEdhrecInput, MAX_EDHREC_PAGES } from "@/lib/edhrec";
import type {
  CardHit,
  CommittedDeck,
  DeckCardsResponse,
  DeckCombosReport,
  EdhrecPageData,
  GapQuerySpec,
  GapReport,
  ModelId,
  SearchResponse,
  SearchState,
  TabId,
  TriageDecision,
  ViewMode,
} from "@/lib/types";
import { cn } from "@/lib/utils";

const VIEW_KEY = "scrylens-view-v1";
const THEME_KEY = "scrylens-theme-v1";
const DISCOVER_PAGE_SIZE = 48;
const SIMILAR_PAGE_SIZE = 36;

const STARTER_EXAMPLES: { label: string; patch: Partial<SearchState> }[] = [
  {
    label: "Second-draw drain (Esper)",
    patch: { q: "whenever you draw your second card each turn each opponent loses life", ci: "WUB" },
  },
  { label: "Asymmetric wipes ≤5", patch: { tags: ["sweeper"], mv: "5", noGc: true } },
  { label: "Draw-punishers", patch: { tags: ["draw-hate"], noGc: true } },
  { label: "Draw-token sleepers", patch: { q: "create a creature token whenever you draw a card", sort: "sleeper" } },
  { label: "Fast ramp ≤2", patch: { tags: ["ramp"], mv: "2", noLands: true, noGc: true } },
];

const DECK_UPGRADE_CHIPS: { label: string; patch: Partial<SearchState> }[] = [
  { label: "Creatures", patch: { type: "creature", tags: [] } },
  { label: "Card Draw", patch: { type: "", tags: ["draw-engine"] } },
  { label: "Removal", patch: { type: "", tags: ["spot-removal"] } },
  { label: "Board Wipes", patch: { type: "", tags: ["sweeper"] } },
  { label: "Ramp ≤3", patch: { type: "", tags: ["ramp"], mv: "3" } },
  { label: "New Releases", patch: { type: "", tags: [], newOnly: true, sort: "newest" } },
];

const PIP_STYLES: Record<string, string> = {
  W: "border-[#f2e8b8] bg-[#f2e8b8] text-[#1a1812] shadow-sm",
  U: "border-[#5da9ff] bg-[#5da9ff] text-[#071321] shadow-sm",
  B: "border-[#c29dff] bg-[#9b72cf] text-white shadow-sm",
  R: "border-[#ff8570] bg-[#e8634d] text-white shadow-sm",
  G: "border-[#48b863] bg-[#48b863] text-[#06180a] shadow-sm",
  C: "border-[#d6dce6] bg-[#c2c8d1] text-[#11151c] shadow-sm",
};

const PIP_NAMES: Record<string, string> = {
  W: "White",
  U: "Blue",
  B: "Black",
  R: "Red",
  G: "Green",
  C: "Colorless",
};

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

function formatModelLabel(id: string): string {
  if (id === "synergy") return "Deck Synergy AI";
  if (id === "svd") return "Similar Cards AI";
  if (id === "potion") return "Natural Language AI";
  return id;
}

export function App() {
  const [modelPrompt, setModelPrompt] = useState<{ text: string } | null>(null);
  const rerunActiveTabRef = useRef<() => void>(() => {});
  const modelAffectsViewRef = useRef<(id: ModelId) => boolean>(() => true);
  const modelToastIdRef = useRef<string | number | null>(null);
  const hasSearchedOnceRef = useRef(false);

  const dismissModelPrompt = useCallback(() => {
    setModelPrompt(null);
    if (modelToastIdRef.current !== null) {
      toast.dismiss(modelToastIdRef.current);
      modelToastIdRef.current = null;
    }
  }, []);

  const handleModelReady = useCallback((ev: ModelReadyEvent) => {
    const label = formatModelLabel(ev.model);
    if (!hasSearchedOnceRef.current) return;
    const affectsCurrent = modelAffectsViewRef.current(ev.model);
    if (affectsCurrent) {
      // Auto-apply default Deck Synergy AI silently when it finishes warming up in the background
      if (ev.autoRestored && ev.model === "synergy") {
        rerunActiveTabRef.current();
        return;
      }
      setModelPrompt({ text: `${label} is ready.` });
    }
    if (!ev.autoRestored) {
      if (modelToastIdRef.current !== null) {
        toast.dismiss(modelToastIdRef.current);
      }
      const desc = affectsCurrent
        ? ev.fromCache
          ? "Loaded from browser cache."
          : "Cached locally for future visits."
        : ev.model === "synergy"
        ? "Improves Deck Synergy upgrade suggestions."
        : ev.model === "svd"
        ? "Improves Similar Cards & Deck Synergy."
        : "Improves plain-English effect searches.";
      modelToastIdRef.current = toast.success(`${label} enabled`, {
        description: desc,
        ...(affectsCurrent
          ? {
              action: {
                label: "Refresh results",
                onClick: () => rerunActiveTabRef.current(),
              },
            }
          : {}),
      });
    }
  }, []);

  const engine = useScrylensWorker({ onModelReady: handleModelReady });
  const triage = useTriageStore();

  const [theme, setTheme] = useState<"dark" | "light">(loadSavedTheme);
  const [activeTab, setActiveTab] = useState<TabId>("discover");
  const [viewMode, setViewMode] = useState<ViewMode>(loadSavedView);
  const [triageOpen, setTriageOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [powerFiltersOpen, setPowerFiltersOpen] = useState(false);

  // Unified Discover state + draft strings for text inputs (so typing before submit is never erased!)
  const [search, setSearchState] = useState<SearchState>(SEARCH_DEFAULTS);
  const [draftQ, setDraftQ] = useState("");
  const [draftTags, setDraftTags] = useState("");
  const [draftAny, setDraftAny] = useState("");
  const [draftNotTags, setDraftNotTags] = useState("");
  const [draftLike, setDraftLike] = useState("");
  const [draftEdhrec, setDraftEdhrec] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftRx, setDraftRx] = useState("");
  const [draftCi, setDraftCi] = useState("");
  const [draftMvMin, setDraftMvMin] = useState("");
  const [draftPowerMin, setDraftPowerMin] = useState("");
  const [draftPowerMax, setDraftPowerMax] = useState("");
  const [draftToughMin, setDraftToughMin] = useState("");
  const [draftReleasedAfter, setDraftReleasedAfter] = useState("");

  // Discover results
  const [discoverItems, setDiscoverItems] = useState<CardHit[]>([]);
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
  const [discoverLoadingLabel, setDiscoverLoadingLabel] = useState("");
  const [discoverError, setDiscoverError] = useState("");
  const [edhrecWarning, setEdhrecWarning] = useState("");
  const [hasSearchedOnce, setHasSearchedOnce] = useState(false);
  hasSearchedOnceRef.current = hasSearchedOnce;

  // Similar state
  const [simCardsInput, setSimCardsInput] = useState("");
  const [simCi, setSimCi] = useState("");
  const [simMv, setSimMv] = useState("");
  const [simType, setSimType] = useState("");
  const [simNoGc, setSimNoGc] = useState(false);
  const [simNoLands, setSimNoLands] = useState(true);
  const [similarItems, setSimilarItems] = useState<CardHit[]>([]);
  const [similarSeeds, setSimilarSeeds] = useState<string[]>([]);
  const [similarLimit, setSimilarLimit] = useState(SIMILAR_PAGE_SIZE);
  const [similarMeta, setSimilarMeta] = useState("");
  const [similarLoading, setSimilarLoading] = useState(false);
  const [similarError, setSimilarError] = useState("");
  const [hasSearchedSimilar, setHasSearchedSimilar] = useState(false);

  // Deck state
  const [deckText, setDeckText] = useState("");
  const [committedDeck, setCommittedDeck] = useState<CommittedDeck | null>(null);
  const [deckCombos, setDeckCombos] = useState<DeckCombosReport | null>(null);
  const [combosLoading, setCombosLoading] = useState(false);
  const [combosError, setCombosError] = useState("");
  const combosSeqRef = useRef(0);
  const lastHashDeckRef = useRef<string | null>(null);

  // Tags tab query
  const [tagsQuery, setTagsQuery] = useState("");

  // Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [modalSource, setModalSource] = useState<"discover" | "similar" | "custom">("discover");
  const [modalCustomCards, setModalCustomCards] = useState<CardHit[]>([]);
  const [modalIndex, setModalIndex] = useState(0);
  const modalTriggerRef = useRef<HTMLElement | null>(null);

  // Refs for keyboard focus, initial boot, queued searches during restart, and stale-response cancellation
  const conceptInputRef = useRef<HTMLInputElement | null>(null);
  const tagsInputRef = useRef<HTMLInputElement | null>(null);
  const triageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const initialBootDoneRef = useRef(false);
  const pendingRunRef = useRef<"discover" | "similar" | null>(null);
  const discoverSeqRef = useRef(0);
  const discoverAbortRef = useRef<AbortController | null>(null);
  const similarSeqRef = useRef(0);
  const simCardsInputRef = useRef(simCardsInput);
  simCardsInputRef.current = simCardsInput;
  const committedDeckRef = useRef<CommittedDeck | null>(null);
  committedDeckRef.current = committedDeck;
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
    setDraftQ(s.q);
    setDraftTags(s.tags.join(", "));
    setDraftAny(s.any.map((g) => g.join(", ")).join("; "));
    setDraftNotTags(s.notTags.join(", "));
    setDraftLike(s.like.join("; "));
    setDraftEdhrec(s.edhrec.join("; "));
    setDraftName(s.name);
    setDraftRx(s.rx);
    setDraftCi(s.ci);
    setDraftMvMin(s.mvMin);
    setDraftPowerMin(s.powerMin);
    setDraftPowerMax(s.powerMax);
    setDraftToughMin(s.toughMin);
    setDraftReleasedAfter(s.releasedAfter);
  }, []);

  const readDraftOverlay = useCallback(
    (base: SearchState): SearchState => ({
      ...base,
      q: draftQ.trim(),
      tags: splitList(draftTags, ","),
      any: splitList(draftAny, ";")
        .map((g) => splitList(g, ","))
        .filter((g) => g.length > 0),
      notTags: splitList(draftNotTags, ","),
      like: splitList(draftLike, ";"),
      edhrec: splitList(draftEdhrec, ";").slice(0, MAX_EDHREC_PAGES),
      name: draftName.trim(),
      rx: draftRx.trim(),
      ci: draftCi.trim(),
      mvMin: sanitizeNumParam(draftMvMin, { min: 0 }),
      powerMin: sanitizeNumParam(draftPowerMin),
      powerMax: sanitizeNumParam(draftPowerMax),
      toughMin: sanitizeNumParam(draftToughMin),
      releasedAfter: sanitizeIsoDate(draftReleasedAfter),
    }),
    [
      draftQ,
      draftTags,
      draftAny,
      draftNotTags,
      draftLike,
      draftEdhrec,
      draftName,
      draftRx,
      draftCi,
      draftMvMin,
      draftPowerMin,
      draftPowerMax,
      draftToughMin,
      draftReleasedAfter,
    ]
  );

  const rxError = useMemo(() => validateRegex(draftRx), [draftRx]);

  // Execute Discover / Find in WASM (with optional live client-side EDHREC fetch)
  const executeDiscover = useCallback(
    async (
      st: SearchState,
      limit: number,
      opts: { clearError?: boolean; deckOverride?: CommittedDeck | null } = {}
    ) => {
      const { clearError = true, deckOverride } = opts;
      // Bump sequence & cancel any in-flight EDHREC fetch BEFORE validation so stale results can never overwrite errors
      const seq = ++discoverSeqRef.current;
      if (discoverAbortRef.current) {
        discoverAbortRef.current.abort();
        discoverAbortRef.current = null;
      }
      if (clearError) engine.setEngineError("");
      setEdhrecWarning("");
      dismissModelPrompt();

      const rxErr = validateRegex(st.rx);
      if (rxErr) {
        setDiscoverLoading(false);
        setDiscoverLoadingLabel("");
        setDiscoverError(rxErr);
        setDiscoverItems([]);
        setDiscoverMeta(null);
        setFiltersOpen(true);
        setHasSearchedOnce(true);
        return;
      }

      setDiscoverError("");
      setDiscoverLoading(true);
      setDiscoverLoadingLabel(st.edhrec.length > 0 ? "Fetching EDHREC…" : "Searching…");
      const t0 = performance.now();

      const activeDeck = deckOverride !== undefined ? deckOverride : committedDeckRef.current;
      const useDeck = Boolean(st.useDeck && activeDeck?.text);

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

      const payload = {
        concept: st.q || null,
        tags: st.tags.length ? st.tags : null,
        any_tags: st.any.length ? st.any : null,
        not_tags: st.notTags.length ? st.notTags : null,
        like: st.like.length ? st.like : null,
        for_deck_text: useDeck && activeDeck ? activeDeck.text : null,
        combo_deck_text: activeDeck ? activeDeck.text : null,
        exclude_two_card_combos: Boolean(st.no2c && activeDeck),
        edhrec: fetchedEdhrec.length ? fetchedEdhrec : null,
        edhrec_top: 60,
        oracle_regex: st.rx || null,
        name_contains: st.name || null,
        ci: st.ci || null,
        mv_min: mvMinVal,
        mv_max: mvMaxVal,
        power_min: pMinVal,
        power_max: pMaxVal,
        toughness_min: tMinVal,
        card_types: st.type ? [st.type] : null,
        not_types: st.notTypes.length ? st.notTypes : null,
        trigger_subject: st.trig || null,
        released_after: sanitizeIsoDate(st.releasedAfter) || null,
        no_gc: st.noGc,
        exclude_lands: st.noLands ? true : null,
        new_only: st.newOnly,
        no_pop_tiebreak: st.noPop,
        strict_structured: !st.boost,
        sort: hasRankChannel ? st.sort : st.sort === "rrf" ? "edhrec" : st.sort,
        top: limit,
      };

      const op = hasRankChannel ? "discover" : "find";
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
        setDiscoverError(msg);
        engine.setEngineError(msg);
      } finally {
        if (seq === discoverSeqRef.current) {
          setDiscoverLoading(false);
          setDiscoverLoadingLabel("");
          setHasSearchedOnce(true);
        }
      }
    },
    [engine]
  );

  // Unified search updater: preserves unsubmitted draft inputs unless reset=true
  const updateSearch = useCallback(
    (
      patch: Partial<SearchState>,
      opts: { reset?: boolean; push?: boolean; run?: boolean; tab?: TabId } = {}
    ) => {
      const { reset = false, push = false, run = true, tab } = opts;
      const base = reset ? SEARCH_DEFAULTS : readDraftOverlay(searchRef.current);
      const next: SearchState = { ...base, ...patch };
      const targetTab = tab ?? activeTab;
      if (tab) setActiveTab(tab);
      setSearchState(next);
      syncDraftsFromState(next);
      setDiscoverLimit(DISCOVER_PAGE_SIZE);
      writeStateToUrl(next, targetTab, viewMode, similarSeeds, push);
      if (run) {
        if (engine.isReady) {
          pendingRunRef.current = null;
          executeDiscover(next, DISCOVER_PAGE_SIZE);
        } else {
          pendingRunRef.current = "discover";
        }
      }
    },
    [activeTab, engine.isReady, executeDiscover, readDraftOverlay, similarSeeds, syncDraftsFromState, viewMode]
  );

  // Execute Similar search
  const executeSimilar = useCallback(
    async (
      seedsRaw: string,
      limit: number,
      push = false,
      overrides?: { ci?: string; mv?: string; type?: string; noGc?: boolean; noLands?: boolean }
    ) => {
      const seeds = splitList(seedsRaw, ";");
      if (!seeds.length) {
        engine.setEngineError("Enter at least one card name to search similar cards.");
        return;
      }
      engine.setEngineError("");
      setSimilarError("");
      dismissModelPrompt();
      setSimilarSeeds(seeds);
      writeStateToUrl(searchRef.current, "similar", viewMode, seeds, push);
      if (!engine.isReady) {
        pendingRunRef.current = "similar";
        return;
      }
      pendingRunRef.current = null;
      const seq = ++similarSeqRef.current;
      setSimilarLoading(true);
      const useCi = overrides?.ci !== undefined ? overrides.ci : simCi;
      const useMv = overrides?.mv !== undefined ? overrides.mv : simMv;
      const useType = overrides?.type !== undefined ? overrides.type : simType;
      const useNoGc = overrides?.noGc !== undefined ? overrides.noGc : simNoGc;
      const useNoLands = overrides?.noLands !== undefined ? overrides.noLands : simNoLands;
      try {
        const res = await engine.call<SearchResponse>("similar", {
          like: seeds,
          ci: useCi.trim() || null,
          mv_max: useMv ? Number(useMv) : null,
          card_types: useType ? [useType] : null,
          no_gc: useNoGc,
          exclude_lands: useNoLands ? true : null,
          top: limit,
        });
        if (seq !== similarSeqRef.current) return;
        setSimilarItems(res.top || []);
        setHasSearchedSimilar(true);
        const modStr =
          res.active_models && res.active_models.length > 0
            ? ` · ${res.active_models.map(formatModelLabel).join(" + ")}`
            : "";
        setSimilarMeta(`Top ${res.shown} cards similar to ${seeds.join(", ")}${modStr}`);
      } catch (err) {
        if (seq !== similarSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setSimilarError(msg);
        engine.setEngineError(msg);
      } finally {
        if (seq === similarSeqRef.current) {
          setSimilarLoading(false);
        }
      }
    },
    [engine, simCi, simMv, simNoGc, simNoLands, simType, viewMode]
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
        const rep = await engine.call<DeckCombosReport>("check_combos", { deck: textToScan, limit: 30 });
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
    async (textToAnalyze: string, { fromHash = false }: { fromHash?: boolean } = {}): Promise<{ ok: boolean; err: string | null; deck: CommittedDeck | null }> => {
      const trimmed = textToAnalyze.trim();
      if (!trimmed) {
        const msg = "Paste a decklist, try the sample deck, or load a file first.";
        engine.setEngineError(msg);
        return { ok: false, err: msg, deck: null };
      }
      engine.setEngineError("");
      try {
        const [rep, cards] = await Promise.all([
          engine.call<GapReport>("gaps", { deck: trimmed }),
          engine.call<DeckCardsResponse>("deck_cards", { deck: trimmed }).catch(() => null),
        ]);
        const committed: CommittedDeck = { text: trimmed, report: rep, cards };
        setCommittedDeck(committed);
        committedDeckRef.current = committed;
        if (!fromHash && lastHashDeckRef.current !== null && trimmed !== lastHashDeckRef.current) {
          clearDeckHashFromUrl();
          lastHashDeckRef.current = null;
        }
        runDeckCombos(trimmed);
        if (!fromHash && (searchRef.current.useDeck || searchRef.current.no2c)) {
          executeDiscover(searchRef.current, discoverLimit, { deckOverride: committed });
        }
        return { ok: true, err: null, deck: committed };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        engine.setEngineError(msg);
        return { ok: false, err: msg, deck: null };
      }
    },
    [discoverLimit, engine, executeDiscover, runDeckCombos]
  );

  // Load #deck=... fragment
  const loadDeckFromHash = useCallback(
    async ({ switchTab = true }: { switchTab?: boolean } = {}) => {
      const hash = window.location.hash || "";
      if (!hash.startsWith("#deck=")) return { attempted: false, ok: false, deck: null as CommittedDeck | null };
      try {
        const txt = await decodeDeckFragment(hash.slice("#deck=".length));
        lastHashDeckRef.current = txt.trim();
        setDeckText(txt);
        if (switchTab) setActiveTab("deck");
        const res = await analyzeDeckText(txt, { fromHash: true });
        return { attempted: true, ok: res.ok, deck: res.deck };
      } catch (err) {
        engine.setEngineError(`Could not decode #deck= URL fragment: ${err instanceof Error ? err.message : String(err)}`);
        return { attempted: true, ok: false, deck: null as CommittedDeck | null };
      }
    },
    [analyzeDeckText, engine]
  );

  // Initial boot once WASM is ready (runs ONCE per page load; preserves drafts typed during load!)
  useEffect(() => {
    if (engine.readyCount === 0 || initialBootDoneRef.current) return;
    initialBootDoneRef.current = true;

    (async () => {
      const { next, explicitTab, simParam, viewParam } = readStateFromUrl();
      if (draftQ.trim() && !next.q) next.q = draftQ.trim();
      if (draftName.trim() && !next.name) next.name = draftName.trim();

      if (viewParam) setViewMode(viewParam);
      setSearchState(next);
      syncDraftsFromState(next);

      const hashRes = await loadDeckFromHash({ switchTab: !explicitTab });
      const targetTab: TabId = explicitTab ?? (hashRes.attempted ? "deck" : "discover");
      setActiveTab(targetTab);

      if (simParam) {
        setSimCardsInput(simParam);
        if (targetTab === "similar") {
          executeSimilar(simParam, SIMILAR_PAGE_SIZE, false);
        }
      }
      await executeDiscover(next, DISCOVER_PAGE_SIZE, {
        clearError: !(hashRes.attempted && !hashRes.ok),
        deckOverride: hashRes.deck,
      });
      // Restore previously opt-in cached models AFTER first results render so cold boot stays instant
      engine.restoreSavedModels();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine.readyCount]);

  const rerunActiveTab = useCallback(() => {
    dismissModelPrompt();
    if (activeTab === "similar" && simCardsInputRef.current.trim()) {
      executeSimilar(simCardsInputRef.current, similarLimit, false);
    } else {
      executeDiscover(searchRef.current, discoverLimit);
    }
  }, [activeTab, discoverLimit, dismissModelPrompt, executeDiscover, executeSimilar, similarLimit]);
  rerunActiveTabRef.current = rerunActiveTab;

  modelAffectsViewRef.current = (id: ModelId) => {
    if (id === "synergy") {
      return activeTab === "discover" && Boolean(searchRef.current.useDeck && committedDeckRef.current);
    }
    if (activeTab === "similar") return Boolean(simCardsInputRef.current.trim());
    if (activeTab !== "discover") return false;
    const s = searchRef.current;
    const hasSeedOrDeck = s.like.length > 0 || Boolean(s.useDeck && committedDeckRef.current);
    if (id === "svd") return hasSeedOrDeck;
    return Boolean(s.q) || hasSeedOrDeck;
  };

  const handleDisableModel = useCallback(
    (id: ModelId) => {
      engine.disableModel(id);
      if (hasSearchedOnceRef.current && modelAffectsViewRef.current(id)) {
        setModelPrompt({ text: `${formatModelLabel(id)} disabled.` });
      }
    },
    [engine]
  );

  const handleClearModels = useCallback(async () => {
    dismissModelPrompt();
    await engine.clearDownloadedModels();
    toast.info("Cleared downloaded models and reset WASM memory.");
  }, [dismissModelPrompt, engine]);

  // Flush any search queued while the WASM worker was restarting
  useEffect(() => {
    if (engine.readyCount <= 1 || !initialBootDoneRef.current) return;
    const pending = pendingRunRef.current;
    if (!pending) return;
    pendingRunRef.current = null;
    if (pending === "discover") {
      executeDiscover(searchRef.current, DISCOVER_PAGE_SIZE);
    } else if (pending === "similar" && simCardsInputRef.current.trim()) {
      executeSimilar(simCardsInputRef.current, SIMILAR_PAGE_SIZE, false);
    }
  }, [engine.readyCount, executeDiscover, executeSimilar]);

  // Browser back/forward & hashchange listeners
  useEffect(() => {
    const onPopState = () => {
      const { next, explicitTab, simParam, viewParam } = readStateFromUrl();
      if (viewParam) setViewMode(viewParam);
      const hasDeckHash = (window.location.hash || "").startsWith("#deck=");
      const tab: TabId = explicitTab ?? (hasDeckHash ? "deck" : "discover");
      setActiveTab(tab);
      setSearchState(next);
      syncDraftsFromState(next);
      setDiscoverLimit(DISCOVER_PAGE_SIZE);
      setSimilarLimit(SIMILAR_PAGE_SIZE);
      if (simParam !== null) setSimCardsInput(simParam);
      if (!engine.isReady) {
        if (tab === "discover") pendingRunRef.current = "discover";
        else if (tab === "similar") pendingRunRef.current = "similar";
        return;
      }
      if (tab === "deck" && hasDeckHash) {
        loadDeckFromHash({ switchTab: true });
      } else if (tab === "similar" && (simParam || simCardsInputRef.current).trim()) {
        executeSimilar(simParam ?? simCardsInputRef.current, SIMILAR_PAGE_SIZE, false);
      } else if (tab === "discover") {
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
  }, [engine.isReady, executeDiscover, executeSimilar, loadDeckFromHash, syncDraftsFromState]);

  // Global `/` shortcut to focus active search input
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || modalOpen) return;
      const tag = (document.activeElement?.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "/") {
        e.preventDefault();
        if (activeTab === "tags") tagsInputRef.current?.focus();
        else if (activeTab === "discover") conceptInputRef.current?.focus();
        else if (activeTab === "similar") document.getElementById("sim-cards")?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeTab, modalOpen]);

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
      }));
    },
    [engine.allTags]
  );

  const searchCardNamesCombo = useCallback(
    async (tok: string) => {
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
        }));
    },
    [engine]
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
    writeStateToUrl(search, activeTab, mode, similarSeeds, false);
  };

  const handleTabChange = (nextTab: string) => {
    if (nextTab !== "discover" && nextTab !== "similar" && nextTab !== "deck" && nextTab !== "tags") return;
    setActiveTab(nextTab);
    writeStateToUrl(search, nextTab, viewMode, similarSeeds, false);
  };

  const jumpToSimilar = useCallback(
    (cardName: string) => {
      setActiveTab("similar");
      setSimCardsInput(cardName);
      setSimilarLimit(SIMILAR_PAGE_SIZE);
      executeSimilar(cardName, SIMILAR_PAGE_SIZE, true);
    },
    [executeSimilar]
  );

  const addTagToSearch = useCallback(
    (slug: string) => {
      const cur = searchRef.current;
      const nextTags = cur.tags.includes(slug) ? cur.tags : [...cur.tags, slug];
      updateSearch({ tags: nextTags }, { push: true, tab: "discover" });
    },
    [updateSearch]
  );

  const searchOnlyTag = useCallback(
    (slug: string) => {
      updateSearch({ tags: [slug] }, { reset: true, push: true, tab: "discover" });
    },
    [updateSearch]
  );

  const handleCardDecide = useCallback(
    (card: CardHit, dec: TriageDecision) => {
      triage.setDecision(card, dec);
    },
    [triage.setDecision]
  );

  const handleOpenDiscoverCard = useCallback((idx: number, el: HTMLElement | null) => {
    modalTriggerRef.current = el;
    setModalSource("discover");
    setModalIndex(idx);
    setModalOpen(true);
  }, []);

  const handleOpenSimilarCard = useCallback((idx: number, el: HTMLElement | null) => {
    modalTriggerRef.current = el;
    setModalSource("similar");
    setModalIndex(idx);
    setModalOpen(true);
  }, []);

  const handlePipToggle = (col: string) => {
    const resolved = resolveCiAlias(draftCi);
    let nextCi = "";
    if (col === "C") {
      nextCi = resolved === "C" ? "" : "C";
    } else {
      const set = new Set(resolved === "C" ? [] : resolved.split("").filter((c) => "WUBRG".includes(c)));
      if (set.has(col)) set.delete(col);
      else set.add(col);
      nextCi = ["W", "U", "B", "R", "G"].filter((c) => set.has(c)).join("");
    }
    updateSearch({ ci: nextCi }, { push: false });
  };

  const handleLoadDeckFile = async (text: string): Promise<string | null> => {
    setDeckText(text);
    clearDeckHashFromUrl();
    lastHashDeckRef.current = null;
    const res = await analyzeDeckText(text);
    return res.err;
  };

  const handleLoadSampleDeck = async () => {
    try {
      const resp = await fetch("./sample-deck.txt");
      if (!resp.ok) throw new Error(`HTTP ${resp.status} loading sample deck`);
      const text = await resp.text();
      setDeckText(text);
      clearDeckHashFromUrl();
      lastHashDeckRef.current = null;
      await analyzeDeckText(text);
    } catch (err) {
      engine.setEngineError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleClearDeck = () => {
    combosSeqRef.current += 1;
    setDeckText("");
    setCommittedDeck(null);
    setDeckCombos(null);
    setCombosLoading(false);
    setCombosError("");
    committedDeckRef.current = null;
    lastHashDeckRef.current = null;
    clearDeckHashFromUrl();
    if (search.useDeck || search.no2c) {
      updateSearch({ useDeck: false, no2c: false }, { push: false });
    } else if (discoverItems.some((c) => c.two_card_combo_with && c.two_card_combo_with.length > 0)) {
      executeDiscover(searchRef.current, discoverLimit, { deckOverride: null });
    }
  };

  const handleApplyGapQuery = (q: GapQuerySpec) => {
    const hasCmdr = Boolean(committedDeck && committedDeck.report.commanders.length > 0);
    updateSearch(
      {
        tags: q.tags_all || [],
        any: q.any_tag_groups || [],
        ci: hasCmdr ? q.ci || "" : "",
        mv: q.mv_max != null ? String(q.mv_max) : "",
        type: q.card_types?.[0] || "",
        noGc: Boolean(q.no_gc),
        noLands: Boolean(q.exclude_lands),
        useDeck: Boolean(committedDeck),
        boost: false,
        sort: "rrf",
      },
      { reset: true, push: true, tab: "discover" }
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
    updateSearch(
      {
        ci: deck.report.color_identity || "",
        noGc: true,
        noLands: true,
        newOnly,
        useDeck: true,
        sort: sortMode,
      },
      { reset: true, push: true, tab: "discover" }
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
    updateSearch(
      {
        ci: deck.report.color_identity || "",
        edhrec: [spec],
        useDeck: true,
        noGc: true,
        noLands: true,
        sort: "rrf",
      },
      { reset: true, push: true, tab: "discover" }
    );
  };

  const handleToggleDeckBarEdhrec = () => {
    if (!committedDeck || !committedDeck.report.commanders.length) return;
    const spec = buildCommanderEdhrecSpec(committedDeck.report.commanders);
    if (!spec) return;
    const matchesCurrent = search.edhrec.some((x) => edhrecSpecsMatch(x, spec));
    const nextEdh = matchesCurrent
      ? search.edhrec.filter((x) => !edhrecSpecsMatch(x, spec))
      : [...search.edhrec, spec].slice(0, MAX_EDHREC_PAGES);
    updateSearch({ edhrec: nextEdh }, { push: true, tab: "discover" });
  };

  const openModalFrom = (source: "discover" | "similar" | "custom", idx: number, trigger: HTMLElement | null, customList?: CardHit[]) => {
    modalTriggerRef.current = trigger;
    setModalSource(source);
    if (customList) setModalCustomCards(customList);
    setModalIndex(idx);
    setModalOpen(true);
  };

  const activeModalCards =
    modalSource === "discover" ? discoverItems : modalSource === "similar" ? similarItems : modalCustomCards;

  const closeModalAndRestoreFocus = () => {
    const cur = activeModalCards[modalIndex];
    setModalOpen(false);
    setTimeout(() => {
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

  // Active filter pills + advanced count
  const activePills = useMemo(() => {
    const list: { key: string; label: string; clear: () => void }[] = [];
    if (search.ci) list.push({ key: "ci", label: `Colors: ${search.ci}`, clear: () => updateSearch({ ci: "" }) });
    for (const t of search.tags) {
      list.push({
        key: `t-${t}`,
        label: `tag: ${t}`,
        clear: () => updateSearch({ tags: search.tags.filter((x) => x !== t) }),
      });
    }
    search.any.forEach((grp, idx) => {
      list.push({
        key: `any-${idx}`,
        label: `any: ${grp.join(" | ")}`,
        clear: () => updateSearch({ any: search.any.filter((_, i) => i !== idx) }),
      });
    });
    for (const nt of search.notTags) {
      list.push({
        key: `nt-${nt}`,
        label: `not tag: ${nt}`,
        clear: () => updateSearch({ notTags: search.notTags.filter((x) => x !== nt) }),
      });
    }
    for (const l of search.like) {
      list.push({
        key: `like-${l}`,
        label: `like: ${l}`,
        clear: () => updateSearch({ like: search.like.filter((x) => x !== l) }),
      });
    }
    for (const edh of search.edhrec) {
      list.push({
        key: `edh-${edh}`,
        label: `EDHREC: ${edh}`,
        clear: () => updateSearch({ edhrec: search.edhrec.filter((x) => x !== edh) }),
      });
    }
    if (search.name) list.push({ key: "name", label: `name: ${search.name}`, clear: () => updateSearch({ name: "" }) });
    if (search.rx) list.push({ key: "rx", label: `/${search.rx}/i`, clear: () => updateSearch({ rx: "" }) });
    if (search.mvMin && search.mv) {
      list.push({ key: "mv-range", label: `MV ${search.mvMin}–${search.mv}`, clear: () => updateSearch({ mvMin: "", mv: "" }) });
    } else if (search.mvMin) {
      list.push({ key: "mv-min", label: `MV ≥ ${search.mvMin}`, clear: () => updateSearch({ mvMin: "" }) });
    } else if (search.mv) {
      list.push({ key: "mv-max", label: `MV ≤ ${search.mv}`, clear: () => updateSearch({ mv: "" }) });
    }
    if (search.powerMin && search.powerMax) {
      list.push({
        key: "pow-range",
        label: `Power ${search.powerMin}–${search.powerMax}`,
        clear: () => updateSearch({ powerMin: "", powerMax: "" }),
      });
    } else if (search.powerMin) {
      list.push({ key: "pow-min", label: `Power ≥ ${search.powerMin}`, clear: () => updateSearch({ powerMin: "" }) });
    } else if (search.powerMax) {
      list.push({ key: "pow-max", label: `Power ≤ ${search.powerMax}`, clear: () => updateSearch({ powerMax: "" }) });
    }
    if (search.toughMin) {
      list.push({ key: "tou-min", label: `Toughness ≥ ${search.toughMin}`, clear: () => updateSearch({ toughMin: "" }) });
    }
    if (search.type) list.push({ key: "type", label: `type: ${search.type}`, clear: () => updateSearch({ type: "" }) });
    for (const nt of search.notTypes) {
      list.push({
        key: `ntype-${nt}`,
        label: `not type: ${nt}`,
        clear: () => updateSearch({ notTypes: search.notTypes.filter((x) => x !== nt) }),
      });
    }
    if (search.trig) list.push({ key: "trig", label: `trigger: ${search.trig}`, clear: () => updateSearch({ trig: "" }) });
    if (search.releasedAfter) {
      list.push({
        key: "after",
        label: `Released ≥ ${search.releasedAfter}`,
        clear: () => updateSearch({ releasedAfter: "" }),
      });
    }
    if (search.noGc) list.push({ key: "nogc", label: "No Game Changers", clear: () => updateSearch({ noGc: false }) });
    if (search.noLands) list.push({ key: "nolands", label: "No Lands", clear: () => updateSearch({ noLands: false }) });
    if (search.no2c && committedDeck) {
      list.push({ key: "no2c", label: "No 2-card combos", clear: () => updateSearch({ no2c: false }) });
    }
    if (search.newOnly) list.push({ key: "new", label: "First printings", clear: () => updateSearch({ newOnly: false }) });
    if (search.noPop) list.push({ key: "nopop", label: "Ignore popularity", clear: () => updateSearch({ noPop: false }) });
    if (search.useDeck && committedDeck) {
      const cmdrName = committedDeck.report.commanders[0]?.split(",")[0] || "active deck";
      list.push({
        key: "deck",
        label: `Upgrades for ${cmdrName}`,
        clear: () => updateSearch({ useDeck: false }),
      });
    }
    if (search.boost) list.push({ key: "boost", label: "Soft tag ranking", clear: () => updateSearch({ boost: false }) });
    return list;
  }, [committedDeck, search, updateSearch]);

  const advancedCount =
    search.tags.length +
    search.any.length +
    search.notTags.length +
    search.like.length +
    search.edhrec.length +
    (search.rx ? 1 : 0) +
    (search.name ? 1 : 0) +
    (search.mvMin ? 1 : 0) +
    (search.powerMin || search.powerMax ? 1 : 0) +
    (search.toughMin ? 1 : 0) +
    search.notTypes.length +
    (search.trig ? 1 : 0) +
    (search.releasedAfter ? 1 : 0) +
    (search.newOnly ? 1 : 0) +
    (search.noPop ? 1 : 0) +
    (search.boost ? 1 : 0);

  const hasActiveRankingChannel = Boolean(
    draftQ.trim() ||
      splitList(draftLike, ";").length > 0 ||
      splitList(draftEdhrec, ";").length > 0 ||
      (search.useDeck && committedDeck)
  );
  const deckCommanderEdhSpec =
    committedDeck && committedDeck.report.commanders.length > 0
      ? buildCommanderEdhrecSpec(committedDeck.report.commanders)
      : "";
  const isDeckEdhrecActive = Boolean(
    deckCommanderEdhSpec &&
      (search.edhrec.some((s) => edhrecSpecsMatch(s, deckCommanderEdhSpec)) ||
        discoverMeta?.edhrecPages.some((p) => edhrecSpecsMatch(p, deckCommanderEdhSpec)))
  );

  const resolvedCi = resolveCiAlias(draftCi);
  const isColorlessPip = resolvedCi === "C";

  const hasMoreDiscover =
    discoverMeta !== null &&
    discoverItems.length >= discoverLimit &&
    discoverItems.length < discoverMeta.total;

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
          {!search.boost && (search.tags.length > 0 || search.any.length > 0 || search.rx) && (search.q || search.like.length > 0 || search.useDeck) && (
            <Button type="button" variant="secondary" size="sm" onClick={() => updateSearch({ boost: true })}>
              Switch tags to Boost
            </Button>
          )}
          {search.ci && (
            <Button type="button" variant="outline" size="sm" onClick={() => updateSearch({ ci: "" })}>
              Remove color filter ({search.ci})
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={() => updateSearch({}, { reset: true })}>
            Clear all filters
          </Button>
        </div>
      </Card>
    );
  }, [discoverError, executeDiscover, rxError, search, updateSearch]);

  return (
      <Tabs
        value={activeTab}
        onValueChange={handleTabChange}
        className="flex min-h-screen flex-col gap-0 bg-background text-foreground"
      >
        {/* Sticky Topbar */}
        <header className="sticky top-0 z-30 border-b bg-background/90 backdrop-blur supports-[backdrop-filter]:bg-background/75">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-5">
            <div className="flex min-w-0 flex-1 items-center gap-2.5 sm:flex-initial">
              <button
                type="button"
                onClick={() => updateSearch({}, { reset: true, push: true, tab: "discover" })}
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
                className="inline-flex items-center gap-1.5 rounded-full border bg-secondary/70 px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
              >
                <span
                  className={cn(
                    "size-2 shrink-0 rounded-full",
                    engine.status === "ready"
                      ? "bg-emerald-500"
                      : engine.status === "error"
                      ? "bg-destructive"
                      : "bg-amber-400"
                  )}
                />
                <span id="status-text" className="truncate">
                  {engine.status === "ready" ? "Ready" : engine.statusText}
                </span>
              </span>
            </div>

            {/* Center Tabs (moves to full-width row 2 on mobile) */}
            <TabsList className="order-3 grid w-full grid-cols-4 sm:order-2 sm:w-auto">
              <TabsTrigger value="deck" data-tab="deck">My Deck</TabsTrigger>
              <TabsTrigger value="discover" data-tab="discover">Discover</TabsTrigger>
              <TabsTrigger value="similar" data-tab="similar">Similar</TabsTrigger>
              <TabsTrigger value="tags" data-tab="tags">Tags</TabsTrigger>
            </TabsList>

            {/* Right actions */}
            <div className="order-2 flex items-center gap-1.5 sm:order-3">
              <ModelsPopover
                manifest={engine.manifest}
                isEngineReady={engine.isReady}
                models={engine.models}
                enabledModels={engine.enabledModels}
                activeModels={engine.activeModels}
                isDownloading={engine.isDownloadingModel}
                cachedModelBytes={engine.cachedModelBytes}
                onEnable={engine.enableModel}
                onDisable={handleDisableModel}
                onClearAll={handleClearModels}
              />
              <Button
                ref={triageTriggerRef}
                id="triage-toggle"
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setTriageOpen(true)}
                className="h-8 gap-1.5"
              >
                <Bookmark className="size-3.5" />
                <span>Saved</span>
                <Badge id="triage-count" variant="secondary" className="h-4 px-1.5 text-[10px]">
                  {triage.counts.all}
                </Badge>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Toggle color theme"
                onClick={() => setTheme((t) => (t === "dark" ? "light" : "dark"))}
                className="size-8"
              >
                {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
              </Button>
              <Button type="button" variant="ghost" size="sm" asChild className="hidden h-8 gap-1 sm:inline-flex">
                <a href="https://github.com/ale-grassi/scrylens" target="_blank" rel="noopener noreferrer">
                  GitHub
                  <ExternalLink className="size-3" />
                </a>
              </Button>
            </div>
          </div>
        </header>

        {/* Error banner */}
        {engine.engineError && (
          <div
            id="banner-error"
            role="alert"
            className="border-b border-destructive/40 bg-destructive/15 px-4 py-2 text-sm font-medium text-destructive dark:text-rose-300"
          >
            <div className="mx-auto flex max-w-7xl items-center gap-2">
              <AlertCircle className="size-4 shrink-0" />
              <span>{engine.engineError}</span>
            </div>
          </div>
        )}

        {/* Active Deck Context Bar (only shown on non-Deck tabs to avoid duplicating the Deck header!) */}
        {committedDeck && activeTab !== "deck" && (
          <div id="active-deck-bar" className="border-b bg-secondary/40 px-4 py-2 text-xs">
            <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <strong className="text-foreground">
                  {committedDeck.report.commanders.join(" + ") || "Loaded Deck"}
                </strong>
                <ManaSymbols
                  text={committedDeck.report.color_identity.split("").map((c) => `{${c}}`).join("")}
                />
                <span className="text-muted-foreground">
                  · {committedDeck.report.composition.total} cards
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant={search.useDeck ? "secondary" : "outline"}
                  size="sm"
                  onClick={() =>
                    updateSearch({
                      useDeck: !search.useDeck,
                      ...(!search.useDeck && committedDeck.report.color_identity
                        ? { ci: committedDeck.report.color_identity }
                        : {}),
                    })
                  }
                  className="h-7 text-xs"
                >
                  {search.useDeck ? "Matching This Deck ✓" : "Match This Deck"}
                </Button>
                {deckCommanderEdhSpec && (
                  <Button
                    type="button"
                    variant={isDeckEdhrecActive ? "secondary" : "outline"}
                    size="sm"
                    aria-pressed={isDeckEdhrecActive}
                    title="Fetch live community card picks from EDHREC.com for this commander and blend them into search results"
                    onClick={handleToggleDeckBarEdhrec}
                    className="h-7 gap-1 text-xs"
                  >
                    <Compass className="size-3" />
                    {isDeckEdhrecActive ? "EDHREC Blended ✓" : "Include EDHREC"}
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={() => handleTabChange("deck")} className="h-7 text-xs">
                  Back to Deck
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={handleClearDeck} className="h-7 text-xs text-muted-foreground">
                  Clear
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Main Content */}
        <main className="mx-auto w-full max-w-7xl flex-1 px-3 py-4 sm:px-5 sm:py-5">
            {/* DISCOVER TAB */}
            <TabsContent value="discover" className="mt-0 space-y-4">
              <Card className="p-4">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    updateSearch({}, { push: true });
                  }}
                  className="space-y-3"
                  noValidate
                >
                  {/* Hero search bar */}
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <div className="relative flex-1">
                      <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        ref={conceptInputRef}
                        id="q-concept"
                        type="search"
                        value={draftQ}
                        onChange={(e) => setDraftQ(e.target.value)}
                        placeholder="Describe an effect (e.g. whenever you draw your second card each turn, opponents lose life)"
                        aria-label="Describe a card effect or concept"
                        className="h-10 pl-9 pr-10 text-sm [&::-webkit-search-cancel-button]:hidden"
                      />
                      {draftQ ? (
                        <button
                          type="button"
                          aria-label="Clear search concept"
                          onClick={() => updateSearch({ q: "" })}
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          <X className="size-3.5" />
                        </button>
                      ) : (
                        <kbd className="pointer-events-none absolute right-2.5 top-1/2 hidden -translate-y-1/2 rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground sm:inline-block">
                          /
                        </kbd>
                      )}
                    </div>
                    <Button type="submit" id="btn-discover" className="h-10 px-5">
                      Search
                    </Button>
                  </div>

                  {/* Starter example chips (or deck-aware quick filters when browsing upgrades!) */}
                  <div id="example-chips" className="flex flex-wrap items-center gap-1.5">
                    {search.useDeck && committedDeck ? (
                      <>
                        <span className="text-xs font-medium text-muted-foreground">Narrow upgrades:</span>
                        {DECK_UPGRADE_CHIPS.map((ex) => (
                          <Button
                            key={ex.label}
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => updateSearch({ ...ex.patch, useDeck: true }, { push: true })}
                            className="chip-example h-6 rounded-full px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                          >
                            {ex.label}
                          </Button>
                        ))}
                      </>
                    ) : (
                      <>
                        <span className="text-xs font-medium text-muted-foreground">Try:</span>
                        {STARTER_EXAMPLES.map((ex) => (
                          <Button
                            key={ex.label}
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => updateSearch(ex.patch, { reset: true, push: true })}
                            className="chip-example h-6 rounded-full px-2.5 text-xs font-normal text-muted-foreground hover:text-foreground"
                          >
                            {ex.label}
                          </Button>
                        ))}
                      </>
                    )}
                  </div>

                  {/* Quick filter row */}
                  <div className="flex flex-wrap items-center gap-3">
                    <fieldset className="m-0 flex items-center gap-2 border-0 p-0">
                      <legend className="float-left mr-1 text-xs font-medium text-muted-foreground">
                        Fits within
                      </legend>
                      <div id="ci-picker" className="flex items-center gap-1">
                        {(["W", "U", "B", "R", "G", "C"] as const).map((col) => {
                          const on =
                            col === "C"
                              ? isColorlessPip
                              : !isColorlessPip && /^[WUBRG]+$/.test(resolvedCi) && resolvedCi.includes(col);
                          return (
                            <button
                              key={col}
                              type="button"
                              data-color={col}
                              aria-label={PIP_NAMES[col]}
                              aria-pressed={on}
                              title={col === "C" ? "Colorless only" : PIP_NAMES[col]}
                              onClick={() => handlePipToggle(col)}
                              className={cn(
                                "pip inline-grid size-7 place-items-center rounded-full border text-xs font-extrabold transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                on
                                  ? PIP_STYLES[col]
                                  : "border-border bg-secondary text-muted-foreground hover:border-foreground/50 hover:text-foreground"
                              )}
                            >
                              {col}
                            </button>
                          );
                        })}
                      </div>
                    </fieldset>

                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-muted-foreground">Type</span>
                      <Select
                        value={search.type || "__any__"}
                        onValueChange={(v) => updateSearch({ type: v === "__any__" ? "" : v })}
                      >
                        <SelectTrigger className="h-8 w-[124px] text-xs" aria-label="Card type">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__any__">Any type</SelectItem>
                          <SelectItem value="permanent">Permanent</SelectItem>
                          <SelectItem value="creature">Creature</SelectItem>
                          <SelectItem value="instant">Instant</SelectItem>
                          <SelectItem value="sorcery">Sorcery</SelectItem>
                          <SelectItem value="artifact">Artifact</SelectItem>
                          <SelectItem value="enchantment">Enchantment</SelectItem>
                          <SelectItem value="planeswalker">Planeswalker</SelectItem>
                          <SelectItem value="land">Land</SelectItem>
                          <SelectItem value="noncreature">Noncreature</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-muted-foreground">Max MV</span>
                      <Select
                        value={search.mv || "__any__"}
                        onValueChange={(v) => updateSearch({ mv: v === "__any__" ? "" : v })}
                      >
                        <SelectTrigger className="h-8 w-[84px] text-xs" aria-label="Maximum mana value">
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
                      <span className="text-xs font-medium text-muted-foreground">Sort</span>
                      <Select
                        value={search.sort}
                        onValueChange={(v) => updateSearch({ sort: v })}
                      >
                        <SelectTrigger className="h-8 w-[156px] text-xs" aria-label="Sort order">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="rrf">Best Match</SelectItem>
                          <SelectItem value="sleeper">Underplayed Gems (#3,500+)</SelectItem>
                          <SelectItem value="newest">Newest Releases</SelectItem>
                          <SelectItem value="mv">Lowest Mana Cost</SelectItem>
                          <SelectItem value="agreement">Multi-Signal Match</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
                      <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                        <Checkbox
                          checked={search.noGc}
                          onCheckedChange={(v) => updateSearch({ noGc: v === true })}
                        />
                        No Game Changers
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                        <Checkbox
                          checked={search.noLands}
                          onCheckedChange={(v) => updateSearch({ noLands: v === true })}
                        />
                        No Lands
                      </label>
                      {committedDeck && (
                        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground">
                          <Checkbox
                            id="chk-no-2c-combos"
                            checked={search.no2c}
                            onCheckedChange={(v) => updateSearch({ no2c: v === true })}
                          />
                          Hide 2-Card Combos
                        </label>
                      )}
                      <Button
                        id="filters-toggle"
                        type="button"
                        variant={filtersOpen ? "secondary" : "outline"}
                        size="sm"
                        aria-expanded={filtersOpen}
                        onClick={() => setFiltersOpen((o) => !o)}
                        className="h-8 gap-1.5 text-xs"
                      >
                        <SlidersHorizontal className="size-3.5" />
                        More Filters
                        {advancedCount > 0 && (
                          <Badge variant="default" className="h-4 px-1.5 text-[10px]">
                            {advancedCount}
                          </Badge>
                        )}
                      </Button>
                    </div>
                  </div>

                  {/* Two-Tier Collapsible Filters: Standard first, Power-User syntax hidden cleanly */}
                  {filtersOpen && (
                    <div className="space-y-4 border-t pt-4">
                      {/* Standard Filters (Plain English) */}
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
                        <div className="space-y-3">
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
                          <div className="space-y-1">
                            <Label htmlFor="q-like" className="text-xs text-muted-foreground">
                              Similar to card(s)
                            </Label>
                            <TokenCombobox
                              id="q-like"
                              value={draftLike}
                              onChange={setDraftLike}
                              onCommit={(val) => updateSearch({ like: splitList(val, ";") })}
                              placeholder="e.g. Smuggler's Share; Rhystic Study"
                              separator=";"
                              minChars={2}
                              debounceMs={80}
                              fetchOptions={searchCardNamesCombo}
                            />
                          </div>
                        </div>

                        <div className="space-y-3">
                          <div className="space-y-1">
                            <Label htmlFor="q-edhrec" className="text-xs text-muted-foreground">
                              Blend live EDHREC.com page
                            </Label>
                            <Input
                              id="q-edhrec"
                              value={draftEdhrec}
                              onChange={(e) => setDraftEdhrec(e.target.value)}
                              placeholder="e.g. Kaalia of the Vast or tags/wheels"
                            />
                            <p className="text-[11px] text-muted-foreground">
                              Mixes live community-played picks from EDHREC.com into your results.
                            </p>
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
                                className="h-9 px-2.5 text-xs"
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
                                className="h-9 text-xs"
                              />
                            </div>
                          </div>
                        </div>

                        <div className="space-y-3">
                          <div className="space-y-1.5">
                            <span className="block text-xs font-medium text-muted-foreground">Exclude card types</span>
                            <div className="flex flex-wrap gap-1" role="group" aria-label="Exclude card types">
                              {EXCLUDABLE_TYPES.map((t) => {
                                const on = search.notTypes.includes(t);
                                return (
                                  <Button
                                    key={t}
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    aria-pressed={on}
                                    onClick={() => {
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
                          <div className="space-y-2 pt-1">
                            <label className="flex cursor-pointer items-center gap-2 text-xs">
                              <Checkbox
                                checked={search.newOnly}
                                onCheckedChange={(v) => updateSearch({ newOnly: v === true })}
                              />
                              First printings only (skip reprints)
                            </label>
                            {committedDeck && (
                              <label className="flex cursor-pointer items-center gap-2 text-xs">
                                <Checkbox
                                  checked={search.useDeck}
                                  onCheckedChange={(v) => updateSearch({ useDeck: v === true })}
                                />
                                Exclude &amp; rank for active deck
                              </label>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Collapsible Power-User Syntax & Scryfall Tags */}
                      <div className="rounded-lg border bg-muted/25 px-3 py-2">
                        <button
                          type="button"
                          onClick={() => setPowerFiltersOpen((o) => !o)}
                          className="flex w-full items-center justify-between text-xs font-medium text-muted-foreground hover:text-foreground"
                        >
                          <span>Power-User Filters (Scryfall Tags, Regex, Power/Toughness, Ranking Mode)</span>
                          {powerFiltersOpen ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                        </button>

                        {powerFiltersOpen && (
                          <div className="mt-3 grid grid-cols-1 gap-4 border-t pt-3 md:grid-cols-3">
                            <div className="space-y-3">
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
                            </div>

                            <div className="space-y-3">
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
                              <div className="grid grid-cols-2 gap-2">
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
                                <div className="space-y-1">
                                  <Label htmlFor="q-ci" className="text-xs text-muted-foreground">
                                    Color alias
                                  </Label>
                                  <Input
                                    id="q-ci"
                                    value={draftCi}
                                    onChange={(e) => setDraftCi(e.target.value)}
                                    placeholder="mardu, esper, C"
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
                            </div>

                            <div className="space-y-3">
                              <div className="space-y-1">
                                <Label className="text-xs text-muted-foreground">Tag/regex matching mode</Label>
                                <Select
                                  value={search.boost ? "boost" : "require"}
                                  onValueChange={(v) => updateSearch({ boost: v === "boost" })}
                                >
                                  <SelectTrigger className="h-8 text-xs" aria-label="Structured tags and regex mode">
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value="require">Require exact match</SelectItem>
                                    <SelectItem value="boost">Soft boost (rank higher)</SelectItem>
                                  </SelectContent>
                                </Select>
                              </div>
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
                        )}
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
                        <Button type="submit" size="sm">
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

              {/* Non-disruptive model state change prompt */}
              {modelPrompt && (
                <div
                  id="model-rerun-banner"
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-900 dark:text-emerald-200"
                >
                  <span>
                    <strong>{modelPrompt.text}</strong> Re-run to update rankings without losing your scroll position.
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      id="btn-rerun-models"
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={rerunActiveTab}
                      className="h-6 gap-1 px-2 text-xs"
                    >
                      <RefreshCw className="size-3" />
                      Re-run search
                    </Button>
                    <button
                      type="button"
                      aria-label="Dismiss model notification"
                      onClick={dismissModelPrompt}
                      className="rounded p-0.5 hover:bg-background/50"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* Clear plain-English banner whenever live EDHREC data is blended */}
              {discoverMeta && discoverMeta.edhrecPages.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-violet-500/35 bg-violet-500/10 px-3 py-2 text-xs text-violet-900 dark:text-violet-200">
                  <div className="flex min-w-0 flex-1 items-start gap-2">
                    <Compass className="mt-0.5 size-3.5 shrink-0 text-violet-500" />
                    <span>
                      <strong>Live EDHREC.com blended</strong> ({discoverMeta.edhrecPages.join(", ")}) — mixing popular community cards into your search. Badges like{" "}
                      <strong>+35% EDHREC</strong> show how much more often players run that card here than in average decks of those colors.
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button type="button" variant="outline" size="sm" asChild className="h-6 gap-1 px-2 text-[11px]">
                      <a
                        href={`https://edhrec.com/${discoverMeta.edhrecPages[0]}`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Open on EDHREC
                        <ExternalLink className="size-3" />
                      </a>
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => updateSearch({ edhrec: [] })}
                      className="h-6 px-2 text-[11px]"
                    >
                      Turn off
                    </Button>
                  </div>
                </div>
              )}

              {/* Results toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div id="discover-meta" aria-live="polite" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  {discoverLoading && (
                    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                      <Loader2 className="size-3.5 animate-spin" />
                      {discoverLoadingLabel || "Searching…"}
                    </span>
                  )}
                  {discoverMeta && (
                    <>
                      <span>
                        {discoverMeta.boost
                          ? `Top ${discoverMeta.shown.toLocaleString()} cards`
                          : `Showing ${discoverMeta.shown.toLocaleString()} of ${discoverMeta.total.toLocaleString()} cards`}
                      </span>
                      {discoverMeta.edhrecPages.length > 0 && (
                        <span>· Blended with EDHREC</span>
                      )}
                      {discoverMeta.activeModels.length > 0 && (
                        <span id="discover-active-models" className="font-medium text-emerald-700 dark:text-emerald-400">
                          · {discoverMeta.activeModels.map(formatModelLabel).join(" + ")} active
                        </span>
                      )}
                      {search.sort === "sleeper" && (
                        <span className="text-sky-700 dark:text-sky-400">
                          · Prioritizing rarely played cards (EDHREC #3,500+ or unranked)
                        </span>
                      )}
                    </>
                  )}
                </div>

                <ToggleGroup
                  type="single"
                  value={viewMode}
                  onValueChange={handleViewModeChange}
                  variant="outline"
                  size="sm"
                  aria-label="Result view layout"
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
              </div>

              {/* Results Grid / List / Skeletons */}
              <div
                id="discover-grid"
                aria-busy={discoverLoading}
                className={cn(discoverLoading && hasSearchedOnce && "opacity-60 transition-opacity")}
              >
                {!hasSearchedOnce ? (
                  <CardGridSkeleton count={10} />
                ) : (
                  <CardResultsView
                    cards={discoverItems}
                    viewMode={viewMode}
                    getRecord={triage.getRecord}
                    onOpen={handleOpenDiscoverCard}
                    onSimilar={jumpToSimilar}
                    onDecide={handleCardDecide}
                    onAddTag={addTagToSearch}
                    emptyState={discoverEmptyState}
                  />
                )}
              </div>

              {hasMoreDiscover && (
                <div className="flex justify-center pt-2">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={discoverLoading}
                    onClick={() => {
                      const nextLim = discoverLimit + DISCOVER_PAGE_SIZE;
                      setDiscoverLimit(nextLim);
                      executeDiscover(search, nextLim);
                    }}
                  >
                    {discoverLoading ? "Loading…" : `Load ${DISCOVER_PAGE_SIZE} more cards`}
                  </Button>
                </div>
              )}
            </TabsContent>

            {/* SIMILAR TAB */}
            <TabsContent value="similar" className="mt-0 space-y-4">
              <Card className="p-4">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    setSimilarLimit(SIMILAR_PAGE_SIZE);
                    executeSimilar(simCardsInput, SIMILAR_PAGE_SIZE, true);
                  }}
                  className="space-y-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <TokenCombobox
                      id="sim-cards"
                      value={simCardsInput}
                      onChange={setSimCardsInput}
                      onCommit={(val) => {
                        setSimilarLimit(SIMILAR_PAGE_SIZE);
                        executeSimilar(val, SIMILAR_PAGE_SIZE, true);
                      }}
                      placeholder="Enter card name(s) separated by semicolons (e.g. Smuggler's Share; Trouble in Pairs)"
                      ariaLabel="Seed card names for similarity search"
                      separator=";"
                      minChars={2}
                      debounceMs={80}
                      fetchOptions={searchCardNamesCombo}
                    />
                    <Button type="submit" className="gap-1.5 sm:px-5">
                      <Sparkles className="size-4" />
                      Find Similar
                    </Button>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-muted-foreground">CI</span>
                      <Input
                        value={simCi}
                        onChange={(e) => setSimCi(e.target.value)}
                        placeholder="WUB / esper"
                        aria-label="Similar color identity filter"
                        className="h-8 w-36 text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-muted-foreground">Max MV</span>
                      <Select value={simMv || "__any__"} onValueChange={(v) => setSimMv(v === "__any__" ? "" : v)}>
                        <SelectTrigger className="h-8 w-[84px] text-xs" aria-label="Similar maximum mana value">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__any__">Any</SelectItem>
                          {["2", "3", "4", "5", "6"].map((n) => (
                            <SelectItem key={n} value={n}>≤ {n}</SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-medium text-muted-foreground">Type</span>
                      <Select value={simType || "__any__"} onValueChange={(v) => setSimType(v === "__any__" ? "" : v)}>
                        <SelectTrigger className="h-8 w-[124px] text-xs" aria-label="Similar card type">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="__any__">Any</SelectItem>
                          <SelectItem value="permanent">Permanent</SelectItem>
                          <SelectItem value="creature">Creature</SelectItem>
                          <SelectItem value="instant">Instant</SelectItem>
                          <SelectItem value="sorcery">Sorcery</SelectItem>
                          <SelectItem value="artifact">Artifact</SelectItem>
                          <SelectItem value="enchantment">Enchantment</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <label className="flex cursor-pointer items-center gap-2 text-xs">
                      <Checkbox checked={simNoGc} onCheckedChange={(v) => setSimNoGc(v === true)} />
                      Exclude Game Changers
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-xs">
                      <Checkbox checked={simNoLands} onCheckedChange={(v) => setSimNoLands(v === true)} />
                      Exclude Lands
                    </label>
                  </div>
                </form>
              </Card>

              {modelPrompt && (
                <div
                  role="status"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-900 dark:text-emerald-200"
                >
                  <span>
                    <strong>{modelPrompt.text}</strong> Re-run to update similarity rankings.
                  </span>
                  <div className="flex items-center gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={rerunActiveTab}
                      className="h-6 gap-1 px-2 text-xs"
                    >
                      <RefreshCw className="size-3" />
                      Re-run
                    </Button>
                    <button
                      type="button"
                      aria-label="Dismiss model notification"
                      onClick={dismissModelPrompt}
                      className="rounded p-0.5 hover:bg-background/50"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <p id="similar-meta" aria-live="polite" className="text-xs text-muted-foreground">
                  {similarMeta}
                </p>
                <ToggleGroup
                  type="single"
                  value={viewMode}
                  onValueChange={handleViewModeChange}
                  variant="outline"
                  size="sm"
                >
                  <ToggleGroupItem value="grid" className="h-7 gap-1 px-2 text-xs">
                    <LayoutGrid className="size-3.5" />
                    Grid
                  </ToggleGroupItem>
                  <ToggleGroupItem value="list" className="h-7 gap-1 px-2 text-xs">
                    <List className="size-3.5" />
                    List
                  </ToggleGroupItem>
                </ToggleGroup>
              </div>

              <div id="similar-grid">
                {similarItems.length > 0 ? (
                  <CardResultsView
                    cards={similarItems}
                    viewMode={viewMode}
                    getRecord={triage.getRecord}
                    onOpen={handleOpenSimilarCard}
                    onSimilar={jumpToSimilar}
                    onDecide={handleCardDecide}
                    onAddTag={addTagToSearch}
                  />
                ) : similarError ? (
                  <Card className="border-dashed border-destructive/40 p-8 text-center">
                    <p className="text-sm font-medium text-destructive dark:text-rose-400">Could not find similar cards</p>
                    <p className="mt-1 text-xs text-muted-foreground">{similarError}</p>
                  </Card>
                ) : hasSearchedSimilar ? (
                  <Card className="border-dashed p-8 text-center">
                    <p className="text-sm font-medium">No similar cards matched the active filters</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Try clearing the color identity, mana value, or card type filter.
                    </p>
                    <div className="mt-3 flex justify-center">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setSimCi("");
                          setSimMv("");
                          setSimType("");
                          setSimNoGc(false);
                          setSimNoLands(true);
                          if (simCardsInput.trim()) {
                            setSimilarLimit(SIMILAR_PAGE_SIZE);
                            executeSimilar(simCardsInput, SIMILAR_PAGE_SIZE, false, {
                              ci: "",
                              mv: "",
                              type: "",
                              noGc: false,
                              noLands: true,
                            });
                          }
                        }}
                      >
                        Reset Similar filters
                      </Button>
                    </div>
                  </Card>
                ) : (
                  <Card className="border-dashed p-8 text-center text-sm text-muted-foreground">
                    Enter one or more cards above (or click <strong>Similar</strong> on any card) to find mechanically similar replacements.
                  </Card>
                )}
              </div>

              {similarItems.length >= similarLimit && (
                <div className="flex justify-center pt-2">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={similarLoading}
                    onClick={() => {
                      const nextLim = similarLimit + SIMILAR_PAGE_SIZE;
                      setSimilarLimit(nextLim);
                      executeSimilar(simCardsInput, nextLim, false);
                    }}
                  >
                    {similarLoading ? "Loading…" : `Load ${SIMILAR_PAGE_SIZE} more similar cards`}
                  </Button>
                </div>
              )}
            </TabsContent>

            {/* DECK GAPS TAB */}
            <TabsContent value="deck" className="mt-0">
              <DeckGapsView
                deckText={deckText}
                onDeckTextChange={setDeckText}
                committedDeck={committedDeck}
                deckCombos={deckCombos}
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
                onClearDeck={handleClearDeck}
                onApplyGapQuery={handleApplyGapQuery}
                onDeckDiscoveryShortcut={handleDeckDiscoveryShortcut}
                onDeckEdhrecShortcut={handleDeckEdhrecShortcut}
                onInspectRoleCards={inspectCardNames}
                onInspectCardHits={(cards, idx, el) => openModalFrom("custom", idx, el, cards)}
              />
            </TabsContent>

            {/* TAGS TAB */}
            <TabsContent value="tags" className="mt-0">
              <TagsView
                query={tagsQuery}
                onQueryChange={setTagsQuery}
                allTags={engine.allTags}
                onAddTag={addTagToSearch}
                onSearchOnlyTag={searchOnlyTag}
                inputRef={tagsInputRef}
              />
            </TabsContent>
        </main>

        {/* Footer */}
        <footer className="border-t px-4 py-3 text-xs text-muted-foreground">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
            <span>
              Runs 100% locally in your browser · Unofficial Fan Content · Card data &amp; art © Scryfall / Wizards of the Coast.
            </span>
            {engine.manifest && (
              <span id="footer-meta">
                Cards updated {(engine.manifest.oracle_updated_at || engine.manifest.built_at || "").slice(0, 10)}
              </span>
            )}
          </div>
        </footer>

        {/* Card Detail Dialog */}
        <CardDetailModal
          open={modalOpen}
          cards={activeModalCards}
          index={modalIndex}
          onIndexChange={setModalIndex}
          onClose={closeModalAndRestoreFocus}
          getRecord={triage.getRecord}
          onDecide={(card, dec, opts) => triage.setDecision(card, dec, opts)}
          onAddTag={addTagToSearch}
          onSimilar={jumpToSimilar}
        />

        {/* Triage Sheet Drawer */}
        <TriageSheet
          open={triageOpen}
          onOpenChange={setTriageOpen}
          items={triage.items}
          counts={triage.counts}
          undoClearCount={triage.undoClearCount}
          onUndoClear={triage.undoClear}
          onDecide={(card, dec, opts) => triage.setDecision(card, dec, opts)}
          onClearAll={triage.clearAll}
          onImportJson={triage.importJsonText}
          onExportJson={triage.exportJson}
          onExportMd={triage.exportMarkdown}
          onInspectCard={(name, trigger) => inspectCardNames([name], 0, trigger)}
          restoreFocusRef={triageTriggerRef}
        />

        <Toaster theme={theme} position="bottom-center" />
      </Tabs>
  );
}

export default App;
