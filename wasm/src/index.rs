//! Fast, memory-compact in-WASM multi-view index:
//! Word 1-3 TF-IDF, MTG-aware Okapi BM25, Functional Tag-IDF, Tag-PRF, and RRF.
//!
//! Uses Apriori multi-pass pruning (only forming bigrams from `df >= min_df` unigrams and
//! trigrams from `df >= min_df` bigrams) and `u16`-quantized posting values so peak linear
//! memory stays comfortably inside Cloudflare Workers' 128 MB isolate budget.

use crate::dense::DenseModels;
use crate::pack::{Pack, FLAG_NEW_RELEASE};
use crate::text::{bm25_raw_tokens, build_rich_text, keep_bm25_token, tfidf_tokens, FxMap};
use std::collections::{HashMap, HashSet};

pub const DEFAULT_RRF_K: f32 = 45.0;
pub const DEFAULT_POP_TIEBREAK_WEIGHT: f32 = 0.30;

const INV_U16_MAX: f32 = 1.0 / 65535.0;

#[inline]
fn quantize_unit_f32(v: f32) -> u16 {
    (v.clamp(0.0, 1.0) * 65535.0 + 0.5) as u16
}

#[inline]
fn dequantize_unit_u16(q: u16) -> f32 {
    (q as f32) * INV_U16_MAX
}

pub struct InvertedPostings {
    /// Postings offsets per term `0..=n_terms`
    pub off: Vec<u32>,
    /// Document indices (u32)
    pub doc: Vec<u32>,
    /// Pre-weighted posting value (`u16`-quantized L2-normalized `[0, 1]` weight for TF-IDF/Tag-IDF, or raw `u16` TF for BM25)
    pub val: Vec<u16>,
    /// IDF per term
    pub idf: Vec<f32>,
}

pub struct SearchIndex {
    pub n_cards: usize,
    // Word 1-3 TF-IDF (pruned maps only!)
    pub tf_uni: FxMap<String, u32>,    // unigram -> compact uni_id
    pub tf_uni_col: Vec<u32>,          // uni_id -> final TF-IDF col (u32::MAX if only used as n-gram prefix)
    pub tf_bi: FxMap<u64, (u32, u32)>, // (uni_a << 32 | uni_b) -> (bi_id, final col or u32::MAX)
    pub tf_tri: FxMap<u64, u32>,       // (bi_id << 32 | uni_c) -> final col
    pub tf_post: InvertedPostings,
    pub tf_doc_off: Vec<u32>,
    pub tf_doc_col: Vec<u32>,
    pub tf_doc_val: Vec<u16>,
    // BM25 (pruned maps only; cols 0..bm_n_uni are unigrams, bm_n_uni.. are bigrams)
    pub bm_uni: FxMap<String, u32>,
    pub bm_bi: FxMap<u64, u32>,
    pub bm_n_uni: u32,
    pub bm_post: InvertedPostings,
    pub bm_doc_len: Vec<f32>,
    pub bm_avgdl: f32,
    // Functional Tag-IDF
    pub tag_idf: Vec<f32>,
    pub tag_post: InvertedPostings,
    pub tag_doc_off: Vec<u32>,
    pub tag_doc_col: Vec<u32>,
    pub tag_doc_val: Vec<u16>,
}

impl SearchIndex {
    pub fn build(pack: &Pack) -> Self {
        let n_cards = pack.n_cards;

        // 1. Functional Tag-IDF (~3 MiB)
        let (tag_idf, tag_post, tag_doc_off, tag_doc_col, tag_doc_val) = build_tag_index(pack);

        // 2. Word 1-3 TF-IDF via memory-compact Apriori multi-pass pruning (dropped before BM25!)
        let (tf_uni, tf_uni_col, tf_bi, tf_tri, tf_post, tf_doc_off, tf_doc_col, tf_doc_val) =
            build_tfidf_index(pack);

        // 3. MTG-aware Okapi BM25 via memory-compact Apriori 2-pass pruning
        let (bm_uni, bm_bi, bm_n_uni, bm_post, bm_doc_len, bm_avgdl) = build_bm25_index(pack);

        Self {
            n_cards,
            tf_uni,
            tf_uni_col,
            tf_bi,
            tf_tri,
            tf_post,
            tf_doc_off,
            tf_doc_col,
            tf_doc_val,
            bm_uni,
            bm_bi,
            bm_n_uni,
            bm_post,
            bm_doc_len,
            bm_avgdl,
            tag_idf,
            tag_post,
            tag_doc_off,
            tag_doc_col,
            tag_doc_val,
        }
    }

    pub fn score_bm25(&self, query_text: &str) -> Vec<f32> {
        let mut scores = vec![0.0f32; self.n_cards];
        if self.n_cards == 0 || query_text.trim().is_empty() {
            return scores;
        }
        let qlow = query_text.to_lowercase();
        let mut toks = Vec::new();
        bm25_raw_tokens(&qlow, &mut toks);

        let mut q_counts: FxMap<u32, u32> = FxMap::default();
        let mut prev_word: Option<u32> = None;
        for &t in &toks {
            if !keep_bm25_token(t) {
                continue;
            }
            let uni_col = self.bm_uni.get(t).copied();
            if let Some(col) = uni_col {
                *q_counts.entry(col).or_insert(0) += 1;
            }
            if !t.starts_with('{') {
                if let (Some(pw), Some(col)) = (prev_word, uni_col) {
                    let k = ((pw as u64) << 32) | (col as u64);
                    if let Some(&bcol) = self.bm_bi.get(&k) {
                        *q_counts.entry(bcol).or_insert(0) += 1;
                    }
                }
                prev_word = uni_col;
            }
        }

        let k1 = 1.5f32;
        let b = 0.75f32;
        let avgdl = self.bm_avgdl.max(1.0);
        for (col, qtf) in q_counts {
            let col_u = col as usize;
            let idf = self.bm_post.idf[col_u];
            let is_bi = col >= self.bm_n_uni;
            let q_weight = (if is_bi { 1.35 } else { 1.0 }) * (1.0 + (qtf as f32).ln());
            let s = self.bm_post.off[col_u] as usize;
            let e = self.bm_post.off[col_u + 1] as usize;
            for p in s..e {
                let doc = self.bm_post.doc[p] as usize;
                let tf = self.bm_post.val[p] as f32;
                let dl_norm = 1.0 - b + b * (self.bm_doc_len[doc] / avgdl);
                scores[doc] += idf * q_weight * (tf * (k1 + 1.0)) / (tf + k1 * dl_norm);
            }
        }
        scores
    }

    pub fn score_tfidf_text(&self, query_text: &str) -> Vec<f32> {
        let mut scores = vec![0.0f32; self.n_cards];
        if self.n_cards == 0 || query_text.trim().is_empty() {
            return scores;
        }
        let qlow = query_text.to_lowercase();
        let mut toks = Vec::new();
        tfidf_tokens(&qlow, &mut toks);

        let ids: Vec<Option<u32>> = toks.iter().map(|&t| self.tf_uni.get(t).copied()).collect();
        let mut cnt: FxMap<u32, u32> = FxMap::default();
        let mut bi_ids: Vec<Option<u32>> = Vec::with_capacity(ids.len());

        for &oid in &ids {
            if let Some(uid) = oid {
                let col = self.tf_uni_col[uid as usize];
                if col != u32::MAX {
                    *cnt.entry(col).or_insert(0) += 1;
                }
            }
        }
        for w in ids.windows(2) {
            let bid = match (w[0], w[1]) {
                (Some(a), Some(b)) => {
                    if let Some(&(bid, col)) = self.tf_bi.get(&(((a as u64) << 32) | (b as u64))) {
                        if col != u32::MAX {
                            *cnt.entry(col).or_insert(0) += 1;
                        }
                        if bid != u32::MAX {
                            Some(bid)
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                }
                _ => None,
            };
            bi_ids.push(bid);
        }
        for k_i in 2..ids.len() {
            if let (Some(b_prev), Some(c_id)) = (bi_ids[k_i - 2], ids[k_i]) {
                if let Some(&col) = self.tf_tri.get(&(((b_prev as u64) << 32) | (c_id as u64))) {
                    *cnt.entry(col).or_insert(0) += 1;
                }
            }
        }
        if cnt.is_empty() {
            return scores;
        }
        let mut norm2 = 0.0f32;
        let mut qvec: Vec<(u32, f32)> = Vec::with_capacity(cnt.len());
        for (col, c) in cnt {
            let w = (1.0 + (c as f32).ln()) * self.tf_post.idf[col as usize];
            norm2 += w * w;
            qvec.push((col, w));
        }
        let inv = if norm2 > 0.0 {
            1.0 / norm2.sqrt()
        } else {
            return scores;
        };
        for (col, w) in qvec {
            let qw = w * inv;
            let s = self.tf_post.off[col as usize] as usize;
            let e = self.tf_post.off[col as usize + 1] as usize;
            for p in s..e {
                scores[self.tf_post.doc[p] as usize] += dequantize_unit_u16(self.tf_post.val[p]) * qw;
            }
        }
        scores
    }

    pub fn score_tfidf_seeds(&self, seeds: &[usize]) -> Vec<f32> {
        score_seeds_sparse(
            self.n_cards,
            seeds,
            &self.tf_doc_off,
            &self.tf_doc_col,
            &self.tf_doc_val,
            &self.tf_post,
        )
    }

    pub fn score_tag_query(&self, tag_weights: &[(u32, f32)]) -> Vec<f32> {
        let mut scores = vec![0.0f32; self.n_cards];
        if tag_weights.is_empty() || self.tag_post.idf.is_empty() {
            return scores;
        }
        let mut weighted: Vec<(u32, f32)> = Vec::with_capacity(tag_weights.len());
        let mut norm2 = 0.0f32;
        for &(tid, w) in tag_weights {
            if w > 0.0 && (tid as usize) < self.tag_idf.len() {
                let v = w * self.tag_idf[tid as usize];
                norm2 += v * v;
                weighted.push((tid, v));
            }
        }
        if norm2 <= 1e-16 {
            return scores;
        }
        let inv = 1.0 / norm2.sqrt();
        for (col, v) in weighted {
            let qv = v * inv;
            let s = self.tag_post.off[col as usize] as usize;
            let e = self.tag_post.off[col as usize + 1] as usize;
            for p in s..e {
                scores[self.tag_post.doc[p] as usize] += dequantize_unit_u16(self.tag_post.val[p]) * qv;
            }
        }
        scores
    }

    pub fn score_tag_seeds(&self, seeds: &[usize]) -> Vec<f32> {
        score_seeds_sparse(
            self.n_cards,
            seeds,
            &self.tag_doc_off,
            &self.tag_doc_col,
            &self.tag_doc_val,
            &self.tag_post,
        )
    }

    /// Exact match to Python's `score_seed_blend` over active views (TF-IDF + Tag-IDF + optional SVD + optional Potion).
    pub fn score_seed_blend(&self, seeds: &[usize], dense: &DenseModels) -> (Vec<f32>, Vec<String>) {
        let s_tf = self.score_tfidf_seeds(seeds);
        let s_tag = self.score_tag_seeds(seeds);
        let s_svd = dense.score_svd_seeds(seeds);
        let s_pot = dense.score_potion_seeds(seeds);

        let w_tf = 0.45f32;
        let w_tag = 0.35f32;
        let w_svd = if s_svd.is_some() { 0.17f32 } else { 0.0f32 };
        let w_pot = if s_pot.is_some() { 0.03f32 } else { 0.0f32 };
        let inv_sum = 1.0f32 / (w_tf + w_tag + w_svd + w_pot);

        let mut used = Vec::new();
        if s_svd.is_some() {
            used.push("svd".to_string());
        }
        if s_pot.is_some() {
            used.push("potion".to_string());
        }

        let scores = (0..self.n_cards)
            .map(|i| {
                let mut acc = w_tf * s_tf[i] + w_tag * s_tag[i];
                if let Some(ref v) = s_svd {
                    acc += w_svd * v[i];
                }
                if let Some(ref v) = s_pot {
                    acc += w_pot * v[i];
                }
                acc * inv_sum
            })
            .collect();
        (scores, used)
    }

    pub fn score_tag_prf(&self, pack: &Pack, bm25: &[f32], mask: &[bool], top_k: usize) -> (Vec<f32>, Vec<String>) {
        let fb = top_indices(bm25, Some(mask), top_k, None);
        if fb.is_empty() || self.tag_idf.is_empty() {
            return (vec![0.0; self.n_cards], vec![]);
        }
        let mut centroid: FxMap<u32, f32> = FxMap::default();
        for (rank, &doc) in fb.iter().enumerate() {
            let decay = 1.0f32 / (1.0 + 0.35 * (rank as f32));
            let s = self.tag_doc_off[doc] as usize;
            let e = self.tag_doc_off[doc + 1] as usize;
            for p in s..e {
                *centroid.entry(self.tag_doc_col[p]).or_insert(0.0) += decay * dequantize_unit_u16(self.tag_doc_val[p]);
            }
        }
        let norm2: f32 = centroid.values().map(|v| v * v).sum();
        if norm2 <= 1e-16 {
            return (vec![0.0; self.n_cards], vec![]);
        }
        let inv = 1.0 / norm2.sqrt();
        let mut scores = vec![0.0f32; self.n_cards];
        let mut q_sorted: Vec<(u32, f32)> = Vec::with_capacity(centroid.len());
        for (col, v) in centroid {
            let qv = v * inv;
            q_sorted.push((col, qv));
            let s = self.tag_post.off[col as usize] as usize;
            let e = self.tag_post.off[col as usize + 1] as usize;
            for p in s..e {
                scores[self.tag_post.doc[p] as usize] += dequantize_unit_u16(self.tag_post.val[p]) * qv;
            }
        }
        q_sorted.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let inferred: Vec<String> = q_sorted
            .into_iter()
            .take(6)
            .filter(|&(_, v)| v > 0.08)
            .map(|(col, _)| pack.tag_slugs.get(col as usize).to_string())
            .collect();
        (scores, inferred)
    }

    pub fn quality_tiebreak_order(&self, pack: &Pack, cands: &[usize]) -> Vec<usize> {
        quality_tiebreak_order_pack(pack, cands)
    }
}

pub fn quality_tiebreak_order_pack(pack: &Pack, cands: &[usize]) -> Vec<usize> {
    let mut uniq: Vec<usize> = cands.to_vec();
    uniq.sort_unstable();
    uniq.dedup();
    uniq.sort_by(|&a, &b| {
        let ka = eff_rank_key(pack, a);
        let kb = eff_rank_key(pack, b);
        ka.0.total_cmp(&kb.0).then_with(|| ka.1.cmp(&kb.1)).then_with(|| a.cmp(&b))
    });
    uniq
}

fn build_tag_index(pack: &Pack) -> (Vec<f32>, InvertedPostings, Vec<u32>, Vec<u32>, Vec<u16>) {
    let n_cards = pack.n_cards;
    let n_tags = pack.tag_slugs.len();
    let mut tag_doc_off = Vec::with_capacity(n_cards + 1);
    let mut tag_doc_col: Vec<u32> = Vec::new();
    let mut tag_doc_raw_w: Vec<u8> = Vec::new(); // 2 = direct (1.0), 1 = ancestor (0.5)
    let mut tag_df = vec![0u32; n_tags];

    let anc_table: Vec<Vec<u32>> = (0..n_tags).map(|t| pack.ancestors_of_tag(t as u32)).collect();

    tag_doc_off.push(0);
    let mut weights_buf: FxMap<u32, u8> = FxMap::default();
    let mut pairs: Vec<(u32, u8)> = Vec::with_capacity(64);
    for i in 0..n_cards {
        weights_buf.clear();
        for &tid in &pack.card_direct_tags[i] {
            weights_buf.insert(tid, 2);
            for &anc in &anc_table[tid as usize] {
                weights_buf.entry(anc).or_insert(1);
            }
        }
        pairs.clear();
        pairs.extend(weights_buf.iter().map(|(&k, &v)| (k, v)));
        pairs.sort_unstable_by_key(|&(k, _)| k);
        for &(col, w) in &pairs {
            tag_df[col as usize] += 1;
            tag_doc_col.push(col);
            tag_doc_raw_w.push(w);
        }
        tag_doc_off.push(tag_doc_col.len() as u32);
    }
    drop(anc_table);

    let tag_idf: Vec<f32> = tag_df
        .iter()
        .map(|&df| (((1.0 + n_cards as f64) / (1.0 + df as f64)).ln() + 1.0) as f32)
        .collect();

    let mut tag_doc_val = vec![0u16; tag_doc_col.len()];
    let mut tmp_vals: Vec<f32> = Vec::with_capacity(64);
    for i in 0..n_cards {
        let s = tag_doc_off[i] as usize;
        let e = tag_doc_off[i + 1] as usize;
        tmp_vals.clear();
        let mut norm2 = 0.0f32;
        for p in s..e {
            let rw = if tag_doc_raw_w[p] == 2 { 1.0f32 } else { 0.5f32 };
            let v = rw * tag_idf[tag_doc_col[p] as usize];
            tmp_vals.push(v);
            norm2 += v * v;
        }
        let inv = if norm2 > 0.0 { 1.0 / norm2.sqrt() } else { 0.0 };
        for (j, &v) in tmp_vals.iter().enumerate() {
            tag_doc_val[s + j] = quantize_unit_f32(v * inv);
        }
    }
    drop(tag_doc_raw_w);
    tag_doc_col.shrink_to_fit();
    tag_doc_val.shrink_to_fit();

    let tag_post = transpose_doc_to_term_u16(n_cards, n_tags, &tag_doc_off, &tag_doc_col, &tag_doc_val, &tag_idf);
    (tag_idf, tag_post, tag_doc_off, tag_doc_col, tag_doc_val)
}

#[allow(clippy::type_complexity)]
fn build_tfidf_index(
    pack: &Pack,
) -> (
    FxMap<String, u32>,
    Vec<u32>,
    FxMap<u64, (u32, u32)>,
    FxMap<u64, u32>,
    InvertedPostings,
    Vec<u32>,
    Vec<u32>,
    Vec<u16>,
) {
    let n_cards = pack.n_cards;
    let min_df_w: u32 = if n_cards >= 20 { 2 } else { 1 };
    let max_df_w: u32 = if n_cards >= 20 {
        (0.65 * (n_cards as f64)).floor() as u32
    } else {
        n_cards as u32
    };

    let mut id_buf: Vec<Option<u32>> = Vec::with_capacity(64);

    // Pass 1a: Unigrams (df, cf). Only keep df >= min_df_w (Apriori: rare unigrams can never form df>=2 n-grams).
    let mut raw_uni: FxMap<String, (u32, u32, u32)> = FxMap::default(); // term -> (last_doc, df, cf)
    for i in 0..n_cards {
        let rt_low = build_rich_text(pack.names.get(i), pack.type_lines.get(i), pack.oracles.get(i)).to_lowercase();
        let mut toks_buf: Vec<&str> = Vec::with_capacity(64);
        tfidf_tokens(&rt_low, &mut toks_buf);
        let doc_u = i as u32;
        for &t in &toks_buf {
            if let Some(entry) = raw_uni.get_mut(t) {
                if entry.0 != doc_u {
                    entry.0 = doc_u;
                    entry.1 += 1;
                }
                entry.2 += 1;
            } else {
                raw_uni.insert(t.to_string(), (doc_u, 1, 1));
            }
        }
    }

    let mut uni_items: Vec<(String, u32, u32)> = raw_uni
        .into_iter()
        .filter_map(|(s, (_, df, cf))| if df >= min_df_w { Some((s, df, cf)) } else { None })
        .collect();
    uni_items.sort_unstable_by(|a, b| a.0.cmp(&b.0));

    let mut tf_uni: FxMap<String, u32> = FxMap::default();
    tf_uni.reserve(uni_items.len());
    let mut uni_df: Vec<u32> = Vec::with_capacity(uni_items.len());
    let mut uni_cf: Vec<u32> = Vec::with_capacity(uni_items.len());
    for (idx, (s, df, cf)) in uni_items.into_iter().enumerate() {
        tf_uni.insert(s, idx as u32);
        uni_df.push(df);
        uni_cf.push(cf);
    }

    // Pass 1b: Bigrams over surviving df >= min_df_w unigrams only.
    let mut raw_bi: FxMap<u64, (u32, u32, u32)> = FxMap::default();
    for i in 0..n_cards {
        let rt_low = build_rich_text(pack.names.get(i), pack.type_lines.get(i), pack.oracles.get(i)).to_lowercase();
        let mut toks_buf: Vec<&str> = Vec::with_capacity(64);
        tfidf_tokens(&rt_low, &mut toks_buf);
        id_buf.clear();
        for &t in &toks_buf {
            id_buf.push(tf_uni.get(t).copied());
        }
        let doc_u = i as u32;
        for w in id_buf.windows(2) {
            if let (Some(a), Some(b)) = (w[0], w[1]) {
                let k = ((a as u64) << 32) | (b as u64);
                raw_bi
                    .entry(k)
                    .and_modify(|e| {
                        if e.0 != doc_u {
                            e.0 = doc_u;
                            e.1 += 1;
                        }
                        e.2 += 1;
                    })
                    .or_insert((doc_u, 1, 1));
            }
        }
    }

    let mut bi_items: Vec<(u64, u32, u32)> = raw_bi
        .into_iter()
        .filter_map(|(k, (_, df, cf))| if df >= min_df_w { Some((k, df, cf)) } else { None })
        .collect();
    bi_items.sort_unstable_by_key(|&(k, _, _)| k);

    let mut bi_lookup: FxMap<u64, u32> = FxMap::default();
    bi_lookup.reserve(bi_items.len());
    for (idx, &(k, _, _)) in bi_items.iter().enumerate() {
        bi_lookup.insert(k, idx as u32);
    }

    // Pass 1c: Trigrams ONLY where BOTH (w[0], w[1]) and (w[1], w[2]) are surviving df >= min_df_w bigrams!
    // By Apriori, no df >= min_df_w trigram can fail this condition, yet candidate count drops ~10x.
    let mut raw_tri: FxMap<u64, (u32, u32, u32)> = FxMap::default();
    let mut bi_pos_buf: Vec<Option<u32>> = Vec::with_capacity(64);
    for i in 0..n_cards {
        let rt_low = build_rich_text(pack.names.get(i), pack.type_lines.get(i), pack.oracles.get(i)).to_lowercase();
        let mut toks_buf: Vec<&str> = Vec::with_capacity(64);
        tfidf_tokens(&rt_low, &mut toks_buf);
        id_buf.clear();
        for &t in &toks_buf {
            id_buf.push(tf_uni.get(t).copied());
        }
        bi_pos_buf.clear();
        for w in id_buf.windows(2) {
            let b = match (w[0], w[1]) {
                (Some(a), Some(b)) => bi_lookup.get(&(((a as u64) << 32) | (b as u64))).copied(),
                _ => None,
            };
            bi_pos_buf.push(b);
        }
        let doc_u = i as u32;
        for k_i in 2..id_buf.len() {
            if let (Some(left_bi), Some(_right_bi), Some(c)) = (bi_pos_buf[k_i - 2], bi_pos_buf[k_i - 1], id_buf[k_i]) {
                let k = ((left_bi as u64) << 32) | (c as u64);
                raw_tri
                    .entry(k)
                    .and_modify(|e| {
                        if e.0 != doc_u {
                            e.0 = doc_u;
                            e.1 += 1;
                        }
                        e.2 += 1;
                    })
                    .or_insert((doc_u, 1, 1));
            }
        }
    }
    drop(bi_lookup);

    let mut tri_items: Vec<(u64, u32, u32)> = raw_tri
        .into_iter()
        .filter_map(|(k, (_, df, cf))| if df >= min_df_w { Some((k, df, cf)) } else { None })
        .collect();
    tri_items.sort_unstable_by_key(|&(k, _, _)| k);

    // Select top <= 80_000 terms across unigrams + bigrams + trigrams respecting max_df_w & cf desc
    // Tag: 0 = unigram, 1 = bigram, 2 = trigram
    let mut candidates: Vec<(u8, u32, u32, u32)> = Vec::new(); // (kind, local_idx, df, cf)
    for (idx, (&df, &cf)) in uni_df.iter().zip(uni_cf.iter()).enumerate() {
        if df <= max_df_w {
            candidates.push((0, idx as u32, df, cf));
        }
    }
    for (idx, &(_, df, cf)) in bi_items.iter().enumerate() {
        if df <= max_df_w {
            candidates.push((1, idx as u32, df, cf));
        }
    }
    for (idx, &(_, df, cf)) in tri_items.iter().enumerate() {
        if df <= max_df_w {
            candidates.push((2, idx as u32, df, cf));
        }
    }
    if candidates.len() > 80_000 {
        candidates.sort_unstable_by(|a, b| b.3.cmp(&a.3).then_with(|| a.0.cmp(&b.0)).then_with(|| a.1.cmp(&b.1)));
        candidates.truncate(80_000);
        candidates.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    }

    let n_tf_cols = candidates.len();
    let mut tf_idf = Vec::with_capacity(n_tf_cols);
    let mut tf_uni_col = vec![u32::MAX; tf_uni.len()];
    let mut bi_col = vec![u32::MAX; bi_items.len()];
    let mut bi_needs_id = vec![false; bi_items.len()];
    let mut kept_tris: Vec<(u32, u32, u32)> = Vec::new(); // (old_left_bi, uni_c, col)

    for (col, &(kind, local_idx, df, _cf)) in candidates.iter().enumerate() {
        let col_u = col as u32;
        tf_idf.push((((1.0 + n_cards as f64) / (1.0 + df as f64)).ln() + 1.0) as f32);
        match kind {
            0 => tf_uni_col[local_idx as usize] = col_u,
            1 => bi_col[local_idx as usize] = col_u,
            _ => {
                let k = tri_items[local_idx as usize].0;
                let left_bi = (k >> 32) as u32;
                let uni_c = (k & 0xFFFF_FFFF) as u32;
                bi_needs_id[left_bi as usize] = true;
                kept_tris.push((left_bi, uni_c, col_u));
            }
        }
    }
    drop(candidates);
    drop(tri_items);
    drop(uni_df);
    drop(uni_cf);

    // Compact tf_bi (ONLY kept bigrams OR left-prefix of a kept trigram) & tf_tri (ONLY kept trigrams)
    let mut old_bi_to_compact = vec![u32::MAX; bi_items.len()];
    let mut next_bi_id = 0u32;
    let mut tf_bi: FxMap<u64, (u32, u32)> = FxMap::default();
    for (idx, &(k, _, _)) in bi_items.iter().enumerate() {
        let col = bi_col[idx];
        let need_id = bi_needs_id[idx];
        if col != u32::MAX || need_id {
            let bid = if need_id {
                let id = next_bi_id;
                next_bi_id += 1;
                old_bi_to_compact[idx] = id;
                id
            } else {
                u32::MAX
            };
            tf_bi.insert(k, (bid, col));
        }
    }
    tf_bi.shrink_to_fit();
    drop(bi_items);
    drop(bi_col);
    drop(bi_needs_id);

    let mut tf_tri: FxMap<u64, u32> = FxMap::default();
    tf_tri.reserve(kept_tris.len());
    for (old_left_bi, uni_c, col) in kept_tris {
        let cbi = old_bi_to_compact[old_left_bi as usize];
        tf_tri.insert(((cbi as u64) << 32) | (uni_c as u64), col);
    }
    tf_tri.shrink_to_fit();
    drop(old_bi_to_compact);

    // Pass 2: Stream cards once to emit compact L2-normalized u16 TF-IDF doc CSR directly (zero intermediate Vec<Vec>!)
    let mut tf_doc_off = Vec::with_capacity(n_cards + 1);
    let mut tf_doc_col: Vec<u32> = Vec::new();
    let mut tf_doc_val: Vec<u16> = Vec::new();
    tf_doc_off.push(0);

    let mut doc_cols: Vec<u32> = Vec::with_capacity(256);
    let mut doc_w: Vec<(u32, f32)> = Vec::with_capacity(128);
    for i in 0..n_cards {
        let rt_low = build_rich_text(pack.names.get(i), pack.type_lines.get(i), pack.oracles.get(i)).to_lowercase();
        let mut toks_buf: Vec<&str> = Vec::with_capacity(64);
        tfidf_tokens(&rt_low, &mut toks_buf);
        id_buf.clear();
        doc_cols.clear();
        for &t in &toks_buf {
            let oid = tf_uni.get(t).copied();
            if let Some(uid) = oid {
                let col = tf_uni_col[uid as usize];
                if col != u32::MAX {
                    doc_cols.push(col);
                }
            }
            id_buf.push(oid);
        }
        bi_pos_buf.clear();
        for w in id_buf.windows(2) {
            let bid = match (w[0], w[1]) {
                (Some(a), Some(b)) => {
                    if let Some(&(bid, col)) = tf_bi.get(&(((a as u64) << 32) | (b as u64))) {
                        if col != u32::MAX {
                            doc_cols.push(col);
                        }
                        if bid != u32::MAX { Some(bid) } else { None }
                    } else {
                        None
                    }
                }
                _ => None,
            };
            bi_pos_buf.push(bid);
        }
        for k_i in 2..id_buf.len() {
            if let (Some(b_prev), Some(c_id)) = (bi_pos_buf[k_i - 2], id_buf[k_i]) {
                if let Some(&col) = tf_tri.get(&(((b_prev as u64) << 32) | (c_id as u64))) {
                    doc_cols.push(col);
                }
            }
        }
        doc_cols.sort_unstable();
        doc_w.clear();
        let mut norm2 = 0.0f32;
        let mut p = 0;
        while p < doc_cols.len() {
            let col = doc_cols[p];
            let mut q = p + 1;
            while q < doc_cols.len() && doc_cols[q] == col {
                q += 1;
            }
            let cnt = (q - p) as f32;
            let w = (1.0 + cnt.ln()) * tf_idf[col as usize];
            norm2 += w * w;
            doc_w.push((col, w));
            p = q;
        }
        let inv = if norm2 > 0.0 { 1.0 / norm2.sqrt() } else { 0.0 };
        for &(col, w) in &doc_w {
            tf_doc_col.push(col);
            tf_doc_val.push(quantize_unit_f32(w * inv));
        }
        tf_doc_off.push(tf_doc_col.len() as u32);
    }
    tf_doc_col.shrink_to_fit();
    tf_doc_val.shrink_to_fit();

    let tf_post = transpose_doc_to_term_u16(n_cards, n_tf_cols, &tf_doc_off, &tf_doc_col, &tf_doc_val, &tf_idf);
    (tf_uni, tf_uni_col, tf_bi, tf_tri, tf_post, tf_doc_off, tf_doc_col, tf_doc_val)
}

fn build_bm25_doc_text(pack: &Pack, i: usize, buf: &mut String) {
    buf.clear();
    let name = pack.names.get(i);
    let tline = pack.type_lines.get(i);
    let oracle = pack.oracles.get(i);
    let rt = build_rich_text(name, tline, oracle);
    buf.push_str(name);
    buf.push(' ');
    buf.push_str(&rt);
    let kws = pack.keywords.get(i);
    if !kws.is_empty() {
        buf.push(' ');
        buf.push_str(kws);
    }
    for &tid in &pack.card_direct_tags[i] {
        buf.push(' ');
        for ch in pack.tag_slugs.get(tid as usize).chars() {
            buf.push(if ch == '-' { ' ' } else { ch });
        }
    }
}

#[allow(clippy::type_complexity)]
fn build_bm25_index(pack: &Pack) -> (FxMap<String, u32>, FxMap<u64, u32>, u32, InvertedPostings, Vec<f32>, f32) {
    let n_cards = pack.n_cards;
    let min_df_bm: u32 = if n_cards >= 50 { 2 } else { 1 };

    let mut full_doc = String::with_capacity(512);
    let mut bm_doc_len = vec![0.0f32; n_cards];

    // Pass 1a: Unigrams (df) + exact bm_doc_len (unigrams + adjacent non-mana bigrams)
    let mut raw_uni: FxMap<String, (u32, u32)> = FxMap::default(); // term -> (last_doc, df)
    for i in 0..n_cards {
        build_bm25_doc_text(pack, i, &mut full_doc);
        let full_low = full_doc.to_lowercase();
        let mut bm_toks: Vec<&str> = Vec::with_capacity(96);
        bm25_raw_tokens(&full_low, &mut bm_toks);
        let doc_u = i as u32;
        let mut prev_is_word = false;
        let mut dl = 0u32;
        for &t in &bm_toks {
            if !keep_bm25_token(t) {
                continue;
            }
            dl += 1;
            if let Some(e) = raw_uni.get_mut(t) {
                if e.0 != doc_u {
                    e.0 = doc_u;
                    e.1 += 1;
                }
            } else {
                raw_uni.insert(t.to_string(), (doc_u, 1));
            }
            if !t.starts_with('{') {
                if prev_is_word {
                    dl += 1;
                }
                prev_is_word = true;
            }
        }
        bm_doc_len[i] = dl as f32;
    }

    let mut uni_items: Vec<(String, u32)> = raw_uni
        .into_iter()
        .filter_map(|(s, (_, df))| if df >= min_df_bm { Some((s, df)) } else { None })
        .collect();
    uni_items.sort_unstable_by(|a, b| a.0.cmp(&b.0));

    let bm_n_uni = uni_items.len() as u32;
    let mut bm_uni: FxMap<String, u32> = FxMap::default();
    bm_uni.reserve(uni_items.len());
    let mut bm_idf: Vec<f32> = Vec::with_capacity(uni_items.len());
    let mut bm_counts: Vec<u32> = Vec::with_capacity(uni_items.len());
    for (idx, (s, df)) in uni_items.into_iter().enumerate() {
        bm_uni.insert(s, idx as u32);
        let idf = (1.0 + ((n_cards as f64) - (df as f64) + 0.5) / ((df as f64) + 0.5)).ln() as f32;
        bm_idf.push(idf);
        bm_counts.push(df);
    }

    // Pass 1b: Bigrams over surviving df >= min_df_bm unigrams only (Apriori exact)
    let mut raw_bi: FxMap<u64, (u32, u32)> = FxMap::default();
    for i in 0..n_cards {
        build_bm25_doc_text(pack, i, &mut full_doc);
        let full_low = full_doc.to_lowercase();
        let mut bm_toks: Vec<&str> = Vec::with_capacity(96);
        bm25_raw_tokens(&full_low, &mut bm_toks);
        let doc_u = i as u32;
        let mut prev_word: Option<u32> = None;
        for &t in &bm_toks {
            if !keep_bm25_token(t) {
                continue;
            }
            let uid = bm_uni.get(t).copied();
            if !t.starts_with('{') {
                if let (Some(pw), Some(cur)) = (prev_word, uid) {
                    let k = ((pw as u64) << 32) | (cur as u64);
                    raw_bi
                        .entry(k)
                        .and_modify(|e| {
                            if e.0 != doc_u {
                                e.0 = doc_u;
                                e.1 += 1;
                            }
                        })
                        .or_insert((doc_u, 1));
                }
                prev_word = uid;
            }
        }
    }

    let mut bi_items: Vec<(u64, u32)> = raw_bi
        .into_iter()
        .filter_map(|(k, (_, df))| if df >= min_df_bm { Some((k, df)) } else { None })
        .collect();
    bi_items.sort_unstable_by_key(|&(k, _)| k);

    let mut bm_bi: FxMap<u64, u32> = FxMap::default();
    bm_bi.reserve(bi_items.len());
    bm_idf.reserve(bi_items.len());
    bm_counts.reserve(bi_items.len());
    for (k, df) in bi_items {
        let col = bm_idf.len() as u32;
        bm_bi.insert(k, col);
        let idf = (1.0 + ((n_cards as f64) - (df as f64) + 0.5) / ((df as f64) + 0.5)).ln() as f32;
        bm_idf.push(idf);
        bm_counts.push(df);
    }

    let n_bm_cols = bm_idf.len();
    let mut bm_off = vec![0u32; n_bm_cols + 1];
    for c in 0..n_bm_cols {
        bm_off[c + 1] = bm_off[c] + bm_counts[c];
    }
    drop(bm_counts);
    let bm_nnz = bm_off[n_bm_cols] as usize;
    let mut bm_doc = vec![0u32; bm_nnz];
    let mut bm_val = vec![0u16; bm_nnz];
    let mut bm_cur = bm_off.clone();

    // Pass 2: Stream cards once to populate BM25 postings directly (zero intermediate Vec<Vec>!)
    let mut doc_cols: Vec<u32> = Vec::with_capacity(256);
    for i in 0..n_cards {
        build_bm25_doc_text(pack, i, &mut full_doc);
        let full_low = full_doc.to_lowercase();
        let mut bm_toks: Vec<&str> = Vec::with_capacity(96);
        bm25_raw_tokens(&full_low, &mut bm_toks);
        doc_cols.clear();
        let mut prev_word: Option<u32> = None;
        for &t in &bm_toks {
            if !keep_bm25_token(t) {
                continue;
            }
            let uid = bm_uni.get(t).copied();
            if let Some(col) = uid {
                doc_cols.push(col);
            }
            if !t.starts_with('{') {
                if let (Some(pw), Some(cur)) = (prev_word, uid) {
                    if let Some(&bcol) = bm_bi.get(&(((pw as u64) << 32) | (cur as u64))) {
                        doc_cols.push(bcol);
                    }
                }
                prev_word = uid;
            }
        }
        doc_cols.sort_unstable();
        let mut p = 0;
        while p < doc_cols.len() {
            let col = doc_cols[p];
            let mut q = p + 1;
            while q < doc_cols.len() && doc_cols[q] == col {
                q += 1;
            }
            let pos = bm_cur[col as usize] as usize;
            bm_doc[pos] = i as u32;
            bm_val[pos] = ((q - p) as u32).min(u16::MAX as u32) as u16;
            bm_cur[col as usize] += 1;
            p = q;
        }
    }

    let bm_avgdl = if n_cards > 0 {
        bm_doc_len.iter().sum::<f32>() / (n_cards as f32)
    } else {
        1.0
    };

    (
        bm_uni,
        bm_bi,
        bm_n_uni,
        InvertedPostings {
            off: bm_off,
            doc: bm_doc,
            val: bm_val,
            idf: bm_idf,
        },
        bm_doc_len,
        bm_avgdl,
    )
}

fn eff_rank_key(pack: &Pack, idx: usize) -> (f64, u32) {
    let rk = pack.edhrec_rank[idx];
    let rk_i = if rk > 0 { rk } else { 30_000 };
    let is_new = pack.flags[idx] & FLAG_NEW_RELEASE != 0;
    let eff = if is_new && rk_i > 1500 {
        1500.0 + 0.35 * ((rk_i - 1500) as f64)
    } else {
        rk_i as f64
    };
    (eff, rk_i)
}

fn transpose_doc_to_term_u16(
    n_cards: usize,
    n_cols: usize,
    doc_off: &[u32],
    doc_col: &[u32],
    doc_val: &[u16],
    idf: &[f32],
) -> InvertedPostings {
    let mut counts = vec![0u32; n_cols];
    for &c in doc_col {
        counts[c as usize] += 1;
    }
    let mut off = vec![0u32; n_cols + 1];
    for c in 0..n_cols {
        off[c + 1] = off[c] + counts[c];
    }
    let nnz = off[n_cols] as usize;
    let mut doc = vec![0u32; nnz];
    let mut val = vec![0u16; nnz];
    let mut cur = off.clone();
    for i in 0..n_cards {
        let s = doc_off[i] as usize;
        let e = doc_off[i + 1] as usize;
        for p in s..e {
            let c = doc_col[p] as usize;
            let dst = cur[c] as usize;
            doc[dst] = i as u32;
            val[dst] = doc_val[p];
            cur[c] += 1;
        }
    }
    InvertedPostings {
        off,
        doc,
        val,
        idf: idf.to_vec(),
    }
}

fn score_seeds_sparse(
    n_cards: usize,
    seeds: &[usize],
    doc_off: &[u32],
    doc_col: &[u32],
    doc_val: &[u16],
    post: &InvertedPostings,
) -> Vec<f32> {
    let mut scores = vec![0.0f32; n_cards];
    if seeds.is_empty() || post.idf.is_empty() {
        return scores;
    }
    let mut acc: FxMap<u32, f32> = FxMap::default();
    let inv_n = 1.0f32 / (seeds.len() as f32);
    for &doc in seeds {
        let s = doc_off[doc] as usize;
        let e = doc_off[doc + 1] as usize;
        for p in s..e {
            *acc.entry(doc_col[p]).or_insert(0.0) += dequantize_unit_u16(doc_val[p]) * inv_n;
        }
    }
    let norm2: f32 = acc.values().map(|v| v * v).sum();
    if norm2 <= 1e-16 {
        return scores;
    }
    let inv = 1.0 / norm2.sqrt();
    for (col, v) in acc {
        let qv = v * inv;
        let s = post.off[col as usize] as usize;
        let e = post.off[col as usize + 1] as usize;
        for p in s..e {
            scores[post.doc[p] as usize] += dequantize_unit_u16(post.val[p]) * qv;
        }
    }
    scores
}

pub fn top_indices(
    scores: &[f32],
    valid_mask: Option<&[bool]>,
    limit: usize,
    exclude: Option<&HashSet<usize>>,
) -> Vec<usize> {
    let mut hits: Vec<(usize, f32)> = Vec::new();
    for (i, &sc) in scores.iter().enumerate() {
        if sc <= 1e-6 {
            continue;
        }
        if let Some(m) = valid_mask {
            if !m[i] {
                continue;
            }
        }
        if let Some(ex) = exclude {
            if ex.contains(&i) {
                continue;
            }
        }
        hits.push((i, sc));
    }
    hits.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    hits.truncate(limit);
    hits.into_iter().map(|(i, _)| i).collect()
}

pub fn rrf_fuse(
    ranked_lists: &[(String, Vec<usize>, f32)],
    k: f32,
) -> Vec<(usize, f32, HashMap<String, usize>)> {
    let mut scores: FxMap<usize, f32> = FxMap::default();
    let mut ranks: FxMap<usize, HashMap<String, usize>> = FxMap::default();

    for (ch, idxs, weight) in ranked_lists {
        if *weight <= 0.0 || idxs.is_empty() {
            continue;
        }
        let mut seen = HashSet::with_capacity(idxs.len());
        let mut rank = 0usize;
        for &idx in idxs {
            if !seen.insert(idx) {
                continue;
            }
            rank += 1;
            *scores.entry(idx).or_insert(0.0) += *weight / (k + rank as f32);
            ranks.entry(idx).or_default().insert(ch.clone(), rank);
        }
    }

    let mut out: Vec<(usize, f32, HashMap<String, usize>)> = scores
        .into_iter()
        .map(|(idx, sc)| {
            let rmap = ranks.remove(&idx).unwrap_or_default();
            (idx, sc, rmap)
        })
        .collect();
    out.sort_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| b.2.len().cmp(&a.2.len()))
            .then_with(|| {
                let min_a = a.2.values().copied().min().unwrap_or(usize::MAX);
                let min_b = b.2.values().copied().min().unwrap_or(usize::MAX);
                min_a.cmp(&min_b)
            })
            .then_with(|| a.0.cmp(&b.0))
    });
    out
}
