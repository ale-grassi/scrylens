export type TabId = "overview" | "cards" | "combos" | "upgrades";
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
    creatures: number;
    noncreatures: number;
    effective_four_drops: number;
    color_counts: Record<string, number>;
    mana_pips?: Record<string, number>;
    mana_sources?: Record<string, number>;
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
  powerMin: string;
  powerMax: string;
  toughMin: string;
  type: string;
  notTypes: string[];
  trig: string;
  releasedAfter: string;
  sort: string;
  noGc: boolean;
  noLands: boolean;
  no2c: boolean;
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
