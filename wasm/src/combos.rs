//! Local Commander Spellbook binary combo engine (`SLCB` v2) — ~1 ms deck & 2-card completion scans in WASM.

use crate::gaps::parse_decklist_text;
use crate::pack::Pack;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

pub const SLCB_MAGIC: &[u8; 4] = b"SLCB";
pub const SLCB_VERSION: u32 = 2;
const SLCB_HEADER_LEN: usize = 44;

pub const FLAG_HAS_TEMPLATE: u8 = 1 << 0;
pub const FLAG_HAS_NOTABLE_PREREQ: u8 = 1 << 1;
pub const FLAG_HAS_MUST_CMDR: u8 = 1 << 2;
pub const FLAG_HAS_QTY_GT1: u8 = 1 << 3;

const ONE_SHOT_BURST_CARDS: &[&str] = &[
    "windfall",
    "wheel of fortune",
    "wheel of misfortune",
    "wheel and deal",
    "peer into the abyss",
    "whispering madness",
    "echo of eons",
    "timetwister",
    "time spiral",
    "dark deal",
    "day's undoing",
    "teferi's ageless insight",
    "enter the infinite",
];

/// Classify a Spellbook result into `infinite_loop`, `near_infinite_loop`, `finite_burst`, `win_or_lock`, or `synergy`.
pub fn classify_combo_kind(result: &str, card_names: &[String]) -> &'static str {
    let rl = result.trim().to_ascii_lowercase();
    if rl.contains("win the game") || rl.contains("loses the game") || rl.contains("lock") {
        return "win_or_lock";
    }
    if rl.contains("near-infinite") {
        let has_burst = card_names.iter().any(|n| {
            let base = n.split(" // ").next().unwrap_or(n).trim().to_ascii_lowercase();
            ONE_SHOT_BURST_CARDS.contains(&base.as_str())
        });
        return if has_burst { "finite_burst" } else { "near_infinite_loop" };
    }
    if rl.contains("infinite") {
        return "infinite_loop";
    }
    "synergy"
}

fn bracket_str(code: u8) -> &'static str {
    match code {
        1 => "R",
        2 => "S",
        3 => "E",
        4 => "P",
        5 => "O",
        6 => "C",
        7 => "B",
        _ => "",
    }
}

pub struct ComboIndex {
    pub n_variants: usize,
    pub n_cards: usize,
    pub card_keys_sha12: String,
    pub snapshot_date: String,
    pub sb_card_ids: Vec<u32>,
    pub results: Vec<String>,
    pub n_pieces: Vec<u8>,
    pub flags: Vec<u8>,
    pub cmdr_bits: Vec<u8>,
    pub pops: Vec<u16>,
    pub salts_x100: Vec<u16>,
    pub rids: Vec<u16>,
    pub t0s: Vec<u16>,
    pub t1s: Vec<u16>,
    pub piece_cards: Vec<u16>,
}

#[derive(Debug, Serialize)]
pub struct ComboHitOut {
    pub id: String,
    pub url: String,
    pub cards: Vec<String>,
    pub n_cards: usize,
    pub result: String,
    pub combo_kind: &'static str,
    pub bracket_tag: String,
    pub popularity: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salt: Option<f64>,
    pub has_template: bool,
    pub has_notable_prereq: bool,
    pub state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_card: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DeckCombosReport {
    pub snapshot_date: String,
    pub n_variants_indexed: usize,
    pub present_count: usize,
    pub two_card_present_count: usize,
    pub conditional_count: usize,
    pub one_card_away_count: usize,
    pub two_card_completer_count: usize,
    pub present: Vec<ComboHitOut>,
    pub conditional: Vec<ComboHitOut>,
    pub one_card_away: Vec<ComboHitOut>,
}

struct SliceCursor<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> SliceCursor<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        let end = self.pos.checked_add(n).ok_or_else(|| "SLCB offset overflow".to_string())?;
        if end > self.buf.len() {
            return Err(format!("SLCB truncated at offset {} (needed {} bytes)", self.pos, n));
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
        let bytes = n.checked_mul(2).ok_or_else(|| "SLCB u16 vec overflow".to_string())?;
        let b = self.take(bytes)?;
        Ok(b.chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect())
    }

    fn read_u32_vec(&mut self, n: usize) -> Result<Vec<u32>, String> {
        let bytes = n.checked_mul(4).ok_or_else(|| "SLCB u32 vec overflow".to_string())?;
        let b = self.take(bytes)?;
        Ok(b.chunks_exact(4)
            .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect())
    }
}

impl ComboIndex {
    pub fn from_slcb_bytes(
        buf: &[u8],
        expected_n_cards: usize,
        expected_key_hash: &str,
    ) -> Result<Self, String> {
        if buf.len() < SLCB_HEADER_LEN {
            return Err(format!("SLCB buffer too small ({} bytes)", buf.len()));
        }
        if &buf[0..4] != SLCB_MAGIC {
            return Err("Invalid SLCB magic header".into());
        }
        let mut c = SliceCursor::new(buf);
        c.take(4)?;
        let version = c.read_u32()?;
        if version != SLCB_VERSION {
            return Err(format!("Unsupported SLCB version {version} (expected {SLCB_VERSION})"));
        }
        let n_variants = c.read_u32()? as usize;
        let n_cards = c.read_u32()? as usize;
        let n_results = c.read_u32()? as usize;
        let total_refs = c.read_u32()? as usize;
        let kh_raw = c.take(12)?;
        let snap_raw = c.take(8)?;

        if n_cards != expected_n_cards {
            return Err(format!(
                "Combo pack card count mismatch (got {n_cards}, expected {expected_n_cards})"
            ));
        }
        let card_keys_sha12 = std::str::from_utf8(kh_raw)
            .map_err(|_| "Invalid UTF-8 in SLCB card key hash".to_string())?
            .trim_end_matches('\0')
            .to_string();
        if !expected_key_hash.is_empty() && card_keys_sha12 != expected_key_hash {
            return Err(format!(
                "Combo pack alignment mismatch (combos={card_keys_sha12}, pack={expected_key_hash})"
            ));
        }
        let snap_str = std::str::from_utf8(snap_raw).unwrap_or("00000000").trim_end_matches('\0');
        let snapshot_date = if snap_str.len() == 8 && snap_str.is_ascii() && snap_str != "00000000" {
            format!("{}-{}-{}", &snap_str[0..4], &snap_str[4..6], &snap_str[6..8])
        } else {
            String::new()
        };

        let sb_card_ids = c.read_u32_vec(n_cards)?;

        let nr = c.read_u32()? as usize;
        if nr != n_results {
            return Err("SLCB results column mismatch".into());
        }
        let nr_plus1 = nr.checked_add(1).ok_or_else(|| "SLCB results count overflow".to_string())?;
        let total_str_bytes = c.read_u32()? as usize;
        let offsets = c.read_u32_vec(nr_plus1)?;
        let str_data = c.take(total_str_bytes)?;
        let mut results = Vec::with_capacity(nr);
        for i in 0..nr {
            let s = offsets[i] as usize;
            let e = offsets[i + 1] as usize;
            if s > e || e > total_str_bytes {
                return Err("SLCB corrupt result string offsets".into());
            }
            results.push(std::str::from_utf8(&str_data[s..e]).unwrap_or("").to_string());
        }

        let n_pieces = c.take(n_variants)?.to_vec();
        let flags = c.take(n_variants)?.to_vec();
        let cmdr_bits = c.take(n_variants)?.to_vec();
        let pops = c.read_u16_vec(n_variants)?;
        let salts_x100 = c.read_u16_vec(n_variants)?;
        let rids = c.read_u16_vec(n_variants)?;
        let t0s = c.read_u16_vec(n_variants)?;
        let t1s = c.read_u16_vec(n_variants)?;
        let piece_cards = c.read_u16_vec(total_refs)?;
        if c.pos != buf.len() {
            return Err(format!("SLCB trailing/mismatched bytes ({} != {})", c.pos, buf.len()));
        }

        // Validate piece counts (2..=8, matching builder) and bounds
        if n_pieces.iter().any(|&k| !(2..=8).contains(&k)) {
            return Err("SLCB piece count out of valid range (2..=8)".into());
        }
        let sum_pieces: usize = n_pieces.iter().map(|&k| k as usize).sum();
        if sum_pieces != total_refs {
            return Err(format!("SLCB piece sum ({sum_pieces}) != total_refs ({total_refs})"));
        }
        if piece_cards.iter().any(|&ci| (ci as usize) >= n_cards) {
            return Err("SLCB card index out of range".into());
        }
        if rids.iter().any(|&ri| (ri as usize) >= n_results) {
            return Err("SLCB result index out of range".into());
        }

        Ok(Self {
            n_variants,
            n_cards,
            card_keys_sha12,
            snapshot_date,
            sb_card_ids,
            results,
            n_pieces,
            flags,
            cmdr_bits,
            pops,
            salts_x100,
            rids,
            t0s,
            t1s,
            piece_cards,
        })
    }

    fn variant_id(&self, pieces: &[u16], tid0: u16, tid1: u16) -> String {
        let mut cids: Vec<u32> = pieces
            .iter()
            .map(|&ci| self.sb_card_ids[ci as usize])
            .filter(|&id| id > 0)
            .collect();
        cids.sort_unstable();
        let mut s = cids
            .iter()
            .map(u32::to_string)
            .collect::<Vec<_>>()
            .join("-");
        if tid0 > 0 {
            s.push_str(&format!("--{tid0}"));
        }
        if tid1 > 0 {
            s.push_str(&format!("--{tid1}"));
        }
        s
    }

    /// Fast bitset lookup: return `(two_card_completer_set, completer_to_partner_name)` for a deck.
    pub fn two_card_completers_for_deck(
        &self,
        pack: &Pack,
        deck_idxs: &HashSet<usize>,
        cmdr_idxs: &HashSet<usize>,
    ) -> (HashSet<usize>, HashMap<usize, Vec<String>>) {
        let byte_len = (self.n_cards + 7) >> 3;
        let mut deck_bits = vec![0u8; byte_len];
        let mut cmdr_bits = vec![0u8; byte_len];
        for &i in deck_idxs {
            if i < self.n_cards {
                deck_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        for &i in cmdr_idxs {
            if i < self.n_cards {
                cmdr_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        let has_bit = |bits: &[u8], idx: usize| -> bool { (bits[idx >> 3] & (1u8 << (idx & 7))) != 0 };

        let mut completers: HashSet<usize> = HashSet::new();
        let mut partners: HashMap<usize, Vec<String>> = HashMap::new();
        let mut pos = 0usize;
        for i in 0..self.n_variants {
            let k = self.n_pieces[i] as usize;
            let pieces = &self.piece_cards[pos..pos + k];
            pos += k;
            // Variants are sorted by `n_pieces ASC`, so once k > 2 we can stop immediately!
            if k > 2 {
                break;
            }
            if k != 2 {
                continue;
            }
            let fl = self.flags[i];
            if (fl & (FLAG_HAS_TEMPLATE | FLAG_HAS_QTY_GT1)) != 0 {
                continue;
            }
            let cm = self.cmdr_bits[i];
            let c0 = pieces[0] as usize;
            let c1 = pieces[1] as usize;
            let in0 = if (cm & 1) != 0 { has_bit(&cmdr_bits, c0) } else { has_bit(&deck_bits, c0) };
            let in1 = if (cm & 2) != 0 { has_bit(&cmdr_bits, c1) } else { has_bit(&deck_bits, c1) };
            if in0 && !in1 && (cm & 2) == 0 {
                completers.insert(c1);
                let list = partners.entry(c1).or_default();
                let p_name = pack.names.get(c0);
                if list.len() < 3 && !list.iter().any(|x| x == p_name) {
                    list.push(p_name.to_string());
                }
            } else if in1 && !in0 && (cm & 1) == 0 {
                completers.insert(c0);
                let list = partners.entry(c0).or_default();
                let p_name = pack.names.get(c1);
                if list.len() < 3 && !list.iter().any(|x| x == p_name) {
                    list.push(p_name.to_string());
                }
            }
        }
        (completers, partners)
    }

    /// Return ALL exact 1-card-away Spellbook combo completers (2+ card) against the full deck.
    pub fn all_one_away_completers_for_deck(
        &self,
        pack: &Pack,
        deck_idxs: &HashSet<usize>,
        cmdr_idxs: &HashSet<usize>,
    ) -> (HashSet<usize>, HashMap<usize, Vec<String>>) {
        let byte_len = (self.n_cards + 7) >> 3;
        let mut deck_bits = vec![0u8; byte_len];
        let mut cmdr_bits = vec![0u8; byte_len];
        for &i in deck_idxs {
            if i < self.n_cards {
                deck_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        for &i in cmdr_idxs {
            if i < self.n_cards {
                cmdr_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        let has_bit = |bits: &[u8], idx: usize| -> bool { (bits[idx >> 3] & (1u8 << (idx & 7))) != 0 };

        let mut completers: HashSet<usize> = HashSet::new();
        let mut partners: HashMap<usize, Vec<String>> = HashMap::new();
        let mut pos = 0usize;
        for i in 0..self.n_variants {
            let k = self.n_pieces[i] as usize;
            let pieces = &self.piece_cards[pos..pos + k];
            pos += k;
            let fl = self.flags[i];
            if (fl & (FLAG_HAS_TEMPLATE | FLAG_HAS_QTY_GT1)) != 0 {
                continue;
            }
            let cm = self.cmdr_bits[i];
            let mut missing = 0usize;
            let mut miss_idx = 0usize;
            let mut miss_needs_cmdr = false;
            for (j, &c_u16) in pieces.iter().enumerate() {
                let c = c_u16 as usize;
                let needs_cmdr = (cm & (1u8 << j)) != 0;
                let ok = if needs_cmdr { has_bit(&cmdr_bits, c) } else { has_bit(&deck_bits, c) };
                if !ok {
                    missing += 1;
                    miss_idx = c;
                    miss_needs_cmdr = needs_cmdr;
                    if missing > 1 {
                        break;
                    }
                }
            }
            if missing != 1 || miss_needs_cmdr {
                continue;
            }
            completers.insert(miss_idx);
            let list = partners.entry(miss_idx).or_default();
            let other: Vec<&str> = pieces
                .iter()
                .map(|&c| c as usize)
                .filter(|&c| c != miss_idx)
                .map(|c| pack.names.get(c))
                .collect();
            let label = other.join(" + ");
            if list.len() < 3 && !list.iter().any(|x| x == &label) {
                list.push(label);
            }
        }
        (completers, partners)
    }

    pub fn scan_deck_text(&self, pack: &Pack, deck_text: &str, limit: usize) -> Result<DeckCombosReport, String> {
        let parsed = parse_decklist_text(deck_text)?;
        let mut deck_idxs: HashSet<usize> = HashSet::new();
        let mut cmdr_idxs: HashSet<usize> = HashSet::new();
        let mut deck_ci: u8 = 0;
        let mut has_cmdr = false;
        for nm in &parsed.commanders {
            if let Some(i) = pack.lookup_card(nm) {
                deck_idxs.insert(i);
                cmdr_idxs.insert(i);
                deck_ci |= pack.ci_bits[i];
                has_cmdr = true;
            }
        }
        for (nm, _) in &parsed.mainboard {
            if let Some(i) = pack.lookup_card(nm) {
                deck_idxs.insert(i);
            }
        }

        let byte_len = (self.n_cards + 7) >> 3;
        let mut deck_bits = vec![0u8; byte_len];
        let mut cmdr_bits = vec![0u8; byte_len];
        for &i in &deck_idxs {
            if i < self.n_cards {
                deck_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        for &i in &cmdr_idxs {
            if i < self.n_cards {
                cmdr_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        let has_bit = |bits: &[u8], idx: usize| -> bool { (bits[idx >> 3] & (1u8 << (idx & 7))) != 0 };

        let mut present: Vec<ComboHitOut> = Vec::new();
        let mut conditional: Vec<ComboHitOut> = Vec::new();
        let mut one_card_away: Vec<ComboHitOut> = Vec::new();
        let mut present_count = 0usize;
        let mut two_card_present_count = 0usize;
        let mut conditional_count = 0usize;
        let mut one_card_away_count = 0usize;
        let mut two_card_completers: HashSet<usize> = HashSet::new();

        let mut pos = 0usize;
        for i in 0..self.n_variants {
            let k = self.n_pieces[i] as usize;
            let pieces = &self.piece_cards[pos..pos + k];
            pos += k;

            let fl = self.flags[i];
            if (fl & FLAG_HAS_QTY_GT1) != 0 {
                continue;
            }
            let cm = self.cmdr_bits[i];
            let mut missing = 0usize;
            let mut miss_idx = 0usize;
            let mut miss_needs_cmdr = false;
            for (j, &c_u16) in pieces.iter().enumerate() {
                let c = c_u16 as usize;
                let needs_cmdr = (cm & (1u8 << j)) != 0;
                let ok = if needs_cmdr { has_bit(&cmdr_bits, c) } else { has_bit(&deck_bits, c) };
                if !ok {
                    missing += 1;
                    miss_idx = c;
                    miss_needs_cmdr = needs_cmdr;
                    if missing > 1 {
                        break;
                    }
                }
            }
            if missing > 1 {
                continue;
            }

            // For one-card-away suggestions, filter out cards illegal in the deck's color identity or requiring a new commander
            if missing == 1 {
                if miss_needs_cmdr {
                    continue;
                }
                if has_cmdr && (pack.ci_bits[miss_idx] & !deck_ci) != 0 {
                    continue;
                }
            }

            let has_tpl = (fl & FLAG_HAS_TEMPLATE) != 0;
            let make_hit = |state: &'static str, missing_card: Option<String>| -> ComboHitOut {
                let vid = self.variant_id(pieces, self.t0s[i], self.t1s[i]);
                let url = if vid.is_empty() {
                    String::new()
                } else {
                    format!("https://commanderspellbook.com/combo/{vid}/")
                };
                let sx = self.salts_x100[i];
                let card_list: Vec<String> = pieces
                    .iter()
                    .map(|&ci| pack.names.get(ci as usize).to_string())
                    .collect();
                let res_str = self.results[self.rids[i] as usize].clone();
                let combo_kind = classify_combo_kind(&res_str, &card_list);
                ComboHitOut {
                    id: vid,
                    url,
                    cards: card_list,
                    n_cards: k,
                    result: res_str,
                    combo_kind,
                    bracket_tag: bracket_str((fl >> 4) & 0x0F).to_string(),
                    popularity: self.pops[i],
                    salt: if sx > 0 { Some((sx as f64) / 100.0) } else { None },
                    has_template: has_tpl,
                    has_notable_prereq: (fl & FLAG_HAS_NOTABLE_PREREQ) != 0,
                    state,
                    missing_card,
                }
            };

            if missing == 0 {
                if has_tpl {
                    conditional_count += 1;
                    if conditional.len() < limit {
                        conditional.push(make_hit("conditional", None));
                    }
                } else {
                    present_count += 1;
                    if k == 2 {
                        two_card_present_count += 1;
                    }
                    if present.len() < limit {
                        present.push(make_hit("present", None));
                    }
                }
            } else if !has_tpl {
                one_card_away_count += 1;
                if k == 2 {
                    two_card_completers.insert(miss_idx);
                }
                if one_card_away.len() < limit {
                    one_card_away.push(make_hit("one_card_away", Some(pack.names.get(miss_idx).to_string())));
                }
            }
        }

        Ok(DeckCombosReport {
            snapshot_date: self.snapshot_date.clone(),
            n_variants_indexed: self.n_variants,
            present_count,
            two_card_present_count,
            conditional_count,
            one_card_away_count,
            two_card_completer_count: two_card_completers.len(),
            present,
            conditional,
            one_card_away,
        })
    }

    /// Full, untruncated scan returning exact bracket-relevant 2-card combo evidence for `gaps::analyze_gaps`.
    pub fn summarize_bracket_combos(
        &self,
        pack: &Pack,
        deck_idxs: &[usize],
        cmdr_idxs: &[usize],
    ) -> ComboBracketSummary {
        let byte_len = (self.n_cards + 7) >> 3;
        let mut deck_bits = vec![0u8; byte_len];
        let mut cmdr_bits = vec![0u8; byte_len];
        for &i in deck_idxs {
            if i < self.n_cards {
                deck_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        for &i in cmdr_idxs {
            if i < self.n_cards {
                cmdr_bits[i >> 3] |= 1u8 << (i & 7);
            }
        }
        let has_bit = |bits: &[u8], idx: usize| -> bool { (bits[idx >> 3] & (1u8 << (idx & 7))) != 0 };

        let mut two_card_present_count = 0usize;
        let mut two_card_combos: Vec<String> = Vec::new();
        let mut late_two_card_count = 0usize;
        let mut late_two_card_combos: Vec<String> = Vec::new();
        let mut pos = 0usize;
        for i in 0..self.n_variants {
            let k = self.n_pieces[i] as usize;
            let pieces = &self.piece_cards[pos..pos + k];
            pos += k;
            if k != 2 {
                continue;
            }
            let fl = self.flags[i];
            if (fl & FLAG_HAS_QTY_GT1) != 0 || (fl & FLAG_HAS_TEMPLATE) != 0 {
                continue;
            }
            let cm = self.cmdr_bits[i];
            let mut ok = true;
            for (j, &c_u16) in pieces.iter().enumerate() {
                let c = c_u16 as usize;
                let needs_cmdr = (cm & (1u8 << j)) != 0;
                if !(if needs_cmdr { has_bit(&cmdr_bits, c) } else { has_bit(&deck_bits, c) }) {
                    ok = false;
                    break;
                }
            }
            if !ok {
                continue;
            }
            let a = pack.names.get(pieces[0] as usize);
            let b = pack.names.get(pieces[1] as usize);
            let res = self.results.get(self.rids[i] as usize).map(String::as_str).unwrap_or("");
            let card_names = vec![a.to_string(), b.to_string()];
            let kind = classify_combo_kind(res, &card_names);
            // Non-infinite synergies & bounded one-shot bursts are not 2-card infinite game-ending combos
            if matches!(kind, "synergy" | "finite_burst") {
                continue;
            }
            let label = if res.is_empty() {
                format!("{a} + {b}")
            } else {
                format!("{a} + {b} ({res})")
            };
            let btag = bracket_str((fl >> 4) & 0x0F);
            // Spellbook "S" (Spicy) & "C" (Core) denote late-game 2-card combos allowed in Bracket 3 (Clash)
            if matches!(btag, "S" | "C") {
                late_two_card_count += 1;
                if late_two_card_combos.len() < 4 {
                    late_two_card_combos.push(label);
                }
            } else {
                two_card_present_count += 1;
                if two_card_combos.len() < 4 {
                    two_card_combos.push(label);
                }
            }
        }
        ComboBracketSummary {
            two_card_present_count,
            two_card_combos,
            late_two_card_count,
            late_two_card_combos,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ComboBracketSummary {
    pub two_card_present_count: usize,
    pub two_card_combos: Vec<String>,
    pub late_two_card_count: usize,
    pub late_two_card_combos: Vec<String>,
}
