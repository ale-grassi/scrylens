export type TabId = "home" | "overview" | "cards" | "combos" | "upgrades";
export type ViewMode = "grid" | "list";
export type TriageDecision = "keep" | "spare" | "reject" | "pending";
export type Currency = "eur" | "usd";

export type ModelId = "synergy";

export interface MatrixModelManifest {
  file: string;
  raw_bytes: number;
  gzip_bytes: number;
  sha256_12: string;
  dim: number;
  version?: number;
  set_tx_v4?: boolean;
  b2_attn4?: boolean;
  card_keys_sha12: string;
  beta_k?: number;
}

export interface SiteModelsManifest {
  synergy?: MatrixModelManifest;
}

export interface CombosManifest {
  file: string;
  raw_bytes: number;
  gzip_bytes: number;
  sha256_12: string;
  n_variants: number;
  n_two_card_exact: number;
  snapshot_date: string;
  card_keys_sha12: string;
}

export interface PackMeta {
  format: string;
  version: number;
  built_at: string;
  oracle_updated_at?: string | null;
  card_keys_sha12?: string;
  n_cards: number;
  n_tags: number;
  n_game_changers: number;
  n_nonlegal: number;
}

export interface SiteManifest extends PackMeta {
  pack_file: string;
  pack_raw_bytes: number;
  pack_gzip_bytes: number;
  pack_sha256_12: string;
  wasm_file: string;
  wasm_bytes: number;
  models?: SiteModelsManifest;
  combos?: CombosManifest;
}

export interface EdhrecRow {
  name: string;
  synergy?: number | null;
  lift?: number | null;
  num_decks?: number | null;
}

export interface EdhrecPageData {
  page: string;
  rows: EdhrecRow[];
}

export interface CardExplainability {
  signal_source?: "commander" | "your_99" | "both";
  top_deckmates?: string[];
  shared_tags?: string[];
  fills_gaps?: string[];
}

export interface CardHit {
  idx: number;
  id: string;
  name: string;
  mana_cost: string;
  cmc: number;
  color_identity: string;
  type_line: string;
  stats: string;
  layout_label: string;
  set: string;
  released_at: string;
  edhrec_rank: number | null;
  price_usd?: number | null;
  price_eur?: number | null;
  rarity?: string | null;
  can_be_commander?: boolean;
  is_partner_capable?: boolean;
  produced_mana?: string | null;
  game_changer: boolean;
  is_new_release: boolean;
  is_sleeper: boolean;
  image_url: string | null;
  back_image_url: string | null;
  oracle: string;
  functional_tags: string[];
  rrf_score?: number | null;
  sim?: number | null;
  relevance?: number | null;
  channel_groups?: string[] | null;
  edhrec_synergy?: number | null;
  edhrec_lift?: number | null;
  edhrec_num_decks?: number | null;
  edhrec_pages?: string[] | null;
  two_card_combo_with?: string[] | null;
  guardrail_warnings?: string[] | null;
  why?: CardExplainability | null;
}

export interface SearchResponse {
  total_matches: number;
  shown: number;
  channel_groups: string[];
  inferred_tags: string[];
  active_models?: string[];
  top: CardHit[];
}

export interface TagItem {
  slug: string;
  cards: number;
  description: string;
}

export interface GapQuerySpec {
  mode: string;
  tags_all?: string[] | null;
  any_tag_groups?: string[][] | null;
  card_types?: string[] | null;
  mv_max?: number | null;
  ci: string;
  no_gc: boolean;
  exclude_lands: boolean;
  for_deck: boolean;
}

export interface GapFinding {
  id: string;
  severity: string;
  summary: string;
  query: GapQuerySpec | null;
}

export interface BracketEstimate {
  level: number;
  label: string;
  game_changers: string[];
  fast_mana_game_changers?: string[];
  mass_land_denial: string[];
  extra_turns: string[];
  nonland_tutors: string[];
  two_card_combos_count?: number;
  two_card_combos?: string[];
  late_two_card_combos_count?: number;
  late_two_card_combos?: string[];
  combos_checked?: boolean;
  reasons: string[];
}

export interface GapReport {
  commanders: string[];
  color_identity: string;
  missing_from_oracle: string[];
  legality_issues: string[];
  bracket?: BracketEstimate;
  composition: {
    total: number;
    resolved: number;
    lands: number;
    mdfc_lands: number;
    untapped_lands?: number;
    conditional_lands?: number;
    always_tapped_lands?: number;
    creatures: number;
    noncreatures: number;
    type_counts?: Record<string, number>;
    effective_four_drops: number;
    color_counts: Record<string, number>;
    mana_pips?: Record<string, number>;
    mana_sources?: Record<string, number>;
    land_sources?: Record<string, number>;
    tokens_needed?: string[];
    total_price_usd?: number;
    total_price_eur?: number;
    priced_cards?: number;
    avg_mv_nonland: number;
    curve: Record<string, number>;
    game_changers_count: number;
    game_changers: string[];
  };
  role_counts: Record<string, number>;
  roles: Record<string, string[]>;
  top_functional_tags: { tag: string; count: number }[];
  gaps: GapFinding[];
}

export interface ComboHit {
  id: string;
  url: string;
  cards: string[];
  n_cards: number;
  result: string;
  combo_kind?: "infinite_loop" | "near_infinite_loop" | "finite_burst" | "win_or_lock" | "synergy";
  bracket_tag: string;
  popularity: number;
  salt?: number | null;
  has_template: boolean;
  has_notable_prereq: boolean;
  state: "present" | "conditional" | "one_card_away";
  missing_card?: string | null;
}

export interface DeckCombosReport {
  snapshot_date: string;
  n_variants_indexed: number;
  present_count: number;
  two_card_present_count: number;
  conditional_count: number;
  one_card_away_count: number;
  two_card_completer_count: number;
  present: ComboHit[];
  conditional: ComboHit[];
  one_card_away: ComboHit[];
}

export interface DeckCardEntry {
  qty: number;
  category: string;
  card: CardHit;
}

export interface DeckCardsResponse {
  commanders: CardHit[];
  mainboard: DeckCardEntry[];
  unresolved: string[];
}

export interface CutCandidate {
  idx: number;
  name: string;
  mana_cost: string;
  cmc: number;
  price_eur?: number | null;
  price_usd?: number | null;
  fit_percentile: number;
  loo_score: number;
  alpha_in: number;
  classification: "self_nonbo" | "cut_candidate" | "spice" | "core";
  cut_priority: number;
  roles: string[];
  is_combo_piece: boolean;
  self_warnings?: string[];
  reasons?: string[];
}

export interface DeckCutsReport {
  model_loaded: boolean;
  total_scored: number;
  self_nonbo_count: number;
  top_cuts: CutCandidate[];
  self_nonbos: CutCandidate[];
  scores: CutCandidate[];
}

export interface SkeletonResponse {
  commanders: string[];
  color_identity: string;
  total_cards: number;
  nonlands: number;
  lands: number;
  deck_text: string;
}

export type DiscoveryLens = "ai" | "edhrec" | "sleeper" | "newest";

export interface CommanderDiscoveryPick {
  card: CardHit;
  lane: "taste_match" | "fresh_colors" | "hidden_gem";
  match_pct?: number | null;
  reason: string;
  shared_themes: string[];
  inspired_by?: string;
  is_new_colors: boolean;
}

export interface CommanderDiscoveryResponse {
  picks: CommanderDiscoveryPick[];
  taste_profile: string[];
  used_synergy_ai: boolean;
  total_commanders_scanned: number;
}

export interface CommittedDeck {
  text: string;
  report: GapReport;
  cards?: DeckCardsResponse | null;
}

export interface SearchState {
  q: string;
  tags: string[];
  any: string[][];
  notTags: string[];
  like: string[];
  edhrec: string[];
  rx: string;
  name: string;
  ci: string;
  ciFilter: string;
  ciMode: string;
  colors: string;
  colorMode: string;
  mvMin: string;
  mv: string;
  usdMin: string;
  usdMax: string;
  eurMin: string;
  eurMax: string;
  rarities: string[];
  notRarities: string[];
  notOracle: string[];
  anyOracle: string[][];
  keywords: string[];
  notKeywords: string[];
  sets: string[];
  notSets: string[];
  isCommander: boolean | null;
  isPartner: boolean | null;
  isMdfc: boolean | null;
  isDfc: boolean | null;
  isTransform: boolean | null;
  isReprint: boolean | null;
  powerMin: string;
  powerMax: string;
  toughMin: string;
  toughMax: string;
  type: string;
  notTypes: string[];
  typeTerms: string[];
  notTypeTerms: string[];
  anyTypeTerms: string[][];
  trig: string;
  releasedAfter: string;
  releasedBefore: string;
  lens: DiscoveryLens;
  sort: string;
  noGc: boolean;
  noLands: boolean;
  no2c: boolean;
  noAllCombos: boolean;
  newOnly: boolean;
  noPop: boolean;
  useDeck: boolean;
  boost: boolean;
  cfgGamma: number;
}

export interface TriageRecord {
  name: string;
  decision: TriageDecision;
  mana_cost: string;
  edhrec_rank: number | null;
  price_usd?: number | null;
  price_eur?: number | null;
  deck_ids?: string[];
  reason: string;
  gaps?: string[];
  sources?: string[];
  [extra: string]: unknown;
}

export interface TriageState {
  gaps: Record<string, unknown>;
  cards: Map<string, TriageRecord>;
}
