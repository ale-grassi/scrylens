//! Quantized dense embedding matrices (`SLMV` v1) for optional async Synergy-128, SVD-192, and Potion-32M in WASM.

pub const SLMV_MAGIC: &[u8; 4] = b"SLMV";
pub const SLMV_VERSION: u32 = 1;
const SLMV_HEADER_LEN: usize = 28; // 4 magic + 4 ver + 4 n_rows + 4 dim + 12 key_hash

#[derive(Debug, Clone)]
pub struct QuantizedMatrix {
    pub n_rows: usize,
    pub dim: usize,
    pub key_hash: String,
    pub scales: Vec<f32>,
    /// Row-major `i8` bytes stored as `u8` (reinterpreted via `b as i8 as f32`) so `from_slmv_owned`
    /// shifts in-place inside the transferred buffer with zero extra multi-MB allocation.
    pub data: Vec<u8>,
}

impl QuantizedMatrix {
    /// Parse an `SLMV` v1 payload, taking ownership of `buf` to avoid a second large allocation.
    pub fn from_slmv_owned(
        mut buf: Vec<u8>,
        expected_rows: Option<usize>,
        expected_key_hash: Option<&str>,
    ) -> Result<Self, String> {
        if buf.len() < SLMV_HEADER_LEN {
            return Err(format!("SLMV buffer too small ({} bytes)", buf.len()));
        }
        if &buf[0..4] != SLMV_MAGIC {
            return Err("Invalid SLMV magic header".into());
        }
        let version = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]);
        if version != SLMV_VERSION {
            return Err(format!("Unsupported SLMV version {version} (expected {SLMV_VERSION})"));
        }
        let n_rows = u32::from_le_bytes([buf[8], buf[9], buf[10], buf[11]]) as usize;
        let dim = u32::from_le_bytes([buf[12], buf[13], buf[14], buf[15]]) as usize;
        if n_rows == 0 || dim == 0 {
            return Err(format!("Invalid SLMV shape ({n_rows}x{dim})"));
        }
        if let Some(exp_r) = expected_rows {
            if n_rows != exp_r {
                return Err(format!(
                    "Model row count mismatch (got {n_rows}, expected {exp_r}) — reload page to sync pack & models"
                ));
            }
        }

        let raw_hash = &buf[16..28];
        let key_hash = if raw_hash.iter().all(|&b| b == 0) {
            String::new()
        } else {
            std::str::from_utf8(raw_hash)
                .map_err(|_| "Invalid UTF-8 in SLMV card key hash".to_string())?
                .trim_end_matches('\0')
                .to_string()
        };
        if let Some(exp_h) = expected_key_hash {
            if !exp_h.is_empty() && key_hash != exp_h {
                return Err(format!(
                    "Model card alignment mismatch (model={key_hash}, pack={exp_h}) — reload page to sync pack & models"
                ));
            }
        }

        let scales_bytes = n_rows
            .checked_mul(4)
            .ok_or_else(|| "SLMV scales size overflow".to_string())?;
        let data_bytes = n_rows
            .checked_mul(dim)
            .ok_or_else(|| "SLMV data size overflow".to_string())?;
        let data_offset = SLMV_HEADER_LEN
            .checked_add(scales_bytes)
            .ok_or_else(|| "SLMV offset overflow".to_string())?;
        let expected_len = data_offset
            .checked_add(data_bytes)
            .ok_or_else(|| "SLMV total length overflow".to_string())?;
        if buf.len() != expected_len {
            return Err(format!(
                "SLMV byte length mismatch (got {}, expected {expected_len} for {n_rows}x{dim})",
                buf.len()
            ));
        }

        let mut scales = Vec::with_capacity(n_rows);
        for chunk in buf[SLMV_HEADER_LEN..data_offset].chunks_exact(4) {
            let s = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if !s.is_finite() {
                return Err("SLMV contains non-finite scale factor".into());
            }
            scales.push(s);
        }

        // Shift quantized int8 payload in-place to index 0 (zero extra big allocation).
        buf.drain(0..data_offset);
        Ok(Self {
            n_rows,
            dim,
            key_hash,
            scales,
            data: buf,
        })
    }

    /// Compute dot product of every row with `query` (length `self.dim`).
    pub fn dot_all(&self, query: &[f32]) -> Vec<f32> {
        let mut out = vec![0.0f32; self.n_rows];
        if query.len() != self.dim || self.n_rows == 0 {
            return out;
        }
        let dim = self.dim;
        for (i, row) in self.data.chunks_exact(dim).enumerate() {
            out[i] = Self::dot_row(row, query) * self.scales[i];
        }
        out
    }

    /// Compute dot product ONLY for masked rows (`mask[i] == true`) so filtered synergy scoring runs in <2 ms.
    pub fn dot_masked(&self, query: &[f32], mask: Option<&[bool]>) -> Vec<f32> {
        let mut out = vec![0.0f32; self.n_rows];
        if query.len() != self.dim || self.n_rows == 0 {
            return out;
        }
        let dim = self.dim;
        match mask {
            Some(m) => {
                let lim = self.n_rows.min(m.len());
                for i in 0..lim {
                    if !m[i] {
                        continue;
                    }
                    let sc = self.scales[i];
                    if sc == 0.0 {
                        continue;
                    }
                    let off = i * dim;
                    out[i] = Self::dot_row(&self.data[off..off + dim], query) * sc;
                }
            }
            None => return self.dot_all(query),
        }
        out
    }

    #[inline]
    fn dot_row(row: &[u8], query: &[f32]) -> f32 {
        let dim = query.len();
        let mut acc0 = 0.0f32;
        let mut acc1 = 0.0f32;
        let mut acc2 = 0.0f32;
        let mut acc3 = 0.0f32;
        let mut j = 0usize;
        let lim = dim & !3;
        while j < lim {
            acc0 += (row[j] as i8 as f32) * query[j];
            acc1 += (row[j + 1] as i8 as f32) * query[j + 1];
            acc2 += (row[j + 2] as i8 as f32) * query[j + 2];
            acc3 += (row[j + 3] as i8 as f32) * query[j + 3];
            j += 4;
        }
        let mut acc = (acc0 + acc1) + (acc2 + acc3);
        while j < dim {
            acc += (row[j] as i8 as f32) * query[j];
            j += 1;
        }
        acc
    }

    /// Mean-pool L2-normalized unit directions of rows at `indices` (skipping zero-norm / out-of-range rows).
    /// Returns `(unnormalized_mean_of_unit_rows, valid_count)` so commander & deck means combine cleanly.
    pub fn mean_unit_rows(&self, indices: &[usize]) -> Option<(Vec<f64>, usize)> {
        if indices.is_empty() || self.dim == 0 {
            return None;
        }
        let dim = self.dim;
        let mut acc = vec![0.0f64; dim];
        let mut count = 0usize;
        for &idx in indices {
            if idx >= self.n_rows || self.scales[idx] == 0.0 {
                continue;
            }
            let off = idx * dim;
            let row = &self.data[off..off + dim];
            let mut n2 = 0.0f64;
            for &b in row {
                let v = b as i8 as f64;
                n2 += v * v;
            }
            if n2 <= 1e-18 {
                continue;
            }
            let inv_n = 1.0 / n2.sqrt();
            for (a, &b) in acc.iter_mut().zip(row.iter()) {
                *a += (b as i8 as f64) * inv_n;
            }
            count += 1;
        }
        if count == 0 {
            return None;
        }
        let inv_c = 1.0 / (count as f64);
        for a in &mut acc {
            *a *= inv_c;
        }
        Some((acc, count))
    }

    /// Commander-weighted Synergy-128 deck query:
    /// `q = norm(beta * mean(unit(cmdrs)) + (1 - beta) * mean(unit(nonlands)))` with `beta = beta_k / (beta_k + k)`.
    pub fn score_deck_synergy(
        &self,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        mask: Option<&[bool]>,
        beta_k: f32,
    ) -> Vec<f32> {
        let vc = self.mean_unit_rows(cmdr_idxs);
        let vv = self.mean_unit_rows(nonland_idxs);
        let dim = self.dim;
        let mut q64 = vec![0.0f64; dim];
        match (vc, vv) {
            (Some((c_vec, _)), Some((v_vec, k))) => {
                let bk = beta_k.max(0.0) as f64;
                let beta = bk / (bk + (k as f64));
                let omb = 1.0 - beta;
                for j in 0..dim {
                    q64[j] = beta * c_vec[j] + omb * v_vec[j];
                }
            }
            (Some((c_vec, _)), None) => q64 = c_vec,
            (None, Some((v_vec, _))) => q64 = v_vec,
            (None, None) => return vec![0.0f32; self.n_rows],
        }
        let norm2: f64 = q64.iter().map(|v| v * v).sum();
        if norm2 <= 1e-24 {
            return vec![0.0f32; self.n_rows];
        }
        let inv_n = 1.0 / norm2.sqrt();
        let q32: Vec<f32> = q64.into_iter().map(|v| (v * inv_n) as f32).collect();
        self.dot_masked(&q32, mask)
    }

    /// Mean-pool rows at `indices` (skipping out-of-range), L2-normalize, and return the unit vector.
    pub fn pool_rows(&self, indices: &[usize]) -> Option<Vec<f32>> {
        if indices.is_empty() || self.dim == 0 {
            return None;
        }
        let dim = self.dim;
        let mut acc = vec![0.0f64; dim];
        let mut count = 0usize;
        for &idx in indices {
            if idx >= self.n_rows {
                continue;
            }
            let s = self.scales[idx] as f64;
            let off = idx * dim;
            let row = &self.data[off..off + dim];
            for (a, &b) in acc.iter_mut().zip(row.iter()) {
                *a += (b as i8 as f64) * s;
            }
            count += 1;
        }
        if count == 0 {
            return None;
        }
        let inv_n = 1.0 / (count as f64);
        let mut norm2 = 0.0f64;
        for a in &mut acc {
            *a *= inv_n;
            norm2 += (*a) * (*a);
        }
        if norm2 <= 1e-24 {
            return None;
        }
        let inv_norm = 1.0 / norm2.sqrt();
        Some(acc.into_iter().map(|a| (a * inv_norm) as f32).collect())
    }

    pub fn score_seeds(&self, seeds: &[usize]) -> Vec<f32> {
        match self.pool_rows(seeds) {
            Some(q) => self.dot_all(&q),
            None => vec![0.0f32; self.n_rows],
        }
    }
}

#[derive(Debug, Default)]
pub struct DenseModels {
    pub synergy: Option<QuantizedMatrix>,
    pub svd: Option<QuantizedMatrix>,
    pub potion_cards: Option<QuantizedMatrix>,
    pub potion_tokens: Option<QuantizedMatrix>,
}

impl DenseModels {
    pub const fn new() -> Self {
        Self {
            synergy: None,
            svd: None,
            potion_cards: None,
            potion_tokens: None,
        }
    }

    pub fn clear(&mut self) {
        self.synergy = None;
        self.svd = None;
        self.potion_cards = None;
        self.potion_tokens = None;
    }

    pub fn has_synergy(&self) -> bool {
        self.synergy.is_some()
    }

    pub fn has_svd(&self) -> bool {
        self.svd.is_some()
    }

    pub fn has_potion_cards(&self) -> bool {
        self.potion_cards.is_some()
    }

    pub fn has_potion(&self) -> bool {
        match (&self.potion_cards, &self.potion_tokens) {
            (Some(c), Some(t)) => c.dim == t.dim,
            _ => false,
        }
    }

    pub fn score_deck_synergy(
        &self,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        mask: Option<&[bool]>,
        beta_k: f32,
    ) -> Option<Vec<f32>> {
        self.synergy
            .as_ref()
            .map(|m| m.score_deck_synergy(cmdr_idxs, nonland_idxs, mask, beta_k))
    }

    pub fn score_svd_seeds(&self, seeds: &[usize]) -> Option<Vec<f32>> {
        self.svd.as_ref().map(|m| m.score_seeds(seeds))
    }

    pub fn score_potion_seeds(&self, seeds: &[usize]) -> Option<Vec<f32>> {
        self.potion_cards.as_ref().map(|m| m.score_seeds(seeds))
    }

    pub fn score_potion_tokens(&self, token_ids: &[u32]) -> Option<Vec<f32>> {
        let (Some(cards), Some(toks)) = (&self.potion_cards, &self.potion_tokens) else {
            return None;
        };
        if cards.dim != toks.dim || token_ids.is_empty() {
            return None;
        }
        let idxs: Vec<usize> = token_ids.iter().map(|&id| id as usize).collect();
        let q = toks.pool_rows(&idxs)?;
        Some(cards.dot_all(&q))
    }
}
