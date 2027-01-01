import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Compass,
  Copy,
  Crown,
  Dices,
  Download,
  ExternalLink,
  FileUp,
  Gem,
  GitCompareArrows,
  Layers,
  Link2,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  ShoppingCart,
  Sparkles,
  Tag,
  Trash2,
  Undo2,
  Upload,
  Wand2,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";
import type { EffectiveBracketInfo } from "@/components/AskAiDialog";
import { GridCardTile, UNIFIED_CARD_GRID_CLS } from "@/components/CardGrid";
import { CardName, useCardPreview } from "@/components/CardHoverPreview";
import {
  BracketBadge,
  CardArtworkImg,
  CardSignalBadge,
  DeckToggleButton,
  SaveCardButton,
  SimilarCardButton,
  ToneBadge,
  ViewModeToggle,
} from "@/components/CardVisuals";
import { ManaSymbols } from "@/components/ManaText";
import { TokenCombobox, type ComboOption } from "@/components/TokenCombobox";
import {
  cardKey,
  cardPriceValue,
  colorIdentityWithin,
  copyToClipboard,
  decodeDeckFragment,
  formatCardPrice,
  formatCurrencyAmount,
  GAP_TITLES,
  ROLE_LABELS,
  ROLE_TARGETS,
  smallImageUrl,
} from "@/lib/deckCodec";
import {
  buildTcgplayerMassEntryUrl,
  type DeckDiffSummary,
  extractDeckCustomTags,
  formatCardmarketWants,
  formatChangelogText,
  type LegalitySummary,
  parseLegalitySummary,
  QUICK_DECK_TAGS,
  resolveDeckCardTag,
} from "@/lib/deckEdit";
import { detectDeckUrl, fetchDecklistFromUrl } from "@/lib/deckImport";
import type { SavedDeckEntry } from "@/lib/deckLibrary";
import type {
  CardHit,
  ComboHit,
  CommittedDeck,
  Currency,
  DeckCardEntry,
  DeckCombosReport,
  GapQuerySpec,
  SiteManifest,
  TriageRecord,
} from "@/lib/types";
import { cn } from "@/lib/utils";

interface DeckGapsViewProps {
  activeSection: DeckSubTab;
  onSectionChange: (next: DeckSubTab | "upgrades") => void;
  editorOpen: boolean;
  onEditorOpenChange: (open: boolean) => void;
  deckText: string;
  onDeckTextChange: (next: string) => void;
  committedDeck: CommittedDeck | null;
  deckCombos: DeckCombosReport | null;
  savedCards: TriageRecord[];
  savedDecks: SavedDeckEntry[];
  activeDeckId: string | null;
  engineReady: boolean;
  manifest?: SiteManifest | null;
  combosLoading: boolean;
  combosError: string;
  hasCombosManifest: boolean;
  onRetryCombos: () => void;
  onAnalyze: () => Promise<string | null>;
  onLoadFile: (text: string, filename?: string, preferredTitle?: string) => Promise<string | null>;
  onLoadSample: () => Promise<void>;
  onSelectSavedDeck: (entry: SavedDeckEntry) => Promise<void>;
  onDeleteSavedDeck: (id: string) => void;
  onClearDeck: () => void;
  onOpenExport: () => void;
  onOpenSampleHand: () => void;
  currency: Currency;
  onToggleCurrency: () => void;
  deckDiff: DeckDiffSummary | null;
  onResetDeckToBaseline: () => void;
  onUpdateCommanders: (
    nextCommanders: string[],
    opts?: { moveOldToMainboard?: boolean; cutOffColor?: boolean }
  ) => void;
  onFastFixLegality: (summary: LegalitySummary) => void;
  onBulkRemoveCards: (cardNames: string[], label: string) => void;
  onDeduplicateCards: (cardNames: string[]) => void;
  onApplyGapQuery: (q: GapQuerySpec) => void;
  onDeckDiscoveryShortcut: (sortMode: string, newOnly: boolean) => void;
  onDeckEdhrecShortcut: () => void;
  onDeckEdhrecTheme: (themeSlug: string) => void;
  onInspectRoleCards: (cards: string[], clickedIndex: number, trigger: HTMLElement | null) => void;
  onInspectCardHits: (cards: CardHit[], clickedIndex: number, trigger: HTMLElement | null) => void;
  getRecord: (name: string) => TriageRecord | undefined;
  onToggleSave: (card: CardHit) => void;
  onSimilar: (cardName: string) => void;
  onAddCardToDeck: (cardOrName: CardHit | string, qty?: number) => void;
  onRemoveCardFromDeck: (cardOrName: CardHit | string) => void;
  onSetCardTag: (cardName: string, tag: string) => void;
  onUndoDeckEdit: () => void;
  canUndoDeckEdit: boolean;
  searchCardNames: (token: string) => Promise<ComboOption[]>;
  searchCommanders: (token: string) => Promise<ComboOption[]>;
}

const COLOR_BAR_CLS: Record<string, string> = {
  W: "bg-[#f2e8b8]",
  U: "bg-[#5da9ff]",
  B: "bg-[#a97ee6]",
  R: "bg-[#e8634d]",
  G: "bg-[#48b863]",
};

const COLOR_NAMES: Record<string, string> = {
  W: "White",
  U: "Blue",
  B: "Black",
  R: "Red",
  G: "Green",
};

// Official Commander Spellbook bracketTag categories (commanderspellbook.com/syntax-guide)
const SPELLBOOK_TAG_LABELS: Record<string, string> = {
  R: "Ruthless",
  S: "Spicy",
  P: "Powerful",
  O: "Oddball",
  C: "Core",
  E: "Exhibition",
  B: "Banned",
};

const BRACKET_POWER_RANK: Record<string, number> = {
  R: 6,
  S: 5,
  P: 4,
  O: 3,
  C: 2,
  E: 1,
  B: 0,
};

type ComboSortMode = "popularity" | "bracket_desc" | "bracket_asc" | "salt_desc";

function formatCompactCount(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}

type DeckSubTab = "overview" | "cards" | "combos";
type GroupByMode = "type" | "tag" | "mv" | "color" | "none";
type DeckSortMode = "mv_asc" | "mv_desc" | "name" | "edhrec" | "tag" | "price_desc" | "price_asc";
type DeckCardView = "list" | "grid";

const TAG_TO_EDHREC_THEME: Array<{ match: string[]; slug: string; label: string }> = [
  { match: ["wheel", "discard-hand"], slug: "wheels", label: "Wheels" },
  { match: ["draw-matters", "second-draw-matters", "draw-engine"], slug: "card-draw", label: "Card Draw" },
  { match: ["repeatable-creature-tokens", "token-doubler", "token-generator"], slug: "tokens", label: "Tokens" },
  { match: ["lifegain", "lifegain-matters", "drain-life"], slug: "lifegain", label: "Lifegain" },
  { match: ["sacrifice-outlet", "death-trigger", "aristocrats"], slug: "aristocrats", label: "Aristocrats" },
  { match: ["reanimate", "reanimation", "graveyard-recursion"], slug: "reanimator", label: "Reanimator" },
  { match: ["flicker", "blink", "etb-trigger"], slug: "blink", label: "Blink" },
  { match: ["plus-one-counters", "proliferate", "counters-matter"], slug: "counters", label: "+1/+1 Counters" },
  { match: ["artifact-synergy", "affinity-for-artifacts"], slug: "artifacts", label: "Artifacts" },
  { match: ["enchantress", "constellation", "enchantment-synergy"], slug: "enchantments", label: "Enchantments" },
  { match: ["magecraft", "spellslinger", "copy-spell"], slug: "spellslinger", label: "Spellslinger" },
  { match: ["landfall", "extra-land", "lands-matter"], slug: "landfall", label: "Landfall" },
  { match: ["treasure", "treasure-token"], slug: "treasure", label: "Treasure" },
  { match: ["equipment", "aura-synergy", "voltron"], slug: "voltron", label: "Voltron" },
  { match: ["hatebear", "tax", "stax", "pillowfort"], slug: "stax", label: "Stax / Pillowfort" },
  { match: ["self-mill", "mill", "delve"], slug: "graveyard", label: "Graveyard" },
];

const DECK_GROUP_OPTIONS: { value: GroupByMode; label: string }[] = [
  { value: "type", label: "Card Type" },
  { value: "tag", label: "Tag / Role (Moxfield)" },
  { value: "mv", label: "Mana Value" },
  { value: "color", label: "Color" },
  { value: "none", label: "None (Flat)" },
];

const DECK_SORT_OPTIONS: { value: DeckSortMode; label: string }[] = [
  { value: "mv_asc", label: "Mana Value ↑" },
  { value: "mv_desc", label: "Mana Value ↓" },
  { value: "name", label: "Name (A–Z)" },
  { value: "edhrec", label: "EDHREC Popularity" },
  { value: "tag", label: "Tag / Role" },
  { value: "price_desc", label: "Price ↓" },
  { value: "price_asc", label: "Price ↑" },
];

const COLOR_GROUP_ORDER = [
  "Commanders",
  "White",
  "Blue",
  "Black",
  "Red",
  "Green",
  "Multicolor",
  "Colorless",
  "Lands",
];

function colorGroupLabel(card: CardHit): string {
  const front = (card.type_line || "").split(" // ")[0];
  if (front.includes("Land")) return "Lands";
  const ci = (card.color_identity || "").replace(/[^WUBRG]/g, "");
  if (ci.length === 0) return "Colorless";
  if (ci.length > 1) return "Multicolor";
  return COLOR_NAMES[ci] || "Colorless";
}

function primaryTypeGroup(card: CardHit): string {
  const front = (card.type_line || "").split(" // ")[0];
  if (front.includes("Land")) return "Lands";
  if (front.includes("Creature")) return "Creatures";
  if (front.includes("Planeswalker")) return "Planeswalkers";
  if (front.includes("Artifact")) return "Artifacts";
  if (front.includes("Enchantment")) return "Enchantments";
  if (front.includes("Instant")) return "Instants";
  if (front.includes("Sorcery")) return "Sorceries";
  return "Other";
}

function isMdfcLand(card: CardHit): boolean {
  const parts = (card.type_line || "").split(" // ");
  return parts.length > 1 && !parts[0].includes("Land") && parts[1].includes("Land");
}

function mvGroupLabel(card: CardHit): string {
  const front = (card.type_line || "").split(" // ")[0];
  if (front.includes("Land")) return "Lands";
  const cmc = Math.floor(card.cmc || 0);
  if (cmc <= 1) return "0–1 Mana";
  if (cmc >= 6) return "6+ Mana";
  return `${cmc} Mana`;
}

const TYPE_GROUP_ORDER = [
  "Commanders",
  "Creatures",
  "Instants",
  "Sorceries",
  "Artifacts",
  "Enchantments",
  "Planeswalkers",
  "Lands",
  "Other",
];

const MV_GROUP_ORDER = [
  "Commanders",
  "0–1 Mana",
  "2 Mana",
  "3 Mana",
  "4 Mana",
  "5 Mana",
  "6+ Mana",
  "Lands",
];

export const ROLE_GROUP_PRIORITY = [
  { key: "ramp", label: "Ramp" },
  { key: "draw_engine", label: "Card Draw" },
  { key: "spot_removal", label: "Spot Removal" },
  { key: "board_wipe", label: "Board Wipes" },
  { key: "stack_counters", label: "Counterspells" },
  { key: "phasing_protection", label: "Protection" },
  { key: "graveyard_hate", label: "Graveyard Hate" },
  { key: "token_producer", label: "Token Makers" },
  { key: "lifegain", label: "Lifegain" },
];

const IMPORT_GUIDES = [
  {
    id: "moxfield",
    label: "Moxfield",
    tip: 'On Moxfield: More → Export → "Copy for Moxfield" (or MTGO / CSV), then click Paste & Analyze below.',
  },
  {
    id: "archidekt",
    label: "Archidekt",
    tip: 'Paste any public archidekt.com/decks/… URL directly below and click Import & Analyze — or export Text / CSV.',
  },
  {
    id: "manabox",
    label: "ManaBox",
    tip: "In ManaBox: Export → Text or CSV, then click Paste & Analyze or drop the file right here.",
  },
  {
    id: "files",
    label: "MTGO / Arena / Files",
    tip: "Drop or pick any .txt, .csv, .json, .dec, .dck, or .cod file — commanders & sideboards are detected automatically.",
  },
] as const;

type ImportGuideId = (typeof IMPORT_GUIDES)[number]["id"];

export function computeEffectiveBracket(
  rep: CommittedDeck["report"] | null,
  deckCombos: DeckCombosReport | null,
  combosLoading: boolean,
  combosError: string
): EffectiveBracketInfo {
  if (!rep) return { level: 2, label: "Bracket 2 — Battlecruiser", reasons: [], combosChecked: false };
  const labels: Record<number, string> = {
    1: "Bracket 1 — Exhibition",
    2: "Bracket 2 — Battlecruiser",
    3: "Bracket 3 — Clash",
    4: "Bracket 4 — High-Power",
    5: "Bracket 5 — Unlimited",
  };
  const wasmBr = rep.bracket;
  let level =
    wasmBr?.level ??
    (rep.composition.game_changers_count >= 7
      ? 5
      : rep.composition.game_changers_count >= 4
      ? 4
      : rep.composition.game_changers_count > 0
      ? 3
      : 2);
  const baseReasons = wasmBr?.reasons ? [...wasmBr.reasons] : [];
  const wasmCheckedCombos = Boolean(wasmBr?.combos_checked);

  if (!wasmCheckedCombos) {
    const cleaned = baseReasons.filter(
      (r) => !r.includes("combo check unavailable") && !r.includes("Fits estimated minimum Bracket 2")
    );
    if (deckCombos) {
      const nTwo = deckCombos.two_card_present_count;
      if (nTwo > 0) {
        level = Math.max(level, 4);
        const examples = deckCombos.present
          .filter((c) => c.n_cards === 2)
          .slice(0, 2)
          .map((c) => `${c.cards.join(" + ")} (${c.result})`)
          .join("; ");
        const extra = nTwo > 2 ? ` (+${nTwo - 2} more)` : "";
        cleaned.push(
          `${nTwo} two-card Spellbook combo${nTwo === 1 ? "" : "s"} detected${examples ? ` (${examples}${extra})` : ""} — intentional two-card combos are Bracket 4+.`
        );
      } else {
        cleaned.push("0 two-card combos detected in Commander Spellbook.");
      }
      if (level === 2) {
        cleaned.push(
          "Fits estimated minimum Bracket 2 (Battlecruiser) based on detected cards; Bracket 1 (Exhibition) depends on theme and table intent."
        );
      }
      return { level, label: labels[level] || `Bracket ${level}`, reasons: cleaned, combosChecked: true };
    }

    if (combosLoading) {
      cleaned.push("Checking Commander Spellbook two-card combos…");
    } else if (combosError) {
      cleaned.push("Commander Spellbook combo check failed — two-card combos were not verified.");
    } else {
      cleaned.push("Commander Spellbook combo check unavailable — two-card combos were not verified.");
    }
    if (level === 2) {
      cleaned.push(
        "Fits estimated minimum Bracket 2 (Battlecruiser) pending combo verification; Bracket 1 (Exhibition) depends on theme and table intent."
      );
    }
    return { level, label: labels[level] || `Bracket ${level}`, reasons: cleaned, combosChecked: false };
  }

  return {
    level,
    label: wasmBr?.label || labels[level] || `Bracket ${level}`,
    reasons: baseReasons,
    combosChecked: true,
  };
}

/** Compact popover for assigning or clearing a Moxfield-style `#Tag` on any card in the deck. */
function CardTagPopoverButton({
  cardName,
  currentTag,
  onSetTag,
  onOpenStart,
}: {
  cardName: string;
  currentTag: string;
  onSetTag: (cardName: string, tag: string) => void;
  onOpenStart?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(currentTag);

  useEffect(() => {
    if (open) setCustom(currentTag);
  }, [open, currentTag]);

  const apply = (tag: string) => {
    onSetTag(cardName, tag.trim());
    setOpen(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) onOpenStart?.();
        setOpen(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          title={currentTag ? `Deck tag: #${currentTag} (click to edit)` : `Assign Moxfield tag to ${cardName}`}
          aria-label={`Edit tag for ${cardName}`}
          onClick={(e) => {
            e.stopPropagation();
            if (e.detail > 0) e.currentTarget.blur();
          }}
          className={cn(
            "h-6 gap-1 px-1.5 text-[11px] font-medium",
            currentTag ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <Tag className="size-3" />
          <span>Tag</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        onClick={(e) => e.stopPropagation()}
        className="w-64 space-y-2.5 p-3 text-xs"
      >
        <div className="font-semibold text-foreground">Tag for {cardName}</div>
        <div className="flex flex-wrap gap-1">
          {QUICK_DECK_TAGS.map((t) => {
            const active = currentTag.toLowerCase() === t.toLowerCase();
            return (
              <Button
                key={t}
                type="button"
                variant={active ? "secondary" : "outline"}
                size="xs"
                onClick={() => apply(active ? "" : t)}
                className="h-6 px-2 text-[11px]"
              >
                {t}
              </Button>
            );
          })}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            apply(custom);
          }}
          className="flex items-center gap-1.5"
        >
          <Input
            value={custom}
            onChange={(e) => setCustom(e.target.value)}
            placeholder="Custom tag (e.g. Blink)"
            className="h-7 flex-1 text-xs"
          />
          <Button type="submit" size="xs" className="h-7 px-2">
            Set
          </Button>
        </form>
        {currentTag && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => apply("")}
            className="h-6 w-full text-[11px] text-muted-foreground"
          >
            Clear custom tag (use auto role)
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Visual Commander Picker popover: replace commander, add Partner/Background, or promote eligible 99 legendaries. */
function CommanderPickerPopover({
  commanders,
  mainboard,
  searchCommanders,
  onUpdateCommanders,
}: {
  commanders: CardHit[];
  mainboard: DeckCardEntry[];
  searchCommanders: (token: string) => Promise<ComboOption[]>;
  onUpdateCommanders: (
    nextCommanders: string[],
    opts?: { moveOldToMainboard?: boolean; cutOffColor?: boolean }
  ) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cutOffColor, setCutOffColor] = useState(false);
  const canAddPartner =
    commanders.length === 1 && Boolean(commanders[0]?.is_partner_capable);
  const [mode, setMode] = useState<"replace" | "partner">("replace");

  useEffect(() => {
    if (open) {
      setQuery("");
      setMode(canAddPartner ? "partner" : "replace");
    }
  }, [open, canAddPartner]);

  const cmdrKeys = useMemo(() => new Set(commanders.map((c) => cardKey(c.name))), [commanders]);
  const eligibleFrom99 = useMemo(
    () =>
      mainboard
        .map((e) => e.card)
        .filter((c) => c.can_be_commander && !cmdrKeys.has(cardKey(c.name)))
        .slice(0, 6),
    [mainboard, cmdrKeys]
  );

  const pickCommander = (name: string) => {
    const clean = name.trim();
    if (!clean) return;
    if (mode === "partner" && commanders.length === 1) {
      onUpdateCommanders([commanders[0].name, clean], { moveOldToMainboard: false, cutOffColor });
    } else {
      onUpdateCommanders([clean], { moveOldToMainboard: !cutOffColor, cutOffColor });
    }
    setOpen(false);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="xs"
          title="Change commander or add a Partner / Background"
          aria-label="Change commander"
          className="h-6 gap-1 rounded-full px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <Crown className="size-3 text-amber-500" />
          <span>Change Commander</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3 p-3.5 text-xs sm:w-96">
        <div className="space-y-0.5">
          <div className="font-semibold text-foreground">Commander Zone</div>
          <p className="text-[11px] text-muted-foreground">
            Replace your commander, add a Partner / Background, or promote an eligible card from your 99.
          </p>
        </div>

        {/* Current commanders */}
        {commanders.length > 0 && (
          <div className="space-y-1.5">
            {commanders.map((c) => (
              <div
                key={c.name}
                className="flex items-center justify-between gap-2 rounded-md border bg-muted/40 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-foreground">{c.name}</div>
                  {c.is_partner_capable && (
                    <span className="text-[10px] text-sky-600 dark:text-sky-400">Partner-capable</span>
                  )}
                </div>
                {commanders.length > 1 && (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        const rest = commanders.filter((x) => x.name !== c.name).map((x) => x.name);
                        onUpdateCommanders(rest, { moveOldToMainboard: true, cutOffColor });
                        setOpen(false);
                      }}
                      className="h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      Move to 99
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        const rest = commanders.filter((x) => x.name !== c.name).map((x) => x.name);
                        onUpdateCommanders(rest, { moveOldToMainboard: false, cutOffColor });
                        setOpen(false);
                      }}
                      className="h-6 px-1.5 text-[11px] text-rose-600 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-400"
                    >
                      Remove
                    </Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Mode selector when 1 commander is present */}
        {commanders.length === 1 && (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={mode === "replace" ? "secondary" : "outline"}
              onClick={() => setMode("replace")}
              className="h-6 flex-1 text-[11px]"
            >
              Replace Commander
            </Button>
            <Button
              type="button"
              size="xs"
              variant={mode === "partner" ? "secondary" : "outline"}
              onClick={() => setMode("partner")}
              className="h-6 flex-1 text-[11px]"
            >
              + Add Partner / BG
            </Button>
          </div>
        )}

        {/* Commander search combobox */}
        <TokenCombobox
          id="commander-picker-input"
          value={query}
          onChange={setQuery}
          onCommit={pickCommander}
          separator=""
          minChars={2}
          debounceMs={70}
          fetchOptions={searchCommanders}
          placeholder={
            mode === "partner" && commanders.length === 1
              ? "Search legal Partner or Background…"
              : "Search any legal Commander…"
          }
          ariaLabel="Search legal commanders"
          inputClassName="h-8 text-xs"
        />

        <label className="flex cursor-pointer items-center gap-2 text-[11px] text-muted-foreground hover:text-foreground">
          <Checkbox
            checked={cutOffColor}
            onCheckedChange={(v) => setCutOffColor(v === true)}
          />
          <span>Auto-cut cards outside new commander&apos;s colors</span>
        </label>

        {/* Quick-promote eligible legendaries from the 99 */}
        {eligibleFrom99.length > 0 && (
          <div className="space-y-1.5 border-t pt-2.5">
            <div className="text-[11px] font-medium text-muted-foreground">
              Promote from your 99 ({mode === "partner" && commanders.length === 1 ? "as Partner" : "replace"})
            </div>
            <div className="flex flex-wrap gap-1">
              {eligibleFrom99.map((c) => (
                <Button
                  key={c.name}
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => pickCommander(c.name)}
                  className="h-6 max-w-full truncate px-2 text-[11px]"
                >
                  {c.name}
                </Button>
              ))}
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Compact Cut → Add live changes diff popover in the Decklist toolbar. */
function DeckChangesPopover({
  diff,
  onResetToBaseline,
}: {
  diff: DeckDiffSummary;
  onResetToBaseline: () => void;
}) {
  const handleCopyChangelog = async () => {
    const txt = formatChangelogText(diff);
    if (txt && (await copyToClipboard(txt))) {
      toast.success("Copied changelog to clipboard!");
    }
  };

  const handleBuyAddedCardmarket = async () => {
    if (!diff.added.length) return;
    await copyToClipboard(formatCardmarketWants(diff.added));
    toast.success(`Copied ${diff.added.length} added card(s) for Cardmarket Wants.`);
    window.open("https://www.cardmarket.com/en/Magic/Wants", "_blank", "noopener,noreferrer");
  };

  const tcgUrl = diff.added.length ? buildTcgplayerMassEntryUrl(diff.added) : "";

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          title="View cards added and cut since loading this deck"
          className="h-8 shrink-0 gap-1.5 px-2.5 text-xs"
        >
          <GitCompareArrows className="size-3.5 text-primary" />
          <span className="font-mono">
            {diff.totalAdded > 0 && (
              <span className="text-emerald-600 dark:text-emerald-400">+{diff.totalAdded}</span>
            )}
            {diff.totalAdded > 0 && diff.totalRemoved > 0 && (
              <span className="mx-1 text-muted-foreground">/</span>
            )}
            {diff.totalRemoved > 0 && (
              <span className="text-rose-600 dark:text-rose-400">−{diff.totalRemoved}</span>
            )}
            {diff.totalAdded === 0 && diff.totalRemoved === 0 && diff.commandersChanged && "Cmdr"}
          </span>
          <span className="hidden sm:inline text-muted-foreground">changes</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 space-y-3 p-3.5 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-semibold text-foreground">Session Changes</span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onResetToBaseline}
            className="h-6 gap-1 px-2 text-[11px] text-muted-foreground hover:text-destructive"
          >
            <RotateCcw className="size-3" />
            Reset
          </Button>
        </div>

        <div className="max-h-60 space-y-2.5 overflow-y-auto pr-1">
          {diff.added.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                Added (+{diff.totalAdded})
              </div>
              <ul className="space-y-0.5 font-mono text-[11px]">
                {diff.added.map((e) => (
                  <li key={e.name} className="truncate text-foreground">
                    <span className="text-emerald-600 dark:text-emerald-400">+ {e.qty}</span> {e.name}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {diff.removed.length > 0 && (
            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-rose-600 dark:text-rose-400">
                Cut (−{diff.totalRemoved})
              </div>
              <ul className="space-y-0.5 font-mono text-[11px]">
                {diff.removed.map((e) => (
                  <li key={e.name} className="truncate text-muted-foreground line-through">
                    <span className="text-rose-600 dark:text-rose-400">− {e.qty}</span> {e.name}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <Separator />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button type="button" variant="secondary" size="xs" onClick={handleCopyChangelog} className="h-7 gap-1 px-2 text-[11px]">
            <Copy className="size-3" />
            Copy Diff
          </Button>
          {diff.added.length > 0 && (
            <>
              <Button type="button" variant="outline" size="xs" onClick={handleBuyAddedCardmarket} className="h-7 gap-1 px-2 text-[11px]">
                <ShoppingCart className="size-3" />
                Cardmarket
              </Button>
              <Button type="button" variant="outline" size="xs" asChild className="h-7 gap-1 px-2 text-[11px]">
                <a href={tcgUrl} target="_blank" rel="noopener noreferrer">
                  TCGplayer
                  <ExternalLink className="size-2.5" />
                </a>
              </Button>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function DeckGapsView({
  activeSection,
  onSectionChange,
  editorOpen,
  onEditorOpenChange: setEditorOpen,
  deckText,
  onDeckTextChange,
  committedDeck,
  deckCombos,
  savedDecks,
  activeDeckId,
  engineReady,
  combosLoading,
  combosError,
  hasCombosManifest,
  onRetryCombos,
  onAnalyze,
  onLoadFile,
  onLoadSample,
  onSelectSavedDeck,
  onDeleteSavedDeck,
  onClearDeck,
  onOpenExport,
  onOpenSampleHand,
  currency,
  onToggleCurrency,
  deckDiff,
  onResetDeckToBaseline,
  onUpdateCommanders,
  onFastFixLegality,
  onBulkRemoveCards,
  onDeduplicateCards,
  onApplyGapQuery,
  onDeckDiscoveryShortcut,
  onDeckEdhrecShortcut,
  onDeckEdhrecTheme,
  onInspectRoleCards,
  onInspectCardHits,
  getRecord,
  onToggleSave,
  onSimilar,
  onAddCardToDeck,
  onRemoveCardFromDeck,
  onSetCardTag,
  onUndoDeckEdit,
  canUndoDeckEdit,
  searchCardNames,
  searchCommanders,
}: DeckGapsViewProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const preview = useCardPreview();

  const [expandedRole, setExpandedRole] = useState<string | null>(null);
  const [showAllOffColor, setShowAllOffColor] = useState(false);
  const [showExtraRoles, setShowExtraRoles] = useState(false);
  const [comboTab, setComboTab] = useState<"present" | "conditional" | "one_card_away">("present");
  const [comboSort, setComboSort] = useState<ComboSortMode>("popularity");
  const [comboFilter, setComboFilter] = useState("");
  const [importGuide, setImportGuide] = useState<ImportGuideId>("moxfield");
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [linkInput, setLinkInput] = useState("");
  const [importingUrl, setImportingUrl] = useState(false);

  const detectedUrl = useMemo(() => detectDeckUrl(deckText), [deckText]);
  const detectedLinkInput = useMemo(() => detectDeckUrl(linkInput), [linkInput]);

  // Decklist editor controls (Moxfield-style Group By + Sort By + Quick Add)
  const [quickAddCard, setQuickAddCard] = useState("");
  const [cardFilter, setCardFilter] = useState("");
  const [groupBy, setGroupBy] = useState<GroupByMode>("tag");
  const [sortBy, setSortBy] = useState<DeckSortMode>("mv_asc");
  const [deckCardView, setDeckCardView] = useState<DeckCardView>("list");

  // Collapse editor automatically whenever a new deck is committed
  useEffect(() => {
    if (committedDeck) {
      setEditorOpen(false);
      setExpandedRole(null);
      setShowAllOffColor(false);
    }
  }, [committedDeck]);

  useEffect(() => {
    if (!deckCombos) return;
    if (deckCombos.present_count > 0) setComboTab("present");
    else if (deckCombos.one_card_away_count > 0) setComboTab("one_card_away");
    else if (deckCombos.conditional_count > 0) setComboTab("conditional");
    else setComboTab("present");
  }, [deckCombos]);

  const isDirty = Boolean(committedDeck && deckText.trim() !== committedDeck.text);

  const handleImportUrl = async (targetUrl?: string) => {
    const raw = (targetUrl ?? (linkInput.trim() || detectedUrl?.url || deckText)).trim();
    if (!raw) return;
    const match = detectDeckUrl(raw);
    if (match && !match.canDirectImport) {
      toast.info(`${match.providerLabel} blocks direct URL imports — copy the exported text list and click Paste & Analyze.`);
      return;
    }
    setImportingUrl(true);
    try {
      if (match?.provider === "scrylens" && match.scrylensFragment) {
        const decoded = await decodeDeckFragment(match.scrylensFragment);
        setExpandedRole(null);
        const errMsg = await onLoadFile(decoded);
        if (!errMsg) {
          setLinkInput("");
          setEditorOpen(false);
          toast.success("Loaded deck from ScryLens share link!");
        }
        return;
      }
      const imported = await fetchDecklistFromUrl(raw);
      setExpandedRole(null);
      const errMsg = await onLoadFile(imported.decklist, undefined, imported.name || undefined);
      if (!errMsg) {
        setLinkInput("");
        setEditorOpen(false);
        toast.success(imported.name ? `Imported "${imported.name}" from Archidekt!` : "Imported deck from Archidekt!");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not import deck URL.");
    } finally {
      setImportingUrl(false);
    }
  };

  const handleAnalyze = async () => {
    if (detectedUrl?.canDirectImport) {
      await handleImportUrl(detectedUrl.url);
      return;
    }
    setExpandedRole(null);
    const errMsg = await onAnalyze();
    if (errMsg && textareaRef.current) {
      const m = /Unparseable decklist line:\s*'(.+)'/.exec(errMsg);
      if (m) {
        const idx = deckText.indexOf(m[1]);
        if (idx >= 0) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(idx, idx + m[1].length);
        }
      }
    } else if (!errMsg) {
      setEditorOpen(false);
    }
  };

  const rep = committedDeck?.report ?? null;
  const deckCards = committedDeck?.cards ?? null;

  const customTagsByCard = useMemo(
    () => (committedDeck ? extractDeckCustomTags(committedDeck.text) : new Map<string, string[]>()),
    [committedDeck]
  );

  const commanderKeySet = useMemo(() => {
    const s = new Set<string>();
    for (const c of deckCards?.commanders || []) s.add(cardKey(c.name));
    for (const nm of rep?.commanders || []) s.add(cardKey(nm));
    return s;
  }, [deckCards, rep]);

  const roleByName = useMemo(() => {
    const map = new Map<string, string>();
    if (!rep) return map;
    for (const r of ROLE_GROUP_PRIORITY) {
      for (const nm of rep.roles[r.key] || []) {
        if (!map.has(nm)) map.set(nm, r.label);
      }
    }
    if (deckCards) {
      for (const entry of deckCards.mainboard) {
        if (!map.has(entry.card.name) && entry.card.functional_tags?.includes("tutor")) {
          map.set(entry.card.name, "Tutors");
        }
      }
    }
    return map;
  }, [rep, deckCards]);

  const effectiveBracket: EffectiveBracketInfo = useMemo(
    () => computeEffectiveBracket(rep, deckCombos, combosLoading, combosError),
    [rep, deckCombos, combosLoading, combosError]
  );

  // Build grouped & sorted decklist for the "Decklist" editor tab (supports Moxfield Tag/Role grouping!)
  const groupedDeckSections = useMemo(() => {
    if (!deckCards || !rep) {
      return { sections: [] as { title: string; count: number; entries: DeckCardEntry[] }[], flatCards: [] as CardHit[] };
    }
    const q = cardFilter.trim().toLowerCase();

    const getTagForCard = (c: CardHit) => resolveDeckCardTag(c, customTagsByCard, roleByName);

    const matchesFilter = (c: CardHit) => {
      if (!q) return true;
      const tag = getTagForCard(c).toLowerCase();
      return (
        c.name.toLowerCase().includes(q) ||
        c.type_line.toLowerCase().includes(q) ||
        c.oracle.toLowerCase().includes(q) ||
        tag.includes(q)
      );
    };

    const buckets = new Map<string, DeckCardEntry[]>();
    const pushTo = (title: string, entry: DeckCardEntry) => {
      const arr = buckets.get(title) || [];
      arr.push(entry);
      buckets.set(title, arr);
    };

    for (const cmdr of deckCards.commanders) {
      if (matchesFilter(cmdr)) {
        pushTo(groupBy === "none" ? "All Cards" : "Commanders", { qty: 1, category: "Commander", card: cmdr });
      }
    }
    for (const entry of deckCards.mainboard) {
      if (!matchesFilter(entry.card)) continue;
      let grp: string;
      if (groupBy === "none") {
        grp = "All Cards";
      } else if (groupBy === "type") {
        grp = primaryTypeGroup(entry.card);
      } else if (groupBy === "mv") {
        grp = mvGroupLabel(entry.card);
      } else if (groupBy === "color") {
        grp = colorGroupLabel(entry.card);
      } else {
        grp = getTagForCard(entry.card);
      }
      pushTo(grp, entry);
    }

    const compareEntries = (a: DeckCardEntry, b: DeckCardEntry): number => {
      if (sortBy === "name") return a.card.name.localeCompare(b.card.name);
      if (sortBy === "mv_desc") return b.card.cmc - a.card.cmc || a.card.name.localeCompare(b.card.name);
      if (sortBy === "edhrec") {
        return (a.card.edhrec_rank ?? 999999) - (b.card.edhrec_rank ?? 999999) || a.card.name.localeCompare(b.card.name);
      }
      if (sortBy === "tag") {
        return getTagForCard(a.card).localeCompare(getTagForCard(b.card)) || a.card.cmc - b.card.cmc || a.card.name.localeCompare(b.card.name);
      }
      if (sortBy === "price_desc") {
        const pa = cardPriceValue(a.card, currency) ?? -1;
        const pb = cardPriceValue(b.card, currency) ?? -1;
        return pb - pa || a.card.name.localeCompare(b.card.name);
      }
      if (sortBy === "price_asc") {
        const pa = cardPriceValue(a.card, currency) ?? 999999;
        const pb = cardPriceValue(b.card, currency) ?? 999999;
        return pa - pb || a.card.name.localeCompare(b.card.name);
      }
      return a.card.cmc - b.card.cmc || a.card.name.localeCompare(b.card.name);
    };

    const order =
      groupBy === "none"
        ? ["All Cards"]
        : groupBy === "type"
        ? TYPE_GROUP_ORDER
        : groupBy === "mv"
        ? MV_GROUP_ORDER
        : groupBy === "color"
        ? COLOR_GROUP_ORDER
        : ["Commanders", ...ROLE_GROUP_PRIORITY.map((r) => r.label), "Tutors", "Synergy & Core", "Lands"];

    const sections: { title: string; count: number; entries: DeckCardEntry[] }[] = [];
    for (const title of order) {
      const entries = buckets.get(title);
      if (!entries || entries.length === 0) continue;
      entries.sort(compareEntries);
      const count = entries.reduce((sum, e) => sum + e.qty, 0);
      sections.push({ title, count, entries });
      buckets.delete(title);
    }
    // Any user-created custom Moxfield #Tags appear cleanly in alphabetical order right before Lands
    const extraTitles = [...buckets.keys()].sort((a, b) => a.localeCompare(b));
    const landsIdx = sections.findIndex((s) => s.title === "Lands");
    for (const title of extraTitles) {
      const entries = buckets.get(title);
      if (!entries || entries.length === 0) continue;
      entries.sort(compareEntries);
      const count = entries.reduce((sum, e) => sum + e.qty, 0);
      if (landsIdx >= 0) sections.splice(landsIdx, 0, { title, count, entries });
      else sections.push({ title, count, entries });
    }

    const flatCards = sections.flatMap((s) => s.entries.map((e) => e.card));
    return { sections, flatCards };
  }, [cardFilter, currency, customTagsByCard, deckCards, groupBy, rep, roleByName, sortBy]);

  // Auto-suggested EDHREC theme chips derived from the deck's strongest functional tags
  const suggestedEdhrecThemes = useMemo(() => {
    if (!rep) return [] as Array<{ slug: string; label: string }>;
    const topTags = new Set(rep.top_functional_tags.slice(0, 18).map((t) => t.tag.toLowerCase()));
    const out: Array<{ slug: string; label: string }> = [];
    for (const entry of TAG_TO_EDHREC_THEME) {
      if (entry.match.some((m) => topTags.has(m))) {
        out.push({ slug: entry.slug, label: entry.label });
        if (out.length >= 4) break;
      }
    }
    return out;
  }, [rep]);

  // Extra non-zero role traits for the collapsible "More traits" section
  const extraNonZeroRoles = useMemo(() => {
    if (!rep) return [];
    const primaryKeys = new Set(
      ROLE_TARGETS.filter((t) => !t.blueOnly || rep.color_identity.includes("U")).map((t) => t.key)
    );
    return Object.entries(rep.role_counts)
      .filter(([k, cnt]) => !primaryKeys.has(k as (typeof ROLE_TARGETS)[number]["key"]) && cnt > 0)
      .sort((a, b) => b[1] - a[1]);
  }, [rep]);

  const handlePasteAndAnalyze = async () => {
    try {
      if (!navigator.clipboard || !navigator.clipboard.readText) {
        toast.info("Press Ctrl+V / Cmd+V in the box below, then click Analyze Deck.");
        textareaRef.current?.focus();
        return;
      }
      const clip = (await navigator.clipboard.readText()).trim();
      if (!clip) {
        toast.error("Your clipboard is empty. Copy a decklist from Moxfield or Archidekt first.");
        return;
      }
      const urlMatch = detectDeckUrl(clip);
      if (urlMatch) {
        onDeckTextChange(clip);
        if (urlMatch.canDirectImport) {
          await handleImportUrl(urlMatch.url);
          return;
        }
        toast.info("That's a deck URL — copy the exported card list text instead, then click Paste & Analyze.");
        return;
      }
      setExpandedRole(null);
      const errMsg = await onLoadFile(clip);
      if (!errMsg) {
        setEditorOpen(false);
      }
    } catch {
      toast.info("Clipboard permission was blocked — press Ctrl+V / Cmd+V in the box below.");
      textareaRef.current?.focus();
    }
  };

  const handleDroppedFile = async (file: File) => {
    const txt = await file.text();
    setExpandedRole(null);
    const errMsg = await onLoadFile(txt, file.name);
    if (errMsg && textareaRef.current) {
      const m = /Unparseable decklist line:\s*'(.+)'/.exec(errMsg);
      if (m) {
        const idx = txt.indexOf(m[1]);
        if (idx >= 0) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(idx, idx + m[1].length);
        }
      }
    } else if (!errMsg) {
      setEditorOpen(false);
    }
  };

  const hiddenFileInput = (
    <input
      ref={fileRef}
      type="file"
      accept=".txt,.csv,.json,.dck,.dec,.cod"
      className="hidden"
      onChange={async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        e.target.value = "";
        await handleDroppedFile(f);
      }}
    />
  );

  const activeUrlNotice =
    detectedLinkInput && !detectedLinkInput.canDirectImport
      ? detectedLinkInput
      : detectedUrl;

  const urlHelperBanner = activeUrlNotice ? (
    activeUrlNotice.canDirectImport ? (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
        <div className="space-y-0.5">
          <div className="font-semibold text-emerald-700 dark:text-emerald-300">
            {activeUrlNotice.provider === "scrylens"
              ? "ScryLens share link detected — ready to decode locally"
              : `Public ${activeUrlNotice.providerLabel} deck detected — ready to import directly`}
          </div>
          <p className="text-muted-foreground">{activeUrlNotice.steps}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            disabled={!engineReady || importingUrl}
            onClick={() => handleImportUrl(activeUrlNotice.url)}
            className="h-8 gap-1.5 text-xs"
          >
            {importingUrl ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
            {importingUrl ? "Importing…" : "Import & Analyze"}
          </Button>
          {activeUrlNotice.provider !== "scrylens" && (
            <Button type="button" variant="outline" size="sm" asChild className="h-8 gap-1 text-xs">
              <a href={activeUrlNotice.url} target="_blank" rel="noopener noreferrer">
                Open
                <ExternalLink className="size-3" />
              </a>
            </Button>
          )}
        </div>
      </div>
    ) : (
      <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs">
        <div className="flex items-start gap-2 text-amber-800 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <div className="font-semibold">
              Detected {activeUrlNotice.providerLabel} link — export &amp; paste the card list instead
            </div>
            <p className="text-muted-foreground">{activeUrlNotice.reason}</p>
            <p className="text-foreground">{activeUrlNotice.steps}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 pl-6">
          <Button type="button" variant="outline" size="sm" asChild className="h-7 gap-1 text-xs">
            <a href={activeUrlNotice.url} target="_blank" rel="noopener noreferrer">
              Open on {activeUrlNotice.providerLabel}
              <ExternalLink className="size-3" />
            </a>
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={handlePasteAndAnalyze} className="h-7 gap-1 text-xs">
            <ClipboardPaste className="size-3" />
            Paste &amp; Analyze
          </Button>
        </div>
      </div>
    )
  ) : null;

  const importLinkBar = (
    <div className="space-y-2.5">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          handleImportUrl(linkInput);
        }}
        className="flex flex-col gap-2 sm:flex-row"
      >
        <div className="relative flex-1">
          <Link2 className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="url"
            value={linkInput}
            onChange={(e) => setLinkInput(e.target.value)}
            placeholder="Import from link: https://archidekt.com/decks/… or ScryLens #deck=… share link"
            aria-label="Import deck from Archidekt or ScryLens link"
            className="h-9 pl-9 pr-8 text-xs sm:text-sm"
          />
          {linkInput && (
            <button
              type="button"
              aria-label="Clear deck link"
              onClick={() => setLinkInput("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          )}
        </div>
        <Button
          type="submit"
          variant={detectedLinkInput?.canDirectImport ? "default" : "secondary"}
          size="sm"
          disabled={
            !engineReady ||
            importingUrl ||
            !linkInput.trim() ||
            Boolean(detectedLinkInput && !detectedLinkInput.canDirectImport)
          }
          className="h-9 shrink-0 gap-1.5 px-4 text-xs"
        >
          {importingUrl ? <Loader2 className="size-3.5 animate-spin" /> : <Link2 className="size-3.5" />}
          {importingUrl ? "Importing…" : "Import Link"}
        </Button>
      </form>
      {urlHelperBanner}
      <div className="flex items-center gap-3 text-[11px] uppercase tracking-wider text-muted-foreground/80">
        <div className="h-px flex-1 bg-border" />
        <span>or paste / drop a decklist</span>
        <div className="h-px flex-1 bg-border" />
      </div>
    </div>
  );

  const savedDecksStrip =
    savedDecks.length > 0 ? (
      <div className="flex flex-wrap items-center gap-1.5 rounded-lg border bg-card/60 px-3 py-2 text-xs">
        <span className="mr-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
          My Decks ({savedDecks.length})
        </span>
        {savedDecks.map((d) => {
          const isCurrent = Boolean(rep && activeDeckId === d.id);
          const shortTitle =
            d.commanders.length > 0
              ? d.commanders.map((c) => c.split(",")[0].split(" // ")[0]).join(" + ")
              : d.title;
          return (
            <div
              key={d.id}
              className={cn(
                "inline-flex items-center rounded-full border text-xs transition-colors",
                isCurrent
                  ? "border-primary/60 bg-primary/15 text-foreground"
                  : "border-border bg-secondary/40 text-muted-foreground hover:border-ring/60 hover:text-foreground"
              )}
            >
              <button
                type="button"
                disabled={!engineReady}
                onClick={() => onSelectSavedDeck(d)}
                title={`${d.title} · ${d.cardCount} cards`}
                className="inline-flex items-center gap-1.5 py-1 pl-2.5 pr-1.5 font-medium disabled:opacity-60"
              >
                <span className="max-w-[180px] truncate">{shortTitle}</span>
                {d.colorIdentity && (
                  <ManaSymbols
                    text={d.colorIdentity
                      .split("")
                      .map((c) => `{${c}}`)
                      .join("")}
                    className="text-[11px]"
                  />
                )}
              </button>
              <button
                type="button"
                aria-label={`Delete saved deck ${d.title}`}
                title={`Remove ${d.title} from saved decks`}
                onClick={(e) => {
                  e.stopPropagation();
                  onDeleteSavedDeck(d.id);
                }}
                className="rounded-r-full py-1 pl-0.5 pr-2 text-muted-foreground/70 hover:text-destructive"
              >
                <X className="size-3" />
              </button>
            </div>
          );
        })}
        {rep && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              onDeckTextChange("");
              setEditorOpen(true);
            }}
            className="ml-auto h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            + Import Another
          </Button>
        )}
      </div>
    ) : null;

  const totalManaSources = rep ? rep.composition.lands + rep.composition.mdfc_lands : 0;
  const legalitySummary = useMemo(
    () =>
      rep
        ? parseLegalitySummary(rep.legality_issues, rep.missing_from_oracle, rep.color_identity, rep.commanders)
        : parseLegalitySummary([], [], ""),
    [rep]
  );
  const hasLegalityIssues = legalitySummary.totalIssues > 0;
  const commanderShortNames = rep
    ? rep.commanders.map((c) => c.split(",")[0].split(" // ")[0]).join(" / ")
    : "";

  const activeGuide = IMPORT_GUIDES.find((g) => g.id === importGuide) ?? IMPORT_GUIDES[0];

  // LANDING GATE: Focused vertical entry point — load a Commander deck to unlock the full Deck Studio
  if (!rep) {
    return (
      <div className="mx-auto w-full max-w-4xl space-y-5 py-2 sm:py-6">
        {hiddenFileInput}

        <div className="space-y-2.5 text-center">
          <h1 className="text-2xl font-extrabold tracking-tight text-foreground sm:text-3xl">
            Upgrade Your Commander Deck
          </h1>
          <p className="mx-auto max-w-2xl text-sm text-muted-foreground">
            Load your 100-card list to audit your Commander Bracket, uncover every combo, and find deck-specific upgrades powered by ScryLens AI.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1 text-[11px] text-muted-foreground">
            <Badge variant="secondary" className="gap-1 font-normal">
              <Sparkles className="size-3 text-primary" />
              ScryLens AI
            </Badge>
            <Badge variant="secondary" className="gap-1 font-normal">
              <Zap className="size-3 text-amber-500" />
              131k Spellbook Combos
            </Badge>
            <Badge variant="secondary" className="font-normal">
              Dec 2026 Brackets
            </Badge>
            <Badge variant="secondary" className="font-normal">
              100% Local in Browser
            </Badge>
          </div>
        </div>

        {savedDecksStrip}

        <Card
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFile(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDraggingFile(false);
            }
          }}
          onDrop={async (e) => {
            e.preventDefault();
            setIsDraggingFile(false);
            const f = e.dataTransfer.files?.[0];
            if (f) await handleDroppedFile(f);
          }}
          className={cn(
            "relative transition-colors",
            isDraggingFile && "border-primary ring-2 ring-primary/30"
          )}
        >
          {isDraggingFile && (
            <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-xl bg-background/90 backdrop-blur-xs">
              <Upload className="size-7 text-primary" />
              <p className="text-sm font-semibold">Drop decklist file to analyze</p>
              <p className="text-xs text-muted-foreground">Supports .txt, .csv (Moxfield/Archidekt/ManaBox), .json, .dec, .dck, .cod</p>
            </div>
          )}

          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle className="text-lg">Load Your Decklist</CardTitle>
                <CardDescription className="mt-0.5 text-xs sm:text-sm">
                  Paste from Moxfield, Archidekt (text or public URL), ManaBox, MTGA/MTGO, or drop any deck file.
                </CardDescription>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="default" size="sm" disabled={!engineReady} onClick={handlePasteAndAnalyze} className="gap-1.5">
                  <ClipboardPaste className="size-3.5" />
                  Paste &amp; Analyze
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!engineReady}
                  onClick={() => fileRef.current?.click()}
                  className="gap-1.5"
                >
                  <FileUp className="size-3.5" />
                  Load File / CSV
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={!engineReady}
                  onClick={onLoadSample}
                  className="gap-1.5"
                >
                  <Layers className="size-3.5" />
                  {engineReady ? "Try Sample Deck" : "Loading…"}
                </Button>
              </div>
            </div>
          </CardHeader>

          <CardContent className="space-y-3">
            {importLinkBar}

            {/* Compact site-specific import helper pills */}
            <div className="rounded-lg border bg-muted/25 p-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-muted-foreground">Import from:</span>
                {IMPORT_GUIDES.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setImportGuide(g.id)}
                    className={cn(
                      "rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors",
                      importGuide === g.id
                        ? "border-primary/50 bg-primary/15 text-foreground"
                        : "border-transparent bg-background/70 text-muted-foreground hover:border-border hover:text-foreground"
                    )}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-xs text-muted-foreground">{activeGuide.tip}</p>
            </div>

            <Textarea
              ref={textareaRef}
              rows={9}
              value={deckText}
              onChange={(e) => onDeckTextChange(e.target.value)}
              placeholder={"Paste a decklist or public Archidekt URL (https://archidekt.com/decks/…)\n\nCommander\n1 Kaalia of the Vast\n\nDeck\n1 Sol Ring\n1 Arcane Signet"}
              aria-label="Commander decklist text"
              className="h-52 max-h-80 resize-y overflow-y-auto font-mono text-xs leading-relaxed [field-sizing:fixed]"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={handleAnalyze}
                disabled={!engineReady || importingUrl || Boolean(detectedUrl && !detectedUrl.canDirectImport)}
                size="sm"
                className="px-5"
              >
                {importingUrl
                  ? "Importing…"
                  : detectedUrl?.canDirectImport
                  ? "Import & Analyze"
                  : engineReady
                  ? "Analyze Deck"
                  : "Loading cards…"}
              </Button>
              <span className="text-[11px] text-muted-foreground">
                Tip: Drag &amp; drop any <code>.txt</code>, <code>.csv</code>, or <code>.json</code> export directly onto this box.
              </span>
              {deckText && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={onClearDeck}
                  className="ml-auto gap-1 text-muted-foreground"
                >
                  <Trash2 className="size-3.5" />
                  Clear
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {hiddenFileInput}
      {savedDecksStrip}

      {/* Collapsible Edit Deck Drawer Card (hidden by default once loaded!) */}
      {editorOpen && (
        <Card
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingFile(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDraggingFile(false);
            }
          }}
          onDrop={async (e) => {
            e.preventDefault();
            setIsDraggingFile(false);
            const f = e.dataTransfer.files?.[0];
            if (f) await handleDroppedFile(f);
          }}
          className={cn("relative border-ring/50", isDraggingFile && "border-primary ring-2 ring-primary/30")}
        >
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-3">
            <div>
              <CardTitle className="text-base">Edit or Import New Decklist</CardTitle>
              <CardDescription className="text-xs">
                Paste from Moxfield, Archidekt, ManaBox, MTGO, Arena, or drop a .txt / .csv / .json file.
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" variant="secondary" size="sm" onClick={handlePasteAndAnalyze} className="h-7 gap-1 text-xs">
                <ClipboardPaste className="size-3.5" />
                Paste &amp; Analyze
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={() => fileRef.current?.click()} className="h-7 gap-1 text-xs">
                <FileUp className="size-3.5" />
                File / CSV
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={onLoadSample} className="h-7 gap-1 text-xs">
                <Layers className="size-3.5" />
                Sample
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Close deck editor"
                onClick={() => setEditorOpen(false)}
                className="size-7"
              >
                <X className="size-4" />
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            {importLinkBar}
            {isDirty && !detectedUrl && (
              <div className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="size-3.5 shrink-0" />
                Decklist edited — click Update Deck to refresh.
              </div>
            )}
            <Textarea
              ref={textareaRef}
              rows={9}
              value={deckText}
              onChange={(e) => onDeckTextChange(e.target.value)}
              aria-label="Commander decklist text"
              className="h-52 max-h-80 resize-y overflow-y-auto font-mono text-xs leading-relaxed [field-sizing:fixed]"
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                onClick={handleAnalyze}
                disabled={!engineReady || importingUrl || Boolean(detectedUrl && !detectedUrl.canDirectImport)}
                size="sm"
              >
                {importingUrl ? "Importing…" : detectedUrl?.canDirectImport ? "Import & Update" : "Update Deck"}
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => setEditorOpen(false)}>
                Cancel
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setExpandedRole(null);
                  setEditorOpen(false);
                  onClearDeck();
                }}
                className="ml-auto gap-1 text-destructive hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
                Remove Deck
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* HERO DECK HEADER */}
      <Card className="overflow-hidden">
        <CardContent className="space-y-4 p-4 sm:p-5">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
            {/* Left: Commander Art + Title + Status Badges */}
            <div className="flex items-start gap-3.5">
              {deckCards && deckCards.commanders.length > 0 && (
                <div className="flex shrink-0 -space-x-4">
                  {deckCards.commanders.map((cmdr, i) => (
                    <button
                      key={cmdr.name}
                      type="button"
                      onClick={(e) => {
                        preview?.hidePreview();
                        onInspectCardHits(deckCards.commanders, i, e.currentTarget);
                      }}
                      onPointerEnter={(e) => {
                        if (e.pointerType !== "touch") {
                          preview?.showPreview(cmdr.name, e.currentTarget.getBoundingClientRect(), cmdr.image_url);
                        }
                      }}
                      onPointerLeave={() => preview?.hidePreview()}
                      title={`Inspect ${cmdr.name}`}
                      className="mtg-card-radius relative aspect-[488/680] w-16 overflow-hidden border border-border/80 bg-[#14110f] shadow-md transition-transform hover:z-10 hover:scale-105 sm:w-[74px]"
                    >
                      <CardArtworkImg
                        src={cmdr.image_url ? smallImageUrl(cmdr.image_url) || cmdr.image_url : null}
                        alt={cmdr.name}
                        loading="eager"
                        imgClassName="h-full w-full scale-[1.015] object-cover"
                        fallback={
                          <span className="flex h-full w-full items-center justify-center bg-muted p-1 text-center text-[10px] font-medium">
                            {cmdr.name}
                          </span>
                        }
                      />
                    </button>
                  ))}
                </div>
              )}

              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="flex flex-wrap items-center gap-1.5 text-xl font-bold tracking-tight text-foreground sm:text-2xl">
                    {rep.commanders.length > 0
                      ? rep.commanders.map((cmdrName, ci) => {
                          const cmdrHit = deckCards?.commanders.find((c) => c.name === cmdrName);
                          return (
                            <span key={cmdrName} className="inline-flex items-center gap-1.5">
                              {ci > 0 && <span className="text-muted-foreground">+</span>}
                              <CardName
                                name={cmdrName}
                                imageUrl={cmdrHit?.image_url}
                                onInspect={() => {
                                  if (deckCards && cmdrHit) {
                                    const idx = deckCards.commanders.indexOf(cmdrHit);
                                    onInspectCardHits(deckCards.commanders, Math.max(0, idx), null);
                                  } else {
                                    onInspectRoleCards(rep.commanders, ci, null);
                                  }
                                }}
                                className="font-bold"
                              />
                            </span>
                          );
                        })
                      : "Commander Deck"}
                  </h1>
                  <ManaSymbols
                    text={rep.color_identity.split("").map((c) => `{${c}}`).join("")}
                    className="text-base"
                  />
                </div>

                {/* Concise status pills (full Bracket & Game Changer details live once in Overview Bracket card! Opus 3.4) */}
                <div className="flex flex-wrap items-center gap-1.5">
                  {hasLegalityIssues ? (
                    <button
                      type="button"
                      onClick={() => {
                        document.getElementById("legality-issues-card")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                      }}
                      title="Jump to legality breakdown and fast-fix actions"
                      className="cursor-pointer focus-visible:outline-none"
                    >
                      <ToneBadge tone="rose" className="gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium hover:bg-rose-500/25">
                        <AlertTriangle className="size-3" />
                        {legalitySummary.offColorCards.length > 0 && legalitySummary.totalIssues > 1
                          ? `${legalitySummary.offColorCards.length} Off-Color · ${legalitySummary.totalIssues} Issues`
                          : `${legalitySummary.totalIssues} Legality ${legalitySummary.totalIssues === 1 ? "Issue" : "Issues"}`}
                      </ToneBadge>
                    </button>
                  ) : (
                    <ToneBadge tone="emerald" className="gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium">
                      <CheckCircle2 className="size-3" />
                      Legal {rep.composition.total}-Card Deck
                    </ToneBadge>
                  )}

                  <BracketBadge
                    level={effectiveBracket.level}
                    label={effectiveBracket.label}
                    title={effectiveBracket.reasons.join(" ")}
                  />

                  {(() => {
                    const totalVal =
                      currency === "usd"
                        ? rep.composition.total_price_usd || 0
                        : rep.composition.total_price_eur || 0;
                    const priced = rep.composition.priced_cards || 0;
                    if (totalVal <= 0 || priced === 0) return null;
                    return (
                      <button
                        type="button"
                        onClick={onToggleCurrency}
                        title={`Estimated deck value (${priced}/${rep.composition.total} cards priced in ${currency.toUpperCase()}) · Click to switch EUR / USD`}
                        className="inline-flex cursor-pointer items-center rounded-full border border-border bg-secondary/70 px-2.5 py-0.5 font-mono text-xs font-medium text-foreground transition-colors hover:border-ring hover:bg-secondary"
                      >
                        ~{formatCurrencyAmount(totalVal, currency, { wholeIfLarge: true })}
                      </button>
                    );
                  })()}

                  {deckCards && (
                    <CommanderPickerPopover
                      commanders={deckCards.commanders}
                      mainboard={deckCards.mainboard}
                      searchCommanders={searchCommanders}
                      onUpdateCommanders={onUpdateCommanders}
                    />
                  )}

                  {!effectiveBracket.combosChecked && hasCombosManifest && (
                    <ToneBadge tone="neutral" className="rounded-full px-2 py-0.5 text-[11px] font-normal text-muted-foreground">
                      {combosLoading ? "Checking combos…" : "Combos unverified"}
                    </ToneBadge>
                  )}
                </div>
              </div>
            </div>

            {/* Right: Clean Primary Actions */}
            <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
              <Button
                type="button"
                size="sm"
                onClick={() => onDeckDiscoveryShortcut("rrf", false)}
                className="gap-1.5"
              >
                <Sparkles className="size-3.5" />
                Find Upgrades
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!deckCards || deckCards.mainboard.length < 7}
                onClick={onOpenSampleHand}
                title="Draw a sample opening hand and practice London mulligans"
                className="gap-1.5"
              >
                <Dices className="size-3.5" />
                Sample Hand
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={onOpenExport} className="gap-1.5">
                <Download className="size-3.5" />
                Export
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setEditorOpen(!editorOpen)}
                className="gap-1.5"
              >
                <Pencil className="size-3.5" />
                Edit Text
              </Button>
            </div>
          </div>

          {/* 4 Scannable Stat Tiles (shown on Overview so Decklist & Combos stay focused and high up!) */}
          {activeSection === "overview" && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-lg border bg-secondary/35 px-3 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Mana Sources</p>
                <p className="mt-0.5 text-lg font-bold text-foreground">{totalManaSources}</p>
                <p className="text-xs text-muted-foreground">
                  {rep.composition.lands} lands{rep.composition.mdfc_lands > 0 ? ` + ${rep.composition.mdfc_lands} MDFCs` : ""}
                </p>
              </div>
              <div className="rounded-lg border bg-secondary/35 px-3 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Avg Mana Cost</p>
                <p className="mt-0.5 text-lg font-bold text-foreground">{rep.composition.avg_mv_nonland}</p>
                <p className="text-xs text-muted-foreground">nonland spells</p>
              </div>
              <div className="rounded-lg border bg-secondary/35 px-3 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Card Split</p>
                <p className="mt-0.5 text-lg font-bold text-foreground">
                  {rep.composition.creatures} <span className="text-sm font-normal text-muted-foreground">/</span> {rep.composition.noncreatures}
                </p>
                <p className="text-xs text-muted-foreground">creatures / noncreatures</p>
              </div>
              <button
                type="button"
                disabled={!hasCombosManifest}
                onClick={() => hasCombosManifest && onSectionChange("combos")}
                className={cn(
                  "rounded-lg border bg-secondary/35 px-3 py-2.5 text-left transition-colors",
                  hasCombosManifest ? "hover:border-ring" : "cursor-default opacity-70"
                )}
              >
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Combos</p>
                <p className="mt-0.5 text-lg font-bold text-foreground">
                  {!hasCombosManifest ? "N/A" : combosLoading ? "…" : deckCombos ? deckCombos.present_count : "—"}
                </p>
                <p className="text-xs text-muted-foreground">
                  {!hasCombosManifest
                    ? "combo pack unavailable"
                    : combosLoading
                      ? "checking…"
                      : deckCombos
                        ? `${deckCombos.one_card_away_count} one card away`
                        : "click to inspect"}
                </p>
              </button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Grouped, Human-Readable Legality Panel with 1-Click Fast Fixes */}
      {hasLegalityIssues && (
        <Card id="legality-issues-card" className="border-rose-500/40 bg-rose-500/[0.06]">
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <AlertTriangle className="size-4 shrink-0 text-rose-600 dark:text-rose-400" />
                  <h2 className="text-sm font-semibold text-foreground">
                    Deck Legality ({legalitySummary.totalIssues} {legalitySummary.totalIssues === 1 ? "issue" : "issues"})
                  </h2>
                </div>
                <p className="text-xs text-muted-foreground">
                  {legalitySummary.offColorCards.length > 0
                    ? `Commander rules restrict all 99 cards to your commander's color identity (${rep.color_identity || "Colorless"}). Changing commanders changed allowed colors — cut the off-color cards below, then fill open slots with upgrades.`
                    : legalitySummary.deckSize && legalitySummary.deckSize.diff < 0
                    ? `Your deck is ${Math.abs(legalitySummary.deckSize.diff)} card${Math.abs(legalitySummary.deckSize.diff) === 1 ? "" : "s"} short of 100 — use Find Upgrades to fill open slots in your commander's colors.`
                    : "Review the Commander format violations below or apply a 1-click fast fix (with Undo)."}
                </p>
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {legalitySummary.fixableCount > 0 && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => onFastFixLegality(legalitySummary)}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Wand2 className="size-3.5" />
                    {legalitySummary.offColorCards.length === legalitySummary.fixableCount
                      ? `Fast Fix: Cut ${legalitySummary.offColorCards.length} Off-Color`
                      : `Fast Fix (${legalitySummary.fixableCount})`}
                  </Button>
                )}
                {legalitySummary.deckSize && legalitySummary.deckSize.diff < 0 && legalitySummary.offColorCards.length === 0 && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => onDeckDiscoveryShortcut("rrf", false)}
                    className="h-8 gap-1.5 text-xs"
                  >
                    <Sparkles className="size-3.5" />
                    Fill {Math.abs(legalitySummary.deckSize.diff)} Open Slots
                  </Button>
                )}
              </div>
            </div>

            <div className="divide-y divide-border/70 rounded-lg border border-border/70 bg-background/60">
              {/* 1. Off-Color Cards Bucket */}
              {legalitySummary.offColorCards.length > 0 && (
                <div className="space-y-2 p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <ToneBadge tone="rose" className="px-1.5 py-0.5 text-[10px] font-semibold">
                        {legalitySummary.offColorCards.length} Off-Color
                      </ToneBadge>
                      <span className="font-medium text-foreground">
                        Cards outside commander color identity
                      </span>
                      <ManaSymbols
                        text={(rep.color_identity || "C").split("").map((c) => `{${c}}`).join("")}
                        className="text-xs"
                      />
                    </div>
                    <div className="flex items-center gap-1.5">
                      {legalitySummary.offColorCards.length > 6 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setShowAllOffColor((v) => !v)}
                          className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                        >
                          {showAllOffColor ? "Hide list" : `Show all ${legalitySummary.offColorCards.length}`}
                          {showAllOffColor ? <ChevronUp className="size-3" /> : <ChevronDown className="size-3" />}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() =>
                          onBulkRemoveCards(
                            legalitySummary.offColorCards,
                            `Cut ${legalitySummary.offColorCards.length} off-color card${legalitySummary.offColorCards.length === 1 ? "" : "s"}`
                          )
                        }
                        className="h-7 gap-1 border-rose-500/45 px-2.5 text-xs text-rose-700 hover:bg-rose-500/15 hover:text-rose-800 dark:text-rose-300"
                      >
                        <Trash2 className="size-3" />
                        Cut {legalitySummary.offColorCards.length} Off-Color
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs">
                    {(showAllOffColor
                      ? legalitySummary.offColorCards
                      : legalitySummary.offColorCards.slice(0, 6)
                    ).map((nm, idx) => (
                      <Badge key={nm} variant="outline" className="h-5 rounded-md px-2 text-[11px] font-normal">
                        <CardName
                          name={nm}
                          onInspect={() => onInspectRoleCards(legalitySummary.offColorCards, idx, null)}
                        />
                      </Badge>
                    ))}
                    {!showAllOffColor && legalitySummary.offColorCards.length > 6 && (
                      <button
                        type="button"
                        onClick={() => setShowAllOffColor(true)}
                        className="rounded-md px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                      >
                        +{legalitySummary.offColorCards.length - 6} more…
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* 2. Banned / Non-Commander-Legal Bucket */}
              {legalitySummary.nonLegalCards.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <ToneBadge tone="rose" className="px-1.5 py-0.5 text-[10px] font-semibold">
                      {legalitySummary.nonLegalCards.length} Not Legal
                    </ToneBadge>
                    <span className="font-medium text-foreground">Banned or non-Commander-legal:</span>
                    {legalitySummary.nonLegalCards.map((nm) => (
                      <Badge key={nm} variant="outline" className="h-5 px-2 text-[11px] font-normal">
                        {nm}
                      </Badge>
                    ))}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      onBulkRemoveCards(
                        legalitySummary.nonLegalCards,
                        `Removed ${legalitySummary.nonLegalCards.length} non-legal card${legalitySummary.nonLegalCards.length === 1 ? "" : "s"}`
                      )
                    }
                    className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                  >
                    <Trash2 className="size-3" />
                    Remove Illegal
                  </Button>
                </div>
              )}

              {/* 3. Duplicate Non-Basic Bucket */}
              {legalitySummary.duplicates.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <ToneBadge tone="amber" className="px-1.5 py-0.5 text-[10px] font-semibold">
                      {legalitySummary.duplicates.length} Duplicate{legalitySummary.duplicates.length === 1 ? "" : "s"}
                    </ToneBadge>
                    <span className="font-medium text-foreground">Singleton violation (max 1 copy):</span>
                    {legalitySummary.duplicates.map((d) => (
                      <Badge key={d.name} variant="outline" className="h-5 px-2 font-mono text-[11px] font-normal">
                        {d.qty}× {d.name}
                      </Badge>
                    ))}
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => onDeduplicateCards(legalitySummary.duplicates.map((d) => d.name))}
                    className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                  >
                    Keep 1× Each
                  </Button>
                </div>
              )}

              {/* 4. Unrecognized Cards Bucket */}
              {legalitySummary.missingCards.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                    <ToneBadge tone="amber" className="px-1.5 py-0.5 text-[10px] font-semibold">
                      {legalitySummary.missingCards.length} Unrecognized
                    </ToneBadge>
                    <span className="text-muted-foreground">
                      {legalitySummary.missingCards.join(", ")}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => setEditorOpen(true)}
                      className="h-7 px-2 text-xs"
                    >
                      Edit Text
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() =>
                        onBulkRemoveCards(
                          legalitySummary.missingCards,
                          `Removed ${legalitySummary.missingCards.length} unrecognized card${legalitySummary.missingCards.length === 1 ? "" : "s"}`
                        )
                      }
                      className="h-7 gap-1 px-2.5 text-xs"
                    >
                      Remove
                    </Button>
                  </div>
                </div>
              )}

              {/* 5. Commander Pairing / Eligibility Bucket */}
              {legalitySummary.commanderIssues.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5 font-medium text-foreground">
                      <ToneBadge tone="rose" className="px-1.5 py-0.5 text-[10px] font-semibold">
                        Commander
                      </ToneBadge>
                      <span>{legalitySummary.commanderIssues.join(" · ")}</span>
                    </div>
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    Use <strong>Change Commander</strong> above to fix.
                  </span>
                </div>
              )}

              {/* 6. Deck Size (Over / Under 100) */}
              {legalitySummary.deckSize && (
                <div className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <ToneBadge tone="amber" className="px-1.5 py-0.5 font-mono text-[10px] font-semibold">
                      {legalitySummary.deckSize.total} / 100
                    </ToneBadge>
                    <span className="text-foreground">
                      {legalitySummary.deckSize.diff > 0
                        ? `${legalitySummary.deckSize.diff} card${legalitySummary.deckSize.diff === 1 ? "" : "s"} over the 100-card Commander limit.`
                        : `${Math.abs(legalitySummary.deckSize.diff)} open slot${Math.abs(legalitySummary.deckSize.diff) === 1 ? "" : "s"} remaining to reach 100 cards.`}
                    </span>
                  </div>
                  {legalitySummary.deckSize.diff < 0 ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => onDeckDiscoveryShortcut("rrf", false)}
                      className="h-7 shrink-0 gap-1 px-2.5 text-xs"
                    >
                      <Sparkles className="size-3" />
                      Find Upgrades to Fill
                    </Button>
                  ) : activeSection !== "cards" ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onSectionChange("cards")}
                      className="h-7 shrink-0 px-2.5 text-xs"
                    >
                      Open Decklist to Cut
                    </Button>
                  ) : null}
                </div>
              )}

              {/* Fallback any uncategorized issues */}
              {legalitySummary.otherIssues.map((iss, i) => (
                <div key={i} className="p-3 text-xs text-rose-700 dark:text-rose-300">
                  • {iss}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}

      {/* SECTION 1: OVERVIEW */}
      {activeSection === "overview" && (
        <div className="space-y-4">
          {/* Estimated Commander Bracket + Clear Justification (single unified card with hoverable Game Changers) */}
          <Card>
            <CardContent className="space-y-2.5 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">Estimated Minimum Bracket:</span>
                  <BracketBadge level={effectiveBracket.level} label={effectiveBracket.label} />
                </div>
                <span className="text-[11px] text-muted-foreground">
                  Dec 2026 Brackets · Game Changers, Permanent Fast Mana, MLD, extra turns{effectiveBracket.combosChecked ? " & Spellbook 2-card combos" : ""}
                </span>
              </div>
              {rep.composition.game_changers.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="font-medium text-muted-foreground">
                    Game Changers ({rep.composition.game_changers_count}):
                  </span>
                  {rep.composition.game_changers.map((gc, idx) => (
                    <CardSignalBadge
                      key={gc}
                      tone="gameChanger"
                      appearance="surface"
                      className="h-5 rounded-full px-2 text-[11px] font-medium"
                    >
                      <CardName
                        name={gc}
                        onInspect={() => onInspectRoleCards(rep.composition.game_changers, idx, null)}
                      />
                    </CardSignalBadge>
                  ))}
                </div>
              )}
              <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                {effectiveBracket.reasons.map((reason, idx) => (
                  <li key={idx} className="leading-relaxed">
                    {reason}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>

          {/* Mana Curve + Color Breakdown */}
          <Card>
            <CardContent className="grid grid-cols-1 gap-6 p-5 md:grid-cols-[1.4fr_1fr]">
              <div>
                <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Mana Curve (Nonland Cards)
                </p>
                <div className="flex h-28 items-end gap-3">
                  {(["0-1", "2", "3", "4", "5", "6+"] as const).map((bucket) => {
                    const cnt = rep.composition.curve[bucket] || 0;
                    const maxC = Math.max(
                      1,
                      ...["0-1", "2", "3", "4", "5", "6+"].map((b) => rep.composition.curve[b] || 0)
                    );
                    const px = Math.max(6, Math.round((cnt / maxC) * 76));
                    return (
                      <div key={bucket} className="flex flex-1 flex-col items-center gap-1.5">
                        <span className="text-xs font-semibold text-foreground">{cnt}</span>
                        <div className="w-full max-w-11 rounded-t-md bg-primary/85" style={{ height: `${px}px` }} />
                        <span className="text-xs text-muted-foreground">{bucket}</span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div>
                {(() => {
                  const pipsMap = rep.composition.mana_pips || {};
                  const srcMap = rep.composition.mana_sources || {};
                  const activeColors = (["W", "U", "B", "R", "G"] as const).filter(
                    (c) =>
                      (pipsMap[c] || 0) > 0 ||
                      (srcMap[c] || 0) > 0 ||
                      (rep.composition.color_counts[c] || 0) > 0 ||
                      rep.color_identity.includes(c)
                  );
                  const totalPips = activeColors.reduce((s, c) => s + (pipsMap[c] || 0), 0);
                  const totalSrc = activeColors.reduce((s, c) => s + (srcMap[c] || 0), 0);
                  const hasDualMana = totalPips > 0 && totalSrc > 0;

                  if (!hasDualMana) {
                    const maxCol = Math.max(1, ...activeColors.map((k) => rep.composition.color_counts[k] || 0));
                    return (
                      <>
                        <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Color Balance (Nonland Cards)
                        </p>
                        <div className="space-y-2.5">
                          {activeColors.map((c) => {
                            const cnt = rep.composition.color_counts[c] || 0;
                            const pct = Math.round((cnt / maxCol) * 100);
                            return (
                              <div key={c} className="grid grid-cols-[72px_1fr_32px] items-center gap-2 text-xs">
                                <span className="flex items-center gap-1.5 font-medium text-foreground">
                                  <ManaSymbols text={`{${c}}`} />
                                  <span>{COLOR_NAMES[c]}</span>
                                </span>
                                <div className="h-2.5 overflow-hidden rounded-full bg-muted">
                                  <div className={cn("h-full rounded-full", COLOR_BAR_CLS[c])} style={{ width: `${pct}%` }} />
                                </div>
                                <span className="text-right font-mono text-muted-foreground">{cnt}</span>
                              </div>
                            );
                          })}
                        </div>
                      </>
                    );
                  }

                  const maxPct = Math.max(
                    1,
                    ...activeColors.flatMap((c) => [
                      Math.round(((pipsMap[c] || 0) / totalPips) * 100),
                      Math.round(((srcMap[c] || 0) / totalSrc) * 100),
                    ])
                  );

                  return (
                    <>
                      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                        <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          Mana Pips vs. Sources
                        </p>
                        <div className="flex items-center gap-2.5 text-[10px] text-muted-foreground">
                          <span className="inline-flex items-center gap-1">
                            <span className="size-2 rounded-full bg-foreground/80" />
                            Pips ({totalPips})
                          </span>
                          <span className="inline-flex items-center gap-1">
                            <span className="size-2 rounded-full bg-foreground/30" />
                            Sources
                          </span>
                        </div>
                      </div>
                      <div className="space-y-2.5">
                        {activeColors.map((c) => {
                          const pCnt = pipsMap[c] || 0;
                          const sCnt = srcMap[c] || 0;
                          const pipPct = Math.round((pCnt / totalPips) * 100);
                          const srcPct = Math.round((sCnt / totalSrc) * 100);
                          const pipW = Math.round((pipPct / maxPct) * 100);
                          const srcW = Math.round((srcPct / maxPct) * 100);
                          const starved = totalPips >= 8 && totalSrc >= 5 && pipPct - srcPct >= 10;
                          return (
                            <div
                              key={c}
                              title={`${COLOR_NAMES[c]}: ${pCnt} spell mana pips (${pipPct}%) vs ${sCnt} mana sources (${srcPct}%)`}
                              className="grid grid-cols-[84px_1fr_76px] items-center gap-2 text-xs"
                            >
                              <span className="flex items-center gap-1.5 font-medium text-foreground">
                                <ManaSymbols text={`{${c}}`} />
                                <span>{COLOR_NAMES[c]}</span>
                                {starved && (
                                  <ToneBadge tone="amber" className="px-1 py-0 text-[9px]">
                                    Low
                                  </ToneBadge>
                                )}
                              </span>
                              <div className="space-y-1">
                                <div className="h-2 overflow-hidden rounded-full bg-muted">
                                  <div
                                    className={cn("h-full rounded-full", COLOR_BAR_CLS[c])}
                                    style={{ width: `${pipW}%` }}
                                  />
                                </div>
                                <div className="h-1.5 overflow-hidden rounded-full bg-muted/70">
                                  <div
                                    className={cn("h-full rounded-full opacity-55", COLOR_BAR_CLS[c])}
                                    style={{ width: `${srcW}%` }}
                                  />
                                </div>
                              </div>
                              <div className="text-right font-mono text-[11px] leading-tight">
                                <div className="text-foreground">{pipPct}%</div>
                                <div className={cn("text-[10px]", starved ? "font-semibold text-amber-600 dark:text-amber-400" : "text-muted-foreground")}>
                                  {sCnt} src ({srcPct}%)
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </>
                  );
                })()}
              </div>
            </CardContent>
          </Card>

          {/* Deck Health: Core Commander Pillars */}
          <Card>
            <CardHeader className="pb-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <CardTitle className="text-base">Deck Fundamentals</CardTitle>
                  <CardDescription className="text-xs">
                    Click any category to see which cards in your deck fill that role.
                  </CardDescription>
                </div>
                {extraNonZeroRoles.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowExtraRoles((s) => !s)}
                    className="h-7 gap-1 text-xs text-muted-foreground"
                  >
                    {showExtraRoles ? "Hide extra traits" : `More traits (${extraNonZeroRoles.length})`}
                    {showExtraRoles ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                  </Button>
                )}
              </div>
            </CardHeader>

            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {ROLE_TARGETS.filter((t) => !t.blueOnly || rep.color_identity.includes("U")).map((t) => {
                  const cnt = rep.role_counts[t.key] || 0;
                  const pct = Math.min(100, Math.round((cnt / t.target) * 100));
                  const ok = cnt >= t.target;
                  const active = expandedRole === t.key;
                  return (
                    <button
                      key={t.key}
                      type="button"
                      onClick={() => setExpandedRole(active ? null : t.key)}
                      className={cn(
                        "role-target-card flex flex-col gap-2 rounded-lg border bg-secondary/35 p-3 text-left transition-colors hover:border-ring",
                        active && "border-ring ring-1 ring-ring"
                      )}
                    >
                      <div className="flex items-center justify-between text-sm font-medium">
                        <span>{t.label}</span>
                        <span className={cn("text-xs font-semibold", ok ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400")}>
                          {cnt} <span className="font-normal text-muted-foreground">/ {t.target}+</span>
                        </span>
                      </div>
                      <Progress
                        value={pct}
                        className={cn("h-1.5", ok ? "[&>div]:bg-emerald-500" : "[&>div]:bg-amber-500")}
                      />
                    </button>
                  );
                })}
              </div>

              {showExtraRoles && extraNonZeroRoles.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {extraNonZeroRoles.map(([k, cnt]) => {
                    const active = expandedRole === k;
                    return (
                      <Button
                        key={k}
                        type="button"
                        variant={active ? "secondary" : "outline"}
                        size="sm"
                        onClick={() => setExpandedRole(active ? null : k)}
                        className="h-7 gap-1.5 text-xs"
                      >
                        <span>{ROLE_LABELS[k] || k}</span>
                        <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
                          {cnt}
                        </Badge>
                      </Button>
                    );
                  })}
                </div>
              )}

              {expandedRole && (
                <div className="rounded-lg border bg-muted/35 p-3.5">
                  <div className="mb-2 flex items-center justify-between text-xs">
                    <strong className="text-sm">
                      {ROLE_LABELS[expandedRole] || expandedRole} ({(rep.roles[expandedRole] || []).length})
                    </strong>
                    <button
                      type="button"
                      onClick={() => setExpandedRole(null)}
                      className="text-muted-foreground hover:text-foreground"
                    >
                      Close
                    </button>
                  </div>
                  {(rep.roles[expandedRole] || []).length === 0 ? (
                    <p className="text-xs text-muted-foreground">No cards in this deck match this category.</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {(rep.roles[expandedRole] || []).map((nm, i) => (
                        <Button
                          key={`${nm}-${i}`}
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={(e) => {
                            preview?.hidePreview();
                            onInspectRoleCards(rep.roles[expandedRole] || [], i, e.currentTarget);
                          }}
                          onPointerEnter={(e) => {
                            if (e.pointerType !== "touch") {
                              preview?.showPreview(nm, e.currentTarget.getBoundingClientRect());
                            }
                          }}
                          onPointerLeave={() => preview?.hidePreview()}
                          className="h-7 px-2.5 text-xs"
                        >
                          {nm}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Suggestions & Upgrade Paths */}
          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-base">
                {rep.gaps.length > 0 ? `Suggested Improvements (${rep.gaps.length})` : "Upgrade Ideas"}
              </CardTitle>
              <CardDescription className="text-xs">
                {rep.gaps.length > 0
                  ? "Areas where your deck falls below typical Commander baselines."
                  : "Your core Commander ratios look solid — explore upgrades tailored to this deck."}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {rep.gaps.length > 0 && (
                <div className="divide-y divide-border rounded-lg border">
                  {rep.gaps.map((g) => {
                    const sev = g.severity.toLowerCase();
                    const sevTone = sev === "high" ? "rose" : sev === "medium" ? "amber" : "sky";
                    return (
                      <div key={g.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex items-center gap-2">
                            <ToneBadge tone={sevTone} className="px-1.5 py-0.5 text-[10px] uppercase">
                              {g.severity}
                            </ToneBadge>
                            <span className="text-sm font-semibold text-foreground">
                              {GAP_TITLES[g.id] || g.id.replace(/_/g, " ")}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground">{g.summary}</p>
                        </div>
                        {g.query && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => onApplyGapQuery(g.query!)}
                            className="h-8 shrink-0 text-xs"
                          >
                            Find Upgrades
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Quick 4-card upgrade launcher with plain-English explanations */}
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <button
                  type="button"
                  onClick={() => onDeckDiscoveryShortcut("rrf", false)}
                  className="flex flex-col items-start gap-1 rounded-lg border bg-secondary/40 p-3 text-left transition-colors hover:border-ring hover:bg-secondary/70"
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Sparkles className="size-3.5 text-primary" />
                    Top ScryLens AI Picks
                  </span>
                  <span className="text-[11px] leading-snug text-muted-foreground">
                    Best overall upgrades ranked by ScryLens AI.
                  </span>
                </button>
                {rep.commanders.length > 0 && (
                  <button
                    type="button"
                    onClick={onDeckEdhrecShortcut}
                    className="flex flex-col items-start gap-1 rounded-lg border bg-background p-3 text-left transition-colors hover:border-ring hover:bg-secondary/40"
                  >
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <Compass className="size-3.5 text-violet-500" />
                      EDHREC Community Picks
                    </span>
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      Blend live cards other {commanderShortNames} players run on EDHREC.com.
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDeckDiscoveryShortcut("sleeper", false)}
                  className="flex flex-col items-start gap-1 rounded-lg border bg-background p-3 text-left transition-colors hover:border-ring hover:bg-secondary/40"
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Gem className="size-3.5 text-sky-500" />
                    Underplayed Gems
                  </span>
                  <span className="text-[11px] leading-snug text-muted-foreground">
                    Strong matches most players miss (outside top 3,500 staples).
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onDeckDiscoveryShortcut("newest", true)}
                  className="flex flex-col items-start gap-1 rounded-lg border bg-background p-3 text-left transition-colors hover:border-ring hover:bg-secondary/40"
                >
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Sparkles className="size-3.5 text-emerald-500" />
                    New Releases
                  </span>
                  <span className="text-[11px] leading-snug text-muted-foreground">
                    Recent first-time printings that fit your deck.
                  </span>
                </button>
              </div>

              {suggestedEdhrecThemes.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1 text-xs">
                  <span className="text-muted-foreground">Detected EDHREC themes:</span>
                  {suggestedEdhrecThemes.map((th) => (
                    <Button
                      key={th.slug}
                      type="button"
                      variant="outline"
                      size="xs"
                      onClick={() => onDeckEdhrecTheme(th.slug)}
                      className="h-6 gap-1 rounded-full px-2.5 text-[11px] text-muted-foreground hover:border-violet-500/50 hover:text-foreground"
                    >
                      <Compass className="size-3 text-violet-500" />
                      {th.label}
                    </Button>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      )}

      {/* SUB-TAB 2: INTERACTIVE MOXFIELD-STYLE DECK EDITOR (GRID + LIST WITH UNIFIED CONTROLS) */}
      {activeSection === "cards" && (
        <div className="space-y-4">
          <Card className="p-3 sm:p-3.5">
            <div className="space-y-2.5">
              {/* Row 1: Quick Add Card + Filter in Deck + Live Count + Undo + Export */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-[220px] flex-1">
                  <TokenCombobox
                    id="deck-quick-add"
                    value={quickAddCard}
                    onChange={setQuickAddCard}
                    onCommit={(val) => {
                      const clean = val.trim();
                      if (!clean) return;
                      onAddCardToDeck(clean, 1);
                      setQuickAddCard("");
                    }}
                    separator=""
                    minChars={2}
                    debounceMs={70}
                    fetchOptions={(tok) => searchCardNames(tok)}
                    placeholder="Add any card to deck… (e.g. Rhystic Study, Sol Ring)"
                    ariaLabel="Add card to deck"
                    inputClassName="h-8 pl-8 text-xs"
                    leadingAddon={
                      <Plus className="pointer-events-none absolute left-2.5 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground" />
                    }
                  />
                </div>

                <div className="relative min-w-[180px] flex-1 sm:max-w-[260px]">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    type="search"
                    value={cardFilter}
                    onChange={(e) => setCardFilter(e.target.value)}
                    placeholder="Filter deck by name or tag…"
                    aria-label="Filter cards in your deck"
                    className="h-8 pl-8 text-xs [&::-webkit-search-cancel-button]:hidden"
                  />
                </div>

                {deckDiff &&
                  (deckDiff.totalAdded > 0 || deckDiff.totalRemoved > 0 || deckDiff.commandersChanged) && (
                    <DeckChangesPopover
                      diff={deckDiff}
                      onResetToBaseline={onResetDeckToBaseline}
                    />
                  )}

                {canUndoDeckEdit && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={onUndoDeckEdit}
                    className="h-8 shrink-0 gap-1 px-2.5 text-xs"
                  >
                    <Undo2 className="size-3.5" />
                    Undo
                  </Button>
                )}
              </div>

              {/* Row 2: Moxfield-style Group By + Sort By + Unified Grid/List Toggle */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">Group by</span>
                    <Select value={groupBy} onValueChange={(v) => setGroupBy(v as GroupByMode)}>
                      <SelectTrigger className="h-7 w-[168px] text-xs" aria-label="Group deck cards by">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DECK_GROUP_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">Sort</span>
                    <Select value={sortBy} onValueChange={(v) => setSortBy(v as DeckSortMode)}>
                      <SelectTrigger className="h-7 w-[152px] text-xs" aria-label="Sort deck cards by">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DECK_SORT_OPTIONS.map((opt) => (
                          <SelectItem key={opt.value} value={opt.value}>
                            {opt.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <ViewModeToggle
                  value={deckCardView}
                  onChange={setDeckCardView}
                  ariaLabel="Decklist view layout"
                />
              </div>
            </div>
          </Card>

          {!deckCards ? (
            <Card className="p-8 text-center text-sm text-muted-foreground">
              Loading deck cards…
            </Card>
          ) : groupedDeckSections.sections.length === 0 ? (
            <Card className="border-dashed p-8 text-center text-sm text-muted-foreground">
              No cards in this deck matched &ldquo;{cardFilter}&rdquo;.
            </Card>
          ) : deckCardView === "list" ? (
            <div className="columns-1 gap-4 space-y-4 md:columns-2 xl:columns-3 2xl:columns-4">
              {groupedDeckSections.sections.map((sec) => (
                <Card key={sec.title} className="break-inside-avoid">
                  <CardHeader className="flex flex-row items-center justify-between space-y-0 px-4 py-2.5">
                    <CardTitle className="text-sm font-semibold">{sec.title}</CardTitle>
                    <Badge variant="secondary" className="font-mono text-[11px]">
                      {sec.count}
                    </Badge>
                  </CardHeader>
                  <CardContent className="px-2 pb-2 pt-0">
                    {sec.entries.map((entry, rowIdx) => {
                      const flatIdx = groupedDeckSections.flatCards.findIndex((c) => c.name === entry.card.name);
                      const mdfc = isMdfcLand(entry.card);
                      const isCmdr = commanderKeySet.has(cardKey(entry.card.name));
                      const isOffColor =
                        !isCmdr &&
                        Boolean(rep.color_identity) &&
                        !colorIdentityWithin(entry.card.color_identity, rep.color_identity);
                      const rec = getRecord(entry.card.name);
                      const isSaved = Boolean(rec && (rec.decision === "keep" || rec.decision === "spare"));
                      const customTag = customTagsByCard.get(cardKey(entry.card.name))?.[0] || "";
                      return (
                        <div key={entry.card.name}>
                          {rowIdx > 0 && <Separator className="bg-border/50" />}
                          <div
                            onPointerEnter={(e) => {
                              if (e.pointerType !== "touch") {
                                const rowRect = e.currentTarget.getBoundingClientRect();
                                const cardRect = e.currentTarget
                                  .closest<HTMLElement>("[data-slot='card']")
                                  ?.getBoundingClientRect();
                                const anchorRect = cardRect
                                  ? new DOMRect(cardRect.left, rowRect.top, cardRect.width, rowRect.height)
                                  : rowRect;
                                preview?.showPreview(entry.card.name, anchorRect, entry.card.image_url);
                              }
                            }}
                            onPointerLeave={() => preview?.hidePreview()}
                            className="group relative my-0.5 flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs transition-colors hover:bg-muted/70"
                          >
                            <button
                              type="button"
                              onClick={(e) => {
                                preview?.hidePreview();
                                onInspectCardHits(groupedDeckSections.flatCards, Math.max(0, flatIdx), e.currentTarget);
                              }}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none"
                            >
                              {entry.qty > 1 && (
                                <span className="font-mono font-semibold text-muted-foreground">{entry.qty}×</span>
                              )}
                              <span className="truncate font-medium text-foreground">{entry.card.name}</span>
                              {isOffColor && (
                                <CardSignalBadge
                                  tone="gameChanger"
                                  appearance="surface"
                                  title={`Color identity ${entry.card.color_identity || "C"} is outside your commander's ${rep.color_identity} identity`}
                                  className="px-1 py-0.5 text-[9px]"
                                >
                                  Off-color
                                </CardSignalBadge>
                              )}
                              {isSaved && (
                                <CardSignalBadge tone="saved" appearance="surface" className="px-1 py-0.5 text-[9px]">
                                  Saved
                                </CardSignalBadge>
                              )}
                              {entry.card.game_changer && (
                                <CardSignalBadge tone="gameChanger" appearance="surface" className="px-1 py-0.5 text-[9px]">
                                  GC
                                </CardSignalBadge>
                              )}
                              {mdfc && (
                                <CardSignalBadge tone="neutral" appearance="surface" className="px-1 py-0.5 text-[9px]">
                                  MDFC
                                </CardSignalBadge>
                              )}
                              {customTag && groupBy !== "tag" && (
                                <CardSignalBadge tone="neutral" appearance="surface" className="px-1 py-0.5 text-[9px]">
                                  #{customTag}
                                </CardSignalBadge>
                              )}
                            </button>

                            <div className="flex shrink-0 items-center gap-2 transition-opacity group-hover:opacity-0 group-has-[:focus-visible]:opacity-0">
                              {(() => {
                                const pl = formatCardPrice(entry.card, currency);
                                return pl ? (
                                  <span className="font-mono text-[11px] text-muted-foreground/80">
                                    {pl}
                                  </span>
                                ) : null;
                              })()}
                              <ManaSymbols text={entry.card.mana_cost} className="shrink-0 text-xs" />
                            </div>

                            {/* Unified labeled row action buttons (Similar, Save, Tag, Remove) — clear plain-English labels */}
                            <div className="pointer-events-none absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md border border-border/70 bg-card/95 px-1 py-0.5 opacity-0 shadow-sm backdrop-blur-xs transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-has-[:focus-visible]:pointer-events-auto group-has-[:focus-visible]:opacity-100 group-has-[[data-state=open]]:pointer-events-auto group-has-[[data-state=open]]:opacity-100">
                              <SimilarCardButton
                                cardName={entry.card.name}
                                onSimilar={(name) => {
                                  preview?.hidePreview();
                                  onSimilar(name);
                                }}
                                appearance="compact"
                              />
                              <SaveCardButton
                                card={entry.card}
                                isSaved={isSaved}
                                onToggleSave={onToggleSave}
                                appearance="compact"
                              />
                              {!isCmdr && (
                                <CardTagPopoverButton
                                  cardName={entry.card.name}
                                  currentTag={customTag}
                                  onSetTag={onSetCardTag}
                                  onOpenStart={() => preview?.hidePreview()}
                                />
                              )}
                              <DeckToggleButton
                                card={entry.card}
                                inDeck={true}
                                isCommander={isCmdr}
                                onRemoveFromDeck={(c) => {
                                  preview?.hidePreview();
                                  onRemoveCardFromDeck(c);
                                }}
                                appearance="compact"
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </CardContent>
                </Card>
              ))}
            </div>
          ) : (
            <div className="space-y-6">
              {groupedDeckSections.sections.map((sec) => (
                <div key={sec.title} className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">{sec.title}</h3>
                    <Badge variant="secondary" className="font-mono text-[11px]">
                      {sec.count}
                    </Badge>
                  </div>
                  <div className={UNIFIED_CARD_GRID_CLS}>
                    {sec.entries.map((entry) => {
                      const flatIdx = groupedDeckSections.flatCards.findIndex((c) => c.name === entry.card.name);
                      const rec = getRecord(entry.card.name);
                      const isSaved = Boolean(rec && (rec.decision === "keep" || rec.decision === "spare"));
                      const isCmdr = commanderKeySet.has(cardKey(entry.card.name));
                      const customTag = customTagsByCard.get(cardKey(entry.card.name))?.[0] || "";
                      return (
                        <GridCardTile
                          key={entry.card.name}
                          card={entry.card}
                          index={Math.max(0, flatIdx)}
                          isSaved={isSaved}
                          inDeck={true}
                          hideInDeckBadge={true}
                          isCommander={isCmdr}
                          qty={entry.qty}
                          customTag={customTag && groupBy !== "tag" ? customTag : undefined}
                          onOpen={(idx, trigger) => {
                            preview?.hidePreview();
                            onInspectCardHits(groupedDeckSections.flatCards, idx, trigger);
                          }}
                          onSimilar={onSimilar}
                          onToggleSave={onToggleSave}
                          onRemoveFromDeck={onRemoveCardFromDeck}
                        />
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* SUB-TAB 3: COMMANDER SPELLBOOK COMBOS */}
      {activeSection === "combos" && hasCombosManifest && (
        <Card id="deck-combos-card">
          <CardHeader className="flex flex-col gap-3 space-y-0 pb-3 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base">
                <Zap className="size-4 text-amber-500" />
                Commander Spellbook Combos
              </CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                {deckCombos
                  ? `Checked ${deckCombos.n_variants_indexed.toLocaleString()} Commander Spellbook combos · Hover any card name to preview.`
                  : "Checking local Commander Spellbook database…"}
              </CardDescription>
            </div>
            {deckCombos && (
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={comboTab === "present" ? "secondary" : "outline"}
                    onClick={() => setComboTab("present")}
                    className="h-7 gap-1.5 text-xs"
                  >
                    In Deck
                    <Badge
                      variant={deckCombos.two_card_present_count > 0 ? "destructive" : "secondary"}
                      className="h-4 px-1.5 text-[10px]"
                    >
                      {deckCombos.present_count}
                    </Badge>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={comboTab === "one_card_away" ? "secondary" : "outline"}
                    onClick={() => setComboTab("one_card_away")}
                    className="h-7 gap-1.5 text-xs"
                  >
                    1 Card Away
                    <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                      {deckCombos.one_card_away_count}
                    </Badge>
                  </Button>
                  {deckCombos.conditional_count > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant={comboTab === "conditional" ? "secondary" : "outline"}
                      onClick={() => setComboTab("conditional")}
                      className="h-7 gap-1.5 text-xs"
                    >
                      Conditional
                      <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                        {deckCombos.conditional_count}
                      </Badge>
                    </Button>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">Order by</span>
                  <Select value={comboSort} onValueChange={(v) => setComboSort(v as ComboSortMode)}>
                    <SelectTrigger className="h-7 w-[158px] text-xs" aria-label="Order combos by">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="popularity">Popularity</SelectItem>
                      <SelectItem value="bracket_desc">Bracket (High → Low)</SelectItem>
                      <SelectItem value="bracket_asc">Bracket (Low → High)</SelectItem>
                      <SelectItem value="salt_desc">Salt (Highest)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            )}
          </CardHeader>

          <CardContent className="space-y-3">
            {combosLoading ? (
              <div className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
                <Loader2 className="size-3.5 animate-spin" />
                Loading Commander Spellbook combos…
              </div>
            ) : combosError ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive dark:text-rose-300">
                <span>{combosError}</span>
                <Button type="button" variant="outline" size="sm" onClick={onRetryCombos} className="h-7 text-xs">
                  Retry
                </Button>
              </div>
            ) : deckCombos ? (
              (() => {
                const rawList: ComboHit[] =
                  comboTab === "present"
                    ? deckCombos.present
                    : comboTab === "conditional"
                    ? deckCombos.conditional
                    : deckCombos.one_card_away;

                const comboQ = comboFilter.trim().toLowerCase();
                const filteredList = comboQ
                  ? rawList.filter(
                      (c) =>
                        c.result.toLowerCase().includes(comboQ) ||
                        c.cards.some((nm) => nm.toLowerCase().includes(comboQ))
                    )
                  : rawList;

                const activeList = filteredList.slice().sort((a, b) => {
                  const ba = BRACKET_POWER_RANK[a.bracket_tag] ?? -1;
                  const bb = BRACKET_POWER_RANK[b.bracket_tag] ?? -1;
                  const sa = a.salt ?? -1;
                  const sb = b.salt ?? -1;
                  if (comboSort === "bracket_desc") {
                    return bb - ba || b.popularity - a.popularity;
                  }
                  if (comboSort === "bracket_asc") {
                    return ba - bb || b.popularity - a.popularity;
                  }
                  if (comboSort === "salt_desc") {
                    return sb - sa || bb - ba || b.popularity - a.popularity;
                  }
                  return b.popularity - a.popularity || bb - ba;
                });

                const totalSectionCount =
                  comboTab === "present"
                    ? deckCombos.present_count
                    : comboTab === "conditional"
                    ? deckCombos.conditional_count
                    : deckCombos.one_card_away_count;

                return (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/45 px-3 py-2 text-xs text-muted-foreground">
                      <span>
                        {comboTab === "present"
                          ? "All cards below are in your deck. Hover any card to preview it, or click Guide to read the exact turn-by-turn steps on Commander Spellbook."
                          : comboTab === "one_card_away"
                          ? "You already own the gray cards. Adding the highlighted amber card (+ Card) completes the combo."
                          : "Requires an additional generic permanent on board (such as any sacrifice outlet or extra creature)."}
                      </span>
                      <div className="flex flex-wrap items-center gap-2">
                        {rawList.length > 5 && (
                          <div className="relative w-52">
                            <Search className="pointer-events-none absolute left-2 top-1/2 size-3 -translate-y-1/2 text-muted-foreground" />
                            <Input
                              type="search"
                              value={comboFilter}
                              onChange={(e) => setComboFilter(e.target.value)}
                              placeholder="Filter card or result…"
                              aria-label="Filter combos"
                              className="h-7 bg-background pl-7 pr-6 text-xs [&::-webkit-search-cancel-button]:hidden"
                            />
                            {comboFilter && (
                              <button
                                type="button"
                                aria-label="Clear combo filter"
                                onClick={() => setComboFilter("")}
                                className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                              >
                                <X className="size-3" />
                              </button>
                            )}
                          </div>
                        )}
                        {totalSectionCount > activeList.length && (
                          <Badge variant="outline" className="shrink-0 font-mono text-[10px]">
                            Showing {activeList.length} of {totalSectionCount}
                          </Badge>
                        )}
                      </div>
                    </div>

                    {activeList.length === 0 ? (
                      <p className="py-2 text-xs text-muted-foreground">
                        {comboTab === "present"
                          ? "No known Commander Spellbook combos detected in this decklist."
                          : comboTab === "conditional"
                          ? "No conditional combos matched."
                          : "No 1-card-away combos matched in your color identity."}
                      </p>
                    ) : (
                      <div className="divide-y divide-border">
                        {activeList.map((c) => (
                          <div
                            key={`${c.state}-${c.id}-${c.cards.join("|")}`}
                            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 py-2 first:pt-1 last:pb-1"
                          >
                            {/* Single-line equation: Card A + Card B = Result */}
                            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs">
                              {c.cards.map((nm, ci) => {
                                const isMissing = Boolean(c.missing_card && c.missing_card === nm);
                                return (
                                  <span key={`${nm}-${ci}`} className="inline-flex items-center gap-1.5">
                                    {ci > 0 && <span className="font-bold text-muted-foreground">+</span>}
                                    <Button
                                      type="button"
                                      variant={isMissing ? "secondary" : "outline"}
                                      size="sm"
                                      onClick={(e) => {
                                        preview?.hidePreview();
                                        onInspectRoleCards(c.cards, ci, e.currentTarget);
                                      }}
                                      onPointerEnter={(e) => {
                                        if (e.pointerType !== "touch") {
                                          preview?.showPreview(nm, e.currentTarget.getBoundingClientRect());
                                        }
                                      }}
                                      onPointerLeave={() => preview?.hidePreview()}
                                      className={cn(
                                        "h-6 px-2 text-xs font-medium",
                                        isMissing &&
                                          "border-amber-500/60 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-300"
                                      )}
                                      title={
                                        isMissing
                                          ? "Missing card — adding this completes the combo"
                                          : "In your deck — click for full details"
                                      }
                                    >
                                      {isMissing ? `+ ${nm}` : nm}
                                    </Button>
                                  </span>
                                );
                              })}
                              <span className="font-bold text-muted-foreground">=</span>
                              <span className="text-foreground">{c.result}</span>
                            </div>

                            {/* Compact Spellbook metadata (Kind · Bracket · Popularity · Salt) + Guide link */}
                            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                              {c.combo_kind === "finite_burst" && (
                                <ToneBadge
                                  tone="sky"
                                  title="Finite lethal/high-impact burst — not a repeatable recursive infinite loop"
                                >
                                  Finite Burst
                                </ToneBadge>
                              )}
                              {c.combo_kind === "infinite_loop" && (
                                <ToneBadge
                                  tone="rose"
                                  title="Repeatable infinite loop"
                                >
                                  Infinite Loop
                                </ToneBadge>
                              )}
                              {c.combo_kind === "near_infinite_loop" && (
                                <ToneBadge
                                  tone="orange"
                                  title="Recursive near-infinite loop (terminates on library/life exhaustion)"
                                >
                                  Near-Infinite Loop
                                </ToneBadge>
                              )}
                              {c.combo_kind === "win_or_lock" && (
                                <ToneBadge
                                  tone="violet"
                                  title="Direct game win or hard lock"
                                >
                                  Win / Lock
                                </ToneBadge>
                              )}
                              {c.bracket_tag && (
                                <Badge
                                  variant="secondary"
                                  title="Commander Spellbook bracket rating"
                                  className="px-1.5 py-0 text-[10px]"
                                >
                                  {SPELLBOOK_TAG_LABELS[c.bracket_tag] || c.bracket_tag}
                                </Badge>
                              )}
                              {c.popularity > 0 && (
                                <Badge
                                  variant="outline"
                                  title={`Found in ${c.popularity.toLocaleString()} Commander Spellbook decks`}
                                  className="px-1.5 py-0 font-mono text-[10px] text-muted-foreground"
                                >
                                  {formatCompactCount(c.popularity)} decks
                                </Badge>
                              )}
                              {c.salt != null && c.salt > 0 && (
                                <ToneBadge
                                  tone="amber"
                                  title={`Commander Spellbook community salt score: ${c.salt.toFixed(2)}`}
                                  className="font-mono"
                                >
                                  Salt {c.salt.toFixed(1)}
                                </ToneBadge>
                              )}
                              {c.url && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  asChild
                                  title={
                                    c.has_notable_prereq
                                      ? "Open turn-by-turn steps and setup prerequisites on Commander Spellbook"
                                      : "Open turn-by-turn steps on Commander Spellbook"
                                  }
                                  className="h-6 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                                >
                                  <a href={c.url} target="_blank" rel="noopener noreferrer">
                                    Guide
                                    <ExternalLink className="size-3" />
                                  </a>
                                </Button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                    <p className="m-0 pt-1 text-[11px] text-muted-foreground">
                      Data from{" "}
                      <a
                        href="https://commanderspellbook.com/"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline hover:text-foreground"
                      >
                        Commander Spellbook
                      </a>
                      . Click <strong>Guide</strong> for exact step-by-step instructions and setup rules.
                    </p>
                  </>
                );
              })()
            ) : null}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
