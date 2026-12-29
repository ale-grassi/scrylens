//! Quantized dense embedding matrices (`SLMV` v1 & v2) for Synergy-192 v3 (`B2_attn4`), Synergy-128, SVD-192, and Potion-32M in WASM.

pub const SLMV_MAGIC: &[u8; 4] = b"SLMV";
pub const SLMV_VERSION_V1: u32 = 1;
pub const SLMV_VERSION_V2: u32 = 2;
pub const SLMV_VERSION: u32 = SLMV_VERSION_V1;
pub const SLMV_FLAG_B2_ATTN4: u32 = 1;
const SLMV_HEADER_LEN: usize = 28; // 4 magic + 4 ver + 4 n_rows + 4 dim + 12 key_hash

/// Decode IEEE 754 binary16 (`f16`) bits into `f32` without external crates.
#[inline]
pub fn f16_to_f32(bits: u16) -> f32 {
    let sign = ((bits & 0x8000) as u32) << 16;
    let exp = (bits >> 10) & 0x1f;
    let mant = (bits & 0x03ff) as u32;
    let out_bits: u32 = if exp == 0 {
        if mant == 0 {
            sign
        } else {
            // Subnormal binary16 -> normalized binary32
            let mut m = mant;
            let mut e: i32 = -14;
            while (m & 0x0400) == 0 {
                m <<= 1;
                e -= 1;
            }
            m &= 0x03ff;
            let f_exp = ((e + 127) as u32) << 23;
            sign | f_exp | (m << 13)
        }
    } else if exp == 31 {
        // Inf / NaN
        sign | 0x7f80_0000 | (mant << 13)
    } else {
        let f_exp = ((exp as i32 - 15 + 127) as u32) << 23;
        sign | f_exp | (mant << 13)
    };
    f32::from_bits(out_bits)
}

/// Abramowitz & Stegun 7.1.26 approximation of `erf(x)` (max error < 1.5e-7, full f32 precision).
#[inline]
fn erf_approx(x: f32) -> f32 {
    let sign = if x < 0.0 { -1.0f32 } else { 1.0f32 };
    let ax = x.abs();
    let t = 1.0 / (1.0 + 0.3275911 * ax);
    let y = 1.0
        - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t
            + 0.254829592)
            * t
            * (-ax * ax).exp();
    sign * y
}

/// Exact PyTorch `F.gelu(x, approximate="none")` = `0.5 * x * (1 + erf(x / sqrt(2)))`.
#[inline]
fn gelu_exact(x: f32) -> f32 {
    0.5 * x * (1.0 + erf_approx(x * std::f32::consts::FRAC_1_SQRT_2))
}

#[inline]
fn sigmoid_f32(x: f32) -> f32 {
    let c = x.clamp(-30.0, 30.0);
    1.0 / (1.0 + (-c).exp())
}

#[inline]
fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    let n = a.len().min(b.len());
    let mut acc0 = 0.0f32;
    let mut acc1 = 0.0f32;
    let mut acc2 = 0.0f32;
    let mut acc3 = 0.0f32;
    let mut j = 0usize;
    let lim = n & !3;
    while j < lim {
        acc0 += a[j] * b[j];
        acc1 += a[j + 1] * b[j + 1];
        acc2 += a[j + 2] * b[j + 2];
        acc3 += a[j + 3] * b[j + 3];
        j += 4;
    }
    let mut acc = (acc0 + acc1) + (acc2 + acc3);
    while j < n {
        acc += a[j] * b[j];
        j += 1;
    }
    acc
}

fn l2_normalize_inplace(v: &mut [f32]) -> bool {
    let mut n2 = 0.0f64;
    for &x in v.iter() {
        n2 += (x as f64) * (x as f64);
    }
    if n2 <= 1e-24 {
        return false;
    }
    let inv = (1.0 / n2.sqrt()) as f32;
    for x in v.iter_mut() {
        *x *= inv;
    }
    true
}

/// Row-major matrix-vector multiply `out[r] = dot(mat[r], x)` where `mat` is `[out_dim, in_dim]`.
fn matvec_rows(mat: &[f32], out_dim: usize, in_dim: usize, x: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0f32; out_dim];
    for r in 0..out_dim {
        let off = r * in_dim;
        out[r] = dot_f32(&mat[off..off + in_dim], x);
    }
    out
}

/// Decoded `B2_multi_theme_attn4` query adapter weights carried in an `SLMV` v2 trailer.
#[derive(Debug, Clone)]
pub struct B2Adapter {
    pub n_extra_heads: usize,
    pub proto_hidden: usize,
    pub state_hidden: usize,
    pub log_head_tau: f32,
    pub head_mix_logit: f32,
    /// Per-card input importance weights `alpha_in` (length `n_rows`, clamped to `[-1.5, 1.5]`).
    pub alpha_in: Vec<f32>,
    /// `state_mlp.0.weight` `[state_hidden, 7]` and bias `[state_hidden]`.
    pub state_w0: Vec<f32>,
    pub state_b0: Vec<f32>,
    /// `state_mlp.2.weight` `[state_hidden]` and bias scalar.
    pub state_w1: Vec<f32>,
    pub state_b1: f32,
    /// `head_proto.0.weight` `[proto_hidden, 2*dim]` and bias `[proto_hidden]`.
    pub head_proto_w0: Vec<f32>,
    pub head_proto_b0: Vec<f32>,
    /// `head_proto.2.weight` `[n_extra_heads*dim, proto_hidden]` and bias `[n_extra_heads*dim]`.
    pub head_proto_w1: Vec<f32>,
    pub head_proto_b1: Vec<f32>,
    /// `head_key.weight` `[dim, dim]` (row-major `nn.Linear(dim, dim, bias=False).weight`).
    pub head_key_w: Vec<f32>,
    /// Pre-transposed `(I + wc_res)^T` `[dim, dim]` so `vc_t[e] = dot(vc, wc_t[e])`.
    pub wc_t: Vec<f32>,
    /// Pre-transposed `(I + wd_res)^T` `[dim, dim]` so `vv_t[e] = dot(vv, wd_t[e])`.
    pub wd_t: Vec<f32>,
    /// Pre-transposed `(I + head_wd[h])^T` `[n_extra_heads, dim, dim]`.
    pub head_wd_t: Vec<f32>,
}

struct ByteReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> ByteReader<'a> {
    fn new(buf: &'a [u8], pos: usize) -> Self {
        Self { buf, pos }
    }

    fn remaining(&self) -> usize {
        self.buf.len().saturating_sub(self.pos)
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        if self.remaining() < 4 {
            return Err("SLMV v2 trailer truncated reading u32".into());
        }
        let v = u32::from_le_bytes([
            self.buf[self.pos],
            self.buf[self.pos + 1],
            self.buf[self.pos + 2],
            self.buf[self.pos + 3],
        ]);
        self.pos += 4;
        Ok(v)
    }

    fn read_f32(&mut self) -> Result<f32, String> {
        let bits = self.read_u32()?;
        let v = f32::from_bits(bits);
        if !v.is_finite() {
            return Err("SLMV v2 trailer contains non-finite f32".into());
        }
        Ok(v)
    }

    fn read_f32_vec(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = n
            .checked_mul(4)
            .ok_or_else(|| "SLMV v2 f32 slice overflow".to_string())?;
        if self.remaining() < bytes {
            return Err("SLMV v2 trailer truncated reading f32 array".into());
        }
        let mut out = Vec::with_capacity(n);
        for chunk in self.buf[self.pos..self.pos + bytes].chunks_exact(4) {
            let v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if !v.is_finite() {
                return Err("SLMV v2 trailer contains non-finite f32 value".into());
            }
            out.push(v);
        }
        self.pos += bytes;
        Ok(out)
    }

    fn read_f16_as_f32_vec(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = n
            .checked_mul(2)
            .ok_or_else(|| "SLMV v2 f16 slice overflow".to_string())?;
        if self.remaining() < bytes {
            return Err("SLMV v2 trailer truncated reading f16 array".into());
        }
        let mut out = Vec::with_capacity(n);
        for chunk in self.buf[self.pos..self.pos + bytes].chunks_exact(2) {
            let v = f16_to_f32(u16::from_le_bytes([chunk[0], chunk[1]]));
            if !v.is_finite() {
                return Err("SLMV v2 trailer contains non-finite f16 value".into());
            }
            out.push(v);
        }
        self.pos += bytes;
        Ok(out)
    }

    fn read_i8_scaled(&mut self, n: usize, scale: f32) -> Result<Vec<f32>, String> {
        if self.remaining() < n {
            return Err("SLMV v2 trailer truncated reading alpha_in_i8".into());
        }
        let mut out = Vec::with_capacity(n);
        for &b in &self.buf[self.pos..self.pos + n] {
            out.push(((b as i8 as f32) * scale).clamp(-1.5, 1.5));
        }
        self.pos += n;
        Ok(out)
    }
}

fn transpose_plus_eye(raw_res: &[f32], dim: usize) -> Vec<f32> {
    // raw_res is row-major [d, e] used as `v @ (I + raw_res)`.
    // Return transposed [e, d] where `out[e * dim + d] = delta(e, d) + raw_res[d * dim + e]`.
    let mut out = vec![0.0f32; dim * dim];
    for d in 0..dim {
        for e in 0..dim {
            let eye = if d == e { 1.0f32 } else { 0.0f32 };
            out[e * dim + d] = eye + raw_res[d * dim + e];
        }
    }
    out
}

impl B2Adapter {
    fn parse(buf: &[u8], start: usize, n_rows: usize, dim: usize) -> Result<Option<Self>, String> {
        let mut r = ByteReader::new(buf, start);
        let flags = r.read_u32()?;
        if flags == 0 {
            if r.remaining() != 0 {
                return Err(format!(
                    "SLMV v2 has {} trailing bytes with flags=0",
                    r.remaining()
                ));
            }
            return Ok(None);
        }
        if (flags & !SLMV_FLAG_B2_ATTN4) != 0 {
            return Err(format!("Unsupported SLMV v2 flags: {flags:#x}"));
        }

        let n_extra_heads = r.read_u32()? as usize;
        let proto_hidden = r.read_u32()? as usize;
        let state_hidden = r.read_u32()? as usize;
        if n_extra_heads == 0 || n_extra_heads > 16 || proto_hidden == 0 || proto_hidden > 4096 || state_hidden == 0 || state_hidden > 1024 {
            return Err(format!(
                "Invalid SLMV v2 B2 dims (heads={n_extra_heads}, proto={proto_hidden}, state={state_hidden})"
            ));
        }
        let alpha_scale = r.read_f32()?;
        let log_head_tau = r.read_f32()?;
        let head_mix_logit = r.read_f32()?;
        if !alpha_scale.is_finite() || alpha_scale < 0.0 || !log_head_tau.is_finite() || !head_mix_logit.is_finite() {
            return Err("SLMV v2 contains invalid non-finite or negative adapter scalar".into());
        }

        let state_w0_len = state_hidden
            .checked_mul(7)
            .ok_or_else(|| "SLMV v2 state_w0 size overflow".to_string())?;
        let head_proto_b1_len = n_extra_heads
            .checked_mul(dim)
            .ok_or_else(|| "SLMV v2 head_proto_b1 size overflow".to_string())?;
        let dd = dim
            .checked_mul(dim)
            .ok_or_else(|| "SLMV v2 dim*dim overflow".to_string())?;
        let head_wd_len = n_extra_heads
            .checked_mul(dd)
            .ok_or_else(|| "SLMV v2 head_wd size overflow".to_string())?;
        let two_dim = dim
            .checked_mul(2)
            .ok_or_else(|| "SLMV v2 2*dim overflow".to_string())?;
        let head_proto_w0_len = proto_hidden
            .checked_mul(two_dim)
            .ok_or_else(|| "SLMV v2 head_proto_w0 size overflow".to_string())?;
        let head_proto_w1_len = head_proto_b1_len
            .checked_mul(proto_hidden)
            .ok_or_else(|| "SLMV v2 head_proto_w1 size overflow".to_string())?;

        let alpha_in = r.read_i8_scaled(n_rows, alpha_scale)?;
        let state_w0 = r.read_f32_vec(state_w0_len)?;
        let state_b0 = r.read_f32_vec(state_hidden)?;
        let state_w1 = r.read_f32_vec(state_hidden)?;
        let state_b1 = r.read_f32()?;
        let head_proto_b0 = r.read_f32_vec(proto_hidden)?;
        let head_proto_b1 = r.read_f32_vec(head_proto_b1_len)?;

        let wc_res = r.read_f16_as_f32_vec(dd)?;
        let wd_res = r.read_f16_as_f32_vec(dd)?;
        let head_key_w = r.read_f16_as_f32_vec(dd)?;
        let head_wd_raw = r.read_f16_as_f32_vec(head_wd_len)?;
        let head_proto_w0 = r.read_f16_as_f32_vec(head_proto_w0_len)?;
        let head_proto_w1 = r.read_f16_as_f32_vec(head_proto_w1_len)?;

        if r.remaining() != 0 {
            return Err(format!(
                "SLMV v2 B2 trailer length mismatch ({} unexpected trailing bytes)",
                r.remaining()
            ));
        }

        let wc_t = transpose_plus_eye(&wc_res, dim);
        let wd_t = transpose_plus_eye(&wd_res, dim);
        let mut head_wd_t = Vec::with_capacity(n_extra_heads * dd);
        for h in 0..n_extra_heads {
            head_wd_t.extend_from_slice(&transpose_plus_eye(&head_wd_raw[h * dd..(h + 1) * dd], dim));
        }

        Ok(Some(Self {
            n_extra_heads,
            proto_hidden,
            state_hidden,
            log_head_tau,
            head_mix_logit,
            alpha_in,
            state_w0,
            state_b0,
            state_w1,
            state_b1,
            head_proto_w0,
            head_proto_b0,
            head_proto_w1,
            head_proto_b1,
            head_key_w,
            wc_t,
            wd_t,
            head_wd_t,
        }))
    }
}

#[derive(Debug, Clone)]
pub struct QuantizedMatrix {
    pub n_rows: usize,
    pub dim: usize,
    pub key_hash: String,
    pub scales: Vec<f32>,
    /// Row-major `i8` bytes stored as `u8` (reinterpreted via `b as i8 as f32`) so `from_slmv_owned`
    /// shifts in-place inside the transferred buffer with zero extra multi-MB allocation.
    pub data: Vec<u8>,
    /// Optional `B2_multi_theme_attn4` query adapter loaded from an `SLMV` v2 trailer.
    pub b2: Option<B2Adapter>,
}

impl QuantizedMatrix {
    /// Parse an `SLMV` v1 or v2 payload, taking ownership of `buf` to avoid a second large allocation.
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
        if version != SLMV_VERSION_V1 && version != SLMV_VERSION_V2 {
            return Err(format!(
                "Unsupported SLMV version {version} (expected {SLMV_VERSION_V1} or {SLMV_VERSION_V2})"
            ));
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
        let data_end = data_offset
            .checked_add(data_bytes)
            .ok_or_else(|| "SLMV total length overflow".to_string())?;

        if version == SLMV_VERSION_V1 {
            if buf.len() != data_end {
                return Err(format!(
                    "SLMV byte length mismatch (got {}, expected {data_end} for {n_rows}x{dim})",
                    buf.len()
                ));
            }
        } else if buf.len() < data_end.saturating_add(4) {
            return Err(format!(
                "SLMV v2 buffer truncated before trailer flags (got {}, expected >= {})",
                buf.len(),
                data_end.saturating_add(4)
            ));
        }

        let mut scales = Vec::with_capacity(n_rows);
        for chunk in buf[SLMV_HEADER_LEN..data_offset].chunks_exact(4) {
            let s = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if !s.is_finite() || s < 0.0 {
                return Err("SLMV contains negative or non-finite scale factor".into());
            }
            scales.push(s);
        }

        let b2 = if version == SLMV_VERSION_V2 {
            B2Adapter::parse(&buf, data_end, n_rows, dim)?
        } else {
            None
        };

        // Keep only the quantized int8 payload in-place (zero extra big allocation).
        buf.truncate(data_end);
        buf.drain(0..data_offset);
        Ok(Self {
            n_rows,
            dim,
            key_hash,
            scales,
            data: buf,
            b2,
        })
    }

    pub fn has_b2(&self) -> bool {
        self.b2.is_some()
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

    fn row_unit_f32(&self, idx: usize) -> Option<Vec<f32>> {
        if idx >= self.n_rows || self.scales[idx] == 0.0 {
            return None;
        }
        let dim = self.dim;
        let off = idx * dim;
        let row = &self.data[off..off + dim];
        let mut n2 = 0.0f64;
        for &b in row {
            let v = b as i8 as f64;
            n2 += v * v;
        }
        if n2 <= 1e-18 {
            return None;
        }
        let inv_n = (1.0 / n2.sqrt()) as f32;
        Some(row.iter().map(|&b| (b as i8 as f32) * inv_n).collect())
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

    /// Commander-weighted Synergy deck query:
    /// - If `self.b2` is present (`SLMV` v2 `Synergy-192 v3`), executes exact `B2_multi_theme_attn4` scoring
    ///   (asymmetric commander/deck adapters + per-card importance `alpha_in` + deck-state `beta` MLP +
    ///   4-head commander-conditioned multi-theme attention + smooth logsumexp head fusion).
    /// - Otherwise (`SLMV` v1), executes `q = norm(beta * mean(unit(cmdrs)) + (1 - beta) * mean(unit(nonlands)))`.
    pub fn score_deck_synergy(
        &self,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        mask: Option<&[bool]>,
        beta_k: f32,
    ) -> Vec<f32> {
        if let Some(ref b2) = self.b2 {
            return self.score_deck_synergy_b2(b2, cmdr_idxs, nonland_idxs, deck_ci_bits, mask, beta_k);
        }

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

    fn score_deck_synergy_b2(
        &self,
        b2: &B2Adapter,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        mask: Option<&[bool]>,
        beta_k: f32,
    ) -> Vec<f32> {
        let dim = self.dim;
        let (vc, valid_cmdrs) = match self.mean_unit_rows(cmdr_idxs) {
            Some((v64, cnt)) => (v64.into_iter().map(|x| x as f32).collect::<Vec<f32>>(), cnt),
            None => (vec![0.0f32; dim], 0usize),
        };

        let mut vis_units: Vec<Vec<f32>> = Vec::with_capacity(nonland_idxs.len());
        let mut vis_alphas: Vec<f32> = Vec::with_capacity(nonland_idxs.len());
        for &idx in nonland_idxs {
            if let Some(u) = self.row_unit_f32(idx) {
                vis_units.push(u);
                vis_alphas.push(b2.alpha_in[idx]);
            }
        }
        let k = vis_units.len();

        if valid_cmdrs == 0 && k == 0 {
            return vec![0.0f32; self.n_rows];
        }

        let vc_t = if valid_cmdrs > 0 {
            matvec_rows(&b2.wc_t, dim, dim, &vc)
        } else {
            vec![0.0f32; dim]
        };

        // Commander-only query (k == 0): gracefully returns primary commander query s0
        if k == 0 {
            let mut q0 = vc_t;
            if !l2_normalize_inplace(&mut q0) {
                return vec![0.0f32; self.n_rows];
            }
            return self.dot_masked(&q0, mask);
        }

        // Importance-weighted nonland pooling
        let mut vv_w = vec![0.0f32; dim];
        let mut w_sum = 0.0f32;
        for (u, &al) in vis_units.iter().zip(vis_alphas.iter()) {
            let w = al.exp();
            w_sum += w;
            for j in 0..dim {
                vv_w[j] += w * u[j];
            }
        }
        let inv_w = 1.0 / w_sum.max(1e-6);
        for v in &mut vv_w {
            *v *= inv_w;
        }
        let vv_t = matvec_rows(&b2.wd_t, dim, dim, &vv_w);

        // Deck-state adaptive beta MLP: [ln(1+k)/4, has_partner, 5 CI bits]
        let kf = k as f32;
        let st_feat: [f32; 7] = [
            kf.ln_1p() / 4.0,
            if (valid_cmdrs as f32) > 1.5 { 1.0 } else { 0.0 },
            ((deck_ci_bits >> 0) & 1) as f32,
            ((deck_ci_bits >> 1) & 1) as f32,
            ((deck_ci_bits >> 2) & 1) as f32,
            ((deck_ci_bits >> 3) & 1) as f32,
            ((deck_ci_bits >> 4) & 1) as f32,
        ];
        let mut delta_beta = b2.state_b1;
        for s in 0..b2.state_hidden {
            let off = s * 7;
            let pre = dot_f32(&b2.state_w0[off..off + 7], &st_feat) + b2.state_b0[s];
            delta_beta += gelu_exact(pre) * b2.state_w1[s];
        }
        let bk = beta_k.max(0.0);
        let base_beta = (bk / (bk + kf)).clamp(1e-4, 1.0 - 1e-4);
        let base_logit = (base_beta / (1.0 - base_beta)).ln();
        let beta = sigmoid_f32(base_logit + delta_beta);
        let omb = 1.0 - beta;

        let mut q0 = vec![0.0f32; dim];
        for j in 0..dim {
            q0[j] = beta * vc_t[j] + omb * vv_t[j];
        }
        if !l2_normalize_inplace(&mut q0) {
            return vec![0.0f32; self.n_rows];
        }

        // Commander-conditioned sub-theme prototypes: head_proto(concat([vc, vv_w])) -> [H, D]
        let mut proto_in = Vec::with_capacity(2 * dim);
        proto_in.extend_from_slice(&vc);
        proto_in.extend_from_slice(&vv_w);
        let mut hp = vec![0.0f32; b2.proto_hidden];
        for p in 0..b2.proto_hidden {
            let off = p * 2 * dim;
            hp[p] = gelu_exact(dot_f32(&b2.head_proto_w0[off..off + 2 * dim], &proto_in) + b2.head_proto_b0[p]);
        }
        let h_cnt = b2.n_extra_heads;
        let mut protos: Vec<Vec<f32>> = Vec::with_capacity(h_cnt);
        for h in 0..h_cnt {
            let mut pr = vec![0.0f32; dim];
            for d in 0..dim {
                let row = h * dim + d;
                let off = row * b2.proto_hidden;
                pr[d] = dot_f32(&b2.head_proto_w1[off..off + b2.proto_hidden], &hp) + b2.head_proto_b1[row];
            }
            l2_normalize_inplace(&mut pr);
            protos.push(pr);
        }

        // Per-card keys: normalize(head_key(vis_units[i]))
        let mut keys: Vec<Vec<f32>> = Vec::with_capacity(k);
        for u in &vis_units {
            let mut kv = matvec_rows(&b2.head_key_w, dim, dim, u);
            l2_normalize_inplace(&mut kv);
            keys.push(kv);
        }

        // Multi-head attention pooling + per-head adapter + blend with vc_t
        let d_scale = (dim as f32).powf(0.25);
        let dd = dim * dim;
        let mut q_all: Vec<Vec<f32>> = Vec::with_capacity(1 + h_cnt);
        q_all.push(q0);
        let mut logits = vec![0.0f32; k];
        for h in 0..h_cnt {
            let mut max_l = f32::NEG_INFINITY;
            for i in 0..k {
                let l = dot_f32(&protos[h], &keys[i]) * d_scale + 0.5 * vis_alphas[i];
                logits[i] = l;
                if l > max_l {
                    max_l = l;
                }
            }
            let mut exp_sum = 0.0f32;
            for l in &mut logits {
                *l = (*l - max_l).exp();
                exp_sum += *l;
            }
            let inv_es = 1.0 / exp_sum.max(1e-12);
            let mut pooled = vec![0.0f32; dim];
            for i in 0..k {
                let aw = logits[i] * inv_es;
                let u = &vis_units[i];
                for j in 0..dim {
                    pooled[j] += aw * u[j];
                }
            }
            let pooled_ht = matvec_rows(&b2.head_wd_t[h * dd..(h + 1) * dd], dim, dim, &pooled);
            let mut qh = vec![0.0f32; dim];
            for j in 0..dim {
                qh[j] = beta * vc_t[j] + omb * pooled_ht[j];
            }
            l2_normalize_inplace(&mut qh);
            q_all.push(qh);
        }

        // Single cache-hot pass over masked candidate rows scoring all (1 + H) heads
        let m_heads = q_all.len();
        let tau_h = b2.log_head_tau.clamp(0.08f32.ln(), 0.80f32.ln()).exp();
        let inv_tau = 1.0 / tau_h;
        let log_m = (m_heads as f32).ln();
        let mix = sigmoid_f32(b2.head_mix_logit);
        let om_mix = 1.0 - mix;

        let mut out = vec![0.0f32; self.n_rows];
        let lim = match mask {
            Some(m) => self.n_rows.min(m.len()),
            None => self.n_rows,
        };
        let mut sh = [0.0f32; 17];
        for i in 0..lim {
            if let Some(m) = mask {
                if !m[i] {
                    continue;
                }
            }
            let sc = self.scales[i];
            if sc == 0.0 {
                continue;
            }
            let off = i * dim;
            let row = &self.data[off..off + dim];
            let mut m_max = f32::NEG_INFINITY;
            for m_idx in 0..m_heads {
                let val = Self::dot_row(row, &q_all[m_idx]) * sc;
                sh[m_idx] = val;
                if val > m_max {
                    m_max = val;
                }
            }
            let mut sum_e = 0.0f32;
            for m_idx in 0..m_heads {
                sum_e += ((sh[m_idx] - m_max) * inv_tau).exp();
            }
            let lse = m_max + tau_h * (sum_e.ln() - log_m);
            let combined = om_mix * sh[0] + mix * lse;
            out[i] = if combined.is_finite() { combined } else { 0.0 };
        }
        out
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

    pub fn has_synergy_b2(&self) -> bool {
        self.synergy.as_ref().is_some_and(|m| m.has_b2())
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
        deck_ci_bits: u8,
        mask: Option<&[bool]>,
        beta_k: f32,
    ) -> Option<Vec<f32>> {
        self.synergy
            .as_ref()
            .map(|m| m.score_deck_synergy(cmdr_idxs, nonland_idxs, deck_ci_bits, mask, beta_k))
    }

    pub fn score_synergy_seeds(&self, seeds: &[usize]) -> Option<Vec<f32>> {
        self.synergy.as_ref().map(|m| m.score_seeds(seeds))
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
