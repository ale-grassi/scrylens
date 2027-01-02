//! Query handlers (`find`, `discover`, `similar`, `tags`, `card_detail`) operating on `Pack` + `SearchIndex`.

use crate::combos::ComboIndex;
use crate::dense::DenseModels;
use crate::gaps::{is_permanent_fast_mana_gc, parse_decklist_text};
use crate::guardrails::{evaluate_card_guardrails, DeckGuardrailProfile};
use crate::index::{
    quality_tiebreak_order_pack, rrf_fuse, top_indices, SearchIndex, DEFAULT_POP_TIEBREAK_WEIGHT, DEFAULT_RRF_K,
};
use crate::lexicon::{
    build_same_ability_spec, expand_concept_query, has_same_ability_fit, normalize_query_for_bm25, Polarity,
};
use crate::pack::{
    base_name, format_ci, format_date, format_produced_mana, format_rarity, format_uuid, Pack,
    FLAG_GC, FLAG_HAS_BACK_IMAGE, FLAG_IS_LAND, FLAG_MDFC_LAND, FLAG_NEW_RELEASE, FLAG_REPRINT,
    FLAG_SINGLE_CMDR, FLAG_SLEEPER, TRIG_ANY, TRIG_CHOOSE_BG, TRIG_DOCTORS_COMPANION,
    TRIG_GENERIC_PARTNER, TRIG_IS_DOCTOR, TRIG_LEGENDARY_BG, TRIG_OPPONENT, TRIG_YOU,
};
use crate::text::{bm25_raw_tokens, keep_bm25_token, parse_color_identity_bits};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Deserialize)]
pub struct EdhrecRow {
    pub name: String,
    pub synergy: Option<f32>,
    pub lift: Option<f32>,
    pub num_decks: Option<u32>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EdhrecPage {
    pub page: String,
    pub rows: Vec<EdhrecRow>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct QueryRequest {
    pub concept: Option<String>,
    pub tags: Option<Vec<String>>,
    pub any_tags: Option<Vec<Vec<String>>>,
    pub not_tags: Option<Vec<String>>,
    pub like: Option<Vec<String>>,
    pub for_deck_text: Option<String>,
    pub combo_deck_text: Option<String>,
    pub edhrec: Option<Vec<EdhrecPage>>,
    pub edhrec_top: Option<usize>,
    pub ci: Option<String>,
    pub ci_filter: Option<String>,
    pub ci_mode: Option<String>,
    pub colors: Option<String>,
    pub color_mode: Option<String>,
    pub mv_min: Option<f32>,
    pub mv_max: Option<f32>,
    pub usd_min: Option<f32>,
    pub usd_max: Option<f32>,
    pub eur_min: Option<f32>,
    pub eur_max: Option<f32>,
    pub rarities: Option<Vec<String>>,
    pub not_rarities: Option<Vec<String>>,
    pub not_oracle_contains: Option<Vec<String>>,
    pub any_oracle_contains: Option<Vec<Vec<String>>>,
    pub commander_only: Option<bool>,
    pub is_commander: Option<bool>,
    pub is_partner: Option<bool>,
    pub is_mdfc: Option<bool>,
    pub is_dfc: Option<bool>,
    pub is_transform: Option<bool>,
    pub is_reprint: Option<bool>,
    pub keywords: Option<Vec<String>>,
    pub not_keywords: Option<Vec<String>>,
    pub sets: Option<Vec<String>>,
    pub not_sets: Option<Vec<String>>,
    pub power_min: Option<f32>,
    pub power_max: Option<f32>,
    pub toughness_min: Option<f32>,
    pub toughness_max: Option<f32>,
    pub card_types: Option<Vec<String>>,
    pub not_types: Option<Vec<String>>,
    pub type_terms: Option<Vec<String>>,
    pub not_type_terms: Option<Vec<String>>,
    pub any_type_terms: Option<Vec<Vec<String>>>,
    pub trigger_subject: Option<String>,
    pub released_after: Option<String>,
    pub released_before: Option<String>,
    pub new_only: Option<bool>,
    pub sleeper_only: Option<bool>,
    pub no_gc: Option<bool>,
    pub max_gc: Option<usize>,
    pub exclude_lands: Option<bool>,
    pub exclude_two_card_combos: Option<bool>,
    pub exclude_all_combos: Option<bool>,
    pub exclude_names: Option<Vec<String>>,
    pub previously_cut: Option<Vec<String>>,
    pub apply_deck_guardrails: Option<bool>,
    pub strict_structured: Option<bool>,
    pub no_pop_tiebreak: Option<bool>,
    pub sort: Option<String>,
    pub top: Option<usize>,
    pub name_contains: Option<String>,
    pub use_js_mask: Option<bool>,
    pub potion_token_ids: Option<Vec<u32>>,
    pub synergy_beta_k: Option<f32>,
    pub synergy_cfg_gamma: Option<f32>,
}

#[derive(Debug, Serialize)]
pub struct CardExplainOut {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signal_source: Option<&'static str>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub top_deckmates: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub shared_tags: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct CardHitOut {
    pub idx: usize,
    pub id: String,
    pub name: String,
    pub mana_cost: String,
    pub cmc: f32,
    pub color_identity: String,
    pub type_line: String,
    pub stats: String,
    pub layout_label: String,
    pub set: String,
    pub released_at: String,
    pub edhrec_rank: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_usd: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_eur: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rarity: Option<String>,
    pub can_be_commander: bool,
    pub is_partner_capable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub produced_mana: Option<String>,
    pub game_changer: bool,
    pub is_new_release: bool,
    pub is_sleeper: bool,
    pub image_url: Option<String>,
    pub back_image_url: Option<String>,
    pub oracle: String,
    pub functional_tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rrf_score: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sim: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relevance: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_groups: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edhrec_synergy: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edhrec_lift: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edhrec_num_decks: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub edhrec_pages: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub two_card_combo_with: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guardrail_warnings: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<CardExplainOut>,
}

#[derive(Debug, Serialize)]
pub struct SearchResponse {
    pub total_matches: usize,
    pub shown: usize,
    pub channel_groups: Vec<String>,
    pub inferred_tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_models: Vec<String>,
    pub top: Vec<CardHitOut>,
}

#[derive(Debug, Serialize)]
pub struct TagSearchItem {
    pub slug: String,
    pub cards: usize,
    pub description: String,
}

fn type_line_has_word(type_line_lower: &str, term: &str) -> bool {
    let t = term.trim().to_ascii_lowercase();
    if t.is_empty() {
        return true;
    }
    let words: Vec<&str> = type_line_lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '\'')
        .filter(|w| !w.is_empty())
        .collect();
    if t.contains(' ') {
        let needle: Vec<&str> = t
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '\'')
            .filter(|w| !w.is_empty())
            .collect();
        if needle.is_empty() || needle.len() > words.len() {
            return false;
        }
        return words.windows(needle.len()).any(|w| w == needle.as_slice());
    }
    words.iter().any(|&tok| tok == t)
}

fn matches_type(type_line: &str, want: &[String]) -> bool {
    let front = type_line.split(" // ").next().unwrap_or(type_line).to_ascii_lowercase();
    for raw in want {
        let t = raw.trim().to_ascii_lowercase();
        if t.is_empty() {
            continue;
        }
        let ok = match t.as_str() {
            "permanent" => ["creature", "artifact", "enchantment", "planeswalker", "battle"]
                .iter()
                .any(|p| front.contains(p)),
            "noncreature" => !front.contains("creature") && !front.contains("land"),
            "nonland" => !front.contains("land"),
            other => front.contains(other),
        };
        if ok {
            return true;
        }
    }
    false
}

fn parse_date_floor(s: &str) -> Result<u32, String> {
    let trimmed = s.trim();
    let digits: String = trimmed.chars().filter(|c| c.is_ascii_digit()).collect();
    if trimmed.len() != 10 || digits.len() != 8 || trimmed.as_bytes()[4] != b'-' || trimmed.as_bytes()[7] != b'-' {
        return Err(format!("Invalid date '{s}'; expected YYYY-MM-DD."));
    }
    digits.parse::<u32>().map_err(|_| format!("Invalid date '{s}'"))
}

fn tag_idf_light(pack: &Pack, tid: u32) -> f32 {
    pack.tag_idf_light.get(tid as usize).copied().unwrap_or(1.0)
}

/// Exact hierarchical Tag-IDF cosine scorer matching `SearchIndex::score_tag_query` 1:1 (output in `[0, 1]`).
/// When `apply_idf` is true (raw tag queries), multiplies each weight by `tag_idf_light[tid]`;
/// when false (already IDF-weighted centroids from seeds / PRF), avoids double-IDF weighting.
fn score_tag_weighted_light(pack: &Pack, tag_weights: &[(u32, f32)], apply_idf: bool) -> Vec<f32> {
    let mut scores = vec![0.0f32; pack.n_cards];
    if tag_weights.is_empty() || pack.tag_postings.is_empty() {
        return scores;
    }
    let mut weighted: Vec<(u32, f32)> = Vec::with_capacity(tag_weights.len());
    let mut norm2 = 0.0f32;
    for &(tid, w) in tag_weights {
        if w > 0.0 && (tid as usize) < pack.tag_postings.len() {
            let v = if apply_idf { w * tag_idf_light(pack, tid) } else { w };
            norm2 += v * v;
            weighted.push((tid, v));
        }
    }
    if norm2 <= 1e-16 {
        return scores;
    }
    let inv = 1.0 / norm2.sqrt();
    let mut seen_docs: HashSet<u32> = HashSet::new();
    for (tid, v) in weighted {
        let qv = v * inv;
        let idf = tag_idf_light(pack, tid);
        seen_docs.clear();
        // Direct tag postings get weight 1.0 * idf
        for &doc in &pack.tag_postings[tid as usize] {
            if seen_docs.insert(doc) {
                let d = doc as usize;
                if d < scores.len() {
                    scores[d] += (idf / pack.card_tag_norm[d]) * qv;
                }
            }
        }
        // Descendant tags get inherited weight 0.5 * idf (matching `build_tag_index` in index.rs 1:1!)
        let expanded = pack.expand_tag(tid);
        if expanded.len() > 1 {
            for desc in expanded {
                if desc == tid {
                    continue;
                }
                if let Some(post) = pack.tag_postings.get(desc as usize) {
                    for &doc in post {
                        if seen_docs.insert(doc) {
                            let d = doc as usize;
                            if d < scores.len() {
                                scores[d] += (0.5 * idf / pack.card_tag_norm[d]) * qv;
                            }
                        }
                    }
                }
            }
        }
    }
    scores
}

fn score_tag_query_light(pack: &Pack, tag_weights: &[(u32, f32)]) -> Vec<f32> {
    score_tag_weighted_light(pack, tag_weights, true)
}

fn score_tag_seeds_light(pack: &Pack, seeds: &[usize]) -> Vec<f32> {
    if seeds.is_empty() || pack.tag_postings.is_empty() {
        return vec![0.0f32; pack.n_cards];
    }
    let mut centroid: HashMap<u32, f32> = HashMap::new();
    let mut card_lvls: HashMap<u32, u8> = HashMap::with_capacity(64);
    for &seed in seeds {
        if seed >= pack.n_cards {
            continue;
        }
        card_lvls.clear();
        for &tid in &pack.card_direct_tags[seed] {
            card_lvls.insert(tid, 2);
            if let Some(ancs) = pack.tag_ancestors.get(tid as usize) {
                for &anc in ancs {
                    card_lvls.entry(anc).or_insert(1);
                }
            }
        }
        if card_lvls.is_empty() {
            continue;
        }
        let inv_n = 1.0 / pack.card_tag_norm[seed];
        for (&tid, &lvl) in &card_lvls {
            let w = if lvl >= 2 { 1.0f32 } else { 0.5f32 };
            *centroid.entry(tid).or_insert(0.0) += w * tag_idf_light(pack, tid) * inv_n;
        }
    }
    let mut pairs: Vec<(u32, f32)> = centroid.into_iter().collect();
    pairs.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    pairs.truncate(48);
    // Centroid entries are ALREADY IDF-weighted (matches `score_tag_seeds` without double-IDF!)
    score_tag_weighted_light(pack, &pairs, false)
}

fn score_seed_blend_light(
    pack: &Pack,
    seeds: &[usize],
    dense: &DenseModels,
    vmask: Option<&[bool]>,
) -> (Vec<f32>, Vec<String>) {
    let s_tag = score_tag_seeds_light(pack, seeds);
    let s_svd = dense.score_svd_seeds(seeds);
    let s_pot = dense.score_potion_seeds(seeds);
    let has_any_tags = seeds
        .iter()
        .any(|&s| s < pack.n_cards && !pack.card_direct_tags[s].is_empty());

    // Extract lightweight lexical text similarity from seed oracle texts so `similar` stays purely mechanical
    // (never leaking collaborative Synergy staples like Sol Ring into Swords to Plowshares! Opus P2 #9)
    let mut seed_text = String::new();
    for &s in seeds.iter().take(4) {
        if s < pack.n_cards {
            if !seed_text.is_empty() {
                seed_text.push(' ');
            }
            seed_text.push_str(pack.type_lines.get(s));
            seed_text.push(' ');
            seed_text.push_str(pack.oracles.get(s));
        }
    }
    let s_lex = if !seed_text.is_empty() {
        score_bm25_light(pack, &seed_text, "", 0.0, vmask)
    } else {
        vec![0.0f32; pack.n_cards]
    };
    let max_lex = s_lex.iter().copied().fold(0.0f32, f32::max).max(1e-6);

    // Fallback to Synergy ONLY for the rare tagless cards (~487 cards) when neither SVD nor Potion is loaded
    let s_syn_fallback = if !has_any_tags && s_svd.is_none() && s_pot.is_none() {
        dense.score_synergy_seeds(seeds)
    } else {
        None
    };

    let mut used = Vec::new();
    if s_svd.is_some() {
        used.push("svd".to_string());
    }
    if s_pot.is_some() {
        used.push("potion".to_string());
    }
    if s_syn_fallback.is_some() {
        used.push("synergy".to_string());
    }

    let scores = (0..pack.n_cards)
        .map(|i| {
            let t_v = s_tag[i].max(0.0);
            let l_v = s_lex[i].max(0.0) / max_lex;
            if let Some(ref v_svd) = s_svd {
                let p_v = s_pot.as_ref().map_or(0.0, |vp| vp[i].max(0.0));
                0.45 * l_v + 0.35 * t_v + 0.17 * v_svd[i].max(0.0) + 0.03 * p_v
            } else if let Some(ref v_syn) = s_syn_fallback {
                0.65 * l_v + 0.35 * v_syn[i].max(0.0)
            } else {
                0.45 * l_v + 0.55 * t_v
            }
        })
        .collect();
    (scores, used)
}

#[inline]
fn token_matches_ci(tok_lower: &str, q: &str) -> bool {
    if tok_lower == q {
        return true;
    }
    let wl = tok_lower.len();
    let ql = q.len();
    // Lightweight singular/plural match for regular words (not +1/+1 or {W})
    if ql >= 4 && wl == ql + 1 && tok_lower.as_bytes()[ql] == b's' && tok_lower.starts_with(q) {
        return true;
    }
    if wl >= 4 && ql == wl + 1 && q.as_bytes()[wl] == b's' && q.starts_with(tok_lower) {
        return true;
    }
    false
}

/// Zero-build streaming BM25 reusing `bm25_raw_tokens` + `keep_bm25_token` (preserves `+1/+1`, `-1/-1`, `{W}{U}`!)
/// with per-term weights so expanded synonyms (`0.45`) never drown out user query terms (`1.0`).
fn score_bm25_light(
    pack: &Pack,
    primary_q: &str,
    extra_q: &str,
    extra_weight: f32,
    vmask: Option<&[bool]>,
) -> Vec<f32> {
    const MAX_TERMS: usize = 32;
    let mut terms: Vec<String> = Vec::with_capacity(MAX_TERMS);
    let mut term_weights = [0.0f32; MAX_TERMS];
    let mut seq_ids: Vec<u8> = Vec::with_capacity(32);
    let mut add_terms = |src: &str, w: f32, record_seq: bool| {
        if src.trim().is_empty() || w <= 0.0 {
            return;
        }
        let lower = src.to_ascii_lowercase();
        let mut raw_buf: Vec<&str> = Vec::with_capacity(32);
        bm25_raw_tokens(&lower, &mut raw_buf);
        for &tok in &raw_buf {
            if !keep_bm25_token(tok) {
                continue;
            }
            let tid = if let Some(pos) = terms.iter().position(|t| t == tok) {
                if w > term_weights[pos] {
                    term_weights[pos] = w;
                }
                pos
            } else if terms.len() < MAX_TERMS {
                let pos = terms.len();
                terms.push(tok.to_string());
                term_weights[pos] = w;
                pos
            } else {
                continue;
            };
            if record_seq && seq_ids.len() < 32 {
                seq_ids.push(tid as u8);
            }
        }
    };

    add_terms(primary_q, 1.0, true);
    if extra_weight > 0.0 && !extra_q.trim().is_empty() {
        add_terms(extra_q, extra_weight, false);
    }

    let mut scores = vec![0.0f32; pack.n_cards];
    if terms.is_empty() {
        return scores;
    }

    let mut bigrams: Vec<(u8, u8)> = Vec::with_capacity(12);
    for win in seq_ids.windows(2) {
        let pair = (win[0], win[1]);
        if !bigrams.contains(&pair) && bigrams.len() < 12 {
            bigrams.push(pair);
        }
    }

    let n_terms = terms.len();
    let first_bytes: Vec<u8> = terms.iter().map(|t| t.as_bytes()[0]).collect();
    let mut df = [0u32; MAX_TERMS];
    let mut hits: Vec<(u32, u16, Vec<(u8, f32)>, u8)> = Vec::with_capacity(1024);
    let mut total_words: u64 = 0;
    let mut counted_docs: u64 = 0;

    let mut doc_lower = String::with_capacity(256);

    let mut scan_str = |src: &str,
                        field_w: f32,
                        tf: &mut [f32; MAX_TERMS],
                        bg_hits: &mut u8,
                        word_cnt: &mut u32| {
        if src.is_empty() {
            return;
        }
        doc_lower.clear();
        doc_lower.push_str(src);
        doc_lower.make_ascii_lowercase();
        let mut doc_toks: Vec<&str> = Vec::with_capacity(64);
        bm25_raw_tokens(&doc_lower, &mut doc_toks);
        let mut prev_tid: Option<u8> = None;
        for &tok in &doc_toks {
            *word_cnt += 1;
            let fb = tok.as_bytes()[0];
            let mut matched: Option<u8> = None;
            for ti in 0..n_terms {
                if first_bytes[ti] == fb && token_matches_ci(tok, &terms[ti]) {
                    tf[ti] += field_w;
                    matched = Some(ti as u8);
                    break;
                }
            }
            if let (Some(pr), Some(cur)) = (prev_tid, matched) {
                if bigrams.contains(&(pr, cur)) {
                    *bg_hits = bg_hits.saturating_add(1);
                }
            }
            prev_tid = matched;
        }
    };

    for i in 0..pack.n_cards {
        if let Some(m) = vmask {
            if !m[i] {
                continue;
            }
        }
        let mut tf = [0.0f32; MAX_TERMS];
        let mut bg_hits = 0u8;
        let mut wc = 0u32;
        // Match SearchIndex (`build_rich_text`): index base card type + oracle text only
        // (never card names or flavor subtypes, so slang queries like "mana rock" or "board wipe"
        // cannot be hijacked by unrelated flavor words like "Rock Soldiers" or "Wipe Clean").
        let type_line = pack.type_lines.get(i);
        let base_type = type_line.split('—').next().unwrap_or(type_line);
        scan_str(base_type, 1.0, &mut tf, &mut bg_hits, &mut wc);
        scan_str(pack.oracles.get(i), 1.0, &mut tf, &mut bg_hits, &mut wc);
        total_words += wc as u64;
        counted_docs += 1;
        let mut sparse_tf: Vec<(u8, f32)> = Vec::new();
        for ti in 0..n_terms {
            if tf[ti] > 0.0 {
                df[ti] += 1;
                sparse_tf.push((ti as u8, tf[ti]));
            }
        }
        if !sparse_tf.is_empty() {
            hits.push((i as u32, wc.min(u16::MAX as u32) as u16, sparse_tf, bg_hits));
        }
    }

    if hits.is_empty() {
        return scores;
    }
    let n_docs = counted_docs.max(1) as f32;
    let avg_dl = ((total_words as f32) / n_docs).max(1.0);
    let mut idf = [0.0f32; MAX_TERMS];
    for ti in 0..n_terms {
        let d = df[ti] as f32;
        idf[ti] = ((n_docs - d + 0.5) / (d + 0.5) + 1.0).ln().max(0.1) * term_weights[ti];
    }

    for (doc, wc, sparse_tf, bg_hits) in hits {
        let dl_norm = 1.2 * (0.25 + 0.75 * (wc as f32 / avg_dl));
        let mut sc = 0.0f32;
        for (ti, f) in sparse_tf {
            sc += idf[ti as usize] * (f * 2.2) / (f + dl_norm);
        }
        if bg_hits > 0 {
            sc *= 1.0 + 0.18 * (bg_hits.min(4) as f32);
        }
        scores[doc as usize] = sc;
    }
    scores
}

fn score_tag_prf_light(pack: &Pack, bm25: &[f32], mask: &[bool], top_k: usize) -> (Vec<f32>, Vec<String>) {
    let fb = top_indices(bm25, Some(mask), top_k, None);
    if fb.is_empty() || pack.tag_postings.is_empty() {
        return (vec![0.0; pack.n_cards], vec![]);
    }
    let mut centroid: HashMap<u32, f32> = HashMap::new();
    let mut card_lvls: HashMap<u32, u8> = HashMap::with_capacity(64);
    for (rank, &doc) in fb.iter().enumerate() {
        let decay = 1.0f32 / (1.0 + 0.35 * (rank as f32));
        card_lvls.clear();
        for &tid in &pack.card_direct_tags[doc] {
            card_lvls.insert(tid, 2);
            if let Some(ancs) = pack.tag_ancestors.get(tid as usize) {
                for &anc in ancs {
                    card_lvls.entry(anc).or_insert(1);
                }
            }
        }
        let inv_n = 1.0 / pack.card_tag_norm[doc];
        for (&tid, &lvl) in &card_lvls {
            let w = if lvl >= 2 { 1.0f32 } else { 0.5f32 };
            *centroid.entry(tid).or_insert(0.0) += decay * w * tag_idf_light(pack, tid) * inv_n;
        }
    }
    let norm2: f32 = centroid.values().map(|v| v * v).sum();
    if norm2 <= 1e-16 {
        return (vec![0.0; pack.n_cards], vec![]);
    }
    let inv = 1.0 / norm2.sqrt();
    let mut pairs: Vec<(u32, f32)> = centroid.into_iter().map(|(k, v)| (k, v * inv)).collect();
    pairs.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let inferred: Vec<String> = pairs
        .iter()
        .take(6)
        .filter(|&&(_, v)| v > 0.08)
        .map(|&(tid, _)| pack.tag_slugs.get(tid as usize).to_string())
        .collect();
    pairs.truncate(24);
    // Already IDF-weighted & normalized -> `apply_idf = false` (no double-IDF!)
    let sc = score_tag_weighted_light(pack, &pairs, false);
    (sc, inferred)
}

pub fn format_hit(pack: &Pack, idx_opt: Option<&SearchIndex>, i: usize) -> CardHitOut {
    let (img_front, img_back) = pack.card_image_urls(i);
    let mut ftags: Vec<(f32, String)> = pack.card_direct_tags[i]
        .iter()
        .map(|&tid| {
            let idf = idx_opt
                .and_then(|s| s.tag_idf.get(tid as usize).copied())
                .unwrap_or_else(|| tag_idf_light(pack, tid));
            (idf, pack.tag_slugs.get(tid as usize).to_string())
        })
        .collect();
    ftags.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let top_tags: Vec<String> = ftags.into_iter().take(10).map(|(_, s)| s).collect();
    let fl = pack.flags[i];
    let tb = pack.trig_bits[i];
    let usd_c = pack.price_usd_cents.get(i).copied().unwrap_or(0);
    let eur_c = pack.price_eur_cents.get(i).copied().unwrap_or(0);
    let rar_c = pack.rarity.get(i).copied().unwrap_or(0);
    let pm_b = pack.produced_mana_bits.get(i).copied().unwrap_or(0);
    let partner_mask =
        TRIG_GENERIC_PARTNER | TRIG_CHOOSE_BG | TRIG_IS_DOCTOR | TRIG_DOCTORS_COMPANION | TRIG_LEGENDARY_BG;
    CardHitOut {
        idx: i,
        id: format_uuid(&pack.uuids[i]),
        name: pack.names.get(i).to_string(),
        mana_cost: pack.mana_costs.get(i).to_string(),
        cmc: (pack.cmc_x2[i] as f32) * 0.5,
        color_identity: format_ci(pack.ci_bits[i]),
        type_line: pack.type_lines.get(i).to_string(),
        stats: pack.stats.get(i).to_string(),
        layout_label: pack.layout_labels.get(i).to_string(),
        set: pack.sets.get(i).to_string(),
        released_at: format_date(pack.released_u32[i]),
        edhrec_rank: if pack.edhrec_rank[i] > 0 { Some(pack.edhrec_rank[i]) } else { None },
        price_usd: if usd_c > 0 { Some((usd_c as f32) / 100.0) } else { None },
        price_eur: if eur_c > 0 { Some((eur_c as f32) / 100.0) } else { None },
        rarity: format_rarity(rar_c).map(str::to_string),
        can_be_commander: (fl & FLAG_SINGLE_CMDR != 0) || (tb & partner_mask != 0),
        is_partner_capable: tb & partner_mask != 0,
        produced_mana: format_produced_mana(pm_b),
        game_changer: fl & FLAG_GC != 0,
        is_new_release: fl & FLAG_NEW_RELEASE != 0,
        is_sleeper: fl & FLAG_SLEEPER != 0,
        image_url: img_front,
        back_image_url: img_back,
        oracle: pack.oracles.get(i).to_string(),
        functional_tags: top_tags,
        rrf_score: None,
        sim: None,
        relevance: None,
        channel_groups: None,
        edhrec_synergy: None,
        edhrec_lift: None,
        edhrec_num_decks: None,
        edhrec_pages: None,
        two_card_combo_with: None,
        guardrail_warnings: None,
        why: None,
    }
}

fn build_mask(
    pack: &Pack,
    req: &QueryRequest,
    ci_override: Option<u8>,
    extra_excl: &HashSet<usize>,
    js_mask: Option<&[u8]>,
    include_structured_tags: bool,
) -> Result<Vec<bool>, String> {
    let n = pack.n_cards;
    let mut mask = vec![true; n];

    let allowed_ci = match (&req.ci, ci_override) {
        (Some(raw), Some(ov)) if !raw.trim().is_empty() => Some(parse_color_identity_bits(raw)? & ov),
        (Some(raw), None) if !raw.trim().is_empty() => Some(parse_color_identity_bits(raw)?),
        (_, Some(ov)) => Some(ov),
        _ => None,
    };
    let rel_floor = match &req.released_after {
        Some(d) if !d.trim().is_empty() => Some(parse_date_floor(d)?),
        _ => None,
    };
    let rel_ceil = match &req.released_before {
        Some(d) if !d.trim().is_empty() => Some(parse_date_floor(d)?),
        _ => None,
    };

    let mut excl_set = extra_excl.clone();
    if let Some(names) = &req.exclude_names {
        for nm in names {
            if let Some(i) = pack.lookup_card(nm) {
                excl_set.insert(i);
            }
        }
    }

    let resolve_tag = |raw: &str| -> Result<u32, String> {
        pack.resolve_tag(raw)
            .ok_or_else(|| format!("Unknown Scryfall oracle tag: '{raw}'"))
    };

    let not_tag_docs: HashSet<usize> = if let Some(nt) = &req.not_tags {
        let mut s = HashSet::new();
        for t in nt {
            s.extend(pack.docs_for_tag(resolve_tag(t)?, true));
        }
        s
    } else {
        HashSet::new()
    };

    let req_tag_sets: Vec<HashSet<usize>> = if include_structured_tags {
        let mut out = Vec::new();
        if let Some(ts) = &req.tags {
            for t in ts {
                out.push(pack.docs_for_tag(resolve_tag(t)?, true));
            }
        }
        out
    } else {
        vec![]
    };

    let any_tag_sets: Vec<HashSet<usize>> = if include_structured_tags {
        let mut out = Vec::new();
        if let Some(grps) = &req.any_tags {
            for grp in grps {
                if grp.is_empty() {
                    continue;
                }
                let mut u = HashSet::new();
                for t in grp {
                    u.extend(pack.docs_for_tag(resolve_tag(t)?, true));
                }
                out.push(u);
            }
        }
        out
    } else {
        vec![]
    };

    let trig_req_bit = if include_structured_tags {
        match req.trigger_subject.as_deref() {
            Some("you") => Some(TRIG_YOU),
            Some("opponent") => Some(TRIG_OPPONENT),
            Some("any") => Some(TRIG_ANY),
            Some("") | None => None,
            Some(other) => return Err(format!("Unknown trigger_subject: '{other}'")),
        }
    } else {
        None
    };

    let no_gc = req.no_gc.unwrap_or(false);
    let excl_lands = req.exclude_lands.unwrap_or(false);
    let new_only = req.new_only.unwrap_or(false);
    let sleeper_only = req.sleeper_only.unwrap_or(false);
    let commander_only = req.commander_only.unwrap_or(false);
    let partner_mask =
        TRIG_GENERIC_PARTNER | TRIG_CHOOSE_BG | TRIG_IS_DOCTOR | TRIG_DOCTORS_COMPANION | TRIG_LEGENDARY_BG;
    let usd_min_c = req.usd_min.filter(|v| v.is_finite() && *v >= 0.0).map(|v| (v * 100.0).round() as u32);
    let usd_max_c = req.usd_max.filter(|v| v.is_finite() && *v >= 0.0).map(|v| (v * 100.0).round() as u32);
    let eur_min_c = req.eur_min.filter(|v| v.is_finite() && *v >= 0.0).map(|v| (v * 100.0).round() as u32);
    let eur_max_c = req.eur_max.filter(|v| v.is_finite() && *v >= 0.0).map(|v| (v * 100.0).round() as u32);

    let parse_rarity_mask = |list: &Option<Vec<String>>| -> u8 {
        let mut bits = 0u8;
        if let Some(items) = list {
            for r in items {
                match r.trim().to_ascii_lowercase().as_str() {
                    "c" | "common" => bits |= 1 << 1,
                    "u" | "uncommon" => bits |= 1 << 2,
                    "r" | "rare" => bits |= 1 << 3,
                    "m" | "mythic" => bits |= 1 << 4,
                    _ => {}
                }
            }
        }
        bits
    };
    let req_rar_mask = parse_rarity_mask(&req.rarities);
    let not_rar_mask = parse_rarity_mask(&req.not_rarities);

    let color_filter_bits = match &req.colors {
        Some(raw) if !raw.trim().is_empty() => Some(parse_color_identity_bits(raw)?),
        _ => None,
    };
    let color_mode = req.color_mode.as_deref().unwrap_or("at_least");

    let ci_sub_bits = match &req.ci_filter {
        Some(raw) if !raw.trim().is_empty() => Some(parse_color_identity_bits(raw)?),
        _ => None,
    };
    let ci_sub_mode = req.ci_mode.as_deref().unwrap_or("subset");

    let not_oracle_phrases: Vec<String> = req
        .not_oracle_contains
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let any_oracle_groups: Vec<Vec<String>> = req
        .any_oracle_contains
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|grp| {
            grp.iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .filter(|g| !g.is_empty())
        .collect();
    let req_keywords: Vec<String> = req
        .keywords
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let not_keywords: Vec<String> = req
        .not_keywords
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let req_sets: Vec<String> = req
        .sets
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let not_sets: Vec<String> = req
        .not_sets
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let any_type_groups: Vec<Vec<String>> = req
        .any_type_terms
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(|grp| {
            grp.iter()
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        })
        .filter(|g| !g.is_empty())
        .collect();

    let name_sub = req
        .name_contains
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let use_js = req.use_js_mask.unwrap_or(false);

    for i in 0..n {
        if use_js {
            if let Some(jm) = js_mask {
                let byte_i = i >> 3;
                let bit = 1u8 << (i & 7);
                if byte_i >= jm.len() || (jm[byte_i] & bit) == 0 {
                    mask[i] = false;
                    continue;
                }
            }
        }
        if excl_set.contains(&i) || not_tag_docs.contains(&i) {
            mask[i] = false;
            continue;
        }
        if let Some(ci_b) = allowed_ci {
            if (pack.ci_bits[i] & !ci_b) != 0 {
                mask[i] = false;
                continue;
            }
        }
        if let Some(sub_b) = ci_sub_bits {
            let card_ci = pack.ci_bits[i];
            let ok = match ci_sub_mode {
                "exact" => card_ci == sub_b,
                "at_least" => (card_ci & sub_b) == sub_b && (sub_b != 0 || card_ci == 0),
                _ => (card_ci & !sub_b) == 0,
            };
            if !ok {
                mask[i] = false;
                continue;
            }
        }
        if let Some(col_b) = color_filter_bits {
            let card_col = pack.color_bits[i];
            let ok = match color_mode {
                "exact" => card_col == col_b,
                "subset" => (card_col & !col_b) == 0,
                _ => {
                    if col_b == 0 {
                        card_col == 0
                    } else {
                        (card_col & col_b) == col_b
                    }
                }
            };
            if !ok {
                mask[i] = false;
                continue;
            }
        }
        let fl = pack.flags[i];
        let is_cmdr_eligible =
            (fl & FLAG_SINGLE_CMDR != 0) || (pack.trig_bits[i] & partner_mask != 0);
        if commander_only && !is_cmdr_eligible {
            mask[i] = false;
            continue;
        }
        if let Some(want_cmdr) = req.is_commander {
            if is_cmdr_eligible != want_cmdr {
                mask[i] = false;
                continue;
            }
        }
        if let Some(want_partner) = req.is_partner {
            let mut has_partner = (pack.trig_bits[i] & partner_mask) != 0;
            if !has_partner {
                let kw_l = pack.keywords.get(i).to_ascii_lowercase();
                has_partner = kw_l
                    .split([',', ';'])
                    .map(str::trim)
                    .any(|k| {
                        k == "partner"
                            || k == "partner with"
                            || k == "friends forever"
                            || k == "doctor's companion"
                            || k == "choose a background"
                    });
            }
            if !has_partner {
                let ol = pack.oracles.get(i).to_ascii_lowercase();
                has_partner = ol.contains("partner with ")
                    || ol.contains("partner—")
                    || ol.contains("friends forever");
            }
            if has_partner != want_partner {
                mask[i] = false;
                continue;
            }
        }
        if let Some(want_mdfc) = req.is_mdfc {
            let has_mdfc =
                (fl & FLAG_MDFC_LAND) != 0 || pack.layout_labels.get(i) == "modal_dfc";
            if has_mdfc != want_mdfc {
                mask[i] = false;
                continue;
            }
        }
        if let Some(want_transform) = req.is_transform {
            let has_transform = pack.layout_labels.get(i) == "transform";
            if has_transform != want_transform {
                mask[i] = false;
                continue;
            }
        }
        if let Some(want_dfc) = req.is_dfc {
            let has_dfc = (fl & FLAG_HAS_BACK_IMAGE) != 0;
            if has_dfc != want_dfc {
                mask[i] = false;
                continue;
            }
        }
        if let Some(want_reprint) = req.is_reprint {
            let has_reprint = (fl & FLAG_REPRINT) != 0;
            if has_reprint != want_reprint {
                mask[i] = false;
                continue;
            }
        }
        if !req_sets.is_empty() || !not_sets.is_empty() {
            let scode = pack.sets.get(i).to_ascii_lowercase();
            if (!req_sets.is_empty() && !req_sets.iter().any(|s| s == &scode))
                || (!not_sets.is_empty() && not_sets.iter().any(|s| s == &scode))
            {
                mask[i] = false;
                continue;
            }
        }
        if !req_keywords.is_empty() || !not_keywords.is_empty() {
            let kw_raw = pack.keywords.get(i).to_ascii_lowercase();
            let has_kw = |want: &str| {
                kw_raw
                    .split([',', ';'])
                    .map(str::trim)
                    .any(|k| k == want)
            };
            if (!req_keywords.is_empty() && !req_keywords.iter().all(|k| has_kw(k)))
                || (!not_keywords.is_empty() && not_keywords.iter().any(|k| has_kw(k)))
            {
                mask[i] = false;
                continue;
            }
        }
        if no_gc && ((fl & FLAG_GC != 0) || is_permanent_fast_mana_gc(pack.names.get(i))) {
            mask[i] = false;
            continue;
        }
        if excl_lands && (fl & FLAG_IS_LAND != 0) {
            mask[i] = false;
            continue;
        }
        if new_only && (fl & FLAG_REPRINT != 0) {
            mask[i] = false;
            continue;
        }
        if sleeper_only && (fl & FLAG_SLEEPER == 0) {
            mask[i] = false;
            continue;
        }
        if usd_min_c.is_some() || usd_max_c.is_some() {
            let p = pack.price_usd_cents.get(i).copied().unwrap_or(0);
            if p == 0
                || usd_min_c.is_some_and(|lo| p < lo)
                || usd_max_c.is_some_and(|hi| p > hi)
            {
                mask[i] = false;
                continue;
            }
        }
        if eur_min_c.is_some() || eur_max_c.is_some() {
            let p = pack.price_eur_cents.get(i).copied().unwrap_or(0);
            if p == 0
                || eur_min_c.is_some_and(|lo| p < lo)
                || eur_max_c.is_some_and(|hi| p > hi)
            {
                mask[i] = false;
                continue;
            }
        }
        if req_rar_mask != 0 || not_rar_mask != 0 {
            let rc = pack.rarity.get(i).copied().unwrap_or(0);
            let rbit = if rc > 0 && rc <= 4 { 1u8 << rc } else { 0u8 };
            if (req_rar_mask != 0 && (rbit & req_rar_mask) == 0)
                || (not_rar_mask != 0 && (rbit & not_rar_mask) != 0)
            {
                mask[i] = false;
                continue;
            }
        }
        if !not_oracle_phrases.is_empty() || !any_oracle_groups.is_empty() {
            let olow = pack.oracles.get(i).to_ascii_lowercase();
            if not_oracle_phrases.iter().any(|p| olow.contains(p.as_str())) {
                mask[i] = false;
                continue;
            }
            if !any_oracle_groups
                .iter()
                .all(|grp| grp.iter().any(|p| olow.contains(p.as_str())))
            {
                mask[i] = false;
                continue;
            }
        }
        let mv = (pack.cmc_x2[i] as f32) * 0.5;
        if let Some(lo) = req.mv_min {
            if mv < lo {
                mask[i] = false;
                continue;
            }
        }
        if let Some(hi) = req.mv_max {
            if mv > hi {
                mask[i] = false;
                continue;
            }
        }
        if let Some(rf) = rel_floor {
            if pack.released_u32[i] < rf {
                mask[i] = false;
                continue;
            }
        }
        if let Some(rc) = rel_ceil {
            if pack.released_u32[i] == 0 || pack.released_u32[i] > rc {
                mask[i] = false;
                continue;
            }
        }
        if req.power_min.is_some() || req.power_max.is_some() {
            let px = pack.power_x2[i];
            if px == i16::MIN {
                mask[i] = false;
                continue;
            }
            let pv = (px as f32) * 0.5;
            if req.power_min.is_some_and(|lo| pv < lo) || req.power_max.is_some_and(|hi| pv > hi) {
                mask[i] = false;
                continue;
            }
        }
        if req.toughness_min.is_some() || req.toughness_max.is_some() {
            let tx = pack.toughness_x2[i];
            if tx == i16::MIN {
                mask[i] = false;
                continue;
            }
            let tv = (tx as f32) * 0.5;
            if req.toughness_min.is_some_and(|lo| tv < lo)
                || req.toughness_max.is_some_and(|hi| tv > hi)
            {
                mask[i] = false;
                continue;
            }
        }
        if let Some(wt) = &req.card_types {
            if !wt.is_empty() && !matches_type(pack.type_lines.get(i), wt) {
                mask[i] = false;
                continue;
            }
        }
        if let Some(bt) = &req.not_types {
            if !bt.is_empty() && matches_type(pack.type_lines.get(i), bt) {
                mask[i] = false;
                continue;
            }
        }
        if req.type_terms.as_ref().is_some_and(|v| !v.is_empty())
            || req.not_type_terms.as_ref().is_some_and(|v| !v.is_empty())
            || !any_type_groups.is_empty()
        {
            let tl_low = pack.type_lines.get(i).to_ascii_lowercase();
            if let Some(terms) = &req.type_terms {
                if !terms.iter().all(|t| type_line_has_word(&tl_low, t)) {
                    mask[i] = false;
                    continue;
                }
            }
            if let Some(nterms) = &req.not_type_terms {
                if nterms.iter().any(|t| type_line_has_word(&tl_low, t)) {
                    mask[i] = false;
                    continue;
                }
            }
            if !any_type_groups
                .iter()
                .all(|grp| grp.iter().any(|t| type_line_has_word(&tl_low, t)))
            {
                mask[i] = false;
                continue;
            }
        }
        if let Some(sub) = &name_sub {
            if !pack.names.get(i).to_ascii_lowercase().contains(sub) {
                mask[i] = false;
                continue;
            }
        }
        if let Some(tb) = trig_req_bit {
            if (pack.trig_bits[i] & tb) == 0 {
                mask[i] = false;
                continue;
            }
        }
        if req_tag_sets.iter().any(|s| !s.contains(&i)) {
            mask[i] = false;
            continue;
        }
        if any_tag_sets.iter().any(|s| !s.contains(&i)) {
            mask[i] = false;
            continue;
        }
    }
    Ok(mask)
}

pub fn run_find(
    pack: &Pack,
    idx_opt: Option<&SearchIndex>,
    combos: Option<&ComboIndex>,
    req: &QueryRequest,
    js_mask: Option<&[u8]>,
) -> Result<SearchResponse, String> {
    let mut excl_set = HashSet::new();
    let mut two_card_partners: HashMap<usize, Vec<String>> = HashMap::new();
    if let (Some(cidx), Some(dtext)) = (
        combos,
        req.combo_deck_text
            .as_deref()
            .or(req.for_deck_text.as_deref())
            .filter(|s| !s.trim().is_empty()),
    ) {
        if let Ok(parsed) = parse_decklist_text(dtext) {
            let mut deck_all = HashSet::new();
            let mut deck_cmdrs = HashSet::new();
            for nm in &parsed.commanders {
                if let Some(i) = pack.lookup_card(nm) {
                    deck_all.insert(i);
                    deck_cmdrs.insert(i);
                }
            }
            for (nm, _) in &parsed.mainboard {
                if let Some(i) = pack.lookup_card(nm) {
                    deck_all.insert(i);
                }
            }
            if !deck_all.is_empty() {
                let (completers, pmap) = cidx.two_card_completers_for_deck(pack, &deck_all, &deck_cmdrs);
                if req.exclude_two_card_combos.unwrap_or(false) {
                    excl_set.extend(completers);
                } else {
                    two_card_partners = pmap;
                }
            }
        }
    }
    let mask = build_mask(pack, req, None, &excl_set, js_mask, true)?;
    let mut idxs: Vec<usize> = (0..pack.n_cards).filter(|&i| mask[i]).collect();

    let mut rel_scores: Option<Vec<f32>> = None;
    if let Some(concept) = req.concept.as_deref().filter(|s| !s.trim().is_empty()) {
        if let Some(sidx) = idx_opt {
            let bm = sidx.score_bm25(concept);
            let tf = sidx.score_tfidf_text(concept);
            let max_b = bm.iter().copied().fold(0.0f32, f32::max).max(1e-6);
            let max_t = tf.iter().copied().fold(0.0f32, f32::max).max(1e-6);
            let rel: Vec<f32> = (0..pack.n_cards)
                .map(|i| 0.65 * (bm[i] / max_b) + 0.35 * (tf[i] / max_t))
                .collect();
            rel_scores = Some(rel);
        } else {
            let bm = score_bm25_light(pack, concept, "", 0.0, Some(&mask));
            let max_b = bm.iter().copied().fold(0.0f32, f32::max).max(1e-6);
            let rel: Vec<f32> = (0..pack.n_cards).map(|i| bm[i] / max_b).collect();
            rel_scores = Some(rel);
        }
    }

    let sort_mode = req.sort.as_deref().unwrap_or(if rel_scores.is_some() { "relevance" } else { "edhrec" });
    let rk_of = |i: usize| if pack.edhrec_rank[i] > 0 { pack.edhrec_rank[i] } else { u32::MAX };
    let rel_of = |i: usize| rel_scores.as_ref().map_or(0.0, |v| v[i]);

    match sort_mode {
        "relevance" if rel_scores.is_some() => idxs.sort_by(|&a, &b| {
            rel_of(b).total_cmp(&rel_of(a))
                .then_with(|| rk_of(a).cmp(&rk_of(b)))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
        "sleeper" => idxs.sort_by(|&a, &b| {
            let sa = if pack.flags[a] & FLAG_SLEEPER != 0 { 0u8 } else { 1 };
            let sb = if pack.flags[b] & FLAG_SLEEPER != 0 { 0u8 } else { 1 };
            sa.cmp(&sb)
                .then_with(|| rel_of(b).total_cmp(&rel_of(a)))
                .then_with(|| rk_of(a).cmp(&rk_of(b)))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
        "newest" => idxs.sort_by(|&a, &b| {
            let na = if pack.flags[a] & FLAG_NEW_RELEASE != 0 { 0u8 } else { 1 };
            let nb = if pack.flags[b] & FLAG_NEW_RELEASE != 0 { 0u8 } else { 1 };
            na.cmp(&nb)
                .then_with(|| pack.released_u32[b].cmp(&pack.released_u32[a]))
                .then_with(|| rk_of(a).cmp(&rk_of(b)))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
        "mv" => idxs.sort_by(|&a, &b| {
            pack.cmc_x2[a].cmp(&pack.cmc_x2[b])
                .then_with(|| rk_of(a).cmp(&rk_of(b)))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
        "price_eur" => idxs.sort_by(|&a, &b| {
            let pa = pack.price_eur_cents.get(a).copied().unwrap_or(0);
            let pb = pack.price_eur_cents.get(b).copied().unwrap_or(0);
            let ka = if pa > 0 { pa } else { u32::MAX };
            let kb = if pb > 0 { pb } else { u32::MAX };
            ka.cmp(&kb)
                .then_with(|| rk_of(a).cmp(&rk_of(b)))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
        "price_usd" => idxs.sort_by(|&a, &b| {
            let pa = pack.price_usd_cents.get(a).copied().unwrap_or(0);
            let pb = pack.price_usd_cents.get(b).copied().unwrap_or(0);
            let ka = if pa > 0 { pa } else { u32::MAX };
            let kb = if pb > 0 { pb } else { u32::MAX };
            ka.cmp(&kb)
                .then_with(|| rk_of(a).cmp(&rk_of(b)))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
        "name" => idxs.sort_by(|&a, &b| pack.names.get(a).cmp(pack.names.get(b))),
        _ => idxs.sort_by(|&a, &b| {
            rk_of(a).cmp(&rk_of(b))
                .then_with(|| pack.cmc_x2[a].cmp(&pack.cmc_x2[b]))
                .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
        }),
    }

    let total = idxs.len();
    let lim = req.top.unwrap_or(50);
    let slice = if lim == 0 || idxs.len() <= lim { &idxs[..] } else { &idxs[..lim] };
    let top: Vec<CardHitOut> = slice
        .iter()
        .map(|&i| {
            let mut hit = format_hit(pack, idx_opt, i);
            if let Some(ref rs) = rel_scores {
                hit.relevance = Some((rs[i] * 10000.0).round() / 10000.0);
            }
            if let Some(cp) = two_card_partners.get(&i) {
                hit.two_card_combo_with = Some(cp.clone());
            }
            hit
        })
        .collect();

    Ok(SearchResponse {
        total_matches: total,
        shown: top.len(),
        channel_groups: vec!["structured".into()],
        inferred_tags: vec![],
        active_models: vec![],
        top,
    })
}

pub fn run_similar(
    pack: &Pack,
    sidx_opt: Option<&SearchIndex>,
    dense: &DenseModels,
    req: &QueryRequest,
    js_mask: Option<&[u8]>,
) -> Result<SearchResponse, String> {
    let raw_seeds = req.like.as_deref().unwrap_or(&[]);
    if raw_seeds.is_empty() {
        return Err("Provide at least one seed card in `like`.".into());
    }
    let mut seed_idxs = Vec::with_capacity(raw_seeds.len());
    for nm in raw_seeds {
        let i = pack
            .lookup_card(nm)
            .ok_or_else(|| format!("Card not found in Commander-legal DB: '{nm}'"))?;
        seed_idxs.push(i);
    }
    let seed_set: HashSet<usize> = seed_idxs.iter().copied().collect();
    let mask = build_mask(pack, req, None, &seed_set, js_mask, false)?;
    let (scores, active_models) = match sidx_opt {
        Some(sidx) => sidx.score_seed_blend(&seed_idxs, dense),
        None => score_seed_blend_light(pack, &seed_idxs, dense, Some(&mask)),
    };
    let lim = req.top.unwrap_or(24);
    let cands = top_indices(&scores, Some(&mask), if lim == 0 { 200 } else { lim }, Some(&seed_set));
    let top: Vec<CardHitOut> = cands
        .iter()
        .map(|&i| {
            let mut hit = format_hit(pack, sidx_opt, i);
            hit.sim = Some((scores[i] * 10000.0).round() / 10000.0);
            hit
        })
        .collect();

    Ok(SearchResponse {
        total_matches: top.len(),
        shown: top.len(),
        channel_groups: vec!["like".into()],
        inferred_tags: vec![],
        active_models,
        top,
    })
}

pub fn run_discover(
    pack: &Pack,
    sidx_opt: Option<&SearchIndex>,
    dense: &DenseModels,
    combos: Option<&ComboIndex>,
    req: &QueryRequest,
    js_mask: Option<&[u8]>,
) -> Result<SearchResponse, String> {
    let mut excl_set = HashSet::new();
    let mut deck_seeds = Vec::new();
    let mut deck_cmdr_vec = Vec::new();
    let mut deck_nonlands_vec = Vec::new();
    let mut deck_all_idxs: HashSet<usize> = HashSet::new();
    let mut deck_cmdr_idxs: HashSet<usize> = HashSet::new();
    let mut ci_auto: Option<u8> = None;

    if let Some(prev) = &req.previously_cut {
        for nm in prev {
            if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
                excl_set.insert(i);
            }
        }
    }

    if let Some(dtext) = req.for_deck_text.as_deref().filter(|s| !s.trim().is_empty()) {
        let parsed = parse_decklist_text(dtext)?;
        let mut cmdr_idxs = Vec::new();
        let mut ci_b = 0u8;
        for nm in &parsed.commanders {
            if let Some(i) = pack.lookup_card(nm) {
                excl_set.insert(i);
                deck_all_idxs.insert(i);
                deck_cmdr_idxs.insert(i);
                cmdr_idxs.push(i);
                ci_b |= pack.ci_bits[i];
            }
        }
        if ci_b != 0 || !cmdr_idxs.is_empty() {
            ci_auto = Some(ci_b);
        }
        let mut nonlands = Vec::new();
        let mut seen: HashSet<usize> = cmdr_idxs.iter().copied().collect();
        for (nm, _) in &parsed.mainboard {
            if let Some(i) = pack.lookup_card(nm) {
                excl_set.insert(i);
                deck_all_idxs.insert(i);
                if seen.insert(i) && (pack.flags[i] & FLAG_IS_LAND == 0) {
                    nonlands.push(i);
                }
            }
        }
        let non_staples: Vec<usize> = nonlands
            .iter()
            .copied()
            .filter(|&i| pack.edhrec_rank[i] == 0 || pack.edhrec_rank[i] > 250)
            .collect();
        deck_cmdr_vec = cmdr_idxs.clone();
        deck_nonlands_vec = nonlands.clone();
        deck_seeds.extend(cmdr_idxs);
        if non_staples.len() >= 5 {
            deck_seeds.extend(non_staples);
        } else {
            deck_seeds.extend(nonlands);
        }
    }

    let mut two_card_partners: HashMap<usize, Vec<String>> = HashMap::new();
    if let Some(cidx) = combos {
        if deck_all_idxs.is_empty() {
            if let Some(dtext) = req.combo_deck_text.as_deref().filter(|s| !s.trim().is_empty()) {
                if let Ok(parsed) = parse_decklist_text(dtext) {
                    for nm in &parsed.commanders {
                        if let Some(i) = pack.lookup_card(nm) {
                            deck_all_idxs.insert(i);
                            deck_cmdr_idxs.insert(i);
                        }
                    }
                    for (nm, _) in &parsed.mainboard {
                        if let Some(i) = pack.lookup_card(nm) {
                            deck_all_idxs.insert(i);
                        }
                    }
                }
            }
        }
        if !deck_all_idxs.is_empty() {
            if req.exclude_all_combos.unwrap_or(false) {
                let (completers, _) = cidx.all_one_away_completers_for_deck(pack, &deck_all_idxs, &deck_cmdr_idxs);
                excl_set.extend(completers);
            } else {
                let (completers, pmap) = cidx.two_card_completers_for_deck(pack, &deck_all_idxs, &deck_cmdr_idxs);
                if req.exclude_two_card_combos.unwrap_or(false) {
                    excl_set.extend(completers);
                } else {
                    two_card_partners = pmap;
                }
            }
        }
    }

    let mut seed_idxs = Vec::new();
    if let Some(likes) = &req.like {
        for nm in likes {
            if nm.trim().is_empty() {
                continue;
            }
            let i = pack
                .lookup_card(nm)
                .ok_or_else(|| format!("Seed card not found: '{nm}'"))?;
            seed_idxs.push(i);
            excl_set.insert(i);
        }
    }

    let mut eff_req_excl_lands = req.exclude_lands;
    if !deck_seeds.is_empty() && eff_req_excl_lands.is_none() {
        let wants_land = req
            .card_types
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|t| t.eq_ignore_ascii_case("land"));
        if !wants_land {
            eff_req_excl_lands = Some(true);
        }
    }
    let mut adj_req = req.clone();
    adj_req.for_deck_text = None;
    adj_req.exclude_lands = eff_req_excl_lands;

    let guardrail_profile: Option<DeckGuardrailProfile> = if !deck_all_idxs.is_empty() {
        let deck_ci_bits = ci_auto.unwrap_or_else(|| {
            let mut bits = 0u8;
            for &idx in &deck_all_idxs {
                bits |= pack.ci_bits[idx];
            }
            bits
        });
        let deck_main_all: Vec<usize> = deck_all_idxs
            .iter()
            .copied()
            .filter(|i| !deck_cmdr_idxs.contains(i))
            .collect();
        let prof = DeckGuardrailProfile::from_deck(pack, &deck_cmdr_vec, &deck_main_all, deck_ci_bits);
        if let Some(cap) = req.max_gc {
            if prof.deck_gc_count >= cap {
                adj_req.no_gc = Some(true);
            }
        }
        Some(prof)
    } else {
        None
    };

    let has_structured = adj_req.tags.as_ref().is_some_and(|v| !v.is_empty())
        || adj_req.any_tags.as_ref().is_some_and(|v| !v.is_empty())
        || adj_req.trigger_subject.as_deref().is_some_and(|s| !s.is_empty())
        || adj_req.use_js_mask.unwrap_or(false)
        || adj_req.name_contains.as_deref().is_some_and(|s| !s.trim().is_empty());

    let mut vmask = build_mask(pack, &adj_req, ci_auto, &excl_set, None, false)?;
    let struct_idxs: Vec<usize> = if has_structured {
        let smask = build_mask(pack, &adj_req, ci_auto, &excl_set, js_mask, true)?;
        let list: Vec<usize> = (0..pack.n_cards).filter(|&i| smask[i] && vmask[i]).collect();
        if adj_req.strict_structured.unwrap_or(false) {
            vmask = smask;
        }
        list
    } else {
        vec![]
    };

    let mut channels: Vec<(String, Vec<usize>, f32)> = Vec::new();
    let mut inferred_tags = Vec::new();
    let mut active_models: Vec<String> = Vec::new();
    let mut add_active_model = |name: &str| {
        if !active_models.iter().any(|m| m == name) {
            active_models.push(name.to_string());
        }
    };
    let mut rel_score = vec![0.0f32; pack.n_cards];
    let mut has_rel = false;
    let mut inferred_polarity: Option<Polarity> = None;
    let per_ch_k = 150usize;

    if let Some(qt) = adj_req.concept.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let exp = expand_concept_query(pack, qt);
        if adj_req.trigger_subject.as_deref().unwrap_or("").is_empty() {
            inferred_polarity = exp.polarity;
        }
        let qt_bm = normalize_query_for_bm25(qt);
        let (s_bm, s_tf, s_lex_tags, s_prf, prf_tags) = if let Some(sidx) = sidx_opt {
            let mut bm = sidx.score_bm25(&qt_bm);
            let mut tf = sidx.score_tfidf_text(&qt_bm);
            if !exp.extra_terms.is_empty() {
                let s_bm_ex = sidx.score_bm25(&exp.extra_terms);
                let s_tf_ex = sidx.score_tfidf_text(&exp.extra_terms);
                for i in 0..pack.n_cards {
                    bm[i] += 0.45 * s_bm_ex[i];
                    tf[i] += 0.35 * s_tf_ex[i];
                }
            }
            let lex = sidx.score_tag_query(&exp.tag_weights);
            let (prf, ptags) = sidx.score_tag_prf(pack, &bm, &vmask, 8);
            (bm, tf, lex, prf, ptags)
        } else {
            let bm = score_bm25_light(pack, &qt_bm, &exp.extra_terms, 0.45, Some(&vmask));
            let tf = vec![0.0f32; pack.n_cards];
            let lex = score_tag_query_light(pack, &exp.tag_weights);
            let (prf, ptags) = score_tag_prf_light(pack, &bm, &vmask, 8);
            (bm, tf, lex, prf, ptags)
        };
        let s_pot = adj_req
            .potion_token_ids
            .as_deref()
            .filter(|v| !v.is_empty())
            .and_then(|ids| dense.score_potion_tokens(ids));
        if s_pot.is_some() {
            add_active_model("potion");
        }

        let mut seen_inf: HashSet<String> = HashSet::new();
        for t in exp.tag_slugs.into_iter().chain(prf_tags.into_iter()) {
            if seen_inf.insert(t.clone()) {
                inferred_tags.push(t);
            }
            if inferred_tags.len() >= 6 {
                break;
            }
        }

        let bm_max = s_bm
            .iter()
            .enumerate()
            .filter(|&(i, _)| vmask[i])
            .map(|(_, &v)| v)
            .fold(0.0f32, f32::max);
        let lex_rel_w = if sidx_opt.is_some() { 0.15f32 } else { 0.35f32 };
        let lex_ch_w = if sidx_opt.is_some() { 0.95f32 } else { 1.45f32 };
        for i in 0..pack.n_cards {
            if bm_max > 0.0 {
                rel_score[i] += 0.50 * s_bm[i].max(0.0) / bm_max;
            }
            rel_score[i] += 0.25 * s_tf[i].max(0.0)
                + s_pot.as_ref().map_or(0.0, |vp| 0.15 * vp[i].max(0.0))
                + lex_rel_w * s_lex_tags[i].max(0.0)
                + 0.10 * s_prf[i].max(0.0);
        }
        has_rel = true;

        for (cname, arr, w) in [
            ("concept_bm25", &s_bm, 1.5f32),
            ("concept_tag_lex", &s_lex_tags, lex_ch_w),
            ("concept_tfidf", &s_tf, 0.90f32),
            ("concept_tag_prf", &s_prf, 0.40f32),
        ] {
            let top_c = top_indices(arr, Some(&vmask), per_ch_k, Some(&excl_set));
            if !top_c.is_empty() {
                channels.push((cname.to_string(), top_c, w));
            }
        }
        if let Some(ref vp) = s_pot {
            let top_p = top_indices(vp, Some(&vmask), per_ch_k, Some(&excl_set));
            if !top_p.is_empty() {
                channels.push(("concept_potion".into(), top_p, 0.25));
            }
        }
    }

    if !seed_idxs.is_empty() {
        let (s_l, used) = match sidx_opt {
            Some(sidx) => sidx.score_seed_blend(&seed_idxs, dense),
            None => score_seed_blend_light(pack, &seed_idxs, dense, Some(&vmask)),
        };
        for m in used {
            add_active_model(&m);
        }
        for i in 0..pack.n_cards {
            rel_score[i] += s_l[i].max(0.0);
        }
        has_rel = true;
        let top_l = top_indices(&s_l, Some(&vmask), 200, Some(&excl_set));
        if !top_l.is_empty() {
            channels.push(("like_blend".into(), top_l, 2.2));
        }
    }

    if !deck_seeds.is_empty() {
        let (s_d, used) = match sidx_opt {
            Some(sidx) => sidx.score_seed_blend(&deck_seeds, dense),
            None => (score_tag_seeds_light(pack, &deck_seeds), vec![]),
        };
        for m in used {
            add_active_model(&m);
        }
        let syn_beta_k = adj_req.synergy_beta_k.unwrap_or(8.0);
        let syn_cfg_gamma = adj_req.synergy_cfg_gamma.unwrap_or(0.0);
        let deck_ci_bits = ci_auto.unwrap_or_else(|| {
            let mut bits = 0u8;
            for &idx in &deck_nonlands_vec {
                bits |= pack.ci_bits[idx];
            }
            bits
        });
        let mut s_syn_opt = dense.score_deck_synergy(
            &deck_cmdr_vec,
            &deck_nonlands_vec,
            deck_ci_bits,
            Some(&vmask),
            syn_beta_k,
            syn_cfg_gamma,
        );
        if let Some(ref mut s_syn) = s_syn_opt {
            add_active_model("synergy");
            let d_max = s_d
                .iter()
                .enumerate()
                .filter(|&(i, _)| vmask[i])
                .map(|(_, &v)| v.max(0.0))
                .fold(0.0f32, f32::max)
                .max(1e-6);
            let syn_max = s_syn
                .iter()
                .enumerate()
                .filter(|&(i, _)| vmask[i])
                .map(|(_, &v)| v.max(0.0))
                .fold(0.0f32, f32::max)
                .max(1e-6);
            // Zero-norm cold-start fallback for freshly spoiled cards not yet present in the synergy matrix
            for i in 0..pack.n_cards {
                if vmask[i]
                    && (pack.flags[i] & FLAG_IS_LAND) == 0
                    && (pack.flags[i] & FLAG_NEW_RELEASE) != 0
                    && dense.is_synergy_zero_norm(i)
                    && s_d[i] > 0.0
                {
                    s_syn[i] = (s_d[i] / d_max) * syn_max * 0.72;
                }
            }
            for i in 0..pack.n_cards {
                rel_score[i] += 0.35 * (s_d[i].max(0.0) / d_max) + 0.65 * (s_syn[i].max(0.0) / syn_max);
            }
            has_rel = true;
            let top_d = top_indices(&s_d, Some(&vmask), 200, Some(&excl_set));
            if !top_d.is_empty() {
                channels.push(("deck_mech".into(), top_d, 0.9));
            }
            let top_syn = top_indices(s_syn, Some(&vmask), 200, Some(&excl_set));
            if !top_syn.is_empty() {
                channels.push(("deck_collab".into(), top_syn, 2.0));
            }
        } else {
            for i in 0..pack.n_cards {
                rel_score[i] += s_d[i].max(0.0);
            }
            has_rel = true;
            let top_d = top_indices(&s_d, Some(&vmask), 200, Some(&excl_set));
            if !top_d.is_empty() {
                channels.push(("deck_mech".into(), top_d, 2.2));
            }
        }
    }

    let pop_w = if adj_req.no_pop_tiebreak.unwrap_or(false) {
        0.0
    } else {
        DEFAULT_POP_TIEBREAK_WEIGHT
    };

    let same_ab_spec = build_same_ability_spec(
        pack,
        adj_req.tags.as_deref(),
        adj_req.any_tags.as_deref(),
        adj_req.trigger_subject.as_deref(),
    );
    let mut same_ab_cache: HashMap<usize, bool> = HashMap::new();
    let mut check_same_ab = |idx: usize| -> bool {
        let Some(ref spec) = same_ab_spec else {
            return false;
        };
        *same_ab_cache
            .entry(idx)
            .or_insert_with(|| has_same_ability_fit(pack.oracles.get(idx), spec))
    };

    if has_structured && !struct_idxs.is_empty() {
        let mut ordered = struct_idxs.clone();
        if has_rel {
            ordered.sort_by(|&a, &b| {
                let sa = if check_same_ab(a) { 0u8 } else { 1 };
                let sb = if check_same_ab(b) { 0u8 } else { 1 };
                sa.cmp(&sb)
                    .then_with(|| rel_score[b].total_cmp(&rel_score[a]))
                    .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
            });
        } else if pop_w > 0.0 {
            let q_vec = quality_tiebreak_order_pack(pack, &ordered);
            let q_pos: HashMap<usize, usize> = q_vec.into_iter().enumerate().map(|(pos, idx)| (idx, pos)).collect();
            ordered.sort_by(|&a, &b| {
                let sa = if check_same_ab(a) { 0u8 } else { 1 };
                let sb = if check_same_ab(b) { 0u8 } else { 1 };
                sa.cmp(&sb).then_with(|| {
                    q_pos
                        .get(&a)
                        .copied()
                        .unwrap_or(usize::MAX)
                        .cmp(&q_pos.get(&b).copied().unwrap_or(usize::MAX))
                })
            });
        } else {
            ordered.sort_by(|&a, &b| {
                let sa = if check_same_ab(a) { 0u8 } else { 1 };
                let sb = if check_same_ab(b) { 0u8 } else { 1 };
                sa.cmp(&sb)
                    .then_with(|| pack.cmc_x2[a].cmp(&pack.cmc_x2[b]))
                    .then_with(|| pack.names.get(a).cmp(pack.names.get(b)))
            });
        }
        if !adj_req.strict_structured.unwrap_or(false) && ordered.len() > 200 {
            ordered.truncate(200);
        }
        channels.push(("structured".into(), ordered, 1.6));
    }

    struct EdhrecMeta {
        synergy: Option<f32>,
        lift: Option<f32>,
        num_decks: Option<u32>,
        pages: Vec<String>,
    }
    let mut edhrec_meta: HashMap<usize, EdhrecMeta> = HashMap::new();
    let mut seen_edhrec_pages: HashSet<String> = HashSet::new();
    let edhrec_top = adj_req.edhrec_top.unwrap_or(60);
    for pg in adj_req.edhrec.iter().flatten() {
        // Dedupe duplicate pages to match Python's dict-keyed `ranked_channels[f"edhrec:{page}"]`
        if !seen_edhrec_pages.insert(pg.page.clone()) {
            continue;
        }
        let mut page_idxs: Vec<usize> = Vec::new();
        let mut seen_in_page: HashSet<usize> = HashSet::new();
        for r in &pg.rows {
            if edhrec_top > 0 && page_idxs.len() >= edhrec_top {
                break;
            }
            let trimmed = r.name.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some(ci_i) = pack.lookup_card(trimmed).or_else(|| pack.lookup_card(base_name(trimmed))) else {
                continue;
            };
            if !vmask[ci_i] || excl_set.contains(&ci_i) || !seen_in_page.insert(ci_i) {
                continue;
            }
            page_idxs.push(ci_i);
            let entry = edhrec_meta.entry(ci_i).or_insert_with(|| EdhrecMeta {
                synergy: r.synergy,
                lift: r.lift,
                num_decks: r.num_decks,
                pages: Vec::new(),
            });
            if !entry.pages.iter().any(|p| p == &pg.page) {
                entry.pages.push(pg.page.clone());
            }
        }
        if !page_idxs.is_empty() {
            channels.push((format!("edhrec:{}", pg.page), page_idxs, 1.2));
        }
    }

    if same_ab_spec.is_some() && !channels.is_empty() {
        let pre_ab: Vec<usize> = rrf_fuse(&channels, DEFAULT_RRF_K)
            .into_iter()
            .take(220)
            .map(|(i, _, _)| i)
            .collect();
        let ab_hits: Vec<usize> = pre_ab.into_iter().filter(|&i| check_same_ab(i)).collect();
        if !ab_hits.is_empty() {
            channels.push(("same_ability_fit".into(), ab_hits, 0.85));
        }
    }

    if let Some(pol) = inferred_polarity {
        if !channels.is_empty() {
            let pre_pol: Vec<usize> = rrf_fuse(&channels, DEFAULT_RRF_K)
                .into_iter()
                .take(220)
                .map(|(i, _, _)| i)
                .collect();
            let req_bit = if pol == Polarity::You { TRIG_YOU } else { TRIG_OPPONENT };
            let pol_hits: Vec<usize> = pre_pol
                .into_iter()
                .filter(|&i| (pack.trig_bits[i] & req_bit) != 0)
                .collect();
            if !pol_hits.is_empty() {
                channels.push(("polarity_fit".into(), pol_hits, 0.90));
            }
        }
    }

    let is_rerank_only = |ch: &str| {
        matches!(ch, "playability_tiebreak" | "same_ability_fit" | "polarity_fit" | "bge_rerank")
    };
    let only_structured = channels.iter().filter(|(ch, _, _)| !is_rerank_only(ch)).count() == 1
        && channels.iter().any(|(ch, _, _)| ch == "structured");
    if pop_w > 0.0 && !channels.is_empty() && !only_structured {
        let pre: Vec<usize> = rrf_fuse(&channels, DEFAULT_RRF_K)
            .into_iter()
            .take(100)
            .map(|(i, _, _)| i)
            .collect();
        if !pre.is_empty() {
            channels.push(("playability_tiebreak".into(), quality_tiebreak_order_pack(pack, &pre), pop_w));
        }
    }

    let mut fused = rrf_fuse(&channels, DEFAULT_RRF_K);
    let mut guardrail_warnings_map: HashMap<usize, Vec<String>> = HashMap::new();
    if req.apply_deck_guardrails.unwrap_or(true) {
        if let Some(ref prof) = guardrail_profile {
            let has_mv_filt = adj_req.mv_min.is_some() || adj_req.mv_max.is_some();
            for (i, sc, _) in &mut fused {
                let (mult, warns) = evaluate_card_guardrails(pack, *i, prof, has_mv_filt);
                if !warns.is_empty() {
                    guardrail_warnings_map.insert(*i, warns);
                }
                *sc *= mult;
            }
            fused.sort_by(|a, b| {
                b.1.total_cmp(&a.1)
                    .then_with(|| b.2.len().cmp(&a.2.len()))
                    .then_with(|| {
                        let min_a = a.2.values().copied().min().unwrap_or(usize::MAX);
                        let min_b = b.2.values().copied().min().unwrap_or(usize::MAX);
                        min_a.cmp(&min_b)
                    })
                    .then_with(|| a.0.cmp(&b.0))
            });
        }
    }
    if let Some(pol) = inferred_polarity {
        for (idx, sc, _) in &mut fused {
            let tb = pack.trig_bits[*idx];
            let has_you = (tb & TRIG_YOU) != 0;
            let has_opp = (tb & TRIG_OPPONENT) != 0;
            let has_any = (tb & TRIG_ANY) != 0;
            let is_opp_only = has_opp && !has_you && !has_any;
            let is_you_only = has_you && !has_opp && !has_any;
            if (pol == Polarity::You && is_opp_only) || (pol == Polarity::Opponent && is_you_only) {
                *sc *= 0.55;
            }
        }
        fused.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| b.2.len().cmp(&a.2.len()))
                .then_with(|| {
                    let min_a = a.2.values().copied().min().unwrap_or(usize::MAX);
                    let min_b = b.2.values().copied().min().unwrap_or(usize::MAX);
                    min_a.cmp(&min_b)
                })
                .then_with(|| a.0.cmp(&b.0))
        });
    }
    let group_of = |ch: &str| -> &'static str {
        if ch == "structured" {
            "structured"
        } else if ch.starts_with("concept_") {
            "concept"
        } else if ch.starts_with("like_") {
            "like"
        } else if ch == "deck_mech" || ch == "deck_collab" || ch == "deck_synergy" {
            "for_deck"
        } else if ch.starts_with("edhrec:") {
            "edhrec"
        } else {
            ""
        }
    };

    let mut groups_used: Vec<String> = channels
        .iter()
        .map(|(ch, _, _)| group_of(ch))
        .filter(|g| !g.is_empty())
        .map(str::to_string)
        .collect();
    groups_used.sort();
    groups_used.dedup();

    let total = fused.len().max(struct_idxs.len());
    let sort_mode = adj_req.sort.take().unwrap_or_else(|| "rrf".to_string());

    // Sort candidate indices BEFORE formatting full CardHitOut structs (Opus 3.10).
    let mut ranked: Vec<(usize, f32, Vec<String>)> = fused
        .into_iter()
        .map(|(i, sc, ch_ranks)| {
            let mut grps: Vec<String> = ch_ranks
                .keys()
                .map(|ch| group_of(ch))
                .filter(|g| !g.is_empty())
                .map(str::to_string)
                .collect();
            grps.sort();
            grps.dedup();
            (i, sc, grps)
        })
        .collect();

    match sort_mode.as_str() {
        "sleeper" => ranked.sort_by(|a, b| {
            let sa = if (pack.flags[a.0] & FLAG_SLEEPER) != 0 { 0u8 } else { 1 };
            let sb = if (pack.flags[b.0] & FLAG_SLEEPER) != 0 { 0u8 } else { 1 };
            sa.cmp(&sb)
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| pack.names.get(a.0).cmp(pack.names.get(b.0)))
        }),
        "newest" => ranked.sort_by(|a, b| {
            let na = if (pack.flags[a.0] & FLAG_NEW_RELEASE) != 0 { 0u8 } else { 1 };
            let nb = if (pack.flags[b.0] & FLAG_NEW_RELEASE) != 0 { 0u8 } else { 1 };
            na.cmp(&nb)
                .then_with(|| pack.released_u32[b.0].cmp(&pack.released_u32[a.0]))
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| pack.names.get(a.0).cmp(pack.names.get(b.0)))
        }),
        "agreement" => ranked.sort_by(|a, b| {
            b.2.len()
                .cmp(&a.2.len())
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| pack.names.get(a.0).cmp(pack.names.get(b.0)))
        }),
        "mv" => ranked.sort_by(|a, b| {
            pack.cmc_x2[a.0]
                .cmp(&pack.cmc_x2[b.0])
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| pack.names.get(a.0).cmp(pack.names.get(b.0)))
        }),
        "price_eur" => ranked.sort_by(|a, b| {
            let pa = pack.price_eur_cents.get(a.0).copied().unwrap_or(0);
            let pb = pack.price_eur_cents.get(b.0).copied().unwrap_or(0);
            let ka = if pa > 0 { pa } else { u32::MAX };
            let kb = if pb > 0 { pb } else { u32::MAX };
            ka.cmp(&kb)
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| pack.names.get(a.0).cmp(pack.names.get(b.0)))
        }),
        "price_usd" => ranked.sort_by(|a, b| {
            let pa = pack.price_usd_cents.get(a.0).copied().unwrap_or(0);
            let pb = pack.price_usd_cents.get(b.0).copied().unwrap_or(0);
            let ka = if pa > 0 { pa } else { u32::MAX };
            let kb = if pb > 0 { pb } else { u32::MAX };
            ka.cmp(&kb)
                .then_with(|| b.1.total_cmp(&a.1))
                .then_with(|| pack.names.get(a.0).cmp(pack.names.get(b.0)))
        }),
        _ => {}
    }

    let lim = adj_req.top.unwrap_or(30);
    if lim > 0 && ranked.len() > lim {
        ranked.truncate(lim);
    }

    // Build deck-level functional tag frequency map once for <1ms card explainability
    let has_deck_explain = !deck_cmdr_vec.is_empty() || !deck_nonlands_vec.is_empty();
    let explain_ci_bits = ci_auto.unwrap_or_else(|| {
        let mut bits = 0u8;
        for &idx in &deck_nonlands_vec {
            bits |= pack.ci_bits[idx];
        }
        bits
    });
    let explain_beta_k = adj_req.synergy_beta_k.unwrap_or(8.0);
    let deck_tag_counts: HashMap<u32, usize> = if has_deck_explain {
        let mut counts = HashMap::new();
        for &d_idx in deck_cmdr_vec.iter().chain(deck_nonlands_vec.iter()) {
            for &tid in &pack.card_direct_tags[d_idx] {
                *counts.entry(tid).or_insert(0) += 1;
            }
        }
        counts
    } else {
        HashMap::new()
    };

    let rows: Vec<CardHitOut> = ranked
        .into_iter()
        .map(|(i, sc, grps)| {
            let mut hit = format_hit(pack, sidx_opt, i);
            hit.rrf_score = Some((sc * 100000.0).round() / 100000.0);
            hit.channel_groups = Some(grps);
            if let Some(em) = edhrec_meta.get(&i) {
                hit.edhrec_synergy = em.synergy;
                hit.edhrec_lift = em.lift;
                hit.edhrec_num_decks = em.num_decks;
                hit.edhrec_pages = Some(em.pages.clone());
            }
            if let Some(cp) = two_card_partners.get(&i) {
                hit.two_card_combo_with = Some(cp.clone());
            }
            if let Some(gw) = guardrail_warnings_map.get(&i) {
                hit.guardrail_warnings = Some(gw.clone());
            }
            if has_deck_explain {
                let mates: Vec<String> = dense
                    .explain_candidate_deckmates(i, &deck_cmdr_vec, &deck_nonlands_vec, 3)
                    .into_iter()
                    .map(|(d_idx, _)| pack.names.get(d_idx).to_string())
                    .collect();
                let sig_src = dense.explain_signal_source(
                    i,
                    &deck_cmdr_vec,
                    &deck_nonlands_vec,
                    explain_ci_bits,
                    explain_beta_k,
                );
                let mut shared: Vec<(u32, f32)> = pack.card_direct_tags[i]
                    .iter()
                    .filter_map(|&tid| {
                        let cnt = deck_tag_counts.get(&tid).copied().unwrap_or(0);
                        if cnt >= 2 {
                            let idf = tag_idf_light(pack, tid);
                            Some((tid, (cnt as f32).ln_1p() * idf))
                        } else {
                            None
                        }
                    })
                    .collect();
                shared.sort_by(|a, b| b.1.total_cmp(&a.1));
                shared.truncate(3);
                let shared_tags: Vec<String> = shared
                    .into_iter()
                    .map(|(tid, _)| pack.tag_slugs.get(tid as usize).to_string())
                    .collect();
                if sig_src.is_some() || !mates.is_empty() || !shared_tags.is_empty() {
                    hit.why = Some(CardExplainOut {
                        signal_source: sig_src,
                        top_deckmates: mates,
                        shared_tags,
                    });
                }
            }
            hit
        })
        .collect();

    Ok(SearchResponse {
        total_matches: total,
        shown: rows.len(),
        channel_groups: groups_used,
        inferred_tags,
        active_models,
        top: rows,
    })
}

pub fn run_tags(pack: &Pack, query: &str, limit: usize) -> Vec<TagSearchItem> {
    let q = query.trim().to_ascii_lowercase();
    let mut hits: Vec<TagSearchItem> = Vec::new();
    let n_tags = pack.tag_slugs.len();
    for tid in 0..n_tags {
        let slug = pack.tag_slugs.get(tid);
        let desc = pack.tag_descs.get(tid);
        if q.is_empty() || slug.contains(&q) || desc.to_ascii_lowercase().contains(&q) {
            let cards = pack.docs_for_tag(tid as u32, true).len();
            hits.push(TagSearchItem {
                slug: slug.to_string(),
                cards,
                description: desc.to_string(),
            });
        }
    }
    hits.sort_by(|a, b| b.cards.cmp(&a.cards).then_with(|| a.slug.cmp(&b.slug)));
    if limit > 0 && hits.len() > limit {
        hits.truncate(limit);
    }
    hits
}

#[derive(Debug, Serialize)]
pub struct DeckCardEntry {
    pub qty: usize,
    pub category: String,
    pub card: CardHitOut,
}

#[derive(Debug, Serialize)]
pub struct DeckCardsOut {
    pub commanders: Vec<CardHitOut>,
    pub mainboard: Vec<DeckCardEntry>,
    pub unresolved: Vec<String>,
}

pub fn deck_cards(pack: &Pack, idx_opt: Option<&SearchIndex>, deck_text: &str) -> Result<DeckCardsOut, String> {
    let parsed = crate::gaps::parse_decklist_text(deck_text)?;
    let mut commanders = Vec::new();
    let mut unresolved = Vec::new();
    for nm in &parsed.commanders {
        if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
            commanders.push(format_hit(pack, idx_opt, i));
        } else {
            unresolved.push(nm.clone());
        }
    }
    let mut mainboard: Vec<DeckCardEntry> = Vec::new();
    let mut by_idx: HashMap<usize, usize> = HashMap::new();
    for (nm, cat) in &parsed.mainboard {
        if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
            if let Some(&pos) = by_idx.get(&i) {
                mainboard[pos].qty += 1;
            } else {
                by_idx.insert(i, mainboard.len());
                mainboard.push(DeckCardEntry {
                    qty: 1,
                    category: cat.clone(),
                    card: format_hit(pack, idx_opt, i),
                });
            }
        } else {
            unresolved.push(nm.clone());
        }
    }
    Ok(DeckCardsOut {
        commanders,
        mainboard,
        unresolved,
    })
}

pub fn card_detail(pack: &Pack, idx_opt: Option<&SearchIndex>, name_or_idx: &str) -> Result<CardHitOut, String> {
    if let Ok(i) = name_or_idx.trim().parse::<usize>() {
        if i < pack.n_cards {
            return Ok(format_hit(pack, idx_opt, i));
        }
    }
    let i = pack
        .lookup_card(name_or_idx)
        .or_else(|| pack.lookup_card(base_name(name_or_idx)))
        .ok_or_else(|| format!("Card not found: '{name_or_idx}'"))?;
    Ok(format_hit(pack, idx_opt, i))
}

#[derive(Debug, Clone, Serialize)]
pub struct CutCandidateOut {
    pub idx: usize,
    pub name: String,
    pub mana_cost: String,
    pub cmc: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_eur: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub price_usd: Option<f32>,
    pub fit_percentile: f32,
    pub loo_score: f32,
    pub alpha_in: f32,
    /// `"self_nonbo"` | `"cut_candidate"` | `"spice"` | `"core"`
    pub classification: &'static str,
    pub cut_priority: f32,
    pub roles: Vec<String>,
    pub is_combo_piece: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub self_warnings: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reasons: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct DeckCutsOut {
    pub model_loaded: bool,
    pub total_scored: usize,
    pub self_nonbo_count: usize,
    pub top_cuts: Vec<CutCandidateOut>,
    pub self_nonbos: Vec<CutCandidateOut>,
    pub scores: Vec<CutCandidateOut>,
}

/// Amortized Leave-One-Out ScryLens v4 cut-candidate & incumbent guardrail self-audit (<5ms).
pub fn deck_cuts(
    pack: &Pack,
    dense: &DenseModels,
    combos: Option<&ComboIndex>,
    deck_text: &str,
    limit: usize,
    beta_k: f32,
) -> Result<DeckCutsOut, String> {
    let parsed = parse_decklist_text(deck_text)?;
    let mut cmdr_idxs: Vec<usize> = Vec::new();
    let mut all_main_idxs: Vec<usize> = Vec::new();
    let mut nonland_idxs: Vec<usize> = Vec::new();
    let mut ci_bits = 0u8;
    let mut seen_nl: HashSet<usize> = HashSet::new();

    for nm in &parsed.commanders {
        if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
            cmdr_idxs.push(i);
            seen_nl.insert(i);
            ci_bits |= pack.ci_bits[i];
        }
    }
    for (nm, _) in &parsed.mainboard {
        if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
            all_main_idxs.push(i);
            if cmdr_idxs.is_empty() {
                ci_bits |= pack.ci_bits[i];
            }
            if (pack.flags[i] & FLAG_IS_LAND) == 0 && seen_nl.insert(i) {
                nonland_idxs.push(i);
            }
        }
    }

    let profile = DeckGuardrailProfile::from_deck(pack, &cmdr_idxs, &all_main_idxs, ci_bits);

    // Role sets for redundancy / sole-provider protection
    let tag_docs = |slug: &str| -> HashSet<usize> {
        pack.resolve_tag(slug)
            .map(|tid| pack.docs_for_tag(tid, true))
            .unwrap_or_default()
    };
    let role_specs: [(&str, HashSet<usize>); 6] = [
        ("ramp", tag_docs("ramp")),
        ("draw", {
            let mut s = tag_docs("draw-engine");
            s.extend(tag_docs("repeatable-draw"));
            s
        }),
        ("removal", {
            let mut s = tag_docs("spot-removal");
            s.extend(tag_docs("removal-creature"));
            s
        }),
        ("wipe", tag_docs("sweeper")),
        ("counter", tag_docs("counterspell")),
        ("gy_hate", {
            let mut s = tag_docs("hate-graveyard");
            s.extend(tag_docs("sweeper-graveyard"));
            s
        }),
    ];
    let mut role_totals: HashMap<&str, usize> = HashMap::new();
    let mut card_roles: HashMap<usize, Vec<String>> = HashMap::new();
    for &idx in cmdr_idxs.iter().chain(nonland_idxs.iter()) {
        for (rname, rset) in &role_specs {
            if rset.contains(&idx) {
                *role_totals.entry(*rname).or_insert(0) += 1;
                card_roles.entry(idx).or_default().push((*rname).to_string());
            }
        }
    }

    // Live in-deck combo pieces (protected against naive cut recommendations)
    let mut combo_piece_names: HashSet<String> = HashSet::new();
    if let Some(cidx) = combos {
        if let Ok(crep) = cidx.scan_deck_text(pack, deck_text, 40) {
            for hit in crep.present {
                for nm in hit.cards {
                    combo_piece_names.insert(base_name(&nm).to_ascii_lowercase());
                }
            }
        }
    }

    // Legal nonland mask for LOO percentile calibration
    let mut legal_nl_mask = vec![false; pack.n_cards];
    for i in 0..pack.n_cards {
        if (pack.flags[i] & FLAG_IS_LAND) == 0 && (pack.ci_bits[i] & !ci_bits) == 0 {
            legal_nl_mask[i] = true;
        }
    }

    let loo_map: HashMap<usize, crate::dense::LooCardScore> = dense
        .score_deck_loo(&cmdr_idxs, &nonland_idxs, ci_bits, &legal_nl_mask, beta_k)
        .unwrap_or_default()
        .into_iter()
        .map(|s| (s.idx, s))
        .collect();
    let model_loaded = !loo_map.is_empty();

    // High-MV crowding check
    let four_drops = nonland_idxs
        .iter()
        .filter(|&&i| pack.cmc_x2[i] >= 8 && pack.cmc_x2[i] <= 9)
        .count();

    let mut scores: Vec<CutCandidateOut> = Vec::with_capacity(nonland_idxs.len());
    for &idx in &nonland_idxs {
        let name = pack.names.get(idx).to_string();
        let cmc = (pack.cmc_x2[idx] as f32) * 0.5;
        let usd_c = pack.price_usd_cents.get(idx).copied().unwrap_or(0);
        let eur_c = pack.price_eur_cents.get(idx).copied().unwrap_or(0);
        let roles = card_roles.get(&idx).cloned().unwrap_or_default();
        let is_combo_piece = combo_piece_names.contains(&base_name(&name).to_ascii_lowercase());

        // Incumbent guardrail self-audit!
        let (g_mult, self_warnings) = evaluate_card_guardrails(pack, idx, &profile, false);

        let (fit_pct, loo_score, alpha_in) = match loo_map.get(&idx) {
            Some(s) => (s.fit_percentile, s.loo_score, s.alpha_in),
            None => (50.0, 0.0, 0.0),
        };

        let is_sole_critical = roles.iter().any(|r| {
            let tot = role_totals.get(r.as_str()).copied().unwrap_or(0);
            (r == "wipe" && tot <= 2) || (r == "gy_hate" && tot <= 1) || (r == "ramp" && tot <= 6)
        });

        let mut reasons: Vec<String> = Vec::new();
        for w in &self_warnings {
            reasons.push(w.clone());
        }
        if model_loaded {
            if fit_pct < 52.0 {
                reasons.push(format!("Lower whole-deck synergy fit ({fit_pct:.0}% fit score)"));
            } else if fit_pct < 70.0 {
                reasons.push(format!("Moderate whole-deck synergy ({fit_pct:.0}% fit score)"));
            } else if fit_pct >= 82.0 {
                reasons.push(format!("Strong whole-deck synergy ({fit_pct:.0}% fit score)"));
            }
        }
        if cmc >= 5.0 && fit_pct < 70.0 {
            reasons.push(format!("High mana cost ({cmc:.0} MV) for its deck synergy"));
        } else if cmc >= 4.0 && cmc < 5.0 && four_drops >= 12 && fit_pct < 68.0 {
            reasons.push("Competes in a crowded 4-mana slot".into());
        }
        if is_combo_piece {
            reasons.push("Active combo piece (protected)".into());
        }
        if is_sole_critical {
            reasons.push("Low-redundancy deck fundamental (replace like-for-like)".into());
        }
        if alpha_in >= 0.55 && fit_pct < 60.0 && self_warnings.is_empty() {
            reasons.push("High-distinctiveness build-around / meta spice".into());
        }

        // Composite cut priority (0..100, higher = safer/better cut)
        let mut priority = (100.0 - fit_pct) * 0.85;
        if !self_warnings.is_empty() {
            priority += (1.0 - g_mult) * 75.0 + 28.0;
        }
        if fit_pct < 72.0 {
            if cmc >= 6.0 {
                priority += 8.0;
            } else if cmc >= 4.0 && four_drops >= 12 {
                priority += 4.0;
            }
            if roles.is_empty() {
                priority += 4.0;
            }
        }
        if is_combo_piece {
            priority -= 32.0;
        }
        if is_sole_critical {
            priority -= 18.0;
        }
        if alpha_in >= 0.55 && self_warnings.is_empty() {
            priority -= 14.0;
        }
        let cut_priority = (priority.clamp(0.0, 100.0) * 10.0).round() / 10.0;

        let classification: &'static str = if !self_warnings.is_empty() {
            "self_nonbo"
        } else if !is_combo_piece && (cut_priority >= 44.0 || (model_loaded && fit_pct < 50.0 && alpha_in < 0.55)) {
            "cut_candidate"
        } else if model_loaded && fit_pct < 62.0 && alpha_in >= 0.55 {
            "spice"
        } else {
            "core"
        };

        scores.push(CutCandidateOut {
            idx,
            name,
            mana_cost: pack.mana_costs.get(idx).to_string(),
            cmc,
            price_eur: if eur_c > 0 { Some((eur_c as f32) / 100.0) } else { None },
            price_usd: if usd_c > 0 { Some((usd_c as f32) / 100.0) } else { None },
            fit_percentile: fit_pct,
            loo_score: (loo_score * 10000.0).round() / 10000.0,
            alpha_in: (alpha_in * 1000.0).round() / 1000.0,
            classification,
            cut_priority,
            roles,
            is_combo_piece,
            self_warnings,
            reasons,
        });
    }

    scores.sort_by(|a, b| {
        b.cut_priority
            .total_cmp(&a.cut_priority)
            .then_with(|| a.fit_percentile.total_cmp(&b.fit_percentile))
            .then_with(|| a.name.cmp(&b.name))
    });

    let self_nonbos: Vec<CutCandidateOut> = scores
        .iter()
        .filter(|s| s.classification == "self_nonbo")
        .cloned()
        .collect();
    let self_nonbo_count = self_nonbos.len();
    let lim = if limit == 0 { 12 } else { limit };
    let top_cuts: Vec<CutCandidateOut> = scores
        .iter()
        .filter(|s| !s.is_combo_piece)
        .take(lim)
        .cloned()
        .collect();

    Ok(DeckCutsOut {
        model_loaded,
        total_scored: scores.len(),
        self_nonbo_count,
        top_cuts,
        self_nonbos,
        scores,
    })
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct SkeletonRequest {
    pub commanders: Vec<String>,
    pub budget_eur: Option<f32>,
    #[serde(default)]
    pub budget_usd: Option<f32>,
    pub no_gc: Option<bool>,
    pub theme: Option<String>,
    pub beta_k: Option<f32>,
}

#[derive(Debug, Serialize)]
pub struct SkeletonOut {
    pub commanders: Vec<String>,
    pub color_identity: String,
    pub total_cards: usize,
    pub nonlands: usize,
    pub lands: usize,
    pub deck_text: String,
}

/// Iterative ScryLens v4 wave-based 100-card Commander starter skeleton generator (`k=0` -> waves -> budget mana base).
pub fn build_skeleton(
    pack: &Pack,
    sidx_opt: Option<&SearchIndex>,
    dense: &DenseModels,
    req: &SkeletonRequest,
) -> Result<SkeletonOut, String> {
    if req.commanders.is_empty() || req.commanders.len() > 2 {
        return Err("Provide 1 or 2 Commander names to build a starter deck.".into());
    }
    let mut cmdr_idxs: Vec<usize> = Vec::new();
    let mut cmdr_names: Vec<String> = Vec::new();
    let mut ci_bits = 0u8;
    for raw in &req.commanders {
        let i = pack
            .lookup_card(raw)
            .or_else(|| pack.lookup_card(base_name(raw)))
            .ok_or_else(|| format!("Commander not found: '{raw}'"))?;
        cmdr_idxs.push(i);
        cmdr_names.push(pack.names.get(i).to_string());
        ci_bits |= pack.ci_bits[i];
    }

    let ci_str = format_ci(ci_bits);
    let no_gc = req.no_gc.unwrap_or(true);
    let budget_cents = req
        .budget_eur
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| (v * 100.0).round() as u32);
    let budget_usd_cents = req
        .budget_usd
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| (v * 100.0).round() as u32);
    let beta_k = req.beta_k.unwrap_or(8.0);

    let mut picked: Vec<usize> = Vec::new();
    let mut picked_set: HashSet<usize> = cmdr_idxs.iter().copied().collect();
    let mut picked_tags: HashMap<usize, &'static str> = HashMap::new();

    let is_eligible = |i: usize, want_land: bool, used: &HashSet<usize>| -> bool {
        if used.contains(&i) {
            return false;
        }
        if (pack.ci_bits[i] & !ci_bits) != 0 {
            return false;
        }
        let is_land = (pack.flags[i] & FLAG_IS_LAND) != 0;
        if is_land != want_land {
            return false;
        }
        if no_gc && ((pack.flags[i] & FLAG_GC) != 0 || is_permanent_fast_mana_gc(pack.names.get(i))) {
            return false;
        }
        if let Some(cap) = budget_cents {
            let p = pack.price_eur_cents.get(i).copied().unwrap_or(0);
            if p > cap {
                return false;
            }
        }
        if let Some(cap) = budget_usd_cents {
            let p = pack.price_usd_cents.get(i).copied().unwrap_or(0);
            if p > cap {
                return false;
            }
        }
        true
    };

    let tag_docs = |slug: &str| -> HashSet<usize> {
        pack.resolve_tag(slug)
            .map(|tid| pack.docs_for_tag(tid, true))
            .unwrap_or_default()
    };

    // Optional free-text theme boost
    let theme_scores: Option<Vec<f32>> = req
        .theme
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|qt| {
            let exp = expand_concept_query(pack, qt);
            let qt_bm = normalize_query_for_bm25(qt);
            match sidx_opt {
                Some(sidx) => sidx.score_bm25(&qt_bm),
                None => score_bm25_light(pack, &qt_bm, &exp.extra_terms, 0.45, None),
            }
        });

    let score_pool = |cur_nonlands: &[usize], used: &HashSet<usize>| -> Vec<f32> {
        let mut mask = vec![false; pack.n_cards];
        for i in 0..pack.n_cards {
            mask[i] = is_eligible(i, false, used);
        }
        let mut scores = dense
            .score_deck_synergy(&cmdr_idxs, cur_nonlands, ci_bits, Some(&mask), beta_k, 0.0)
            .unwrap_or_else(|| {
                let mut seeds = cmdr_idxs.clone();
                seeds.extend_from_slice(cur_nonlands);
                score_tag_seeds_light(pack, &seeds)
            });
        if let Some(ref ts) = theme_scores {
            let tmax = ts.iter().copied().fold(0.0f32, f32::max).max(1e-6);
            let smax = scores.iter().copied().fold(0.0f32, f32::max).max(1e-6);
            for i in 0..pack.n_cards {
                if mask[i] && ts[i] > 0.0 {
                    scores[i] += 0.35 * (ts[i] / tmax) * smax;
                }
            }
        }
        scores
    };

    let pick_bucket = |scores: &[f32],
                       allowed: Option<&HashSet<usize>>,
                       max_mv: Option<f32>,
                       count: usize,
                       label: &'static str,
                       picked: &mut Vec<usize>,
                       used: &mut HashSet<usize>,
                       tags: &mut HashMap<usize, &'static str>| {
        let mut cands: Vec<(usize, f32)> = (0..pack.n_cards)
            .filter(|&i| {
                if !is_eligible(i, false, used) {
                    return false;
                }
                if let Some(set) = allowed {
                    if !set.contains(&i) {
                        return false;
                    }
                }
                if let Some(cap) = max_mv {
                    if (pack.cmc_x2[i] as f32) * 0.5 > cap {
                        return false;
                    }
                }
                true
            })
            .map(|i| {
                let rk = pack.edhrec_rank[i];
                let tie = if rk > 0 { 1.0 / (rk as f32 + 50.0) } else { 0.0 };
                (i, scores[i] + 0.05 * tie)
            })
            .collect();
        cands.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        for (idx, _) in cands.into_iter().take(count) {
            if used.insert(idx) {
                picked.push(idx);
                tags.insert(idx, label);
            }
        }
    };

    let t_ramp = tag_docs("ramp");
    let mut t_draw = tag_docs("draw-engine");
    t_draw.extend(tag_docs("repeatable-draw"));
    let mut t_rem = tag_docs("spot-removal");
    t_rem.extend(tag_docs("removal-creature"));
    let t_wipe = tag_docs("sweeper");
    let mut t_prot = tag_docs("protects-all");
    t_prot.extend(tag_docs("protects-creature"));
    t_prot.extend(tag_docs("phasing"));
    if (ci_bits & (1 << 1)) != 0 {
        t_prot.extend(tag_docs("counterspell"));
    }

    let target_nonlands = 100usize.saturating_sub(cmdr_idxs.len()).saturating_sub(36);

    // Wave 1 (k=0): Commander-seeded Ramp (10) + Card Draw (10)
    let s1 = score_pool(&picked, &picked_set);
    pick_bucket(&s1, Some(&t_ramp), Some(3.5), 10, "Ramp", &mut picked, &mut picked_set, &mut picked_tags);
    pick_bucket(&s1, Some(&t_draw), Some(5.0), 10, "Card-Draw", &mut picked, &mut picked_set, &mut picked_tags);

    // Wave 2: Removal (8) + Wipes (3) + Protection/Counters (4)
    let s2 = score_pool(&picked, &picked_set);
    pick_bucket(&s2, Some(&t_rem), Some(4.0), 8, "Removal", &mut picked, &mut picked_set, &mut picked_tags);
    pick_bucket(&s2, Some(&t_wipe), Some(6.0), 3, "Board-Wipes", &mut picked, &mut picked_set, &mut picked_tags);
    pick_bucket(&s2, Some(&t_prot), Some(4.0), 4, "Protection", &mut picked, &mut picked_set, &mut picked_tags);

    // Wave 3 & Wave 4: Two iterative ScryLens v4 Synergy waves to lock onto emergent sub-themes!
    let rem_total = target_nonlands.saturating_sub(picked.len());
    let w3_n = rem_total / 2;
    let s3 = score_pool(&picked, &picked_set);
    pick_bucket(&s3, None, None, w3_n, "Synergy", &mut picked, &mut picked_set, &mut picked_tags);

    let w4_n = target_nonlands.saturating_sub(picked.len());
    let s4 = score_pool(&picked, &picked_set);
    pick_bucket(&s4, None, None, w4_n, "Synergy", &mut picked, &mut picked_set, &mut picked_tags);

    // Deterministic color-pip-matched budget mana base (fills remaining slots to exactly 100)
    let target_lands = 100usize.saturating_sub(cmdr_idxs.len()).saturating_sub(picked.len());
    let mut pip_counts = [0usize; 5];
    for &idx in cmdr_idxs.iter().chain(picked.iter()) {
        let mc = pack.mana_costs.get(idx);
        for b in mc.bytes() {
            match b {
                b'W' => pip_counts[0] += 1,
                b'U' => pip_counts[1] += 1,
                b'B' => pip_counts[2] += 1,
                b'R' => pip_counts[3] += 1,
                b'G' => pip_counts[4] += 1,
                _ => {}
            }
        }
    }

    let mut land_lines: Vec<String> = Vec::new();
    let mut lands_added = 0usize;
    let active_colors: Vec<usize> = (0..5).filter(|&c| (ci_bits & (1u8 << c)) != 0).collect();

    // Pick top budget-eligible nonbasic fixing lands (preferring multi-color producers & low EDHREC rank)
    let nonbasic_cap = if active_colors.len() <= 1 {
        target_lands.min(6)
    } else if active_colors.len() == 2 {
        target_lands.min(18)
    } else {
        target_lands.min(24)
    };
    let mut land_cands: Vec<(usize, f32)> = (0..pack.n_cards)
        .filter(|&i| {
            if !is_eligible(i, true, &picked_set) {
                return false;
            }
            let tl = pack.type_lines.get(i);
            if tl.contains("Basic Land") {
                return false;
            }
            let pm = pack.produced_mana_bits.get(i).copied().unwrap_or(0) & ci_bits;
            active_colors.len() <= 1 || pm.count_ones() >= 2
        })
        .map(|i| {
            let pm = pack.produced_mana_bits.get(i).copied().unwrap_or(0) & ci_bits;
            let colors_hit = pm.count_ones() as f32;
            let rk = pack.edhrec_rank[i];
            let pop = if rk > 0 { 1.0 / ((rk as f32).ln_1p() + 1.0) } else { 0.0 };
            let ol = pack.oracles.get(i).to_ascii_lowercase();
            let always_tapped = (ol.contains("enters tapped") || ol.contains("enters the battlefield tapped"))
                && !ol.contains("unless")
                && !ol.contains("you may pay");
            let pen = if always_tapped { -0.18 } else { 0.0 };
            (i, colors_hit * 0.25 + pop + pen)
        })
        .collect();
    land_cands.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    for (idx, _) in land_cands.into_iter().take(nonbasic_cap) {
        if picked_set.insert(idx) {
            land_lines.push(format!("1 {} #Lands", pack.names.get(idx)));
            lands_added += 1;
        }
    }

    // Fill remainder with proportional basic lands (or Wastes for colorless)
    let rem_basics = target_lands.saturating_sub(lands_added);
    if rem_basics > 0 {
        let basic_names = ["Plains", "Island", "Swamp", "Mountain", "Forest"];
        if active_colors.is_empty() {
            land_lines.push(format!("{rem_basics} Wastes #Lands"));
            lands_added += rem_basics;
        } else {
            let tot_pips: usize = active_colors.iter().map(|&c| pip_counts[c].max(1)).sum();
            let mut allocated = 0usize;
            let mut counts = [0usize; 5];
            for &c in &active_colors {
                let share = ((rem_basics * pip_counts[c].max(1)) as f64 / (tot_pips.max(1) as f64)).floor() as usize;
                counts[c] = share.max(1);
                allocated += counts[c];
            }
            while allocated < rem_basics {
                let best_c = *active_colors
                    .iter()
                    .max_by_key(|&&c| (pip_counts[c] * 100) / (counts[c] + 1))
                    .unwrap_or(&active_colors[0]);
                counts[best_c] += 1;
                allocated += 1;
            }
            while allocated > rem_basics {
                let max_c = *active_colors
                    .iter()
                    .max_by_key(|&&c| counts[c])
                    .unwrap_or(&active_colors[0]);
                if counts[max_c] > 0 {
                    counts[max_c] -= 1;
                    allocated -= 1;
                } else {
                    break;
                }
            }
            for &c in &active_colors {
                if counts[c] > 0 {
                    land_lines.push(format!("{} {} #Lands", counts[c], basic_names[c]));
                    lands_added += counts[c];
                }
            }
        }
    }

    let mut out_lines: Vec<String> = Vec::new();
    out_lines.push("Commander".into());
    for nm in &cmdr_names {
        out_lines.push(format!("1 {nm}"));
    }
    out_lines.push(String::new());
    out_lines.push("Deck".into());
    for &idx in &picked {
        let tag = picked_tags.get(&idx).copied().unwrap_or("Synergy");
        out_lines.push(format!("1 {} #{tag}", pack.names.get(idx)));
    }
    out_lines.extend(land_lines);

    let total_cards = cmdr_names.len() + picked.len() + lands_added;
    Ok(SkeletonOut {
        commanders: cmdr_names,
        color_identity: ci_str,
        total_cards,
        nonlands: picked.len(),
        lands: lands_added,
        deck_text: out_lines.join("\n") + "\n",
    })
}

#[derive(Debug, Deserialize)]
pub struct DiscoverCommandersReq {
    #[serde(default)]
    pub decks: Vec<String>,
    #[serde(default)]
    pub favorite_commanders: Vec<String>,
    #[serde(default)]
    pub vibe_tags: Vec<String>,
    #[serde(default)]
    pub exclude_commanders: Vec<String>,
    #[serde(default)]
    pub lane: Option<String>,
    #[serde(default)]
    pub seed: Option<u32>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct CommanderDiscoveryPick {
    pub card: CardHitOut,
    pub lane: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub match_pct: Option<u8>,
    pub reason: String,
    pub shared_themes: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspired_by: Option<String>,
    pub is_new_colors: bool,
}

#[derive(Debug, Serialize)]
pub struct CommanderDiscoveryResponse {
    pub picks: Vec<CommanderDiscoveryPick>,
    pub taste_profile: Vec<String>,
    pub used_synergy_ai: bool,
    pub total_commanders_scanned: usize,
}

fn humanize_tag_slug(slug: &str) -> String {
    match slug {
        "draw-engine" | "repeatable-draw" | "draw-matters" => return "Card Draw".into(),
        "repeatable-p1-p1-counters" | "gives-p1-p1-counters" | "gains-p1-p1-counters" => {
            return "+1/+1 Counters".into();
        }
        "counters-matter" => return "Counters".into(),
        "repeatable-creature-tokens" | "repeatable-token-generator" | "synergy-token" => {
            return "Tokens".into();
        }
        "sacrifice-outlet" | "sacrifice-outlet-creature" | "repeatable-sacrifice-outlet" => {
            return "Aristocrats".into();
        }
        "death-trigger" => return "Death Triggers".into(),
        "synergy-artifact" | "repeatable-artifact-tokens" => return "Artifacts".into(),
        "synergy-enchantment" | "enchantmentfall" | "enchantment-engine" => {
            return "Enchantments".into();
        }
        "synergy-equipment" | "quick-equip" => return "Equipment".into(),
        "synergy-aura" => return "Auras".into(),
        "synergy-noncreature" | "synergy-instant" | "synergy-sorcery" | "magecraft" | "prowess-like" => {
            return "Spellslinger".into();
        }
        "repeatable-treasures" | "synergy-treasure" => return "Treasures".into(),
        "flicker" | "flicker-creature" | "flicker-slow" => return "Blink / ETB".into(),
        "reanimate" | "reanimate-creature" | "repeatable-reanimate" => return "Reanimator".into(),
        "lifegain-matters" | "repeatable-lifegain" => return "Lifegain".into(),
        "group-hug" | "selective-group-hug" => return "Group Hug".into(),
        "wheel" | "wheel-one-sided" | "wheel-symmetrical" => return "Wheels".into(),
        "landfall" | "landfall-other" => return "Landfall".into(),
        "mill" | "mill-self" => return "Mill / Graveyard".into(),
        "cards-in-graveyard-matter" | "recursion" => return "Graveyard Value".into(),
        _ => {}
    }
    let replaced = slug
        .replace("p1-p1", "+1/+1")
        .replace("m1-m1", "-1/-1")
        .replace("synergy-", "")
        .replace("repeatable-", "");
    replaced
        .split('-')
        .filter(|w| !w.is_empty())
        .map(|w| match w {
            "etb" => "ETB".to_string(),
            "mv" | "cmc" => "MV".to_string(),
            "+1/+1" | "-1/-1" => w.to_string(),
            _ => {
                let mut ch = w.chars();
                match ch.next() {
                    Some(first) => format!("{}{}", first.to_ascii_uppercase(), ch.as_str()),
                    None => String::new(),
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn short_commander_name(full_name: &str) -> String {
    let front = full_name.split(" // ").next().unwrap_or(full_name).trim();
    let before_comma = front.split(',').next().unwrap_or(front).trim();
    if before_comma.len() <= 20 {
        return before_comma.to_string();
    }
    for sep in [" of the ", " of ", " the "] {
        if let Some(pos) = before_comma.find(sep) {
            let prefix = before_comma[..pos].trim();
            if prefix.len() >= 4 {
                return prefix.to_string();
            }
        }
    }
    before_comma.to_string()
}

fn commander_character_stem(full_name: &str) -> Option<String> {
    let front = full_name.split(" // ").next().unwrap_or(full_name).trim();
    let before_comma = front.split(',').next().unwrap_or(front).trim();
    let mut base = before_comma;
    for sep in [" of the ", " of ", " the ", " from "] {
        if let Some(pos) = base.find(sep) {
            if pos >= 4 {
                base = base[..pos].trim();
                break;
            }
        }
    }
    let clean = base.to_ascii_lowercase();
    if clean.len() < 4 {
        return None;
    }
    if matches!(
        clean.as_str(),
        "the" | "lord" | "lady" | "king" | "queen" | "master" | "doctor" | "captain"
            | "commander" | "general" | "grand" | "high" | "elder" | "archangel"
            | "dragon" | "angel" | "demon" | "god" | "prince" | "princess" | "duke"
            | "baron" | "sir" | "saint" | "sister" | "brother" | "father" | "mother"
    ) || clean.starts_with("the ")
    {
        return None;
    }
    Some(clean)
}

fn format_color_identity_name(bits: u8) -> &'static str {
    match bits & 0x1F {
        0 => "Colorless",
        1 => "Mono-White",
        2 => "Mono-Blue",
        4 => "Mono-Black",
        8 => "Mono-Red",
        16 => "Mono-Green",
        3 => "Azorius",
        6 => "Dimir",
        12 => "Rakdos",
        24 => "Gruul",
        17 => "Selesnya",
        5 => "Orzhov",
        10 => "Izzet",
        20 => "Golgari",
        9 => "Boros",
        18 => "Simic",
        7 => "Esper",
        14 => "Grixis",
        28 => "Jund",
        25 => "Naya",
        19 => "Bant",
        21 => "Abzan",
        11 => "Jeskai",
        22 => "Sultai",
        13 => "Mardu",
        26 => "Temur",
        31 => "5-Color",
        _ => "4-Color",
    }
}

fn is_generic_staple_tag(slug: &str) -> bool {
    matches!(
        slug,
        "ramp"
            | "mana-rock"
            | "mana-dork"
            | "mana-producer"
            | "mana-fixing"
            | "color-fixing"
            | "spot-removal"
            | "removal"
            | "removal-creature"
            | "removal-artifact"
            | "removal-enchantment"
            | "removal-permanent"
            | "sweeper"
            | "board-wipe"
            | "tutor"
            | "card-advantage"
            | "repeatable-card-advantage"
            | "pure-draw"
            | "repeatable-pure-draw"
            | "draw"
            | "cantrip"
            | "counterspell"
            | "utility-land"
            | "dual-land"
            | "fetchland"
            | "tapland"
            | "mana-sink"
            | "bottomless-mana-sink"
            | "evasion"
            | "gives-evasion"
            | "french-vanilla"
            | "vanilla"
            | "creature-removal"
            | "artifact-removal"
            | "enchantment-removal"
            | "land-ramp"
            | "fast-mana"
            | "synergy-commander"
            | "unique-type-line"
            | "unique-mana-cost"
            | "drawback"
            | "modal"
            | "color-break"
            | "intervening-if-clause"
            | "name-matters"
            | "cast-check"
            | "cast-trigger-you"
            | "alternative-cost"
            | "additional-cost"
            | "cost-ignorer"
            | "single-target-instant-sorcery"
            | "delayed-trigger"
            | "out-of-color-token"
    )
}

fn deterministic_jitter(seed: u32, idx: usize) -> f32 {
    if seed == 0 {
        return 0.0;
    }
    let mut x = (seed as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ ((idx as u64).wrapping_add(1).wrapping_mul(0xBF58_476D_1CE4_E5B9));
    x ^= x >> 30;
    x = x.wrapping_mul(0xBF58_476D_1CE4_E5B9);
    x ^= x >> 27;
    x = x.wrapping_mul(0x94D0_49BB_1331_11EB);
    x ^= x >> 31;
    let u = ((x & 0xFFFF) as f32) / 65535.0;
    (u - 0.5) * 0.34
}

/// Broad-thinking AI Commander Discovery engine:
/// Builds a multi-deck + wishlist taste profile (192-dim ScryLens v4 Synergy embeddings + distinctive
/// functional tags), penalizes near-clones & same-character variants of commanders you already play,
/// supports independent vibe steering, rewards cross-deck bridges, fresh color identities, and true
/// hidden gems (bottom 65% of commanders by EDHREC rank), and applies MMR diversity reranking.
pub fn discover_commanders(
    pack: &Pack,
    sidx_opt: Option<&SearchIndex>,
    dense: &DenseModels,
    req: &DiscoverCommandersReq,
) -> Result<CommanderDiscoveryResponse, String> {
    let n = pack.n_cards;
    let limit = req.limit.unwrap_or(12).clamp(1, 24);
    let seed = req.seed.unwrap_or(0);
    let requested_lane = req.lane.as_deref().unwrap_or("all").trim().to_ascii_lowercase();

    let mut excluded_cmdrs: HashSet<usize> = HashSet::new();
    let mut soft_excluded_cmdrs: HashSet<usize> = HashSet::new();
    let mut owned_cmdr_idxs: Vec<usize> = Vec::new();
    let mut owned_cmdr_stems: HashSet<String> = HashSet::new();
    let mut owned_99_idxs: HashSet<usize> = HashSet::new();
    let mut owned_cis: HashSet<u8> = HashSet::new();
    let mut owned_color_union: u8 = 0;

    for raw_ex in req.exclude_commanders.iter().take(64) {
        let trimmed = raw_ex.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(i) = pack.lookup_card(trimmed).or_else(|| pack.lookup_card(base_name(trimmed))) {
            soft_excluded_cmdrs.insert(i);
        }
    }

    struct DeckTaste {
        label: String,
        cards: Vec<usize>,
        syn_scores: Option<Vec<f32>>,
    }

    let mut deck_tastes: Vec<DeckTaste> = Vec::new();
    let mut tag_weights: HashMap<u32, f32> = HashMap::new();

    let mut accumulate_card_tags = |idx: usize, mult: f32| {
        if idx >= n {
            return;
        }
        for &tid in &pack.card_direct_tags[idx] {
            let slug = pack.tag_slugs.get(tid as usize);
            let generic_scale = if is_generic_staple_tag(slug) { 0.08 } else { 1.0 };
            let idf = tag_idf_light(pack, tid);
            *tag_weights.entry(tid).or_insert(0.0) += mult * generic_scale * idf;
        }
    };

    // 1. Parse each saved deck into its own taste profile (commanders + 99 nonlands)
    for raw_deck in req.decks.iter().take(24) {
        let trimmed = raw_deck.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(parsed) = parse_decklist_text(trimmed) else {
            continue;
        };
        let mut cmdrs_in_deck: Vec<usize> = Vec::new();
        let mut deck_nonlands: Vec<usize> = Vec::new();
        let mut deck_ci: u8 = 0;

        for nm in &parsed.commanders {
            if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
                excluded_cmdrs.insert(i);
                owned_cmdr_idxs.push(i);
                if let Some(stem) = commander_character_stem(pack.names.get(i)) {
                    owned_cmdr_stems.insert(stem);
                }
                cmdrs_in_deck.push(i);
                deck_ci |= pack.ci_bits[i];
                deck_nonlands.push(i);
                accumulate_card_tags(i, 2.2);
            }
        }
        for (nm, _) in &parsed.mainboard {
            if let Some(i) = pack.lookup_card(nm).or_else(|| pack.lookup_card(base_name(nm))) {
                if (pack.flags[i] & FLAG_IS_LAND) == 0 {
                    deck_nonlands.push(i);
                    owned_99_idxs.insert(i);
                    accumulate_card_tags(i, 1.0);
                }
            }
        }
        if !cmdrs_in_deck.is_empty() {
            owned_cis.insert(deck_ci & 0x1F);
            owned_color_union |= deck_ci & 0x1F;
        }
        if !deck_nonlands.is_empty() {
            let label = if !cmdrs_in_deck.is_empty() {
                cmdrs_in_deck
                    .iter()
                    .map(|&i| short_commander_name(pack.names.get(i)))
                    .collect::<Vec<_>>()
                    .join(" + ")
            } else {
                "Your Deck".to_string()
            };
            deck_tastes.push(DeckTaste {
                label,
                cards: deck_nonlands,
                syn_scores: None,
            });
        }
    }

    // 2. Include wishlisted / favorite commanders in taste profile & owned colors (and exclude from results)
    let mut fav_idxs: Vec<usize> = Vec::new();
    for raw_fav in req.favorite_commanders.iter().take(64) {
        let trimmed = raw_fav.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(i) = pack.lookup_card(trimmed).or_else(|| pack.lookup_card(base_name(trimmed))) {
            excluded_cmdrs.insert(i);
            owned_cmdr_idxs.push(i);
            if let Some(stem) = commander_character_stem(pack.names.get(i)) {
                owned_cmdr_stems.insert(stem);
            }
            let fci = pack.ci_bits[i] & 0x1F;
            owned_cis.insert(fci);
            owned_color_union |= fci;
            fav_idxs.push(i);
            accumulate_card_tags(i, 2.4);
        }
    }
    if !fav_idxs.is_empty() {
        deck_tastes.push(DeckTaste {
            label: "your wishlist".to_string(),
            cards: fav_idxs,
            syn_scores: None,
        });
    }

    // 3. Explicit vibe tags scored independently so steering works even on a large existing library
    let mut vibe_slugs: Vec<String> = Vec::new();
    let mut vibe_tag_weights: HashMap<u32, f32> = HashMap::new();
    for raw_vibe in req.vibe_tags.iter().take(24) {
        let clean = raw_vibe.trim().to_ascii_lowercase();
        if clean.is_empty() {
            continue;
        }
        if let Some(tid) = pack.resolve_tag(&clean) {
            vibe_slugs.push(clean);
            let idf = tag_idf_light(pack, tid);
            *vibe_tag_weights.entry(tid).or_insert(0.0) += idf;
        }
    }
    let vibe_tag_pairs: Vec<(u32, f32)> = vibe_tag_weights.into_iter().collect();
    let has_vibes = !vibe_tag_pairs.is_empty();

    // Extract top readable Playstyle DNA (deduped humanized distinctive archetypes)
    let mut tag_pairs: Vec<(u32, f32)> = tag_weights.into_iter().collect();
    tag_pairs.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let top_taste_pairs: Vec<(u32, f32)> = tag_pairs.into_iter().take(36).collect();
    let mut taste_profile: Vec<String> = Vec::new();
    let mut seen_dna: HashSet<String> = HashSet::new();
    for &(tid, _) in &top_taste_pairs {
        let slug = pack.tag_slugs.get(tid as usize);
        if is_generic_staple_tag(slug) {
            continue;
        }
        let nice = humanize_tag_slug(slug);
        if seen_dna.insert(nice.to_ascii_lowercase()) {
            taste_profile.push(nice);
            if taste_profile.len() >= 6 {
                break;
            }
        }
    }

    // 4. Identify all candidate commanders in the pack & compute commander-relative Hidden Gem rank threshold
    let mut cmdr_mask = vec![false; n];
    let mut cmdr_indices: Vec<usize> = Vec::new();
    let mut all_cmdr_ranks: Vec<u32> = Vec::new();
    for i in 0..n {
        if (pack.flags[i] & FLAG_SINGLE_CMDR) != 0 {
            if pack.edhrec_rank[i] > 0 {
                all_cmdr_ranks.push(pack.edhrec_rank[i]);
            }
            if !excluded_cmdrs.contains(&i) && pack.oracles.get(i).trim().len() >= 12 {
                cmdr_mask[i] = true;
                cmdr_indices.push(i);
            }
        }
    }
    all_cmdr_ranks.sort_unstable();
    // Bottom 65% of all commanders by EDHREC rank (and >= #6,500) excludes top format staples (Atraxa/Ur-Dragon/Edgar/Yuriko)
    let hidden_gem_rank_floor = if !all_cmdr_ranks.is_empty() {
        let p35 = all_cmdr_ranks[(all_cmdr_ranks.len() * 35) / 100];
        p35.max(6500)
    } else {
        6500
    };

    let used_synergy_ai = dense.has_synergy() && !deck_tastes.is_empty();
    if let Some(ref syn) = dense.synergy {
        for dt in &mut deck_tastes {
            if let Some(q) = syn.pool_rows(&dt.cards) {
                dt.syn_scores = Some(syn.dot_masked(&q, Some(&cmdr_mask)));
            }
        }
    }

    // Compute Tag-IDF similarity across candidate commanders (library + separate vibe steering)
    let tag_scores = if !top_taste_pairs.is_empty() {
        score_tag_weighted_light(pack, &top_taste_pairs, false)
    } else {
        vec![0.0f32; n]
    };
    let max_tag_score = cmdr_indices
        .iter()
        .map(|&i| tag_scores[i])
        .fold(0.0f32, f32::max)
        .max(1e-6);

    let vibe_scores = if has_vibes {
        score_tag_weighted_light(pack, &vibe_tag_pairs, false)
    } else {
        vec![0.0f32; n]
    };
    let max_vibe_score = cmdr_indices
        .iter()
        .map(|&i| vibe_scores[i])
        .fold(0.0f32, f32::max)
        .max(1e-6);

    let taste_tag_map: HashMap<u32, f32> = top_taste_pairs.iter().copied().collect();
    let vibe_tag_set: HashSet<u32> = vibe_tag_pairs.iter().map(|&(tid, _)| tid).collect();

    struct ScoredCmdr {
        idx: usize,
        raw_fit: f32,
        taste_score: f32,
        fresh_score: f32,
        gem_score: f32,
        is_new_colors: bool,
        is_hidden_gem: bool,
        inspired_by: Option<String>,
        bridge_second: Option<String>,
        shared_themes: Vec<String>,
    }

    let mut scored: Vec<ScoredCmdr> = Vec::with_capacity(cmdr_indices.len());
    let has_library_taste = !deck_tastes.is_empty() || !top_taste_pairs.is_empty();
    let has_any_taste = has_library_taste || has_vibes;

    for &i in &cmdr_indices {
        let mut best_deck_sim = -1.0f32;
        let mut second_deck_sim = -1.0f32;
        let mut best_deck_label: Option<String> = None;
        let mut second_deck_label: Option<String> = None;
        let mut sum_deck_sim = 0.0f32;
        let mut n_deck_syn = 0usize;
        let mut bridges = 0usize;

        for dt in &deck_tastes {
            if let Some(ref sc) = dt.syn_scores {
                let v = sc[i];
                sum_deck_sim += v;
                n_deck_syn += 1;
                if v > 0.21 {
                    bridges += 1;
                }
                if v > best_deck_sim {
                    second_deck_sim = best_deck_sim;
                    second_deck_label = best_deck_label.take();
                    best_deck_sim = v;
                    best_deck_label = Some(dt.label.clone());
                } else if v > second_deck_sim {
                    second_deck_sim = v;
                    second_deck_label = Some(dt.label.clone());
                }
            }
        }

        let syn_raw = if n_deck_syn > 0 {
            let mean_s = sum_deck_sim / (n_deck_syn as f32);
            (0.65 * best_deck_sim + 0.35 * mean_s).max(0.0)
        } else {
            0.0
        };

        // Anti-clone broadening penalty: steer away from near-clones & same-character variants
        let mut max_clone = 0.0f32;
        if let Some(ref syn) = dense.synergy {
            for &oc in &owned_cmdr_idxs {
                let c = syn.row_cosine(i, oc);
                if c > max_clone {
                    max_clone = c;
                }
            }
        }
        let mut clone_pen = if max_clone > 0.55 {
            1.25 * (max_clone - 0.55)
        } else {
            0.0
        };
        if let Some(stem) = commander_character_stem(pack.names.get(i)) {
            if owned_cmdr_stems.contains(&stem) {
                clone_pen += 0.75;
            }
        }
        // Gently downweight legendaries already played inside the user's 99 so Discovery surfaces fresh builds
        let in_99_pen = if owned_99_idxs.contains(&i) { 0.24 } else { 0.0 };

        let tag_norm = (tag_scores[i] / max_tag_score).clamp(0.0, 1.0);
        let vibe_norm = if has_vibes {
            (vibe_scores[i] / max_vibe_score).clamp(0.0, 1.0)
        } else {
            0.0
        };
        let syn_norm = (syn_raw / 0.48).clamp(0.0, 1.15);
        let bridge_bonus = if bridges >= 2 && second_deck_sim > 0.21 { 0.09 } else { 0.0 };

        let rk = pack.edhrec_rank[i];
        let is_hidden_gem = rk == 0 || rk >= hidden_gem_rank_floor;
        let pop_prior = if rk > 0 {
            (1.0 / ((rk as f32).ln_1p() + 1.5)) * 0.14
        } else {
            0.02
        };

        let ci = pack.ci_bits[i] & 0x1F;
        let is_new_colors = !owned_cis.is_empty() && !owned_cis.contains(&ci);
        let novel_color_bits = if owned_color_union != 0 {
            (ci & !owned_color_union).count_ones() as f32
        } else {
            0.0
        };
        let color_novelty = if is_new_colors {
            0.12 + (novel_color_bits * 0.045).min(0.14)
        } else {
            -0.40
        };

        // Raw un-jittered fit score for calibrated % match (never mixes shuffle noise or MMR)
        let library_fit = if used_synergy_ai {
            0.62 * syn_norm + 0.38 * tag_norm
        } else if has_library_taste {
            tag_norm
        } else {
            0.0
        };
        let raw_fit = if !has_any_taste {
            0.0
        } else if has_vibes && has_library_taste {
            0.54 * library_fit + 0.46 * vibe_norm
        } else if has_vibes {
            vibe_norm
        } else {
            library_fit
        };

        let base_fit = if !has_any_taste {
            let tag_rich = (pack.card_direct_tags[i].len().min(8) as f32) * 0.04;
            pop_prior * 3.0 + tag_rich
        } else if has_vibes && has_library_taste {
            0.50 * library_fit + 0.46 * vibe_norm + pop_prior + bridge_bonus - clone_pen - in_99_pen
        } else if has_vibes {
            0.88 * vibe_norm + pop_prior * 1.1
        } else if used_synergy_ai {
            0.60 * syn_norm + 0.34 * tag_norm + pop_prior + bridge_bonus - clone_pen - in_99_pen
        } else {
            0.82 * tag_norm + pop_prior * 1.15 - clone_pen - in_99_pen
        };

        let jitter = deterministic_jitter(seed, i);
        let soft_ex_pen = if soft_excluded_cmdrs.contains(&i) { 0.42 } else { 0.0 };
        let taste_score = base_fit + jitter - soft_ex_pen;
        let fresh_score = base_fit + color_novelty - 0.5 * clone_pen + jitter - soft_ex_pen;
        let gem_richness = (pack.card_direct_tags[i].len().min(6) as f32) * 0.025;
        let gem_score = if is_hidden_gem {
            (if has_any_taste {
                raw_fit + bridge_bonus - clone_pen - in_99_pen
            } else {
                gem_richness * 2.0
            }) + gem_richness
                + jitter
                - soft_ex_pen
        } else {
            -99.0
        };

        // Shared distinctive themes (prefer vibe matches & card-specific tags over generic draw)
        let mut shared: Vec<(f32, String)> = Vec::new();
        let mut seen_t: HashSet<String> = HashSet::new();
        for &tid in &pack.card_direct_tags[i] {
            let slug = pack.tag_slugs.get(tid as usize);
            if is_generic_staple_tag(slug) {
                continue;
            }
            let w = if vibe_tag_set.contains(&tid) {
                100.0
            } else if let Some(&tw) = taste_tag_map.get(&tid) {
                tw
            } else {
                continue;
            };
            let nice = humanize_tag_slug(slug);
            if seen_t.insert(nice.to_ascii_lowercase()) {
                shared.push((w, nice));
            }
        }
        shared.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        let mut shared_themes: Vec<String> = shared.into_iter().take(2).map(|(_, s)| s).collect();
        if shared_themes.is_empty() {
            for &tid in &pack.card_direct_tags[i] {
                let slug = pack.tag_slugs.get(tid as usize);
                if !is_generic_staple_tag(slug) {
                    let nice = humanize_tag_slug(slug);
                    if seen_t.insert(nice.to_ascii_lowercase()) {
                        shared_themes.push(nice);
                        if shared_themes.len() >= 2 {
                            break;
                        }
                    }
                }
            }
        }

        scored.push(ScoredCmdr {
            idx: i,
            raw_fit,
            taste_score,
            fresh_score,
            gem_score,
            is_new_colors,
            is_hidden_gem,
            inspired_by: best_deck_label,
            bridge_second: if bridges >= 2 && second_deck_sim > 0.21 {
                second_deck_label
            } else {
                None
            },
            shared_themes,
        });
    }

    // 5. MMR Diverse Selection across requested lane(s)
    let mut picked_indices: Vec<usize> = Vec::new();
    let mut picked_set: HashSet<usize> = HashSet::new();
    let mut picked_ci_counts: HashMap<u8, usize> = HashMap::new();
    let mut final_picks: Vec<CommanderDiscoveryPick> = Vec::with_capacity(limit);

    let select_best_for_lane = |lane: &'static str,
                                scored: &[ScoredCmdr],
                                picked_indices: &[usize],
                                picked_set: &HashSet<usize>,
                                picked_ci_counts: &HashMap<u8, usize>|
     -> Option<usize> {
        let mut best_pos: Option<usize> = None;
        let mut best_val = f32::NEG_INFINITY;
        for (pos, sc) in scored.iter().enumerate() {
            if picked_set.contains(&sc.idx) {
                continue;
            }
            if lane == "fresh_colors" && (owned_cis.is_empty() || !sc.is_new_colors) {
                continue;
            }
            if lane == "hidden_gem" && !sc.is_hidden_gem {
                continue;
            }
            let raw = match lane {
                "fresh_colors" => sc.fresh_score,
                "hidden_gem" => sc.gem_score,
                _ => sc.taste_score,
            };
            if raw < -50.0 {
                continue;
            }
            let mut mmr_pen = 0.0f32;
            if let Some(ref syn) = dense.synergy {
                let mut max_picked_sim = 0.0f32;
                for &pidx in picked_indices {
                    let s = syn.row_cosine(sc.idx, pidx);
                    if s > max_picked_sim {
                        max_picked_sim = s;
                    }
                }
                mmr_pen += 0.36 * max_picked_sim.max(0.0);
            }
            let ci = pack.ci_bits[sc.idx] & 0x1F;
            let ci_rep = *picked_ci_counts.get(&ci).unwrap_or(&0) as f32;
            mmr_pen += 0.11 * ci_rep;
            let val = raw - mmr_pen;
            if val > best_val {
                best_val = val;
                best_pos = Some(pos);
            }
        }
        best_pos
    };

    let lane_schedule: Vec<&'static str> = match requested_lane.as_str() {
        "taste_match" => vec!["taste_match"; limit],
        "fresh_colors" => {
            if owned_cis.is_empty() {
                vec![]
            } else {
                vec!["fresh_colors"; limit]
            }
        }
        "hidden_gem" => vec!["hidden_gem"; limit],
        _ => {
            let mut sched = Vec::with_capacity(limit);
            let cycle: [&'static str; 3] = if owned_cis.is_empty() {
                ["taste_match", "taste_match", "hidden_gem"]
            } else {
                ["taste_match", "fresh_colors", "hidden_gem"]
            };
            for k in 0..limit {
                sched.push(cycle[k % 3]);
            }
            sched
        }
    };

    let max_raw_fit = scored
        .iter()
        .map(|s| s.raw_fit)
        .fold(0.0f32, f32::max)
        .max(0.25);

    for target_lane in lane_schedule {
        let mut effective_lane = target_lane;
        let pick = match select_best_for_lane(
            target_lane,
            &scored,
            &picked_indices,
            &picked_set,
            &picked_ci_counts,
        ) {
            Some(p) => Some(p),
            None if requested_lane == "all" && target_lane != "taste_match" => {
                effective_lane = "taste_match";
                select_best_for_lane(
                    "taste_match",
                    &scored,
                    &picked_indices,
                    &picked_set,
                    &picked_ci_counts,
                )
            }
            None => None,
        };
        let Some(pos) = pick else {
            break;
        };
        let sc = &scored[pos];
        let match_pct = if has_any_taste {
            let rel = (sc.raw_fit / max_raw_fit).clamp(0.0, 1.0);
            Some((42.0 + rel * 54.0).round().clamp(40.0, 96.0) as u8)
        } else {
            None
        };

        let ci_name = format_color_identity_name(pack.ci_bits[sc.idx]);
        let themes_str = if sc.shared_themes.len() >= 2 {
            format!("{} & {}", sc.shared_themes[0], sc.shared_themes[1])
        } else if sc.shared_themes.len() == 1 {
            sc.shared_themes[0].clone()
        } else {
            String::new()
        };

        let reason = match effective_lane {
            "hidden_gem" => {
                let rk = pack.edhrec_rank[sc.idx];
                let rk_lbl = if rk > 0 {
                    format!("EDHREC #{rk}")
                } else {
                    "rare pick".to_string()
                };
                if !vibe_slugs.is_empty() && !themes_str.is_empty() {
                    format!("Underplayed {ci_name} gem ({rk_lbl}) built around {themes_str}.")
                } else if let Some(ref d1) = sc.inspired_by {
                    if !themes_str.is_empty() {
                        format!("Underplayed ({rk_lbl}) {ci_name} twist on {themes_str} from {d1}.")
                    } else {
                        format!("Underplayed {ci_name} gem ({rk_lbl}) echoing {d1}'s core engines.")
                    }
                } else if !themes_str.is_empty() {
                    format!("Underplayed {ci_name} gem ({rk_lbl}) centered on {themes_str}.")
                } else {
                    format!("Underplayed {ci_name} commander ({rk_lbl}) with fresh build-around lines.")
                }
            }
            "fresh_colors" => {
                if let (Some(ref d1), Some(ref d2)) = (&sc.inspired_by, &sc.bridge_second) {
                    if !themes_str.is_empty() {
                        format!("Fresh {ci_name} colors bridging {d1} & {d2} via {themes_str}.")
                    } else {
                        format!("Fresh {ci_name} pivot combining {d1} & {d2} play patterns.")
                    }
                } else if let Some(ref d1) = sc.inspired_by {
                    if !themes_str.is_empty() {
                        format!("New {ci_name} colors bringing {themes_str} energy from {d1}.")
                    } else {
                        format!("New {ci_name} identity with engines your {d1} list enjoys.")
                    }
                } else if !themes_str.is_empty() {
                    format!("Fresh {ci_name} take on {themes_str}.")
                } else {
                    format!("Fresh {ci_name} commander outside your current decks.")
                }
            }
            _ => {
                if !vibe_slugs.is_empty() && !themes_str.is_empty() {
                    if let Some(ref d1) = sc.inspired_by {
                        format!("Steered toward {themes_str} while keeping {d1}'s synergy feel.")
                    } else {
                        format!("{ci_name} build-around tuned to your {themes_str} vibe.")
                    }
                } else if let (Some(ref d1), Some(ref d2)) = (&sc.inspired_by, &sc.bridge_second) {
                    if !themes_str.is_empty() {
                        format!("Bridges {d1} & {d2} through {themes_str}.")
                    } else {
                        format!("Synthesizes engines shared across {d1} & {d2}.")
                    }
                } else if let Some(ref d1) = sc.inspired_by {
                    if !themes_str.is_empty() {
                        format!("Resonates with {d1} via {themes_str}.")
                    } else {
                        format!("Strong ScryLens AI synergy fit for {d1}'s play patterns.")
                    }
                } else if !themes_str.is_empty() {
                    format!("Distinctive {ci_name} build-around centered on {themes_str}.")
                } else {
                    format!("Creative {ci_name} commander pick from ScryLens AI.")
                }
            }
        };

        picked_indices.push(sc.idx);
        picked_set.insert(sc.idx);
        let ci = pack.ci_bits[sc.idx] & 0x1F;
        *picked_ci_counts.entry(ci).or_insert(0) += 1;

        let card = format_hit(pack, sidx_opt, sc.idx);
        final_picks.push(CommanderDiscoveryPick {
            card,
            lane: effective_lane,
            match_pct,
            reason,
            shared_themes: sc.shared_themes.clone(),
            inspired_by: sc.inspired_by.clone(),
            is_new_colors: sc.is_new_colors,
        });
    }

    Ok(CommanderDiscoveryResponse {
        picks: final_picks,
        taste_profile,
        used_synergy_ai,
        total_commanders_scanned: cmdr_indices.len(),
    })
}
