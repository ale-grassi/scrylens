//! Zero-copy-friendly reader for the `SLPK` v1 little-endian binary pack.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub const PACK_MAGIC: &[u8; 4] = b"SLPK";
pub const PACK_VERSION: u32 = 1;

pub const SECTION_META: u32 = 1;
pub const SECTION_FIXED: u32 = 2;
pub const SECTION_STRINGS: u32 = 3;
pub const SECTION_TAGS: u32 = 4;
pub const SECTION_NONLEGAL: u32 = 5;
pub const SECTION_MARKET: u32 = 6;

pub const FLAG_GC: u8 = 1 << 0;
pub const FLAG_NEW_RELEASE: u8 = 1 << 1;
pub const FLAG_SLEEPER: u8 = 1 << 2;
pub const FLAG_REPRINT: u8 = 1 << 3;
pub const FLAG_HAS_BACK_IMAGE: u8 = 1 << 4;
pub const FLAG_MDFC_LAND: u8 = 1 << 5;
pub const FLAG_IS_LAND: u8 = 1 << 6;
pub const FLAG_SINGLE_CMDR: u8 = 1 << 7;

pub const ROLE_OWN_DRAW_DAMAGE: u8 = 1 << 0;
pub const ROLE_OWN_DRAW_BOARD: u8 = 1 << 1;
pub const ROLE_OPP_DRAW_TRIGGER: u8 = 1 << 2;
pub const ROLE_PHASING: u8 = 1 << 3;
pub const ROLE_STACK_COUNTER: u8 = 1 << 4;
pub const ROLE_SELF_LIFE_LOSS: u8 = 1 << 5;
pub const ROLE_EFF_FOUR_DROP: u8 = 1 << 6;
pub const ROLE_RELENTLESS: u8 = 1 << 7;

pub const TRIG_YOU: u8 = 1 << 0;
pub const TRIG_OPPONENT: u8 = 1 << 1;
pub const TRIG_ANY: u8 = 1 << 2;
pub const TRIG_IS_DOCTOR: u8 = 1 << 3;
pub const TRIG_GENERIC_PARTNER: u8 = 1 << 4;
pub const TRIG_CHOOSE_BG: u8 = 1 << 5;
pub const TRIG_DOCTORS_COMPANION: u8 = 1 << 6;
pub const TRIG_LEGENDARY_BG: u8 = 1 << 7;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PackMeta {
    pub format: String,
    pub version: u32,
    pub built_at: String,
    pub oracle_updated_at: Option<String>,
    #[serde(default)]
    pub card_keys_sha12: String,
    pub n_cards: u32,
    pub n_tags: u32,
    pub n_game_changers: u32,
    pub n_nonlegal: u32,
}

#[derive(Debug, Clone)]
pub struct StringColumn {
    pub offsets: Vec<u32>,
    pub data: Vec<u8>,
}

impl StringColumn {
    pub fn len(&self) -> usize {
        self.offsets.len().saturating_sub(1)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn get(&self, idx: usize) -> &str {
        let s = self.offsets[idx] as usize;
        let e = self.offsets[idx + 1] as usize;
        std::str::from_utf8(&self.data[s..e]).unwrap_or("")
    }
}

#[derive(Debug, Clone)]
pub struct Pack {
    pub meta: PackMeta,
    pub n_cards: usize,
    pub uuids: Vec<[u8; 16]>,
    pub cmc_x2: Vec<u16>,
    pub edhrec_rank: Vec<u32>,
    pub released_u32: Vec<u32>,
    pub ci_bits: Vec<u8>,
    pub color_bits: Vec<u8>,
    pub flags: Vec<u8>,
    pub role_bits: Vec<u8>,
    pub trig_bits: Vec<u8>,
    pub power_x2: Vec<i16>,
    pub toughness_x2: Vec<i16>,
    pub price_usd_cents: Vec<u32>,
    pub price_eur_cents: Vec<u32>,
    pub rarity: Vec<u8>,
    pub produced_mana_bits: Vec<u8>,

    pub names: StringColumn,
    pub mana_costs: StringColumn,
    pub type_lines: StringColumn,
    pub stats: StringColumn,
    pub layout_labels: StringColumn,
    pub sets: StringColumn,
    pub keywords: StringColumn,
    pub oracles: StringColumn,

    pub tag_slugs: StringColumn,
    pub tag_descs: StringColumn,
    pub tag_parents: Vec<Vec<u32>>,
    pub tag_children: Vec<Vec<u32>>,
    pub tag_postings: Vec<Vec<u32>>,
    pub card_direct_tags: Vec<Vec<u32>>,
    pub tag_ancestors: Vec<Vec<u32>>,
    pub tag_idf_light: Vec<f32>,
    pub card_tag_norm: Vec<f32>,
    pub slug_to_tid: HashMap<String, u32>,
    pub alias_to_tid: HashMap<String, u32>,

    pub name_to_idx: HashMap<String, usize>,
    pub nonlegal_ci: HashMap<String, u8>,
}

struct Cursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| format!("SLPK offset overflow at {} + {}", self.pos, n))?;
        if end > self.buf.len() {
            return Err(format!("SLPK truncated at offset {} (needed {} bytes)", self.pos, n));
        }
        let s = &self.buf[self.pos..end];
        self.pos = end;
        Ok(s)
    }

    fn read_u32(&mut self) -> Result<u32, String> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }

    fn read_u16_vec(&mut self, n: usize) -> Result<Vec<u16>, String> {
        let bytes = n.checked_mul(2).ok_or_else(|| "SLPK u16 vec overflow".to_string())?;
        let b = self.take(bytes)?;
        Ok(b.chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect())
    }

    fn read_i16_vec(&mut self, n: usize) -> Result<Vec<i16>, String> {
        let bytes = n.checked_mul(2).ok_or_else(|| "SLPK i16 vec overflow".to_string())?;
        let b = self.take(bytes)?;
        Ok(b.chunks_exact(2)
            .map(|c| i16::from_le_bytes([c[0], c[1]]))
            .collect())
    }

    fn read_u32_vec(&mut self, n: usize) -> Result<Vec<u32>, String> {
        let bytes = n.checked_mul(4).ok_or_else(|| "SLPK u32 vec overflow".to_string())?;
        let b = self.take(bytes)?;
        Ok(b.chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect())
    }

    fn read_string_col(&mut self) -> Result<StringColumn, String> {
        let n = self.read_u32()? as usize;
        let total_bytes = self.read_u32()? as usize;
        let n_plus1 = n.checked_add(1).ok_or_else(|| "SLPK string column count overflow".to_string())?;
        let offsets = self.read_u32_vec(n_plus1)?;
        let data = self.take(total_bytes)?.to_vec();
        let mut prev = 0u32;
        for &off in &offsets {
            if off < prev || (off as usize) > total_bytes {
                return Err("SLPK corrupt string column offsets".into());
            }
            prev = off;
        }
        Ok(StringColumn { offsets, data })
    }

    fn read_varint(&mut self) -> Result<u32, String> {
        let mut out = 0u32;
        let mut shift = 0u32;
        loop {
            let b = self.take(1)?[0];
            if shift >= 32 || (shift == 28 && (b & 0x70) != 0) {
                return Err("SLPK corrupt varint".into());
            }
            out |= ((b & 0x7F) as u32) << shift;
            if b & 0x80 == 0 {
                return Ok(out);
            }
            shift += 7;
        }
    }
}

pub fn format_uuid(bytes: &[u8; 16]) -> String {
    if bytes.iter().all(|&b| b == 0) {
        return String::new();
    }
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(36);
    for (i, &b) in bytes.iter().enumerate() {
        if matches!(i, 4 | 6 | 8 | 10) {
            s.push('-');
        }
        s.push(HEX[(b >> 4) as usize] as char);
        s.push(HEX[(b & 0x0F) as usize] as char);
    }
    s
}

pub fn format_date(yyyymmdd: u32) -> String {
    if yyyymmdd == 0 {
        return String::new();
    }
    let y = yyyymmdd / 10000;
    let m = (yyyymmdd / 100) % 100;
    let d = yyyymmdd % 100;
    format!("{y:04}-{m:02}-{d:02}")
}

pub fn format_ci(bits: u8) -> String {
    let mut out = String::with_capacity(5);
    if bits & 1 != 0 { out.push('W'); }
    if bits & 2 != 0 { out.push('U'); }
    if bits & 4 != 0 { out.push('B'); }
    if bits & 8 != 0 { out.push('R'); }
    if bits & 16 != 0 { out.push('G'); }
    if out.is_empty() {
        out.push('C');
    }
    out
}

pub fn format_rarity(code: u8) -> Option<&'static str> {
    match code {
        1 => Some("common"),
        2 => Some("uncommon"),
        3 => Some("rare"),
        4 => Some("mythic"),
        _ => None,
    }
}

pub fn format_produced_mana(bits: u8) -> Option<String> {
    if bits == 0 {
        return None;
    }
    let mut out = String::with_capacity(6);
    if bits & 1 != 0 { out.push('W'); }
    if bits & 2 != 0 { out.push('U'); }
    if bits & 4 != 0 { out.push('B'); }
    if bits & 8 != 0 { out.push('R'); }
    if bits & 16 != 0 { out.push('G'); }
    if bits & 32 != 0 { out.push('C'); }
    Some(out)
}

pub fn base_name(name: &str) -> &str {
    name.split(" // ").next().unwrap_or(name).trim()
}

impl Pack {
    pub fn parse(bytes: &[u8]) -> Result<Self, String> {
        let mut c = Cursor::new(bytes);
        let magic = c.take(4)?;
        if magic != PACK_MAGIC {
            return Err("Invalid SLPK magic header".into());
        }
        let version = c.read_u32()?;
        if version != PACK_VERSION {
            return Err(format!("Unsupported SLPK version {version} (expected {PACK_VERSION})"));
        }
        let n_cards = c.read_u32()? as usize;
        let n_sections = c.read_u32()? as usize;

        let mut sections: HashMap<u32, &[u8]> = HashMap::new();
        for _ in 0..n_sections {
            let sid = c.read_u32()?;
            let off = c.read_u32()? as usize;
            let len = c.read_u32()? as usize;
            let _res = c.read_u32()?;
            let end = off
                .checked_add(len)
                .ok_or_else(|| format!("Section {sid} offset overflow"))?;
            if end > bytes.len() {
                return Err(format!("Section {sid} out of bounds"));
            }
            sections.insert(sid, &bytes[off..end]);
        }

        let meta_bytes = sections.get(&SECTION_META).ok_or("Missing META section")?;
        let meta: PackMeta = serde_json::from_slice(meta_bytes).map_err(|e| format!("Bad META JSON: {e}"))?;

        let fixed_bytes = sections.get(&SECTION_FIXED).ok_or("Missing FIXED section")?;
        let mut fc = Cursor::new(fixed_bytes);
        let uuid_bytes = n_cards.checked_mul(16).ok_or_else(|| "SLPK UUID count overflow".to_string())?;
        let raw_uuids = fc.take(uuid_bytes)?;
        let mut uuids = Vec::with_capacity(n_cards);
        for chunk in raw_uuids.chunks_exact(16) {
            let mut arr = [0u8; 16];
            arr.copy_from_slice(chunk);
            uuids.push(arr);
        }
        let cmc_x2 = fc.read_u16_vec(n_cards)?;
        let edhrec_rank = fc.read_u32_vec(n_cards)?;
        let released_u32 = fc.read_u32_vec(n_cards)?;
        let ci_bits = fc.take(n_cards)?.to_vec();
        let color_bits = fc.take(n_cards)?.to_vec();
        let flags = fc.take(n_cards)?.to_vec();
        let role_bits = fc.take(n_cards)?.to_vec();
        let trig_bits = fc.take(n_cards)?.to_vec();
        let power_x2 = fc.read_i16_vec(n_cards)?;
        let toughness_x2 = fc.read_i16_vec(n_cards)?;

        let str_bytes = sections.get(&SECTION_STRINGS).ok_or("Missing STRINGS section")?;
        let mut sc = Cursor::new(str_bytes);
        let names = sc.read_string_col()?;
        let mana_costs = sc.read_string_col()?;
        let type_lines = sc.read_string_col()?;
        let stats = sc.read_string_col()?;
        let layout_labels = sc.read_string_col()?;
        let sets = sc.read_string_col()?;
        let keywords = sc.read_string_col()?;
        let oracles = sc.read_string_col()?;

        let tag_bytes = sections.get(&SECTION_TAGS).ok_or("Missing TAGS section")?;
        let mut tc = Cursor::new(tag_bytes);
        let n_tags = tc.read_u32()? as usize;
        let (tag_slugs, tag_descs, tag_parents, tag_children, tag_postings, alias_to_tid) = if n_tags > 0 {
            let slugs = tc.read_string_col()?;
            let descs = tc.read_string_col()?;
            let n_edges = tc.read_u32()? as usize;
            let mut parents = vec![Vec::new(); n_tags];
            let mut children = vec![Vec::new(); n_tags];
            for _ in 0..n_edges {
                let ch = tc.read_u32()? as usize;
                let pa = tc.read_u32()? as usize;
                if ch < n_tags && pa < n_tags {
                    parents[ch].push(pa as u32);
                    children[pa].push(ch as u32);
                }
            }
            let pbuf_len = tc.read_u32()? as usize;
            let pbuf = tc.take(pbuf_len)?;
            let mut pc = Cursor::new(pbuf);
            let mut postings = Vec::with_capacity(n_tags);
            for _ in 0..n_tags {
                let cnt = pc.read_varint()? as usize;
                let mut docs = Vec::with_capacity(cnt);
                let mut prev = 0u32;
                for _ in 0..cnt {
                    let delta = pc.read_varint()?;
                    prev = prev.saturating_add(delta);
                    docs.push(prev);
                }
                postings.push(docs);
            }
            let al_len = tc.read_u32()? as usize;
            let al_bytes = tc.take(al_len)?;
            let aliases: HashMap<String, u32> = if al_bytes.is_empty() {
                HashMap::new()
            } else {
                serde_json::from_slice(al_bytes).unwrap_or_default()
            };
            (slugs, descs, parents, children, postings, aliases)
        } else {
            (
                StringColumn { offsets: vec![0], data: vec![] },
                StringColumn { offsets: vec![0], data: vec![] },
                vec![],
                vec![],
                vec![],
                HashMap::new(),
            )
        };

        let mut slug_to_tid = HashMap::with_capacity(n_tags);
        let mut card_direct_tags = vec![Vec::new(); n_cards];
        for tid in 0..n_tags {
            slug_to_tid.insert(tag_slugs.get(tid).to_string(), tid as u32);
            for &doc in &tag_postings[tid] {
                if (doc as usize) < n_cards {
                    card_direct_tags[doc as usize].push(tid as u32);
                }
            }
        }

        let mut name_to_idx = HashMap::with_capacity(n_cards * 2);
        for i in 0..n_cards {
            let nm = names.get(i);
            let low = nm.to_lowercase();
            name_to_idx.insert(low, i);
            if let Some(front) = nm.split(" // ").next() {
                if front.len() < nm.len() {
                    name_to_idx.entry(front.trim().to_lowercase()).or_insert(i);
                }
            }
        }

        let (price_usd_cents, price_eur_cents, rarity, produced_mana_bits) =
            if let Some(mbytes) = sections.get(&SECTION_MARKET) {
                let mut mc = Cursor::new(mbytes);
                let usd = mc.read_u32_vec(n_cards)?;
                let eur = mc.read_u32_vec(n_cards)?;
                let rar = mc.take(n_cards)?.to_vec();
                let prod = mc.take(n_cards)?.to_vec();
                (usd, eur, rar, prod)
            } else {
                (vec![0u32; n_cards], vec![0u32; n_cards], vec![0u8; n_cards], vec![0u8; n_cards])
            };

        let mut nonlegal_ci: HashMap<String, u8> = HashMap::new();
        if let Some(nlb) = sections.get(&SECTION_NONLEGAL) {
            if let Ok(pairs) = serde_json::from_slice::<Vec<(String, u8)>>(nlb) {
                for (nm, cb) in pairs {
                    let low = nm.to_lowercase();
                    nonlegal_ci.insert(low, cb);
                    if let Some(front) = nm.split(" // ").next() {
                        if front.len() < nm.len() {
                            nonlegal_ci.entry(front.trim().to_lowercase()).or_insert(cb);
                        }
                    }
                }
            } else if let Ok(nl) = serde_json::from_slice::<Vec<String>>(nlb) {
                for nm in nl {
                    nonlegal_ci.insert(nm.to_lowercase(), 0);
                }
            }
        }

        // Precompute lightweight hierarchical Tag-IDF and exact L2 norms per card (~3 ms, ~130 KB)
        // so zero-build light mode matches full SearchIndex tag hierarchy & cosine scale 1:1.
        let n_tags_u = tag_slugs.len();
        let mut tag_ancestors: Vec<Vec<u32>> = Vec::with_capacity(n_tags_u);
        for tid in 0..n_tags_u {
            let mut seen = HashSet::new();
            let mut stack = tag_parents[tid].clone();
            while let Some(cur) = stack.pop() {
                if (cur as usize) == tid || !seen.insert(cur) {
                    continue;
                }
                if let Some(ps) = tag_parents.get(cur as usize) {
                    for &p in ps {
                        if !seen.contains(&p) {
                            stack.push(p);
                        }
                    }
                }
            }
            let mut anc: Vec<u32> = seen.into_iter().collect();
            anc.sort_unstable();
            tag_ancestors.push(anc);
        }

        let mut tag_exp_df = vec![0u32; n_tags_u];
        let mut card_seen_tags: HashMap<u32, u8> = HashMap::with_capacity(64);
        for i in 0..n_cards {
            card_seen_tags.clear();
            for &tid in &card_direct_tags[i] {
                card_seen_tags.insert(tid, 2);
                if let Some(ancs) = tag_ancestors.get(tid as usize) {
                    for &anc in ancs {
                        card_seen_tags.entry(anc).or_insert(1);
                    }
                }
            }
            for &t in card_seen_tags.keys() {
                if let Some(slot) = tag_exp_df.get_mut(t as usize) {
                    *slot += 1;
                }
            }
        }
        let n_f = n_cards as f32;
        let tag_idf_light: Vec<f32> = tag_exp_df
            .iter()
            .map(|&df| ((n_f + 1.0) / (df as f32 + 1.0)).ln() + 1.0)
            .collect();
        let mut card_tag_norm = vec![1.0f32; n_cards];
        for i in 0..n_cards {
            card_seen_tags.clear();
            for &tid in &card_direct_tags[i] {
                card_seen_tags.insert(tid, 2);
                if let Some(ancs) = tag_ancestors.get(tid as usize) {
                    for &anc in ancs {
                        card_seen_tags.entry(anc).or_insert(1);
                    }
                }
            }
            let mut norm2 = 0.0f32;
            for (&t, &lvl) in &card_seen_tags {
                let w = if lvl >= 2 { 1.0f32 } else { 0.5f32 };
                let v = w * tag_idf_light.get(t as usize).copied().unwrap_or(1.0);
                norm2 += v * v;
            }
            if norm2 > 1e-12 {
                card_tag_norm[i] = norm2.sqrt();
            }
        }

        Ok(Self {
            meta,
            n_cards,
            uuids,
            cmc_x2,
            edhrec_rank,
            released_u32,
            ci_bits,
            color_bits,
            flags,
            role_bits,
            trig_bits,
            power_x2,
            toughness_x2,
            price_usd_cents,
            price_eur_cents,
            rarity,
            produced_mana_bits,
            names,
            mana_costs,
            type_lines,
            stats,
            layout_labels,
            sets,
            keywords,
            oracles,
            tag_slugs,
            tag_descs,
            tag_parents,
            tag_children,
            tag_postings,
            card_direct_tags,
            tag_ancestors,
            tag_idf_light,
            card_tag_norm,
            slug_to_tid,
            alias_to_tid,
            name_to_idx,
            nonlegal_ci,
        })
    }

    pub fn resolve_tag(&self, raw: &str) -> Option<u32> {
        let key = raw.trim().to_lowercase().replace('_', "-");
        self.slug_to_tid
            .get(&key)
            .or_else(|| self.alias_to_tid.get(&key))
            .copied()
    }

    pub fn expand_tag(&self, tid: u32) -> Vec<u32> {
        let mut seen = HashSet::new();
        let mut stack = vec![tid];
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur) {
                continue;
            }
            if let Some(ch) = self.tag_children.get(cur as usize) {
                for &nxt in ch {
                    if !seen.contains(&nxt) {
                        stack.push(nxt);
                    }
                }
            }
        }
        let mut out: Vec<u32> = seen.into_iter().collect();
        out.sort_unstable();
        out
    }

    pub fn ancestors_of_tag(&self, tid: u32) -> Vec<u32> {
        let mut seen = HashSet::new();
        let mut stack = self.tag_parents.get(tid as usize).cloned().unwrap_or_default();
        while let Some(cur) = stack.pop() {
            if cur == tid || !seen.insert(cur) {
                continue;
            }
            if let Some(pars) = self.tag_parents.get(cur as usize) {
                for &p in pars {
                    if p != tid && !seen.contains(&p) {
                        stack.push(p);
                    }
                }
            }
        }
        let mut out: Vec<u32> = seen.into_iter().collect();
        out.sort_unstable();
        out
    }

    pub fn docs_for_tag(&self, tid: u32, include_children: bool) -> HashSet<usize> {
        let mut docs = HashSet::new();
        let tids = if include_children {
            self.expand_tag(tid)
        } else {
            vec![tid]
        };
        for t in tids {
            if let Some(p) = self.tag_postings.get(t as usize) {
                for &d in p {
                    docs.insert(d as usize);
                }
            }
        }
        docs
    }

    pub fn lookup_card(&self, name: &str) -> Option<usize> {
        let low = name.trim().to_lowercase();
        if let Some(&i) = self.name_to_idx.get(&low) {
            return Some(i);
        }
        let bn = base_name(name).to_lowercase();
        self.name_to_idx.get(&bn).copied()
    }

    pub fn card_image_urls(&self, idx: usize) -> (Option<String>, Option<String>) {
        let u = format_uuid(&self.uuids[idx]);
        if u.is_empty() {
            return (None, None);
        }
        let bytes = u.as_bytes();
        let a = bytes[0] as char;
        let b = bytes[1] as char;
        let front = format!("https://cards.scryfall.io/normal/front/{a}/{b}/{u}.jpg");
        let back = if self.flags[idx] & FLAG_HAS_BACK_IMAGE != 0 {
            Some(format!("https://cards.scryfall.io/normal/back/{a}/{b}/{u}.jpg"))
        } else {
            None
        };
        (Some(front), back)
    }
}
