//! Quantized dense embedding matrices (`SLMV` v1, v2, & v3) for ScryLens v4 (`set_tx_v41`), ScryLens v3 (`B2_attn4`),
//! SVD-192, and Potion-32M in WASM with SIMD128 acceleration.

use std::cell::RefCell;

pub const SLMV_MAGIC: &[u8; 4] = b"SLMV";
pub const SLMV_VERSION_V1: u32 = 1;
pub const SLMV_VERSION_V2: u32 = 2;
pub const SLMV_VERSION_V3: u32 = 3;
pub const SLMV_VERSION: u32 = SLMV_VERSION_V1;
pub const SLMV_FLAG_B2_ATTN4: u32 = 1;
pub const SLMV_FLAG_V41_SETTX: u32 = 2;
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
    let c = x.clamp(-60.0, 60.0);
    1.0 / (1.0 + (-c).exp())
}

#[inline]
fn silu_f32(x: f32) -> f32 {
    x * sigmoid_f32(x)
}

#[inline]
fn softplus_f32(x: f32) -> f32 {
    if x > 0.0 {
        x + (-x).exp().ln_1p()
    } else {
        x.exp().ln_1p()
    }
}

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    use core::arch::wasm32::*;
    let n = a.len().min(b.len());
    let mut j = 0usize;
    let lim16 = n & !15;
    let lim4 = n & !3;
    unsafe {
        let ap = a.as_ptr();
        let bp = b.as_ptr();
        let mut acc0 = f32x4_splat(0.0);
        let mut acc1 = f32x4_splat(0.0);
        let mut acc2 = f32x4_splat(0.0);
        let mut acc3 = f32x4_splat(0.0);
        while j < lim16 {
            let a0 = v128_load(ap.add(j) as *const v128);
            let b0 = v128_load(bp.add(j) as *const v128);
            acc0 = f32x4_add(acc0, f32x4_mul(a0, b0));

            let a1 = v128_load(ap.add(j + 4) as *const v128);
            let b1 = v128_load(bp.add(j + 4) as *const v128);
            acc1 = f32x4_add(acc1, f32x4_mul(a1, b1));

            let a2 = v128_load(ap.add(j + 8) as *const v128);
            let b2 = v128_load(bp.add(j + 8) as *const v128);
            acc2 = f32x4_add(acc2, f32x4_mul(a2, b2));

            let a3 = v128_load(ap.add(j + 12) as *const v128);
            let b3 = v128_load(bp.add(j + 12) as *const v128);
            acc3 = f32x4_add(acc3, f32x4_mul(a3, b3));
            j += 16;
        }
        let mut sum = f32x4_add(f32x4_add(acc0, acc1), f32x4_add(acc2, acc3));
        while j < lim4 {
            let av = v128_load(ap.add(j) as *const v128);
            let bv = v128_load(bp.add(j) as *const v128);
            sum = f32x4_add(sum, f32x4_mul(av, bv));
            j += 4;
        }
        let mut acc = f32x4_extract_lane::<0>(sum)
            + f32x4_extract_lane::<1>(sum)
            + f32x4_extract_lane::<2>(sum)
            + f32x4_extract_lane::<3>(sum);
        while j < n {
            acc += *ap.add(j) * *bp.add(j);
            j += 1;
        }
        acc
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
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

/// SIMD128-accelerated `out[j] += w * src[j]` (hot path in Set Transformer attention value accumulation).
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
#[inline]
fn axpy_f32(dst: &mut [f32], src: &[f32], w: f32) {
    use core::arch::wasm32::*;
    let n = dst.len().min(src.len());
    let mut j = 0usize;
    let lim4 = n & !3;
    unsafe {
        let wv = f32x4_splat(w);
        let dp = dst.as_mut_ptr();
        let sp = src.as_ptr();
        while j < lim4 {
            let d = v128_load(dp.add(j) as *const v128);
            let s = v128_load(sp.add(j) as *const v128);
            v128_store(dp.add(j) as *mut v128, f32x4_add(d, f32x4_mul(s, wv)));
            j += 4;
        }
        while j < n {
            *dp.add(j) += *sp.add(j) * w;
            j += 1;
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
#[inline]
fn axpy_f32(dst: &mut [f32], src: &[f32], w: f32) {
    for (d, &s) in dst.iter_mut().zip(src.iter()) {
        *d += w * s;
    }
}

#[inline]
fn rms_norm_into(x: &[f32], weight: &[f32], eps: f32, out: &mut [f32]) {
    let n = x.len();
    let mean_sq = dot_f32(x, x) / (n.max(1) as f32);
    let inv_rms = 1.0 / (mean_sq + eps).sqrt();
    for j in 0..n {
        out[j] = x[j] * inv_rms * weight[j];
    }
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
#[inline]
fn matvec_rows_into(mat: &[f32], out_dim: usize, in_dim: usize, x: &[f32], out: &mut [f32]) {
    for r in 0..out_dim {
        let off = r * in_dim;
        out[r] = dot_f32(&mat[off..off + in_dim], x);
    }
}

fn matvec_rows(mat: &[f32], out_dim: usize, in_dim: usize, x: &[f32]) -> Vec<f32> {
    let mut out = vec![0.0f32; out_dim];
    matvec_rows_into(mat, out_dim, in_dim, x, &mut out);
    out
}

/// Decoded `B2_multi_theme_attn4` query adapter weights carried in an `SLMV` v2 trailer (ScryLens v3).
#[derive(Debug, Clone)]
pub struct B2Adapter {
    pub n_extra_heads: usize,
    pub proto_hidden: usize,
    pub state_hidden: usize,
    pub log_head_tau: f32,
    pub head_mix_logit: f32,
    pub alpha_in: Vec<f32>,
    pub state_w0: Vec<f32>,
    pub state_b0: Vec<f32>,
    pub state_w1: Vec<f32>,
    pub state_b1: f32,
    pub head_proto_w0: Vec<f32>,
    pub head_proto_b0: Vec<f32>,
    pub head_proto_w1: Vec<f32>,
    pub head_proto_b1: Vec<f32>,
    pub head_key_w: Vec<f32>,
    pub wc_t: Vec<f32>,
    pub wd_t: Vec<f32>,
    pub head_wd_t: Vec<f32>,
}

/// One Sigmoid Set Transformer block (`RMSNorm + 4H QK-Norm Sigmoid Attn + LayerScale + SwiGLU FFN`).
#[derive(Debug, Clone)]
pub struct SetTxLayer {
    pub norm1_w: Vec<f32>,
    pub q_norm_w: Vec<f32>,
    pub k_norm_w: Vec<f32>,
    pub attn_bias: Vec<f32>,
    pub ls1: Vec<f32>,
    pub norm2_w: Vec<f32>,
    pub ff1_b: Vec<f32>,
    pub ff2_b: Vec<f32>,
    pub ls2: Vec<f32>,
    /// `[3 * dim, dim]` row-major `nn.Linear(dim, 3*dim, bias=False).weight`.
    pub qkv_w: Vec<f32>,
    /// `[dim, dim]` row-major `nn.Linear(dim, dim, bias=False).weight`.
    pub out_w: Vec<f32>,
    /// `[2 * dim, dim]` row-major `nn.Linear(dim, 2*dim).weight`.
    pub ff1_w: Vec<f32>,
    /// `[dim, dim]` row-major `nn.Linear(dim, dim).weight`.
    pub ff2_w: Vec<f32>,
}

/// Decoded `ScryLens v4` (`set_tx_v41`) query encoder carried in an `SLMV` v3 trailer.
#[derive(Debug, Clone)]
pub struct V41Adapter {
    pub n_extra_heads: usize,
    pub proto_hidden: usize,
    pub state_hidden: usize,
    pub n_tx_layers: usize,
    pub n_tx_heads: usize,
    pub partner_hidden: usize,
    pub raw_head_tau: f32,
    pub head_mix_logit: f32,
    pub alpha_in: Vec<f32>,
    pub is_bg_bits: Vec<u8>,
    pub null_vis: Vec<f32>,
    pub null_cmdr: Vec<f32>,
    pub role_emb: Vec<f32>,
    /// `state_mlp.0.weight` `[state_hidden, 8]` and bias `[state_hidden]`.
    pub state_w0: Vec<f32>,
    pub state_b0: Vec<f32>,
    pub state_w1: Vec<f32>,
    pub state_b1: f32,
    pub head_proto_w0: Vec<f32>,
    pub head_proto_b0: Vec<f32>,
    pub head_proto_w1: Vec<f32>,
    pub head_proto_b1: Vec<f32>,
    pub head_key_w: Vec<f32>,
    pub wc_t: Vec<f32>,
    pub wd_t: Vec<f32>,
    pub head_wd_t: Vec<f32>,
    pub partner_attn_w0: Vec<f32>,
    pub partner_attn_b0: Vec<f32>,
    pub partner_attn_w1: Vec<f32>,
    pub partner_attn_b1: f32,
    pub partner_inter_w: Vec<f32>,
    pub layers: Vec<SetTxLayer>,
}

impl V41Adapter {
    #[inline]
    fn is_background(&self, idx: usize) -> bool {
        let bi = idx >> 3;
        bi < self.is_bg_bits.len() && ((self.is_bg_bits[bi] >> (idx & 7)) & 1) != 0
    }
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
            return Err("SLMV trailer truncated reading u32".into());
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
            return Err("SLMV trailer contains non-finite f32".into());
        }
        Ok(v)
    }

    fn read_bytes(&mut self, n: usize) -> Result<Vec<u8>, String> {
        if self.remaining() < n {
            return Err("SLMV trailer truncated reading byte slice".into());
        }
        let out = self.buf[self.pos..self.pos + n].to_vec();
        self.pos += n;
        Ok(out)
    }

    fn read_f32_vec(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = n
            .checked_mul(4)
            .ok_or_else(|| "SLMV f32 slice overflow".to_string())?;
        if self.remaining() < bytes {
            return Err("SLMV trailer truncated reading f32 array".into());
        }
        let mut out = Vec::with_capacity(n);
        for chunk in self.buf[self.pos..self.pos + bytes].chunks_exact(4) {
            let v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
            if !v.is_finite() {
                return Err("SLMV trailer contains non-finite f32 value".into());
            }
            out.push(v);
        }
        self.pos += bytes;
        Ok(out)
    }

    fn read_f16_as_f32_vec(&mut self, n: usize) -> Result<Vec<f32>, String> {
        let bytes = n
            .checked_mul(2)
            .ok_or_else(|| "SLMV f16 slice overflow".to_string())?;
        if self.remaining() < bytes {
            return Err("SLMV trailer truncated reading f16 array".into());
        }
        let mut out = Vec::with_capacity(n);
        for chunk in self.buf[self.pos..self.pos + bytes].chunks_exact(2) {
            let v = f16_to_f32(u16::from_le_bytes([chunk[0], chunk[1]]));
            if !v.is_finite() {
                return Err("SLMV trailer contains non-finite f16 value".into());
            }
            out.push(v);
        }
        self.pos += bytes;
        Ok(out)
    }

    fn read_i8_scaled(&mut self, n: usize, scale: f32) -> Result<Vec<f32>, String> {
        if self.remaining() < n {
            return Err("SLMV trailer truncated reading alpha_in_i8".into());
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
                return Err(format!("SLMV v2 has {} trailing bytes with flags=0", r.remaining()));
            }
            return Ok(None);
        }
        if (flags & !SLMV_FLAG_B2_ATTN4) != 0 {
            return Err(format!("Unsupported SLMV v2 flags: {flags:#x}"));
        }

        let n_extra_heads = r.read_u32()? as usize;
        let proto_hidden = r.read_u32()? as usize;
        let state_hidden = r.read_u32()? as usize;
        if n_extra_heads == 0
            || n_extra_heads > 16
            || proto_hidden == 0
            || proto_hidden > 4096
            || state_hidden == 0
            || state_hidden > 1024
        {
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

impl V41Adapter {
    fn parse(buf: &[u8], start: usize, n_rows: usize, dim: usize) -> Result<Option<Self>, String> {
        let mut r = ByteReader::new(buf, start);
        let flags = r.read_u32()?;
        if flags == 0 {
            if r.remaining() != 0 {
                return Err(format!("SLMV v3 has {} trailing bytes with flags=0", r.remaining()));
            }
            return Ok(None);
        }
        if flags != SLMV_FLAG_V41_SETTX {
            return Err(format!("Unsupported SLMV v3 flags: {flags:#x}"));
        }

        let n_extra_heads = r.read_u32()? as usize;
        let proto_hidden = r.read_u32()? as usize;
        let state_hidden = r.read_u32()? as usize;
        let n_tx_layers = r.read_u32()? as usize;
        let n_tx_heads = r.read_u32()? as usize;
        let partner_hidden = r.read_u32()? as usize;
        if n_extra_heads == 0
            || n_extra_heads > 16
            || proto_hidden == 0
            || proto_hidden > 4096
            || state_hidden == 0
            || state_hidden > 1024
            || n_tx_layers == 0
            || n_tx_layers > 8
            || n_tx_heads == 0
            || n_tx_heads > 16
            || (dim % n_tx_heads) != 0
            || partner_hidden == 0
            || partner_hidden > 1024
        {
            return Err(format!(
                "Invalid SLMV v3 dims (dim={dim}, heads={n_extra_heads}, proto={proto_hidden}, state={state_hidden}, txL={n_tx_layers}, txH={n_tx_heads}, partner={partner_hidden})"
            ));
        }

        let alpha_scale = r.read_f32()?;
        let raw_head_tau = r.read_f32()?;
        let head_mix_logit = r.read_f32()?;
        if !alpha_scale.is_finite() || alpha_scale < 0.0 || !raw_head_tau.is_finite() || !head_mix_logit.is_finite() {
            return Err("SLMV v3 contains invalid adapter scalar".into());
        }

        let d_h = dim / n_tx_heads;
        let dd = dim.checked_mul(dim).ok_or_else(|| "SLMV v3 dim*dim overflow".to_string())?;
        let two_dim = dim.checked_mul(2).ok_or_else(|| "SLMV v3 2*dim overflow".to_string())?;
        let three_dim = dim.checked_mul(3).ok_or_else(|| "SLMV v3 3*dim overflow".to_string())?;
        let head_proto_b1_len = n_extra_heads
            .checked_mul(dim)
            .ok_or_else(|| "SLMV v3 head_proto_b1 overflow".to_string())?;
        let head_wd_len = n_extra_heads
            .checked_mul(dd)
            .ok_or_else(|| "SLMV v3 head_wd overflow".to_string())?;
        let head_proto_w0_len = proto_hidden
            .checked_mul(two_dim)
            .ok_or_else(|| "SLMV v3 head_proto_w0 overflow".to_string())?;
        let head_proto_w1_len = head_proto_b1_len
            .checked_mul(proto_hidden)
            .ok_or_else(|| "SLMV v3 head_proto_w1 overflow".to_string())?;
        let state_w0_len = state_hidden
            .checked_mul(8)
            .ok_or_else(|| "SLMV v3 state_w0 overflow".to_string())?;
        let partner_w0_len = partner_hidden
            .checked_mul(three_dim)
            .ok_or_else(|| "SLMV v3 partner_w0 overflow".to_string())?;
        let bg_bytes = (n_rows + 7) / 8;

        let alpha_in = r.read_i8_scaled(n_rows, alpha_scale)?;
        let is_bg_bits = r.read_bytes(bg_bytes)?;

        let null_vis = r.read_f32_vec(dim)?;
        let null_cmdr = r.read_f32_vec(dim)?;
        let role_emb = r.read_f32_vec(three_dim)?;
        let state_w0 = r.read_f32_vec(state_w0_len)?;
        let state_b0 = r.read_f32_vec(state_hidden)?;
        let state_w1 = r.read_f32_vec(state_hidden)?;
        let state_b1 = r.read_f32()?;
        let head_proto_b0 = r.read_f32_vec(proto_hidden)?;
        let head_proto_b1 = r.read_f32_vec(head_proto_b1_len)?;
        let partner_attn_b0 = r.read_f32_vec(partner_hidden)?;
        let partner_attn_w1 = r.read_f32_vec(partner_hidden)?;
        let partner_attn_b1 = r.read_f32()?;

        let wc_res = r.read_f16_as_f32_vec(dd)?;
        let wd_res = r.read_f16_as_f32_vec(dd)?;
        let head_key_w = r.read_f16_as_f32_vec(dd)?;
        let head_wd_raw = r.read_f16_as_f32_vec(head_wd_len)?;
        let head_proto_w0 = r.read_f16_as_f32_vec(head_proto_w0_len)?;
        let head_proto_w1 = r.read_f16_as_f32_vec(head_proto_w1_len)?;
        let partner_attn_w0 = r.read_f16_as_f32_vec(partner_w0_len)?;
        let partner_inter_w = r.read_f16_as_f32_vec(dd)?;

        let qkv_len = three_dim.checked_mul(dim).ok_or_else(|| "SLMV v3 qkv overflow".to_string())?;
        let ff1_len = two_dim.checked_mul(dim).ok_or_else(|| "SLMV v3 ff1 overflow".to_string())?;
        let mut layers = Vec::with_capacity(n_tx_layers);
        for _ in 0..n_tx_layers {
            let norm1_w = r.read_f32_vec(dim)?;
            let q_norm_w = r.read_f32_vec(d_h)?;
            let k_norm_w = r.read_f32_vec(d_h)?;
            let attn_bias = r.read_f32_vec(n_tx_heads)?;
            let ls1 = r.read_f32_vec(dim)?;
            let norm2_w = r.read_f32_vec(dim)?;
            let ff1_b = r.read_f32_vec(two_dim)?;
            let ff2_b = r.read_f32_vec(dim)?;
            let ls2 = r.read_f32_vec(dim)?;
            let qkv_w = r.read_f16_as_f32_vec(qkv_len)?;
            let out_w = r.read_f16_as_f32_vec(dd)?;
            let ff1_w = r.read_f16_as_f32_vec(ff1_len)?;
            let ff2_w = r.read_f16_as_f32_vec(dd)?;
            layers.push(SetTxLayer {
                norm1_w,
                q_norm_w,
                k_norm_w,
                attn_bias,
                ls1,
                norm2_w,
                ff1_b,
                ff2_b,
                ls2,
                qkv_w,
                out_w,
                ff1_w,
                ff2_w,
            });
        }

        if r.remaining() != 0 {
            return Err(format!(
                "SLMV v3 trailer length mismatch ({} unexpected trailing bytes)",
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
            n_tx_layers,
            n_tx_heads,
            partner_hidden,
            raw_head_tau,
            head_mix_logit,
            alpha_in,
            is_bg_bits,
            null_vis,
            null_cmdr,
            role_emb,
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
            partner_attn_w0,
            partner_attn_b0,
            partner_attn_w1,
            partner_attn_b1,
            partner_inter_w,
            layers,
        }))
    }
}

#[derive(Debug, Clone)]
struct V41DeckCache {
    c_arr: Vec<usize>,
    v_arr: Vec<usize>,
    deck_ci_bits: u8,
    beta_k_bits: u32,
    s_full: Vec<f32>,
    s_99: Option<Vec<f32>>,
    s_cm: Option<Vec<f32>>,
}

#[derive(Debug, Clone)]
pub struct LooCardScore {
    pub idx: usize,
    pub loo_score: f32,
    pub fit_percentile: f32,
    pub alpha_in: f32,
}

#[derive(Debug, Clone)]
pub struct QuantizedMatrix {
    pub n_rows: usize,
    pub dim: usize,
    pub key_hash: String,
    pub scales: Vec<f32>,
    /// Row-major `i8` bytes stored as `u8` (reinterpreted via `b as i8 as f32`).
    pub data: Vec<u8>,
    /// Optional `B2_multi_theme_attn4` query adapter loaded from an `SLMV` v2 trailer (ScryLens v3).
    pub b2: Option<B2Adapter>,
    /// Optional `set_tx_v41` Set Transformer query encoder loaded from an `SLMV` v3 trailer (ScryLens v4).
    pub v41: Option<V41Adapter>,
    /// Cached unmasked ScryLens v4 deck score triplet `(s_full, s_99, s_cm)` for <1ms Match Focus & filter switches.
    v41_cache: RefCell<Option<V41DeckCache>>,
}

impl QuantizedMatrix {
    /// Parse an `SLMV` v1, v2, or v3 payload, taking ownership of `buf` to avoid a second large allocation.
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
        if version != SLMV_VERSION_V1 && version != SLMV_VERSION_V2 && version != SLMV_VERSION_V3 {
            return Err(format!(
                "Unsupported SLMV version {version} (expected {SLMV_VERSION_V1}, {SLMV_VERSION_V2}, or {SLMV_VERSION_V3})"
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
                "SLMV v{version} buffer truncated before trailer flags (got {}, expected >= {})",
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

        let (b2, v41) = if version == SLMV_VERSION_V2 {
            (B2Adapter::parse(&buf, data_end, n_rows, dim)?, None)
        } else if version == SLMV_VERSION_V3 {
            (None, V41Adapter::parse(&buf, data_end, n_rows, dim)?)
        } else {
            (None, None)
        };

        buf.truncate(data_end);
        buf.drain(0..data_offset);
        buf.shrink_to_fit();
        Ok(Self {
            n_rows,
            dim,
            key_hash,
            scales,
            data: buf,
            b2,
            v41,
            v41_cache: RefCell::new(None),
        })
    }

    pub fn has_b2(&self) -> bool {
        self.b2.is_some()
    }

    pub fn has_v41(&self) -> bool {
        self.v41.is_some()
    }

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

    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    #[inline]
    fn dot_row(row: &[u8], query: &[f32]) -> f32 {
        use core::arch::wasm32::*;
        let dim = query.len();
        let mut j = 0usize;
        let lim16 = dim & !15;
        unsafe {
            let rp = row.as_ptr();
            let qp = query.as_ptr();
            let mut acc0 = f32x4_splat(0.0);
            let mut acc1 = f32x4_splat(0.0);
            let mut acc2 = f32x4_splat(0.0);
            let mut acc3 = f32x4_splat(0.0);
            while j < lim16 {
                let b16 = v128_load(rp.add(j) as *const v128);
                let lo16 = i16x8_extend_low_i8x16(b16);
                let hi16 = i16x8_extend_high_i8x16(b16);
                let r0 = f32x4_convert_i32x4(i32x4_extend_low_i16x8(lo16));
                let r1 = f32x4_convert_i32x4(i32x4_extend_high_i16x8(lo16));
                let r2 = f32x4_convert_i32x4(i32x4_extend_low_i16x8(hi16));
                let r3 = f32x4_convert_i32x4(i32x4_extend_high_i16x8(hi16));
                acc0 = f32x4_add(acc0, f32x4_mul(r0, v128_load(qp.add(j) as *const v128)));
                acc1 = f32x4_add(acc1, f32x4_mul(r1, v128_load(qp.add(j + 4) as *const v128)));
                acc2 = f32x4_add(acc2, f32x4_mul(r2, v128_load(qp.add(j + 8) as *const v128)));
                acc3 = f32x4_add(acc3, f32x4_mul(r3, v128_load(qp.add(j + 12) as *const v128)));
                j += 16;
            }
            let sum = f32x4_add(f32x4_add(acc0, acc1), f32x4_add(acc2, acc3));
            let mut acc = f32x4_extract_lane::<0>(sum)
                + f32x4_extract_lane::<1>(sum)
                + f32x4_extract_lane::<2>(sum)
                + f32x4_extract_lane::<3>(sum);
            while j < dim {
                acc += (*rp.add(j) as i8 as f32) * *qp.add(j);
                j += 1;
            }
            acc
        }
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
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

    /// Widen 16 int8 elements ONCE and score all 4 query heads simultaneously in SIMD128 registers!
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    #[inline]
    fn dot_row_4heads(row: &[u8], q0: &[f32], q1: &[f32], q2: &[f32], q3: &[f32]) -> [f32; 4] {
        use core::arch::wasm32::*;
        let dim = q0.len();
        let mut j = 0usize;
        let lim16 = dim & !15;
        unsafe {
            let rp = row.as_ptr();
            let p0 = q0.as_ptr();
            let p1 = q1.as_ptr();
            let p2 = q2.as_ptr();
            let p3 = q3.as_ptr();
            let mut a0 = f32x4_splat(0.0);
            let mut a1 = f32x4_splat(0.0);
            let mut a2 = f32x4_splat(0.0);
            let mut a3 = f32x4_splat(0.0);
            while j < lim16 {
                let b16 = v128_load(rp.add(j) as *const v128);
                let lo16 = i16x8_extend_low_i8x16(b16);
                let hi16 = i16x8_extend_high_i8x16(b16);
                let r0 = f32x4_convert_i32x4(i32x4_extend_low_i16x8(lo16));
                let r1 = f32x4_convert_i32x4(i32x4_extend_high_i16x8(lo16));
                let r2 = f32x4_convert_i32x4(i32x4_extend_low_i16x8(hi16));
                let r3 = f32x4_convert_i32x4(i32x4_extend_high_i16x8(hi16));

                a0 = f32x4_add(a0, f32x4_mul(r0, v128_load(p0.add(j) as *const v128)));
                a0 = f32x4_add(a0, f32x4_mul(r1, v128_load(p0.add(j + 4) as *const v128)));
                a0 = f32x4_add(a0, f32x4_mul(r2, v128_load(p0.add(j + 8) as *const v128)));
                a0 = f32x4_add(a0, f32x4_mul(r3, v128_load(p0.add(j + 12) as *const v128)));

                a1 = f32x4_add(a1, f32x4_mul(r0, v128_load(p1.add(j) as *const v128)));
                a1 = f32x4_add(a1, f32x4_mul(r1, v128_load(p1.add(j + 4) as *const v128)));
                a1 = f32x4_add(a1, f32x4_mul(r2, v128_load(p1.add(j + 8) as *const v128)));
                a1 = f32x4_add(a1, f32x4_mul(r3, v128_load(p1.add(j + 12) as *const v128)));

                a2 = f32x4_add(a2, f32x4_mul(r0, v128_load(p2.add(j) as *const v128)));
                a2 = f32x4_add(a2, f32x4_mul(r1, v128_load(p2.add(j + 4) as *const v128)));
                a2 = f32x4_add(a2, f32x4_mul(r2, v128_load(p2.add(j + 8) as *const v128)));
                a2 = f32x4_add(a2, f32x4_mul(r3, v128_load(p2.add(j + 12) as *const v128)));

                a3 = f32x4_add(a3, f32x4_mul(r0, v128_load(p3.add(j) as *const v128)));
                a3 = f32x4_add(a3, f32x4_mul(r1, v128_load(p3.add(j + 4) as *const v128)));
                a3 = f32x4_add(a3, f32x4_mul(r2, v128_load(p3.add(j + 8) as *const v128)));
                a3 = f32x4_add(a3, f32x4_mul(r3, v128_load(p3.add(j + 12) as *const v128)));
                j += 16;
            }
            let hsum = |v: v128| {
                f32x4_extract_lane::<0>(v)
                    + f32x4_extract_lane::<1>(v)
                    + f32x4_extract_lane::<2>(v)
                    + f32x4_extract_lane::<3>(v)
            };
            let mut out = [hsum(a0), hsum(a1), hsum(a2), hsum(a3)];
            while j < dim {
                let rv = *rp.add(j) as i8 as f32;
                out[0] += rv * *p0.add(j);
                out[1] += rv * *p1.add(j);
                out[2] += rv * *p2.add(j);
                out[3] += rv * *p3.add(j);
                j += 1;
            }
            out
        }
    }

    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    #[inline]
    fn dot_row_4heads(row: &[u8], q0: &[f32], q1: &[f32], q2: &[f32], q3: &[f32]) -> [f32; 4] {
        [
            Self::dot_row(row, q0),
            Self::dot_row(row, q1),
            Self::dot_row(row, q2),
            Self::dot_row(row, q3),
        ]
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
    /// - If `self.v41` is present (`SLMV` v3 `ScryLens v4`), runs the 2-layer Sigmoid Set Transformer,
    ///   context-conditioned Partner/Background Attention, cold-commander zero-beta, 4-head multi-theme
    ///   attention, and optional Commander-CFG Tactical Steering (`s_full + gamma * (s_99 - s_cmdr)`).
    /// - Else if `self.b2` is present (`SLMV` v2 `ScryLens v3`), runs `B2_multi_theme_attn4`.
    /// - Else (`SLMV` v1), runs weighted commander/deck cosine pooling.
    pub fn score_deck_synergy(
        &self,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        mask: Option<&[bool]>,
        beta_k: f32,
        cfg_gamma: f32,
    ) -> Vec<f32> {
        if let Some(ref v41) = self.v41 {
            return self.score_deck_synergy_v41(v41, cmdr_idxs, nonland_idxs, deck_ci_bits, mask, beta_k, cfg_gamma);
        }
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

    fn run_v41_settx(
        &self,
        v41: &V41Adapter,
        c_arr: &[usize],
        c_units: &[Vec<f32>],
        v_units: &[Vec<f32>],
    ) -> (Vec<Vec<f32>>, Vec<Vec<f32>>) {
        let n_c = c_units.len();
        let n_v = v_units.len();
        let n_tot = n_c + n_v;
        if n_tot == 0 {
            return (Vec::new(), Vec::new());
        }
        let dim = self.dim;
        let nh = v41.n_tx_heads;
        let dh = dim / nh;
        let scale = (dh as f32).powf(-0.5);
        let denom = (n_tot.max(1) as f32).sqrt();
        let inv_denom = 1.0 / denom;

        // Flat token buffer [n_tot, dim]
        let mut raw_toks = vec![0.0f32; n_tot * dim];
        let mut role_ids = Vec::with_capacity(n_tot);
        for (i, u) in c_units.iter().enumerate() {
            raw_toks[i * dim..(i + 1) * dim].copy_from_slice(u);
            role_ids.push(if v41.is_background(c_arr[i]) { 2usize } else { 1usize });
        }
        for (i, u) in v_units.iter().enumerate() {
            let t = n_c + i;
            raw_toks[t * dim..(t + 1) * dim].copy_from_slice(u);
            role_ids.push(0usize);
        }

        let mut toks_init = vec![0.0f32; n_tot * dim];
        for t in 0..n_tot {
            let roff = role_ids[t] * dim;
            let toff = t * dim;
            for j in 0..dim {
                toks_init[toff + j] = raw_toks[toff + j] + v41.role_emb[roff + j];
            }
        }
        let mut toks = toks_init.clone();

        // Scratch buffers reused across all tokens & layers (minimal allocations)
        let mut h_buf = vec![0.0f32; dim];
        let mut qkv_buf = vec![0.0f32; 3 * dim];
        let mut q_all = vec![0.0f32; nh * n_tot * dh];
        let mut k_all = vec![0.0f32; nh * n_tot * dh];
        let mut v_all = vec![0.0f32; nh * n_tot * dh];
        let mut ctx_all = vec![0.0f32; n_tot * dim];
        let mut out_buf = vec![0.0f32; dim];
        let mut ff1_buf = vec![0.0f32; 2 * dim];
        let mut ff_hid = vec![0.0f32; dim];

        for blk in &v41.layers {
            // 1. Pre-norm + QKV + QK-Norm
            for t in 0..n_tot {
                let toff = t * dim;
                rms_norm_into(&toks[toff..toff + dim], &blk.norm1_w, 1e-5, &mut h_buf);
                matvec_rows_into(&blk.qkv_w, 3 * dim, dim, &h_buf, &mut qkv_buf);
                for hh in 0..nh {
                    let dst = (hh * n_tot + t) * dh;
                    let q_src = hh * dh;
                    let k_src = dim + hh * dh;
                    let v_src = 2 * dim + hh * dh;
                    rms_norm_into(&qkv_buf[q_src..q_src + dh], &blk.q_norm_w, 1e-5, &mut q_all[dst..dst + dh]);
                    rms_norm_into(&qkv_buf[k_src..k_src + dh], &blk.k_norm_w, 1e-5, &mut k_all[dst..dst + dh]);
                    v_all[dst..dst + dh].copy_from_slice(&qkv_buf[v_src..v_src + dh]);
                }
            }

            // 2. Multi-head Sigmoid Self-Attention (1 / sqrt(N))
            ctx_all.fill(0.0);
            for hh in 0..nh {
                let bias = blk.attn_bias[hh];
                let h_base = hh * n_tot * dh;
                for i in 0..n_tot {
                    let qi = &q_all[h_base + i * dh..h_base + (i + 1) * dh];
                    let ctx_i = &mut ctx_all[i * dim + hh * dh..i * dim + (hh + 1) * dh];
                    for j in 0..n_tot {
                        let kj = &k_all[h_base + j * dh..h_base + (j + 1) * dh];
                        let w = sigmoid_f32(dot_f32(qi, kj) * scale + bias) * inv_denom;
                        let vj = &v_all[h_base + j * dh..h_base + (j + 1) * dh];
                        axpy_f32(ctx_i, vj, w);
                    }
                }
            }

            // 3. Output projection + LayerScale 1 + SwiGLU FFN + LayerScale 2
            for t in 0..n_tot {
                let toff = t * dim;
                matvec_rows_into(&blk.out_w, dim, dim, &ctx_all[toff..toff + dim], &mut out_buf);
                for j in 0..dim {
                    toks[toff + j] += blk.ls1[j] * out_buf[j];
                }

                rms_norm_into(&toks[toff..toff + dim], &blk.norm2_w, 1e-5, &mut h_buf);
                matvec_rows_into(&blk.ff1_w, 2 * dim, dim, &h_buf, &mut ff1_buf);
                for j in 0..dim {
                    let a = ff1_buf[j] + blk.ff1_b[j];
                    let b = ff1_buf[dim + j] + blk.ff1_b[dim + j];
                    ff_hid[j] = silu_f32(a) * b;
                }
                matvec_rows_into(&blk.ff2_w, dim, dim, &ff_hid, &mut out_buf);
                for j in 0..dim {
                    toks[toff + j] += blk.ls2[j] * (out_buf[j] + blk.ff2_b[j]);
                }
            }
        }

        // Remove role embedding residual: out_toks = raw_toks + (toks - toks_init)
        let mut cmdr_out = Vec::with_capacity(n_c);
        for t in 0..n_c {
            let toff = t * dim;
            let mut v = vec![0.0f32; dim];
            for j in 0..dim {
                v[j] = raw_toks[toff + j] + (toks[toff + j] - toks_init[toff + j]);
            }
            cmdr_out.push(v);
        }
        let mut vis_out = Vec::with_capacity(n_v);
        for t in n_c..n_tot {
            let toff = t * dim;
            let mut v = vec![0.0f32; dim];
            for j in 0..dim {
                v[j] = raw_toks[toff + j] + (toks[toff + j] - toks_init[toff + j]);
            }
            vis_out.push(v);
        }
        (cmdr_out, vis_out)
    }

    fn encode_v41_query(
        &self,
        v41: &V41Adapter,
        c_arr: &[usize],
        c_units: &[Vec<f32>],
        v_arr: &[usize],
        v_units: &[Vec<f32>],
        deck_ci_bits: u8,
        beta_k: f32,
    ) -> Option<(Vec<Vec<f32>>, bool)> {
        let dim = self.dim;
        let n_c = c_units.len();
        let n_v = v_units.len();
        if n_c == 0 && n_v == 0 {
            return None;
        }
        let has_vis = n_v > 0;
        let has_cmdr = n_c > 0;

        let (cmdr_vecs, vis_vecs) = self.run_v41_settx(v41, c_arr, c_units, v_units);

        // Weighted nonland pooling (or null_vis when k == 0)
        let vv_w: Vec<f32> = if has_vis {
            let mut acc = vec![0.0f32; dim];
            let mut w_sum = 0.0f32;
            for (u, &idx) in vis_vecs.iter().zip(v_arr.iter()) {
                let w = v41.alpha_in[idx].exp();
                w_sum += w;
                axpy_f32(&mut acc, u, w);
            }
            let inv_w = 1.0 / w_sum.max(1e-6);
            for x in &mut acc {
                *x *= inv_w;
            }
            acc
        } else {
            v41.null_vis.clone()
        };

        // Permutation-invariant context-conditioned Partner / Background attention
        let (vc, vc_for_proto): (Vec<f32>, &[f32]) = if n_c == 0 {
            (vec![0.0f32; dim], &v41.null_cmdr)
        } else if n_c == 1 {
            (cmdr_vecs[0].clone(), &cmdr_vecs[0])
        } else {
            let mut p_in = vec![0.0f32; 3 * dim];
            let mut p_logits = [0.0f32; 2];
            for ci in 0..2 {
                let cv = &cmdr_vecs[ci];
                for j in 0..dim {
                    p_in[j] = cv[j];
                    p_in[dim + j] = cv[j] * vv_w[j];
                    p_in[2 * dim + j] = vv_w[j];
                }
                let mut acc_l = v41.partner_attn_b1;
                for h in 0..v41.partner_hidden {
                    let off = h * 3 * dim;
                    let pre = dot_f32(&v41.partner_attn_w0[off..off + 3 * dim], &p_in) + v41.partner_attn_b0[h];
                    acc_l += gelu_exact(pre) * v41.partner_attn_w1[h];
                }
                p_logits[ci] = acc_l;
            }
            let ml = p_logits[0].max(p_logits[1]);
            let e0 = (p_logits[0] - ml).exp();
            let e1 = (p_logits[1] - ml).exp();
            let inv_e = 1.0 / (e0 + e1).max(1e-12);
            let w0 = e0 * inv_e;
            let w1 = e1 * inv_e;

            let mut prod = vec![0.0f32; dim];
            for j in 0..dim {
                prod[j] = cmdr_vecs[0][j] * cmdr_vecs[1][j];
            }
            let inter = matvec_rows(&v41.partner_inter_w, dim, dim, &prod);
            let mut out_vc = vec![0.0f32; dim];
            for j in 0..dim {
                out_vc[j] = w0 * cmdr_vecs[0][j] + w1 * cmdr_vecs[1][j] + inter[j];
            }
            (out_vc, &[]) // slice unused when n_c == 2; handled right below
        };
        let vc_proto_slice: &[f32] = if n_c == 0 {
            vc_for_proto
        } else {
            &vc
        };

        let vc_t = if has_cmdr {
            matvec_rows(&v41.wc_t, dim, dim, &vc)
        } else {
            vec![0.0f32; dim]
        };
        let vv_t = matvec_rows(&v41.wd_t, dim, dim, &vv_w);

        let kf = n_v as f32;
        let beta = if !has_cmdr {
            0.0f32
        } else if has_vis {
            let st_feat: [f32; 8] = [
                kf.ln_1p() / 4.0,
                if n_c >= 2 { 1.0 } else { 0.0 },
                1.0,
                ((deck_ci_bits >> 0) & 1) as f32,
                ((deck_ci_bits >> 1) & 1) as f32,
                ((deck_ci_bits >> 2) & 1) as f32,
                ((deck_ci_bits >> 3) & 1) as f32,
                ((deck_ci_bits >> 4) & 1) as f32,
            ];
            let mut delta_beta = v41.state_b1;
            for s in 0..v41.state_hidden {
                let off = s * 8;
                let pre = dot_f32(&v41.state_w0[off..off + 8], &st_feat) + v41.state_b0[s];
                delta_beta += gelu_exact(pre) * v41.state_w1[s];
            }
            let bk = beta_k.max(0.0);
            let base_beta = (bk / (bk + kf)).clamp(1e-4, 1.0 - 1e-4);
            let base_logit = (base_beta / (1.0 - base_beta)).ln();
            sigmoid_f32(base_logit + delta_beta)
        } else {
            1.0f32
        };
        let omb = 1.0 - beta;

        let mut q0 = vec![0.0f32; dim];
        for j in 0..dim {
            q0[j] = beta * vc_t[j] + omb * vv_t[j];
        }
        if !l2_normalize_inplace(&mut q0) {
            return None;
        }

        // Commander-only query (k == 0): has_vis == false -> score == s0 exactly!
        if !has_vis {
            return Some((vec![q0], false));
        }

        let mut proto_in = Vec::with_capacity(2 * dim);
        proto_in.extend_from_slice(vc_proto_slice);
        proto_in.extend_from_slice(&vv_w);
        let mut hp = vec![0.0f32; v41.proto_hidden];
        for p in 0..v41.proto_hidden {
            let off = p * 2 * dim;
            hp[p] = gelu_exact(dot_f32(&v41.head_proto_w0[off..off + 2 * dim], &proto_in) + v41.head_proto_b0[p]);
        }
        let h_cnt = v41.n_extra_heads;
        let mut protos: Vec<Vec<f32>> = Vec::with_capacity(h_cnt);
        for h in 0..h_cnt {
            let mut pr = vec![0.0f32; dim];
            for d in 0..dim {
                let row = h * dim + d;
                let off = row * v41.proto_hidden;
                pr[d] = dot_f32(&v41.head_proto_w1[off..off + v41.proto_hidden], &hp) + v41.head_proto_b1[row];
            }
            l2_normalize_inplace(&mut pr);
            protos.push(pr);
        }

        let mut keys: Vec<Vec<f32>> = Vec::with_capacity(n_v);
        for u in &vis_vecs {
            let mut kv = matvec_rows(&v41.head_key_w, dim, dim, u);
            l2_normalize_inplace(&mut kv);
            keys.push(kv);
        }

        let d_scale = (dim as f32).powf(0.25);
        let dd = dim * dim;
        let mut q_all: Vec<Vec<f32>> = Vec::with_capacity(1 + h_cnt);
        q_all.push(q0);
        let mut logits = vec![0.0f32; n_v];
        for h in 0..h_cnt {
            let mut max_l = f32::NEG_INFINITY;
            for i in 0..n_v {
                let l = dot_f32(&protos[h], &keys[i]) * d_scale + 0.5 * v41.alpha_in[v_arr[i]];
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
            for i in 0..n_v {
                axpy_f32(&mut pooled, &vis_vecs[i], logits[i] * inv_es);
            }
            let pooled_ht = matvec_rows(&v41.head_wd_t[h * dd..(h + 1) * dd], dim, dim, &pooled);
            let mut qh = vec![0.0f32; dim];
            for j in 0..dim {
                qh[j] = beta * vc_t[j] + omb * pooled_ht[j];
            }
            l2_normalize_inplace(&mut qh);
            q_all.push(qh);
        }
        Some((q_all, true))
    }

    #[inline]
    fn fuse_multihead_row(
        row: &[u8],
        sc: f32,
        q_all: &[Vec<f32>],
        has_vis: bool,
        tau_h: f32,
        inv_tau: f32,
        log_m: f32,
        mix: f32,
        om_mix: f32,
    ) -> f32 {
        let m_heads = q_all.len();
        if !has_vis || m_heads == 1 {
            return Self::dot_row(row, &q_all[0]) * sc;
        }
        if m_heads == 4 {
            let dots = Self::dot_row_4heads(row, &q_all[0], &q_all[1], &q_all[2], &q_all[3]);
            let s0 = dots[0] * sc;
            let s1 = dots[1] * sc;
            let s2 = dots[2] * sc;
            let s3 = dots[3] * sc;
            let m_max = s0.max(s1).max(s2.max(s3));
            let sum_e = ((s0 - m_max) * inv_tau).exp()
                + ((s1 - m_max) * inv_tau).exp()
                + ((s2 - m_max) * inv_tau).exp()
                + ((s3 - m_max) * inv_tau).exp();
            let lse = m_max + tau_h * (sum_e.ln() - log_m);
            let combined = om_mix * s0 + mix * lse;
            return if combined.is_finite() { combined } else { 0.0 };
        }
        let mut sh = [0.0f32; 17];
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
        if combined.is_finite() { combined } else { 0.0 }
    }

    fn score_all_rows_v41(
        &self,
        q_all: &[Vec<f32>],
        has_vis: bool,
        tau_h: f32,
        inv_tau: f32,
        log_m: f32,
        mix: f32,
        om_mix: f32,
    ) -> Vec<f32> {
        let dim = self.dim;
        let mut out = vec![0.0f32; self.n_rows];
        for i in 0..self.n_rows {
            let sc = self.scales[i];
            if sc == 0.0 {
                continue;
            }
            let off = i * dim;
            let row = &self.data[off..off + dim];
            out[i] = Self::fuse_multihead_row(row, sc, q_all, has_vis, tau_h, inv_tau, log_m, mix, om_mix);
        }
        out
    }

    fn ensure_v41_cache(
        &self,
        v41: &V41Adapter,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        beta_k: f32,
        need_cfg_pair: bool,
    ) -> bool {
        let mut c_arr: Vec<usize> = Vec::with_capacity(2);
        for &idx in cmdr_idxs {
            if c_arr.len() >= 2 {
                break;
            }
            if idx < self.n_rows && self.scales[idx] > 0.0 {
                c_arr.push(idx);
            }
        }
        let mut v_arr: Vec<usize> = Vec::with_capacity(nonland_idxs.len());
        for &idx in nonland_idxs {
            if idx < self.n_rows && self.scales[idx] > 0.0 {
                v_arr.push(idx);
            }
        }
        if c_arr.is_empty() && v_arr.is_empty() {
            return false;
        }
        let beta_k_bits = beta_k.to_bits();
        let tau_h = 0.04 + softplus_f32(v41.raw_head_tau);
        let inv_tau = 1.0 / tau_h;
        let log_m = ((1 + v41.n_extra_heads) as f32).ln();
        let mix = sigmoid_f32(v41.head_mix_logit);
        let om_mix = 1.0 - mix;

        let mut slot = self.v41_cache.borrow_mut();
        let matches = slot.as_ref().is_some_and(|c| {
            c.deck_ci_bits == deck_ci_bits
                && c.beta_k_bits == beta_k_bits
                && c.c_arr == c_arr
                && c.v_arr == v_arr
        });
        if !matches {
            let c_units: Vec<Vec<f32>> = c_arr.iter().filter_map(|&i| self.row_unit_f32(i)).collect();
            let v_units: Vec<Vec<f32>> = v_arr.iter().filter_map(|&i| self.row_unit_f32(i)).collect();
            let Some((q_full, hv_full)) =
                self.encode_v41_query(v41, &c_arr, &c_units, &v_arr, &v_units, deck_ci_bits, beta_k)
            else {
                return false;
            };
            let s_full = self.score_all_rows_v41(&q_full, hv_full, tau_h, inv_tau, log_m, mix, om_mix);
            *slot = Some(V41DeckCache {
                c_arr,
                v_arr,
                deck_ci_bits,
                beta_k_bits,
                s_full,
                s_99: None,
                s_cm: None,
            });
        }

        if need_cfg_pair {
            if let Some(ref mut cached) = *slot {
                if !cached.c_arr.is_empty() && !cached.v_arr.is_empty() && (cached.s_99.is_none() || cached.s_cm.is_none()) {
                    let c_units: Vec<Vec<f32>> = cached.c_arr.iter().filter_map(|&i| self.row_unit_f32(i)).collect();
                    let v_units: Vec<Vec<f32>> = cached.v_arr.iter().filter_map(|&i| self.row_unit_f32(i)).collect();
                    if let (Some((q_99, hv_99)), Some((q_cm, _))) = (
                        self.encode_v41_query(v41, &[], &[], &cached.v_arr, &v_units, deck_ci_bits, beta_k),
                        self.encode_v41_query(v41, &cached.c_arr, &c_units, &[], &[], deck_ci_bits, beta_k),
                    ) {
                        cached.s_99 = Some(self.score_all_rows_v41(&q_99, hv_99, tau_h, inv_tau, log_m, mix, om_mix));
                        cached.s_cm = Some(self.score_all_rows_v41(&q_cm, false, tau_h, inv_tau, log_m, mix, om_mix));
                    }
                }
            }
        }
        true
    }

    fn score_deck_synergy_v41(
        &self,
        v41: &V41Adapter,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        mask: Option<&[bool]>,
        beta_k: f32,
        cfg_gamma: f32,
    ) -> Vec<f32> {
        let gamma = if cfg_gamma.is_finite() {
            cfg_gamma.clamp(-0.35, 0.75)
        } else {
            0.0
        };
        let need_cfg = gamma.abs() > 1e-4;
        if !self.ensure_v41_cache(v41, cmdr_idxs, nonland_idxs, deck_ci_bits, beta_k, need_cfg) {
            return vec![0.0f32; self.n_rows];
        }
        let slot = self.v41_cache.borrow();
        let Some(ref cached) = *slot else {
            return vec![0.0f32; self.n_rows];
        };

        let mut out = vec![0.0f32; self.n_rows];
        let lim = match mask {
            Some(m) => self.n_rows.min(m.len()),
            None => self.n_rows,
        };
        if need_cfg {
            if let (Some(ref s99), Some(ref scm)) = (&cached.s_99, &cached.s_cm) {
                for i in 0..lim {
                    if let Some(m) = mask {
                        if !m[i] {
                            continue;
                        }
                    }
                    let val = cached.s_full[i] + gamma * (s99[i] - scm[i]);
                    out[i] = if val.is_finite() { val } else { 0.0 };
                }
                return out;
            }
        }
        for i in 0..lim {
            if let Some(m) = mask {
                if !m[i] {
                    continue;
                }
            }
            out[i] = cached.s_full[i];
        }
        out
    }

    /// Amortized Leave-One-Out ScryLens v4 fit scoring for every nonland in the 99 (<5ms, zero self-leakage).
    pub fn score_deck_loo(
        &self,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        legal_nonland_mask: &[bool],
        beta_k: f32,
    ) -> Vec<LooCardScore> {
        let Some(ref v41) = self.v41 else {
            // Clean LOO fallback for v1/v2 matrices using leave-one-out mean unit vector
            let mut valid: Vec<(usize, Vec<f32>)> = Vec::new();
            for &idx in nonland_idxs {
                if let Some(u) = self.row_unit_f32(idx) {
                    valid.push((idx, u));
                }
            }
            if valid.len() < 2 {
                return Vec::new();
            }
            let dim = self.dim;
            let mut sum_all = vec![0.0f32; dim];
            for (_, u) in &valid {
                axpy_f32(&mut sum_all, u, 1.0);
            }
            let mut out = Vec::with_capacity(valid.len());
            for (idx, u) in &valid {
                let mut q = vec![0.0f32; dim];
                for j in 0..dim {
                    q[j] = sum_all[j] - u[j];
                }
                l2_normalize_inplace(&mut q);
                let sc = dot_f32(u, &q);
                let alpha = self.b2.as_ref().map(|b| b.alpha_in[*idx]).unwrap_or(0.0);
                out.push(LooCardScore {
                    idx: *idx,
                    loo_score: sc,
                    fit_percentile: ((sc + 1.0) * 50.0).clamp(0.0, 100.0),
                    alpha_in: alpha,
                });
            }
            return out;
        };

        let dim = self.dim;
        let mut c_arr: Vec<usize> = Vec::with_capacity(2);
        let mut c_units: Vec<Vec<f32>> = Vec::with_capacity(2);
        for &idx in cmdr_idxs {
            if c_arr.len() >= 2 {
                break;
            }
            if let Some(u) = self.row_unit_f32(idx) {
                c_arr.push(idx);
                c_units.push(u);
            }
        }
        let mut v_arr: Vec<usize> = Vec::with_capacity(nonland_idxs.len());
        let mut v_units: Vec<Vec<f32>> = Vec::with_capacity(nonland_idxs.len());
        for &idx in nonland_idxs {
            if let Some(u) = self.row_unit_f32(idx) {
                v_arr.push(idx);
                v_units.push(u);
            }
        }
        let n_v = v_arr.len();
        if n_v < 2 {
            return Vec::new();
        }

        // 1. Run SetTx ONCE for the deck to get contextualized token representations
        let (cmdr_vecs, vis_vecs) = self.run_v41_settx(v41, &c_arr, &c_units, &v_units);

        // 2. Build weighted sums & commander representation
        let mut weights = Vec::with_capacity(n_v);
        let mut sum_w_vec = vec![0.0f32; dim];
        let mut w_sum = 0.0f32;
        for (u, &idx) in vis_vecs.iter().zip(v_arr.iter()) {
            let w = v41.alpha_in[idx].exp();
            weights.push(w);
            w_sum += w;
            axpy_f32(&mut sum_w_vec, u, w);
        }
        let mut vv_w_full = sum_w_vec.clone();
        let inv_w_full = 1.0 / w_sum.max(1e-6);
        for x in &mut vv_w_full {
            *x *= inv_w_full;
        }

        let n_c = cmdr_vecs.len();
        let has_cmdr = n_c > 0;
        let (vc, vc_for_proto): (Vec<f32>, &[f32]) = if n_c == 0 {
            (vec![0.0f32; dim], &v41.null_cmdr)
        } else if n_c == 1 {
            (cmdr_vecs[0].clone(), &cmdr_vecs[0])
        } else {
            let mut p_in = vec![0.0f32; 3 * dim];
            let mut p_logits = [0.0f32; 2];
            for ci in 0..2 {
                let cv = &cmdr_vecs[ci];
                for j in 0..dim {
                    p_in[j] = cv[j];
                    p_in[dim + j] = cv[j] * vv_w_full[j];
                    p_in[2 * dim + j] = vv_w_full[j];
                }
                let mut acc_l = v41.partner_attn_b1;
                for h in 0..v41.partner_hidden {
                    let off = h * 3 * dim;
                    let pre = dot_f32(&v41.partner_attn_w0[off..off + 3 * dim], &p_in) + v41.partner_attn_b0[h];
                    acc_l += gelu_exact(pre) * v41.partner_attn_w1[h];
                }
                p_logits[ci] = acc_l;
            }
            let ml = p_logits[0].max(p_logits[1]);
            let e0 = (p_logits[0] - ml).exp();
            let e1 = (p_logits[1] - ml).exp();
            let inv_e = 1.0 / (e0 + e1).max(1e-12);
            let w0 = e0 * inv_e;
            let w1 = e1 * inv_e;
            let mut prod = vec![0.0f32; dim];
            for j in 0..dim {
                prod[j] = cmdr_vecs[0][j] * cmdr_vecs[1][j];
            }
            let inter = matvec_rows(&v41.partner_inter_w, dim, dim, &prod);
            let mut out_vc = vec![0.0f32; dim];
            for j in 0..dim {
                out_vc[j] = w0 * cmdr_vecs[0][j] + w1 * cmdr_vecs[1][j] + inter[j];
            }
            (out_vc, &[])
        };
        let vc_proto_slice: &[f32] = if n_c == 0 { vc_for_proto } else { &vc };
        let vc_t = if has_cmdr {
            matvec_rows(&v41.wc_t, dim, dim, &vc)
        } else {
            vec![0.0f32; dim]
        };

        let kf = (n_v - 1) as f32;
        let beta = if !has_cmdr {
            0.0f32
        } else {
            let st_feat: [f32; 8] = [
                kf.ln_1p() / 4.0,
                if n_c >= 2 { 1.0 } else { 0.0 },
                1.0,
                ((deck_ci_bits >> 0) & 1) as f32,
                ((deck_ci_bits >> 1) & 1) as f32,
                ((deck_ci_bits >> 2) & 1) as f32,
                ((deck_ci_bits >> 3) & 1) as f32,
                ((deck_ci_bits >> 4) & 1) as f32,
            ];
            let mut delta_beta = v41.state_b1;
            for s in 0..v41.state_hidden {
                let off = s * 8;
                let pre = dot_f32(&v41.state_w0[off..off + 8], &st_feat) + v41.state_b0[s];
                delta_beta += gelu_exact(pre) * v41.state_w1[s];
            }
            let bk = beta_k.max(0.0);
            let base_beta = (bk / (bk + kf)).clamp(1e-4, 1.0 - 1e-4);
            let base_logit = (base_beta / (1.0 - base_beta)).ln();
            sigmoid_f32(base_logit + delta_beta)
        };
        let omb = 1.0 - beta;

        // 3. Precompute head prototypes & keys once, plus per-head unnormalized exp weights
        let mut proto_in = Vec::with_capacity(2 * dim);
        proto_in.extend_from_slice(vc_proto_slice);
        proto_in.extend_from_slice(&vv_w_full);
        let mut hp = vec![0.0f32; v41.proto_hidden];
        for p in 0..v41.proto_hidden {
            let off = p * 2 * dim;
            hp[p] = gelu_exact(dot_f32(&v41.head_proto_w0[off..off + 2 * dim], &proto_in) + v41.head_proto_b0[p]);
        }
        let h_cnt = v41.n_extra_heads;
        let mut protos: Vec<Vec<f32>> = Vec::with_capacity(h_cnt);
        for h in 0..h_cnt {
            let mut pr = vec![0.0f32; dim];
            for d in 0..dim {
                let row = h * dim + d;
                let off = row * v41.proto_hidden;
                pr[d] = dot_f32(&v41.head_proto_w1[off..off + v41.proto_hidden], &hp) + v41.head_proto_b1[row];
            }
            l2_normalize_inplace(&mut pr);
            protos.push(pr);
        }
        let mut keys: Vec<Vec<f32>> = Vec::with_capacity(n_v);
        for u in &vis_vecs {
            let mut kv = matvec_rows(&v41.head_key_w, dim, dim, u);
            l2_normalize_inplace(&mut kv);
            keys.push(kv);
        }
        let d_scale = (dim as f32).powf(0.25);
        let dd = dim * dim;
        let mut head_exps: Vec<Vec<f32>> = Vec::with_capacity(h_cnt);
        let mut head_exp_sums: Vec<f32> = Vec::with_capacity(h_cnt);
        let mut head_pooled_sums: Vec<Vec<f32>> = Vec::with_capacity(h_cnt);
        for h in 0..h_cnt {
            let mut raw_l = Vec::with_capacity(n_v);
            let mut max_l = f32::NEG_INFINITY;
            for i in 0..n_v {
                let l = dot_f32(&protos[h], &keys[i]) * d_scale + 0.5 * v41.alpha_in[v_arr[i]];
                raw_l.push(l);
                if l > max_l {
                    max_l = l;
                }
            }
            let mut exps = Vec::with_capacity(n_v);
            let mut es = 0.0f32;
            let mut psum = vec![0.0f32; dim];
            for i in 0..n_v {
                let e = (raw_l[i] - max_l).exp();
                exps.push(e);
                es += e;
                axpy_f32(&mut psum, &vis_vecs[i], e);
            }
            head_exps.push(exps);
            head_exp_sums.push(es);
            head_pooled_sums.push(psum);
        }

        // 4. Build sorted legal reference distribution from cached `s_full` for fast percentile lookup
        let ref_scores: Vec<f32> = if self.ensure_v41_cache(v41, cmdr_idxs, nonland_idxs, deck_ci_bits, beta_k, false) {
            let slot = self.v41_cache.borrow();
            if let Some(ref cached) = *slot {
                let mut rs: Vec<f32> = cached
                    .s_full
                    .iter()
                    .enumerate()
                    .filter(|&(i, &sc)| {
                        i < legal_nonland_mask.len()
                            && legal_nonland_mask[i]
                            && self.scales[i] > 0.0
                            && sc.is_finite()
                    })
                    .map(|(_, &sc)| sc)
                    .collect();
                rs.sort_by(|a, b| a.total_cmp(b));
                rs
            } else {
                Vec::new()
            }
        } else {
            Vec::new()
        };

        let tau_h = 0.04 + softplus_f32(v41.raw_head_tau);
        let inv_tau = 1.0 / tau_h;
        let log_m = ((1 + h_cnt) as f32).ln();
        let mix = sigmoid_f32(v41.head_mix_logit);
        let om_mix = 1.0 - mix;

        // 5. Compute exact LOO score for every card k in v_arr (zero self-leakage!)
        let mut results = Vec::with_capacity(n_v);
        let mut loo_vv = vec![0.0f32; dim];
        let mut loo_pooled = vec![0.0f32; dim];
        for k in 0..n_v {
            let idx = v_arr[k];
            let denom = (w_sum - weights[k]).max(1e-6);
            let inv_d = 1.0 / denom;
            for j in 0..dim {
                loo_vv[j] = (sum_w_vec[j] - weights[k] * vis_vecs[k][j]) * inv_d;
            }
            let vv_t = matvec_rows(&v41.wd_t, dim, dim, &loo_vv);
            let mut q0 = vec![0.0f32; dim];
            for j in 0..dim {
                q0[j] = beta * vc_t[j] + omb * vv_t[j];
            }
            l2_normalize_inplace(&mut q0);

            let mut q_all: Vec<Vec<f32>> = Vec::with_capacity(1 + h_cnt);
            q_all.push(q0);
            for h in 0..h_cnt {
                let h_denom = (head_exp_sums[h] - head_exps[h][k]).max(1e-12);
                let inv_hd = 1.0 / h_denom;
                for j in 0..dim {
                    loo_pooled[j] = (head_pooled_sums[h][j] - head_exps[h][k] * vis_vecs[k][j]) * inv_hd;
                }
                let pooled_ht = matvec_rows(&v41.head_wd_t[h * dd..(h + 1) * dd], dim, dim, &loo_pooled);
                let mut qh = vec![0.0f32; dim];
                for j in 0..dim {
                    qh[j] = beta * vc_t[j] + omb * pooled_ht[j];
                }
                l2_normalize_inplace(&mut qh);
                q_all.push(qh);
            }

            let sc = self.scales[idx];
            let off = idx * dim;
            let row = &self.data[off..off + dim];
            let loo_score = Self::fuse_multihead_row(row, sc, &q_all, true, tau_h, inv_tau, log_m, mix, om_mix);
            let pct = if !ref_scores.is_empty() {
                let pos = ref_scores.partition_point(|&v| v < loo_score);
                // 1-indexed LOO rank among all color-legal nonland cards (rank #1 = best fit in format)
                let rank = (ref_scores.len().saturating_sub(pos)).max(1) as f32;
                // Smooth log-rank fit score: #1->99%, #30->87%, #150->65%, #350->50%, #1500->25%
                (100.0 / (1.0 + (rank / 350.0).powf(0.75))).clamp(0.0, 100.0)
            } else {
                50.0
            };
            results.push(LooCardScore {
                idx,
                loo_score,
                fit_percentile: (pct * 10.0).round() / 10.0,
                alpha_in: v41.alpha_in[idx],
            });
        }
        results
    }

    /// Top-K cards in the user's deck (commanders + nonlands) with strongest 192d synergy affinity to `cand_idx`.
    pub fn explain_candidate_deckmates(
        &self,
        cand_idx: usize,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        k: usize,
    ) -> Vec<(usize, f32)> {
        if cand_idx >= self.n_rows || self.scales[cand_idx] == 0.0 || k == 0 {
            return Vec::new();
        }
        let Some(cand_u) = self.row_unit_f32(cand_idx) else {
            return Vec::new();
        };
        let dim = self.dim;
        let alpha_slice = self
            .v41
            .as_ref()
            .map(|v| v.alpha_in.as_slice())
            .or_else(|| self.b2.as_ref().map(|b| b.alpha_in.as_slice()));

        let mut scored: Vec<(usize, f32)> = Vec::with_capacity(cmdr_idxs.len() + nonland_idxs.len());
        for (is_cmdr, &d_idx) in cmdr_idxs
            .iter()
            .map(|i| (true, i))
            .chain(nonland_idxs.iter().map(|i| (false, i)))
        {
            if d_idx == cand_idx || d_idx >= self.n_rows || self.scales[d_idx] == 0.0 {
                continue;
            }
            let off = d_idx * dim;
            let cos = Self::dot_row(&self.data[off..off + dim], &cand_u) * self.scales[d_idx];
            if !cos.is_finite() || cos <= 0.08 {
                continue;
            }
            let boost = if is_cmdr {
                1.18
            } else if let Some(alphas) = alpha_slice {
                1.0 + 0.22 * alphas[d_idx].clamp(-2.0, 2.0)
            } else {
                1.0
            };
            scored.push((d_idx, cos * boost));
        }
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored.truncate(k);
        scored
    }

    /// Classify whether `cand_idx` was primarily driven by the Commander, the user's 99, or both (uses cached v4 scores).
    pub fn explain_signal_source(
        &self,
        cand_idx: usize,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        beta_k: f32,
    ) -> Option<&'static str> {
        let v41 = self.v41.as_ref()?;
        if cand_idx >= self.n_rows || self.scales[cand_idx] == 0.0 {
            return None;
        }
        if cmdr_idxs.is_empty() || nonland_idxs.is_empty() {
            return Some(if cmdr_idxs.is_empty() { "your_99" } else { "commander" });
        }
        if !self.ensure_v41_cache(v41, cmdr_idxs, nonland_idxs, deck_ci_bits, beta_k, true) {
            return None;
        }
        let slot = self.v41_cache.borrow();
        let cached = slot.as_ref()?;
        let (s99, scm) = (cached.s_99.as_ref()?, cached.s_cm.as_ref()?);
        let diff = s99[cand_idx] - scm[cand_idx];
        if diff > 0.06 {
            Some("your_99")
        } else if diff < -0.06 {
            Some("commander")
        } else {
            Some("both")
        }
    }

    pub fn is_zero_norm(&self, idx: usize) -> bool {
        idx >= self.n_rows || self.scales[idx] == 0.0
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

        if k == 0 {
            let mut q0 = vc_t;
            if !l2_normalize_inplace(&mut q0) {
                return vec![0.0f32; self.n_rows];
            }
            return self.dot_masked(&q0, mask);
        }

        let mut vv_w = vec![0.0f32; dim];
        let mut w_sum = 0.0f32;
        for (u, &al) in vis_units.iter().zip(vis_alphas.iter()) {
            let w = al.exp();
            w_sum += w;
            axpy_f32(&mut vv_w, u, w);
        }
        let inv_w = 1.0 / w_sum.max(1e-6);
        for v in &mut vv_w {
            *v *= inv_w;
        }
        let vv_t = matvec_rows(&b2.wd_t, dim, dim, &vv_w);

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

        let mut keys: Vec<Vec<f32>> = Vec::with_capacity(k);
        for u in &vis_units {
            let mut kv = matvec_rows(&b2.head_key_w, dim, dim, u);
            l2_normalize_inplace(&mut kv);
            keys.push(kv);
        }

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
                axpy_f32(&mut pooled, &vis_units[i], logits[i] * inv_es);
            }
            let pooled_ht = matvec_rows(&b2.head_wd_t[h * dd..(h + 1) * dd], dim, dim, &pooled);
            let mut qh = vec![0.0f32; dim];
            for j in 0..dim {
                qh[j] = beta * vc_t[j] + omb * pooled_ht[j];
            }
            l2_normalize_inplace(&mut qh);
            q_all.push(qh);
        }

        let tau_h = b2.log_head_tau.clamp(0.08f32.ln(), 0.80f32.ln()).exp();
        let inv_tau = 1.0 / tau_h;
        let log_m = (q_all.len() as f32).ln();
        let mix = sigmoid_f32(b2.head_mix_logit);
        let om_mix = 1.0 - mix;

        let mut out = vec![0.0f32; self.n_rows];
        let lim = match mask {
            Some(m) => self.n_rows.min(m.len()),
            None => self.n_rows,
        };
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
            out[i] = Self::fuse_multihead_row(row, sc, &q_all, true, tau_h, inv_tau, log_m, mix, om_mix);
        }
        out
    }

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

    /// Cosine similarity between two quantized card embedding rows (`[-1, 1]`).
    pub fn row_cosine(&self, a: usize, b: usize) -> f32 {
        if a >= self.n_rows || b >= self.n_rows || self.dim == 0 {
            return 0.0;
        }
        if self.scales[a] == 0.0 || self.scales[b] == 0.0 {
            return 0.0;
        }
        let dim = self.dim;
        let ra = &self.data[a * dim..(a + 1) * dim];
        let rb = &self.data[b * dim..(b + 1) * dim];
        let mut dot = 0i64;
        let mut na = 0i64;
        let mut nb = 0i64;
        for (&xa, &xb) in ra.iter().zip(rb.iter()) {
            let ia = xa as i8 as i64;
            let ib = xb as i8 as i64;
            dot += ia * ib;
            na += ia * ia;
            nb += ib * ib;
        }
        if na == 0 || nb == 0 {
            return 0.0;
        }
        (dot as f64 / ((na as f64).sqrt() * (nb as f64).sqrt())) as f32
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

    pub fn has_synergy_v4(&self) -> bool {
        self.synergy.as_ref().is_some_and(|m| m.has_v41())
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
        cfg_gamma: f32,
    ) -> Option<Vec<f32>> {
        self.synergy
            .as_ref()
            .map(|m| m.score_deck_synergy(cmdr_idxs, nonland_idxs, deck_ci_bits, mask, beta_k, cfg_gamma))
    }

    pub fn score_deck_loo(
        &self,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        legal_nonland_mask: &[bool],
        beta_k: f32,
    ) -> Option<Vec<LooCardScore>> {
        self.synergy
            .as_ref()
            .map(|m| m.score_deck_loo(cmdr_idxs, nonland_idxs, deck_ci_bits, legal_nonland_mask, beta_k))
    }

    pub fn explain_candidate_deckmates(
        &self,
        cand_idx: usize,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        k: usize,
    ) -> Vec<(usize, f32)> {
        self.synergy
            .as_ref()
            .map(|m| m.explain_candidate_deckmates(cand_idx, cmdr_idxs, nonland_idxs, k))
            .unwrap_or_default()
    }

    pub fn explain_signal_source(
        &self,
        cand_idx: usize,
        cmdr_idxs: &[usize],
        nonland_idxs: &[usize],
        deck_ci_bits: u8,
        beta_k: f32,
    ) -> Option<&'static str> {
        self.synergy
            .as_ref()
            .and_then(|m| m.explain_signal_source(cand_idx, cmdr_idxs, nonland_idxs, deck_ci_bits, beta_k))
    }

    pub fn is_synergy_zero_norm(&self, idx: usize) -> bool {
        self.synergy.as_ref().is_none_or(|m| m.is_zero_norm(idx))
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
