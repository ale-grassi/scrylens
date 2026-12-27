//! Fast in-WASM multi-view index: Word 1-3 TF-IDF, MTG-aware Okapi BM25, Functional Tag-IDF, Tag-PRF, and RRF.

use crate::dense::DenseModels;
use crate::pack::{Pack, FLAG_NEW_RELEASE};
use crate::text::{bm25_raw_tokens, build_rich_text, keep_bm25_token, tfidf_tokens, FxMap};
use std::collections::{HashMap, HashSet};

pub const DEFAULT_RRF_K: f32 = 45.0;
pub const DEFAULT_POP_TIEBREAK_WEIGHT: f32 = 0.30;

pub struct InvertedPostings {
    /// Postings offsets per term `0..=n_terms`
    pub off: Vec<u32>,
    /// Document indices (u32)
    pub doc: Vec<u32>,
    /// Pre-weighted posting value (L2-normalized TF-IDF weight or raw TF for BM25)
    pub val: Vec<f32>,
    /// IDF per term
    pub idf: Vec<f32>,
}

pub struct SearchIndex {
    pub n_cards: usize,
    // Word 1-3 TF-IDF
    pub tf_uni: FxMap<String, u32>,
    pub tf_bi: FxMap<u64, u32>,
    pub tf_tri: FxMap<u64, u32>,
    pub tf_raw_to_col: Vec<u32>, // u32::MAX if pruned
    pub tf_post: InvertedPostings,
    pub tf_doc_off: Vec<u32>,
    pub tf_doc_col: Vec<u32>,
    pub tf_doc_val: Vec<f32>,
    // BM25
    pub bm_uni: FxMap<String, u32>,
    pub bm_bi: FxMap<u64, u32>,
    pub bm_raw_to_col: Vec<u32>,
    pub bm_is_bigram: Vec<bool>,
    pub bm_post: InvertedPostings,
    pub bm_doc_len: Vec<f32>,
    pub bm_avgdl: f32,
    // Functional Tag-IDF
    pub tag_idf: Vec<f32>,
    pub tag_post: InvertedPostings,
    pub tag_doc_off: Vec<u32>,
    pub tag_doc_col: Vec<u32>,
    pub tag_doc_val: Vec<f32>,
}

impl SearchIndex {
    pub fn build(pack: &Pack) -> Self {
        let n_cards = pack.n_cards;

        // 1. Build Functional Tag-IDF first (also supplies tag text to BM25)
        let n_tags = pack.tag_slugs.len();
        let mut tag_doc_off = Vec::with_capacity(n_cards + 1);
        let mut tag_doc_col: Vec<u32> = Vec::new();
        let mut tag_doc_raw_w: Vec<f32> = Vec::new();
        let mut tag_df = vec![0u32; n_tags];

        // Precompute ancestors for every tag once
        let anc_table: Vec<Vec<u32>> = (0..n_tags)
            .map(|t| pack.ancestors_of_tag(t as u32))
            .collect();

        tag_doc_off.push(0);
        let mut weights_buf: FxMap<u32, f32> = FxMap::default();
        for i in 0..n_cards {
            weights_buf.clear();
            for &tid in &pack.card_direct_tags[i] {
                weights_buf.insert(tid, 1.0);
                for &anc in &anc_table[tid as usize] {
                    weights_buf.entry(anc).or_insert(0.5);
                }
            }
            let mut pairs: Vec<(u32, f32)> = weights_buf.iter().map(|(&k, &v)| (k, v)).collect();
            pairs.sort_unstable_by_key(|&(k, _)| k);
            for (col, w) in pairs {
                tag_df[col as usize] += 1;
                tag_doc_col.push(col);
                tag_doc_raw_w.push(w);
            }
            tag_doc_off.push(tag_doc_col.len() as u32);
        }

        let tag_idf: Vec<f32> = tag_df
            .iter()
            .map(|&df| (((1.0 + n_cards as f64) / (1.0 + df as f64)).ln() + 1.0) as f32)
            .collect();

        let mut tag_doc_val = vec![0.0f32; tag_doc_col.len()];
        for i in 0..n_cards {
            let s = tag_doc_off[i] as usize;
            let e = tag_doc_off[i + 1] as usize;
            let mut norm2 = 0.0f32;
            for p in s..e {
                let v = tag_doc_raw_w[p] * tag_idf[tag_doc_col[p] as usize];
                tag_doc_val[p] = v;
                norm2 += v * v;
            }
            let inv = if norm2 > 0.0 { 1.0 / norm2.sqrt() } else { 0.0 };
            for p in s..e {
                tag_doc_val[p] *= inv;
            }
        }
        drop(tag_doc_raw_w);

        // Transpose Tag-IDF doc CSR -> term CSC for fast dot products
        let tag_post = transpose_doc_to_term(n_cards, n_tags, &tag_doc_off, &tag_doc_col, &tag_doc_val, &tag_idf);

        // 2. Single pass over cards for Word 1-3 TF-IDF & MTG-aware BM25
        let mut tf_uni: FxMap<String, u32> = FxMap::default();
        let mut tf_bi: FxMap<u64, u32> = FxMap::default();
        let mut tf_tri: FxMap<u64, u32> = FxMap::default();
        let mut tf_next = 0u32;
        let mut tf_df: Vec<u32> = Vec::new();
        let mut tf_cf: Vec<u32> = Vec::new(); // corpus frequency for max_features=80_000 parity
        let mut tf_doc_terms: Vec<Vec<(u32, u16)>> = Vec::with_capacity(n_cards);

        let mut bm_uni: FxMap<String, u32> = FxMap::default();
        let mut bm_bi: FxMap<u64, u32> = FxMap::default();
        let mut bm_next = 0u32;
        let mut bm_df: Vec<u32> = Vec::new();
        let mut bm_raw_is_bi: Vec<bool> = Vec::new();
        let mut bm_doc_terms: Vec<Vec<(u32, u16)>> = Vec::with_capacity(n_cards);
        let mut bm_doc_len = vec![0.0f32; n_cards];

        let mut id_buf: Vec<u32> = Vec::with_capacity(128);
        let mut prev_bi_buf: Vec<u32> = Vec::with_capacity(128);
        let mut g_buf: Vec<u32> = Vec::with_capacity(384);

        for i in 0..n_cards {
            let name = pack.names.get(i);
            let tline = pack.type_lines.get(i);
            let oracle = pack.oracles.get(i);
            let rt = build_rich_text(name, tline, oracle);

            // --- TF-IDF (Word 1-3 n-grams) ---
            let rt_low = rt.to_lowercase();
            let mut tf_toks: Vec<&str> = Vec::with_capacity(64);
            tfidf_tokens(&rt_low, &mut tf_toks);
            id_buf.clear();
            for &t in &tf_toks {
                let id = if let Some(&x) = tf_uni.get(t) {
                    x
                } else {
                    let x = tf_next;
                    tf_next += 1;
                    tf_uni.insert(t.to_string(), x);
                    tf_df.push(0);
                    tf_cf.push(0);
                    x
                };
                id_buf.push(id);
            }
            g_buf.clear();
            g_buf.extend_from_slice(&id_buf);
            prev_bi_buf.clear();
            for w in id_buf.windows(2) {
                let k = ((w[0] as u64) << 32) | (w[1] as u64);
                let x = *tf_bi.entry(k).or_insert_with(|| {
                    let id = tf_next;
                    tf_next += 1;
                    tf_df.push(0);
                    tf_cf.push(0);
                    id
                });
                prev_bi_buf.push(x);
                g_buf.push(x);
            }
            for k_i in 2..id_buf.len() {
                let k = ((prev_bi_buf[k_i - 2] as u64) << 32) | (id_buf[k_i] as u64);
                let x = *tf_tri.entry(k).or_insert_with(|| {
                    let id = tf_next;
                    tf_next += 1;
                    tf_df.push(0);
                    tf_cf.push(0);
                    id
                });
                g_buf.push(x);
            }
            g_buf.sort_unstable();
            let mut pairs = Vec::new();
            let mut p = 0;
            while p < g_buf.len() {
                let term = g_buf[p];
                let mut q = p + 1;
                while q < g_buf.len() && g_buf[q] == term {
                    q += 1;
                }
                let cnt = (q - p) as u32;
                tf_df[term as usize] += 1;
                tf_cf[term as usize] += cnt;
                pairs.push((term, cnt.min(u16::MAX as u32) as u16));
                p = q;
            }
            tf_doc_terms.push(pairs);

            // --- MTG-aware BM25 ---
            let mut full_doc = String::with_capacity(name.len() + rt.len() + 64);
            full_doc.push_str(name);
            full_doc.push(' ');
            full_doc.push_str(&rt);
            let kws = pack.keywords.get(i);
            if !kws.is_empty() {
                full_doc.push(' ');
                full_doc.push_str(kws);
            }
            for &tid in &pack.card_direct_tags[i] {
                full_doc.push(' ');
                for ch in pack.tag_slugs.get(tid as usize).chars() {
                    full_doc.push(if ch == '-' { ' ' } else { ch });
                }
            }
            let full_low = full_doc.to_lowercase();
            let mut bm_toks: Vec<&str> = Vec::with_capacity(96);
            bm25_raw_tokens(&full_low, &mut bm_toks);
            g_buf.clear();
            let mut prev_word: Option<u32> = None;
            for &t in &bm_toks {
                if !keep_bm25_token(t) {
                    continue;
                }
                let id = if let Some(&x) = bm_uni.get(t) {
                    x
                } else {
                    let x = bm_next;
                    bm_next += 1;
                    bm_uni.insert(t.to_string(), x);
                    bm_df.push(0);
                    bm_raw_is_bi.push(false);
                    x
                };
                g_buf.push(id);
                if !t.starts_with('{') {
                    if let Some(pw) = prev_word {
                        let k = ((pw as u64) << 32) | (id as u64);
                        let bid = *bm_bi.entry(k).or_insert_with(|| {
                            let x = bm_next;
                            bm_next += 1;
                            bm_df.push(0);
                            bm_raw_is_bi.push(true);
                            x
                        });
                        g_buf.push(bid);
                    }
                    prev_word = Some(id);
                }
            }
            bm_doc_len[i] = g_buf.len() as f32;
            g_buf.sort_unstable();
            let mut bpairs = Vec::new();
            let mut bp = 0;
            while bp < g_buf.len() {
                let term = g_buf[bp];
                let mut bq = bp + 1;
                while bq < g_buf.len() && g_buf[bq] == term {
                    bq += 1;
                }
                bm_df[term as usize] += 1;
                bpairs.push((term, ((bq - bp) as u32).min(u16::MAX as u32) as u16));
                bp = bq;
            }
            bm_doc_terms.push(bpairs);
        }

        // 3. Prune & finalize TF-IDF (min_df, max_df, max_features=80_000, sublinear_tf, L2 norm)
        let min_df_w: u32 = if n_cards >= 20 { 2 } else { 1 };
        let max_df_w: u32 = if n_cards >= 20 {
            (0.65 * (n_cards as f64)).floor() as u32
        } else {
            n_cards as u32
        };
        let mut kept_tf: Vec<u32> = (0..tf_next)
            .filter(|&t| {
                let d = tf_df[t as usize];
                d >= min_df_w && d <= max_df_w
            })
            .collect();
        if kept_tf.len() > 80_000 {
            kept_tf.sort_unstable_by(|&a, &b| tf_cf[b as usize].cmp(&tf_cf[a as usize]).then_with(|| a.cmp(&b)));
            kept_tf.truncate(80_000);
            kept_tf.sort_unstable();
        }
        let mut tf_raw_to_col = vec![u32::MAX; tf_next as usize];
        let mut tf_idf = Vec::with_capacity(kept_tf.len());
        for (col, &raw_t) in kept_tf.iter().enumerate() {
            tf_raw_to_col[raw_t as usize] = col as u32;
            let df = tf_df[raw_t as usize] as f64;
            tf_idf.push((((1.0 + n_cards as f64) / (1.0 + df)).ln() + 1.0) as f32);
        }
        let n_tf_cols = kept_tf.len();

        let mut tf_doc_off = Vec::with_capacity(n_cards + 1);
        let mut tf_doc_col: Vec<u32> = Vec::new();
        let mut tf_doc_val: Vec<f32> = Vec::new();
        tf_doc_off.push(0);
        for pairs in &tf_doc_terms {
            let s = tf_doc_col.len();
            let mut norm2 = 0.0f32;
            for &(raw_t, cnt) in pairs {
                let col = tf_raw_to_col[raw_t as usize];
                if col != u32::MAX {
                    let w = (1.0 + (cnt as f32).ln()) * tf_idf[col as usize];
                    tf_doc_col.push(col);
                    tf_doc_val.push(w);
                    norm2 += w * w;
                }
            }
            let inv = if norm2 > 0.0 { 1.0 / norm2.sqrt() } else { 0.0 };
            for p in s..tf_doc_val.len() {
                tf_doc_val[p] *= inv;
            }
            tf_doc_off.push(tf_doc_col.len() as u32);
        }
        drop(tf_doc_terms);
        let tf_post = transpose_doc_to_term(n_cards, n_tf_cols, &tf_doc_off, &tf_doc_col, &tf_doc_val, &tf_idf);

        // 4. Prune & finalize BM25
        let min_df_bm: u32 = if n_cards >= 50 { 2 } else { 1 };
        let mut bm_raw_to_col = vec![u32::MAX; bm_next as usize];
        let mut bm_idf: Vec<f32> = Vec::new();
        let mut bm_is_bigram: Vec<bool> = Vec::new();
        let mut bm_counts: Vec<u32> = Vec::new();
        for raw_t in 0..bm_next as usize {
            let df = bm_df[raw_t];
            if df >= min_df_bm {
                let col = bm_idf.len() as u32;
                bm_raw_to_col[raw_t] = col;
                let idf = (1.0 + ((n_cards as f64) - (df as f64) + 0.5) / ((df as f64) + 0.5)).ln() as f32;
                bm_idf.push(idf);
                bm_is_bigram.push(bm_raw_is_bi[raw_t]);
                bm_counts.push(df);
            }
        }
        let n_bm_cols = bm_idf.len();
        let mut bm_off = vec![0u32; n_bm_cols + 1];
        for c in 0..n_bm_cols {
            bm_off[c + 1] = bm_off[c] + bm_counts[c];
        }
        let bm_nnz = bm_off[n_bm_cols] as usize;
        let mut bm_doc = vec![0u32; bm_nnz];
        let mut bm_val = vec![0.0f32; bm_nnz];
        let mut bm_cur = bm_off.clone();
        for (doc_i, pairs) in bm_doc_terms.iter().enumerate() {
            for &(raw_t, cnt) in pairs {
                let col = bm_raw_to_col[raw_t as usize];
                if col != u32::MAX {
                    let pos = bm_cur[col as usize] as usize;
                    bm_doc[pos] = doc_i as u32;
                    bm_val[pos] = cnt as f32;
                    bm_cur[col as usize] += 1;
                }
            }
        }
        drop(bm_doc_terms);

        let bm_avgdl = if n_cards > 0 {
            bm_doc_len.iter().sum::<f32>() / (n_cards as f32)
        } else {
            1.0
        };

        Self {
            n_cards,
            tf_uni,
            tf_bi,
            tf_tri,
            tf_raw_to_col,
            tf_post,
            tf_doc_off,
            tf_doc_col,
            tf_doc_val,
            bm_uni,
            bm_bi,
            bm_raw_to_col,
            bm_is_bigram,
            bm_post: InvertedPostings {
                off: bm_off,
                doc: bm_doc,
                val: bm_val,
                idf: bm_idf,
            },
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
            let raw_id = self.bm_uni.get(t).copied();
            if let Some(rid) = raw_id {
                let col = self.bm_raw_to_col[rid as usize];
                if col != u32::MAX {
                    *q_counts.entry(col).or_insert(0) += 1;
                }
            }
            if !t.starts_with('{') {
                if let (Some(pw), Some(rid)) = (prev_word, raw_id) {
                    let k = ((pw as u64) << 32) | (rid as u64);
                    if let Some(&brid) = self.bm_bi.get(&k) {
                        let col = self.bm_raw_to_col[brid as usize];
                        if col != u32::MAX {
                            *q_counts.entry(col).or_insert(0) += 1;
                        }
                    }
                }
                prev_word = raw_id;
            }
        }

        let k1 = 1.5f32;
        let b = 0.75f32;
        let avgdl = self.bm_avgdl.max(1.0);
        for (col, qtf) in q_counts {
            let col_u = col as usize;
            let idf = self.bm_post.idf[col_u];
            let q_weight = (if self.bm_is_bigram[col_u] { 1.35 } else { 1.0 }) * (1.0 + (qtf as f32).ln());
            let s = self.bm_post.off[col_u] as usize;
            let e = self.bm_post.off[col_u + 1] as usize;
            for p in s..e {
                let doc = self.bm_post.doc[p] as usize;
                let tf = self.bm_post.val[p];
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
            if let Some(rid) = oid {
                let col = self.tf_raw_to_col[rid as usize];
                if col != u32::MAX {
                    *cnt.entry(col).or_insert(0) += 1;
                }
            }
        }
        for w in ids.windows(2) {
            let bid = match (w[0], w[1]) {
                (Some(a), Some(b)) => self.tf_bi.get(&(((a as u64) << 32) | (b as u64))).copied(),
                _ => None,
            };
            if let Some(rid) = bid {
                let col = self.tf_raw_to_col[rid as usize];
                if col != u32::MAX {
                    *cnt.entry(col).or_insert(0) += 1;
                }
            }
            bi_ids.push(bid);
        }
        for k_i in 2..ids.len() {
            if let (Some(b_prev), Some(c_id)) = (bi_ids[k_i - 2], ids[k_i]) {
                if let Some(&rid) = self.tf_tri.get(&(((b_prev as u64) << 32) | (c_id as u64))) {
                    let col = self.tf_raw_to_col[rid as usize];
                    if col != u32::MAX {
                        *cnt.entry(col).or_insert(0) += 1;
                    }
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
        let inv = if norm2 > 0.0 { 1.0 / norm2.sqrt() } else { return scores };
        for (col, w) in qvec {
            let qw = w * inv;
            let s = self.tf_post.off[col as usize] as usize;
            let e = self.tf_post.off[col as usize + 1] as usize;
            for p in s..e {
                scores[self.tf_post.doc[p] as usize] += self.tf_post.val[p] * qw;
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
                scores[self.tag_post.doc[p] as usize] += self.tag_post.val[p] * qv;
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
                *centroid.entry(self.tag_doc_col[p]).or_insert(0.0) += decay * self.tag_doc_val[p];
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
                scores[self.tag_post.doc[p] as usize] += self.tag_post.val[p] * qv;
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

fn transpose_doc_to_term(
    n_cards: usize,
    n_cols: usize,
    doc_off: &[u32],
    doc_col: &[u32],
    doc_val: &[f32],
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
    let mut val = vec![0.0f32; nnz];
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
    doc_val: &[f32],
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
            *acc.entry(doc_col[p]).or_insert(0.0) += doc_val[p] * inv_n;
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
            scores[post.doc[p] as usize] += post.val[p] * qv;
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
