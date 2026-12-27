export type TabId = "discover" | "similar" | "deck" | "tags";
export type ViewMode = "grid" | "list";
export type TriageDecision = "keep" | "spare" | "reject" | "pending";

export interface PackMeta {
  format: string;
  version: number;
  built_at: string;
  oracle_updated_at?: string | null;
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
}

export interface SearchResponse {
  total_matches: number;
  shown: number;
  channel_groups: string[];
  inferred_tags: string[];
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

export interface GapReport {
  commanders: string[];
  color_identity: string;
  missing_from_oracle: string[];
  legality_issues: string[];
  composition: {
    total: number;
    resolved: number;
    lands: number;
    mdfc_lands: number;
    creatures: number;
    noncreatures: number;
    effective_four_drops: number;
    color_counts: Record<string, number>;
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

export interface CommittedDeck {
  text: string;
  report: GapReport;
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
  mvMin: string;
  mv: string;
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
  newOnly: boolean;
  noPop: boolean;
  useDeck: boolean;
  boost: boolean;
}

export interface TriageRecord {
  name: string;
  decision: TriageDecision;
  mana_cost: string;
  edhrec_rank: number | null;
  reason: string;
  gaps?: string[];
  sources?: string[];
  [extra: string]: unknown;
}

export interface TriageState {
  gaps: Record<string, unknown>;
  cards: Map<string, TriageRecord>;
}
