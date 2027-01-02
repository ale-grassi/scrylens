//! Universal Commander decklist parser, CR 702.124 commander validator, and role/gap analyzer.

use crate::combos::ComboIndex;
use crate::pack::{
    base_name, format_ci, Pack, FLAG_GC, FLAG_IS_LAND, FLAG_MDFC_LAND, FLAG_SINGLE_CMDR,
    ROLE_EFF_FOUR_DROP, ROLE_OPP_DRAW_TRIGGER, ROLE_OWN_DRAW_BOARD, ROLE_OWN_DRAW_DAMAGE,
    ROLE_PHASING, ROLE_RELENTLESS, ROLE_SELF_LIFE_LOSS, ROLE_STACK_COUNTER, TRIG_CHOOSE_BG,
    TRIG_DOCTORS_COMPANION, TRIG_GENERIC_PARTNER, TRIG_IS_DOCTOR, TRIG_LEGENDARY_BG,
};

const MAX_CARD_QTY: usize = 100;
const MAX_DECK_BYTES: usize = 65_536;
const MAX_DECK_LINES: usize = 1_000;
const MAX_DECK_CARDS: usize = 500;

/// Lightweight oracle-text fallback for Mass Land Denial on freshly spoiled cards not yet tagged on Scryfall.
fn is_oracle_mld_fallback(oracle: &str) -> bool {
    let ol = oracle.to_ascii_lowercase();
    ol.contains("destroy all lands")
        || ol.contains("exile all lands")
        || ol.contains("nonbasic lands are mountains")
        || ol.contains("nonbasic lands are plains")
        || ol.contains("nonbasic lands are islands")
        || ol.contains("nonbasic lands are swamps")
        || ol.contains("nonbasic lands are forests")
        || (ol.contains("lands don't untap during their controllers' untap steps") && !ol.contains("target land"))
}

/// Lightweight oracle-text fallback for extra-turn spells on freshly spoiled cards not yet tagged on Scryfall.
fn is_oracle_extra_turn_fallback(oracle: &str) -> bool {
    let ol = oracle.to_ascii_lowercase();
    ol.contains("take an extra turn after this one") || ol.contains("takes an extra turn after this one")
}

/// Official December 14, 2026 Commander Brackets Permanent Fast Mana Game Changers (12 cards).
/// Sol Ring is intentionally excluded per Wizards of the Coast guidelines.
pub fn is_permanent_fast_mana_gc(name: &str) -> bool {
    matches!(
        base_name(name).to_ascii_lowercase().as_str(),
        "ancient tomb"
            | "chrome mox"
            | "gaea's cradle"
            | "gemstone caverns"
            | "grim monolith"
            | "lion's eye diamond"
            | "mana vault"
            | "mishra's workshop"
            | "mox amber"
            | "mox diamond"
            | "mox opal"
            | "serra's sanctum"
    )
}
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct ParsedDeck {
    pub commanders: Vec<String>,
    pub mainboard: Vec<(String, String)>,
}

fn clean_card_name(raw: &str) -> (String, bool) {
    let mut s = raw.trim();
    let mut is_cmdr = false;
    if let Some(pos) = s.find(" #") {
        let tail = s[pos + 2..].trim();
        if tail.to_ascii_lowercase().starts_with("!commander") {
            is_cmdr = true;
        }
        s = s[..pos].trim();
    }
    if let Some(tail) = s.get(s.len().saturating_sub(6)..) {
        if tail.eq_ignore_ascii_case("*cmdr*") {
            is_cmdr = true;
            s = s[..s.len() - 6].trim();
        }
    }
    if let Some((before, _)) = s.split_once('|') {
        s = before.trim();
        if let Some(stripped) = s.strip_suffix('+') {
            s = stripped.trim();
        }
    }
    // Strip trailing foil markers (*F*, *E*) and MTGA `(SET) 123` or `(SET)`
    loop {
        let trimmed = s.trim_end();
        if trimmed.ends_with('*') {
            if let Some(open) = trimmed[..trimmed.len() - 1].rfind(" *") {
                s = trimmed[..open].trim_end();
                continue;
            }
        }
        break;
    }
    // Strip `(SET) [collector]` at end
    if let Some(open) = s.rfind(" (") {
        let tail = &s[open + 2..];
        if let Some(close) = tail.find(')') {
            let set_code = &tail[..close];
            let after = tail[close + 1..].trim();
            let set_ok = (2..=6).contains(&set_code.len()) && set_code.chars().all(|c| c.is_ascii_alphanumeric());
            let after_ok = after.is_empty()
                || after.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '★' | '†'));
            if set_ok && after_ok {
                s = s[..open].trim();
            }
        }
    }
    (s.to_string(), is_cmdr)
}

fn parse_qty_prefix(line: &str) -> Option<(usize, &str)> {
    let b = line.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let qty: usize = line[..i].parse().ok()?;
    let mut rest = &line[i..];
    if rest.starts_with('x') || rest.starts_with('X') {
        rest = &rest[1..];
    }
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    Some((qty, rest.trim()))
}

fn is_section_header(line: &str) -> Option<&'static str> {
    let s = line.strip_prefix("//").unwrap_or(line).trim();
    let s = s.trim_end_matches(':').trim();
    let base = if let Some(p) = s.find('(') {
        if s.ends_with(')') {
            s[..p].trim()
        } else {
            s
        }
    } else {
        s
    };
    match base.to_ascii_lowercase().as_str() {
        "commander" | "commanders" => Some("commander"),
        "deck" | "main" | "mainboard" | "maindeck" => Some("main"),
        "about" | "sideboard" | "maybeboard" | "considering" | "tokens" | "companion" | "metadata" => Some("skip"),
        _ => None,
    }
}

pub fn parse_decklist_text(text: &str) -> Result<ParsedDeck, String> {
    if text.len() > MAX_DECK_BYTES {
        return Err(format!(
            "Decklist exceeds maximum size of {} bytes (got {} bytes)",
            MAX_DECK_BYTES,
            text.len()
        ));
    }
    let cleaned = text.trim_start_matches('\u{feff}');
    let mut commanders = Vec::new();
    let mut mainboard = Vec::new();
    let mut section = "main";
    let mut saw_forge = false;
    let mut cmdr_in_sec = false;
    let mut skipped_in_sec = false;
    let mut post_skip_cards: Vec<String> = Vec::new();
    let mut saw_blank_in_main = false;
    let mut main_block_start = 0usize;
    let mut total_expanded = 0usize;
    let mut line_count = 0usize;

    for raw_line in cleaned.lines() {
        line_count += 1;
        if line_count > MAX_DECK_LINES {
            return Err(format!("Decklist exceeds maximum of {MAX_DECK_LINES} lines"));
        }
        let line = raw_line.trim();
        if line.is_empty() {
            if section == "commander" && cmdr_in_sec && !saw_forge {
                section = "main";
                cmdr_in_sec = false;
            } else if section == "skip" && skipped_in_sec && !saw_forge {
                section = "post_skip";
                skipped_in_sec = false;
                post_skip_cards.clear();
            } else if section == "post_skip" && !post_skip_cards.is_empty() {
                post_skip_cards.clear();
            } else if section == "main" && !mainboard.is_empty() && !saw_forge {
                saw_blank_in_main = true;
                main_block_start = mainboard.len();
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') && line.len() > 2 {
            let sec = line[1..line.len() - 1].trim().to_ascii_lowercase();
            saw_forge = true;
            cmdr_in_sec = false;
            skipped_in_sec = false;
            post_skip_cards.clear();
            section = match sec.as_str() {
                "commander" | "commanders" => "commander",
                "main" | "mainboard" | "deck" | "creatures" | "creature" | "artifacts" | "artifact"
                | "enchantments" | "enchantment" | "instants" | "instant" | "sorceries" | "sorcery"
                | "planeswalkers" | "planeswalker" | "lands" | "land" | "battles" | "battle" | "spells" => "main",
                _ => "skip",
            };
            continue;
        }
        if let Some(sec) = is_section_header(line) {
            section = sec;
            cmdr_in_sec = false;
            skipped_in_sec = false;
            post_skip_cards.clear();
            continue;
        }
        if line.starts_with("//") {
            continue;
        }
        if section == "skip" {
            skipped_in_sec = true;
            continue;
        }
        let low_start = line.to_ascii_lowercase();
        if low_start.starts_with("sb:") || low_start.starts_with("sideboard:") {
            continue;
        }
        if saw_forge && line.contains('=') && parse_qty_prefix(line).is_none() {
            continue;
        }
        if section == "post_skip" {
            if let Some((qty, rest)) = parse_qty_prefix(line) {
                if (1..=MAX_CARD_QTY).contains(&qty) {
                    if total_expanded.saturating_add(qty) > MAX_DECK_CARDS {
                        return Err(format!("Decklist exceeds maximum of {MAX_DECK_CARDS} total cards"));
                    }
                    total_expanded += qty;
                    let (name, _) = clean_card_name(rest);
                    for _ in 0..qty {
                        post_skip_cards.push(name.clone());
                    }
                }
            }
            continue;
        }

        if let Some((qty, rest)) = parse_qty_prefix(line) {
            if qty == 0 || qty > MAX_CARD_QTY {
                return Err(format!("Invalid card quantity {qty} (must be between 1 and {MAX_CARD_QTY})"));
            }
            if total_expanded.saturating_add(qty) > MAX_DECK_CARDS {
                return Err(format!("Decklist exceeds maximum of {MAX_DECK_CARDS} total cards"));
            }
            // Check Archidekt `[Category] (^label^)? (#tag)?`
            let mut rest_no_hash = rest;
            if let Some(hpos) = rest.rfind(" #") {
                // Ensure `#` is not inside `^...^`
                let after_h = &rest[hpos..];
                if !after_h.contains('^') {
                    rest_no_hash = rest[..hpos].trim_end();
                }
            }
            let rest_no_caret = if rest_no_hash.ends_with('^') {
                if let Some(cpos) = rest_no_hash[..rest_no_hash.len() - 1].rfind(" ^") {
                    rest_no_hash[..cpos].trim_end()
                } else {
                    rest_no_hash
                }
            } else {
                rest_no_hash
            };

            if rest_no_caret.ends_with(']') {
                if let Some(bpos) = rest_no_caret.rfind(" [") {
                    let card_part = &rest_no_caret[..bpos];
                    let cat = rest_no_caret[bpos + 2..rest_no_caret.len() - 1].trim();
                    let (name, inline_cmdr) = clean_card_name(card_part);
                    let parts: Vec<String> = cat.split(',').map(|p| p.trim().to_ascii_lowercase()).collect();
                    let is_cmdr_cat = parts
                        .iter()
                        .any(|p| p == "commander" || p == "commanders" || p.starts_with("commander{"));
                    let is_skip_cat = parts.iter().any(|p| p.contains("maybeboard") || p.contains("sideboard"));
                    if is_skip_cat && !is_cmdr_cat {
                        continue;
                    }
                    total_expanded += qty;
                    for _ in 0..qty {
                        if inline_cmdr || is_cmdr_cat || section == "commander" {
                            commanders.push(name.clone());
                            if section == "commander" {
                                cmdr_in_sec = true;
                            }
                        } else {
                            mainboard.push((name.clone(), cat.to_string()));
                        }
                    }
                    continue;
                }
            }

            let (name, inline_cmdr) = clean_card_name(rest);
            total_expanded += qty;
            for _ in 0..qty {
                if inline_cmdr || section == "commander" {
                    commanders.push(name.clone());
                    if section == "commander" {
                        cmdr_in_sec = true;
                    }
                } else {
                    mainboard.push((name.clone(), "Main".to_string()));
                }
            }
            continue;
        }
        return Err(format!("Unparseable decklist line: '{line}'"));
    }

    // Moxfield fallback: promote trailing 1-2 unique card block as Commander(s) when no explicit Commander header was present
    if commanders.is_empty() && !mainboard.is_empty() {
        let uniq_ps: HashSet<&str> = post_skip_cards.iter().map(String::as_str).collect();
        if (1..=2).contains(&post_skip_cards.len()) && uniq_ps.len() == post_skip_cards.len() {
            commanders.extend(post_skip_cards);
        } else if saw_blank_in_main && mainboard.len() >= 50 {
            let tail = &mainboard[main_block_start..];
            let uniq_tail: HashSet<&str> = tail.iter().map(|(nm, _)| nm.as_str()).collect();
            if (1..=2).contains(&tail.len()) && uniq_tail.len() == tail.len() {
                for (nm, _) in mainboard.drain(main_block_start..) {
                    commanders.push(nm);
                }
            }
        }
    }

    Ok(ParsedDeck { commanders, mainboard })
}

fn partner_variants_from_oracle(oracle: &str) -> (Vec<String>, Vec<String>) {
    let mut variants = Vec::new();
    let mut partner_with = Vec::new();
    for raw_ln in oracle.lines() {
        // Strip parenthetical reminder text
        let mut clean = String::with_capacity(raw_ln.len());
        let mut depth = 0u32;
        for ch in raw_ln.chars() {
            match ch {
                '(' => depth += 1,
                ')' => depth = depth.saturating_sub(1),
                _ if depth == 0 => clean.push(ch),
                _ => {}
            }
        }
        for seg in clean.split(',').map(str::trim) {
            let low = seg.to_ascii_lowercase();
            if low == "friends forever" {
                variants.push("friends forever".to_string());
            } else if let Some(rest) = low.strip_prefix("partner with ") {
                partner_with.push(rest.trim().trim_end_matches('.').to_string());
            } else if let Some(rest) = low
                .strip_prefix("partner—")
                .or_else(|| low.strip_prefix("partner–"))
                .or_else(|| low.strip_prefix("partner-"))
                .or_else(|| low.strip_prefix("partner -"))
            {
                let v = rest.split_whitespace().collect::<Vec<_>>().join(" ");
                if !v.is_empty() {
                    variants.push(v);
                }
            }
        }
    }
    (variants, partner_with)
}

pub fn validate_commanders(pack: &Pack, cmdr_idxs: &[usize], raw_cmdrs: &[String]) -> Vec<String> {
    if raw_cmdrs.is_empty() {
        return vec!["no commander found".to_string()];
    }
    if raw_cmdrs.len() > 2 {
        return vec![format!("too many commanders ({})", raw_cmdrs.len())];
    }
    if cmdr_idxs.len() != raw_cmdrs.len() {
        return vec![];
    }
    if cmdr_idxs.len() == 1 {
        let i = cmdr_idxs[0];
        if pack.flags[i] & FLAG_SINGLE_CMDR == 0 {
            return vec![format!("ineligible commander: {}", pack.names.get(i))];
        }
        return vec![];
    }

    let a = cmdr_idxs[0];
    let b = cmdr_idxs[1];
    if a == b {
        return vec![format!("duplicate commander: {}", pack.names.get(a))];
    }
    let ea = pack.flags[a] & FLAG_SINGLE_CMDR != 0;
    let eb = pack.flags[b] & FLAG_SINGLE_CMDR != 0;
    let ta = pack.trig_bits[a];
    let tb = pack.trig_bits[b];

    if ea && eb && (ta & TRIG_GENERIC_PARTNER != 0) && (tb & TRIG_GENERIC_PARTNER != 0) {
        return vec![];
    }
    let (va, pwa) = partner_variants_from_oracle(pack.oracles.get(a));
    let (vb, pwb) = partner_variants_from_oracle(pack.oracles.get(b));
    if ea && eb && va.iter().any(|x| vb.contains(x)) {
        return vec![];
    }
    let na = pack.names.get(a).to_ascii_lowercase();
    let nb = pack.names.get(b).to_ascii_lowercase();
    if ea && eb && pwa.contains(&nb) && pwb.contains(&na) {
        return vec![];
    }
    if (ea && (ta & TRIG_CHOOSE_BG != 0) && (tb & TRIG_LEGENDARY_BG != 0))
        || (eb && (tb & TRIG_CHOOSE_BG != 0) && (ta & TRIG_LEGENDARY_BG != 0))
    {
        return vec![];
    }
    if (ea && (ta & TRIG_DOCTORS_COMPANION != 0) && (tb & TRIG_IS_DOCTOR != 0))
        || (eb && (tb & TRIG_DOCTORS_COMPANION != 0) && (ta & TRIG_IS_DOCTOR != 0))
    {
        return vec![];
    }

    vec![format!(
        "invalid commander pairing: {} + {}",
        pack.names.get(a),
        pack.names.get(b)
    )]
}

#[derive(Debug, Serialize)]
pub struct GapComposition {
    pub total: usize,
    pub resolved: usize,
    pub lands: usize,
    pub mdfc_lands: usize,
    pub untapped_lands: usize,
    pub conditional_lands: usize,
    pub always_tapped_lands: usize,
    pub creatures: usize,
    pub noncreatures: usize,
    pub type_counts: BTreeMap<String, usize>,
    pub effective_four_drops: usize,
    pub color_counts: BTreeMap<String, usize>,
    pub mana_pips: BTreeMap<String, usize>,
    pub mana_sources: BTreeMap<String, usize>,
    pub land_sources: BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tokens_needed: Vec<String>,
    pub total_price_usd: f64,
    pub total_price_eur: f64,
    pub priced_cards: usize,
    pub avg_mv_nonland: f64,
    pub curve: BTreeMap<String, usize>,
    pub game_changers_count: usize,
    pub game_changers: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct GapQuerySpec {
    pub mode: String,
    pub tags_all: Option<Vec<String>>,
    pub any_tag_groups: Option<Vec<Vec<String>>>,
    pub card_types: Option<Vec<String>>,
    pub mv_max: Option<f32>,
    pub ci: String,
    pub no_gc: bool,
    pub exclude_lands: bool,
    pub for_deck: bool,
}

#[derive(Debug, Serialize)]
pub struct GapFinding {
    pub id: String,
    pub severity: String,
    pub summary: String,
    pub query: Option<GapQuerySpec>,
}

#[derive(Debug, Serialize)]
pub struct TagCount {
    pub tag: String,
    pub count: usize,
}

#[derive(Debug, Serialize)]
pub struct BracketEstimate {
    pub level: u8,
    pub label: String,
    pub game_changers: Vec<String>,
    pub fast_mana_game_changers: Vec<String>,
    pub mass_land_denial: Vec<String>,
    pub extra_turns: Vec<String>,
    pub nonland_tutors: Vec<String>,
    pub two_card_combos_count: usize,
    pub two_card_combos: Vec<String>,
    #[serde(default, skip_serializing_if = "is_zero_usize")]
    pub late_two_card_combos_count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub late_two_card_combos: Vec<String>,
    pub combos_checked: bool,
    pub reasons: Vec<String>,
}

fn is_zero_usize(v: &usize) -> bool {
    *v == 0
}

#[derive(Debug, Serialize)]
pub struct GapReportOut {
    pub commanders: Vec<String>,
    pub color_identity: String,
    pub missing_from_oracle: Vec<String>,
    pub legality_issues: Vec<String>,
    pub bracket: BracketEstimate,
    pub composition: GapComposition,
    pub role_counts: BTreeMap<String, usize>,
    pub roles: BTreeMap<String, Vec<String>>,
    pub top_functional_tags: Vec<TagCount>,
    pub gaps: Vec<GapFinding>,
}

pub fn analyze_gaps(pack: &Pack, combos: Option<&ComboIndex>, deck_text: &str) -> Result<GapReportOut, String> {
    let parsed = parse_decklist_text(deck_text)?;
    let mut missing = Vec::new();
    let mut legality = Vec::new();
    let mut add_issue = |msg: String| {
        if !legality.contains(&msg) {
            legality.push(msg);
        }
    };

    let lookup_nonlegal_ci = |nm: &str| -> Option<u8> {
        pack.nonlegal_ci
            .get(&nm.trim().to_lowercase())
            .or_else(|| pack.nonlegal_ci.get(&base_name(nm).to_lowercase()))
            .copied()
    };

    let mut cmdr_idxs = Vec::new();
    let mut ci_mask = 0u8;
    let mut had_any_cmdr_card = false;
    for nm in &parsed.commanders {
        if let Some(i) = pack.lookup_card(nm) {
            cmdr_idxs.push(i);
            ci_mask |= pack.ci_bits[i];
            had_any_cmdr_card = true;
        } else if let Some(cb) = lookup_nonlegal_ci(nm) {
            ci_mask |= cb;
            had_any_cmdr_card = true;
            add_issue(format!("not Commander-legal: {nm}"));
        } else {
            missing.push(nm.clone());
        }
    }
    let ci_str = format_ci(ci_mask);

    let mut main_idxs = Vec::new();
    for (nm, _cat) in &parsed.mainboard {
        if let Some(i) = pack.lookup_card(nm) {
            main_idxs.push(i);
        } else if lookup_nonlegal_ci(nm).is_some() {
            add_issue(format!("not Commander-legal: {nm}"));
        } else {
            missing.push(nm.clone());
        }
    }

    for iss in validate_commanders(pack, &cmdr_idxs, &parsed.commanders) {
        add_issue(iss);
    }
    let total_submitted = parsed.commanders.len() + parsed.mainboard.len();
    if total_submitted != 100 {
        add_issue(format!("deck has {total_submitted} cards (Commander requires 100)"));
    }

    let mut all_idxs = cmdr_idxs.clone();
    all_idxs.extend_from_slice(&main_idxs);

    let mut counts: HashMap<usize, usize> = HashMap::new();
    for &i in &all_idxs {
        *counts.entry(i).or_insert(0) += 1;
        if had_any_cmdr_card && (pack.ci_bits[i] & !ci_mask) != 0 {
            add_issue(format!("outside commander color identity ({ci_str}): {}", pack.names.get(i)));
        }
    }
    let mut dup_list: Vec<(String, usize)> = counts
        .iter()
        .filter(|&(&i, &cnt)| cnt > 1 && (pack.role_bits[i] & ROLE_RELENTLESS == 0))
        .map(|(&i, &cnt)| (pack.names.get(i).to_string(), cnt))
        .collect();
    dup_list.sort_by(|a, b| a.0.cmp(&b.0));
    for (nm, cnt) in dup_list {
        add_issue(format!("duplicate non-basic card ({cnt}x): {nm}"));
    }

    // Composition & curve
    let mut lands = 0usize;
    let mut mdfc_lands = 0usize;
    let mut untapped_lands = 0usize;
    let mut conditional_lands = 0usize;
    let mut always_tapped_lands = 0usize;
    let mut creatures = 0usize;
    let mut noncreatures = 0usize;
    let mut type_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut eff_4 = 0usize;
    let mut mvs: Vec<f64> = Vec::new();
    let mut curve: BTreeMap<String, usize> = ["0-1", "2", "3", "4", "5", "6+"]
        .into_iter()
        .map(|k| (k.to_string(), 0))
        .collect();
    let mut color_counts: BTreeMap<String, usize> = ["W", "U", "B", "R", "G"]
        .into_iter()
        .map(|k| (k.to_string(), 0))
        .collect();
    let mut gcs = Vec::new();
    let mut fast_mana_gcs = Vec::new();
    let mut mana_pips_x2: BTreeMap<String, usize> = BTreeMap::new();
    let mut mana_sources: BTreeMap<String, usize> = BTreeMap::new();
    let mut land_sources: BTreeMap<String, usize> = BTreeMap::new();
    let mut tokens_seen: HashSet<String> = HashSet::new();
    let mut tokens_needed: Vec<String> = Vec::new();
    let mut total_usd_cents: u64 = 0;
    let mut total_eur_cents: u64 = 0;
    let mut priced_cards: usize = 0;

    // Hybrid-aware & DFC-aware mana pip counter (scaled x2 so {W/U} adds 0.5 per color instead of double-counting)
    let count_pips = |cost: &str, pips_x2: &mut BTreeMap<String, usize>| {
        for face in cost.split(" // ") {
            let bytes = face.as_bytes();
            let mut pos = 0usize;
            while pos < bytes.len() {
                if bytes[pos] == b'{' {
                    if let Some(end_rel) = face[pos + 1..].find('}') {
                        let sym = &face[pos + 1..pos + 1 + end_rel];
                        let is_hybrid = sym.contains('/');
                        let weight = if is_hybrid { 1usize } else { 2usize };
                        for ch in sym.chars() {
                            match ch {
                                'W' | 'U' | 'B' | 'R' | 'G' => {
                                    *pips_x2.entry(ch.to_string()).or_insert(0) += weight;
                                }
                                _ => {}
                            }
                        }
                        pos = pos + 2 + end_rel;
                        continue;
                    }
                }
                pos += 1;
            }
        }
    };

    let classify_land_etb = |oracle: &str| -> u8 {
        // 0 = untapped, 1 = conditional tapped (shock/check/bond/fast/slow/verge/tango), 2 = always tapped
        let ol = oracle.to_ascii_lowercase();
        let mentions_tapped = ol.contains("enters tapped") || ol.contains("enters the battlefield tapped");
        if !mentions_tapped {
            return 0;
        }
        let is_cond = ol.contains("unless")
            || ol.contains("you may pay")
            || ol.contains("you may reveal")
            || ol.contains("if you control")
            || ol.contains("if you have")
            || ol.contains("enters tapped unless");
        if is_cond { 1 } else { 2 }
    };

    let extract_tokens = |oracle: &str, seen: &mut HashSet<String>, out: &mut Vec<String>| {
        let ol = oracle.to_ascii_lowercase();
        let mut start = 0usize;
        while let Some(pos) = ol[start..].find("create ") {
            let abs = start + pos;
            let rest = &oracle[abs..];
            let end_clause = rest.find(['.', '\n']).unwrap_or(rest.len());
            let clause = &rest[..end_clause];
            let cl_low = clause.to_ascii_lowercase();
            if let Some(tpos) = cl_low.find(" token") {
                let raw = clause[..tpos].trim();
                // Strip leading "create a/an/two/three/X/that many"
                let stripped = raw
                    .strip_prefix("Create ")
                    .or_else(|| raw.strip_prefix("create "))
                    .unwrap_or(raw)
                    .trim();
                let mut clean = stripped;
                for pfx in [
                    "a ", "an ", "one ", "two ", "three ", "four ", "five ", "six ",
                    "X ", "x ", "that many ", "tapped ", "untapped ", "attacking ",
                ] {
                    if let Some(next) = clean.strip_prefix(pfx) {
                        clean = next.trim();
                    }
                }
                let key = clean.to_ascii_lowercase();
                let is_junk = key.is_empty()
                    || matches!(key.as_str(), "tapped" | "untapped" | "attacking" | "blocking" | "copy" | "creature" | "artifact")
                    || key.starts_with("copy of")
                    || key.starts_with("token");
                if clean.len() >= 3 && clean.len() <= 56 && !is_junk {
                    if seen.insert(key) {
                        out.push(clean.to_string());
                    }
                }
            }
            start = abs + 7;
        }
    };

    for &i in &all_idxs {
        let nm = pack.names.get(i);
        let usd = pack.price_usd_cents.get(i).copied().unwrap_or(0);
        let eur = pack.price_eur_cents.get(i).copied().unwrap_or(0);
        if usd > 0 || eur > 0 {
            priced_cards += 1;
            total_usd_cents += usd as u64;
            total_eur_cents += eur as u64;
        }
        if pack.flags[i] & FLAG_IS_LAND == 0 {
            count_pips(pack.mana_costs.get(i), &mut mana_pips_x2);
        }
        extract_tokens(pack.oracles.get(i), &mut tokens_seen, &mut tokens_needed);

        let is_land_or_mdfc = (pack.flags[i] & (FLAG_IS_LAND | FLAG_MDFC_LAND)) != 0;
        let pm_raw = pack.produced_mana_bits.get(i).copied().unwrap_or(0);
        let pm_eff = if pm_raw != 0 {
            pm_raw
        } else if is_land_or_mdfc {
            pack.ci_bits[i]
        } else {
            0
        };
        if pm_eff != 0 {
            // Mask WUBRG sources by deck color identity (so Command Tower / Arcane Signet count for your deck's colors)
            let colored = if ci_mask != 0 { pm_eff & ci_mask } else { pm_eff & 0b11111 };
            for (bit, label) in [(1u8, "W"), (2, "U"), (4, "B"), (8, "R"), (16, "G")] {
                if colored & bit != 0 {
                    *mana_sources.entry(label.to_string()).or_insert(0) += 1;
                    if is_land_or_mdfc {
                        *land_sources.entry(label.to_string()).or_insert(0) += 1;
                    }
                }
            }
            if pm_eff & 32 != 0 {
                *mana_sources.entry("C".to_string()).or_insert(0) += 1;
                if is_land_or_mdfc {
                    *land_sources.entry("C".to_string()).or_insert(0) += 1;
                }
            }
        }
        if pack.flags[i] & FLAG_GC != 0 || is_permanent_fast_mana_gc(nm) {
            let owned = nm.to_string();
            if !gcs.contains(&owned) {
                gcs.push(owned.clone());
            }
            if is_permanent_fast_mana_gc(nm) && !fast_mana_gcs.contains(&owned) {
                fast_mana_gcs.push(owned);
            }
        }
    }
    let mana_pips: BTreeMap<String, usize> = mana_pips_x2
        .into_iter()
        .map(|(k, v)| (k, (v + 1) / 2))
        .collect();
    tokens_needed.sort();

    for &i in &main_idxs {
        if pack.flags[i] & FLAG_IS_LAND != 0 {
            lands += 1;
            *type_counts.entry("Land".into()).or_insert(0) += 1;
            match classify_land_etb(pack.oracles.get(i)) {
                0 => untapped_lands += 1,
                1 => conditional_lands += 1,
                _ => always_tapped_lands += 1,
            }
            continue;
        }
        if pack.flags[i] & FLAG_MDFC_LAND != 0 {
            mdfc_lands += 1;
        }
        let mv = (pack.cmc_x2[i] as f64) * 0.5;
        mvs.push(mv);
        let bkey = if mv <= 1.0 {
            "0-1".to_string()
        } else if mv >= 6.0 {
            "6+".to_string()
        } else {
            format!("{}", mv as u32)
        };
        *curve.entry(bkey).or_insert(0) += 1;
        if pack.role_bits[i] & ROLE_EFF_FOUR_DROP != 0 {
            eff_4 += 1;
        }
        let tl_front = pack.type_lines.get(i).split(" // ").next().unwrap_or("");
        if tl_front.contains("Creature") {
            creatures += 1;
            *type_counts.entry("Creature".into()).or_insert(0) += 1;
        } else {
            noncreatures += 1;
            if tl_front.contains("Instant") {
                *type_counts.entry("Instant".into()).or_insert(0) += 1;
            } else if tl_front.contains("Sorcery") {
                *type_counts.entry("Sorcery".into()).or_insert(0) += 1;
            } else if tl_front.contains("Artifact") {
                *type_counts.entry("Artifact".into()).or_insert(0) += 1;
            } else if tl_front.contains("Enchantment") {
                *type_counts.entry("Enchantment".into()).or_insert(0) += 1;
            } else if tl_front.contains("Planeswalker") {
                *type_counts.entry("Planeswalker".into()).or_insert(0) += 1;
            } else {
                *type_counts.entry("Other".into()).or_insert(0) += 1;
            }
        }
        let cb = pack.color_bits[i];
        for (bit, label) in [(1u8, "W"), (2, "U"), (4, "B"), (8, "R"), (16, "G")] {
            if cb & bit != 0 {
                *color_counts.entry(label.to_string()).or_insert(0) += 1;
            }
        }
    }

    // Expanded tag lookup helpers
    let tag_docs = |slug: &str| -> HashSet<usize> {
        pack.resolve_tag(slug)
            .map(|tid| pack.docs_for_tag(tid, true))
            .unwrap_or_default()
    };
    let t_draw_eng = tag_docs("draw-engine");
    let t_rep_draw = tag_docs("repeatable-draw");
    let t_draw_mat = tag_docs("draw-matters");
    let t_sec_draw = tag_docs("second-draw-matters");
    let t_draw_hate = tag_docs("draw-hate");
    let t_rep_cre = tag_docs("repeatable-creature-tokens");
    let t_rep_tok = tag_docs("repeatable-token-generator");
    let t_tokfall = tag_docs("tokenfall");
    let t_syn_tok = tag_docs("synergy-token");
    let t_sweeper = tag_docs("sweeper");
    let t_spot = tag_docs("spot-removal");
    let t_rem_cre = tag_docs("removal-creature");
    let t_phasing = tag_docs("phasing");
    let t_counter = tag_docs("counterspell");
    let t_hate_gy = tag_docs("hate-graveyard");
    let t_sweep_gy = tag_docs("sweeper-graveyard");
    let t_ramp = tag_docs("ramp");
    let t_life = tag_docs("lifegain");
    let t_drain = tag_docs("drain-life");
    let t_lpay = tag_docs("life-payment");
    let t_mld = tag_docs("mass-land-denial");
    let t_extra_turn = tag_docs("extra-turn");
    let t_tutor = tag_docs("tutor");
    let t_tutor_land = tag_docs("tutor-land");

    let mut mld_cards: Vec<String> = Vec::new();
    let mut extra_turn_cards: Vec<String> = Vec::new();
    let mut nonland_tutor_cards: Vec<String> = Vec::new();

    let role_names = [
        "draw_engine", "draw_matters", "second_draw_matters", "own_draw_damage", "own_draw_board",
        "opponent_draw_trigger", "token_producer", "token_payoff", "board_wipe", "spot_removal",
        "phasing_protection", "stack_counters", "graveyard_hate", "ramp", "lifegain", "self_life_loss",
    ];
    let mut roles: BTreeMap<String, Vec<String>> = role_names
        .iter()
        .map(|&r| (r.to_string(), Vec::new()))
        .collect();
    let mut ftag_counts: HashMap<u32, usize> = HashMap::new();

    for &i in &all_idxs {
        let nm = pack.names.get(i).to_string();
        let rb = pack.role_bits[i];
        for &tid in &pack.card_direct_tags[i] {
            *ftag_counts.entry(tid).or_insert(0) += 1;
        }
        if t_draw_eng.contains(&i) || t_rep_draw.contains(&i) { roles.get_mut("draw_engine").unwrap().push(nm.clone()); }
        if t_draw_mat.contains(&i) { roles.get_mut("draw_matters").unwrap().push(nm.clone()); }
        if t_sec_draw.contains(&i) { roles.get_mut("second_draw_matters").unwrap().push(nm.clone()); }
        if rb & ROLE_OWN_DRAW_DAMAGE != 0 { roles.get_mut("own_draw_damage").unwrap().push(nm.clone()); }
        if rb & ROLE_OWN_DRAW_BOARD != 0 { roles.get_mut("own_draw_board").unwrap().push(nm.clone()); }
        if rb & ROLE_OPP_DRAW_TRIGGER != 0 || t_draw_hate.contains(&i) { roles.get_mut("opponent_draw_trigger").unwrap().push(nm.clone()); }
        if t_rep_cre.contains(&i) || t_rep_tok.contains(&i) { roles.get_mut("token_producer").unwrap().push(nm.clone()); }
        if t_tokfall.contains(&i) || t_syn_tok.contains(&i) { roles.get_mut("token_payoff").unwrap().push(nm.clone()); }
        let is_sw = t_sweeper.contains(&i);
        if is_sw { roles.get_mut("board_wipe").unwrap().push(nm.clone()); }
        if (t_spot.contains(&i) || t_rem_cre.contains(&i)) && !is_sw { roles.get_mut("spot_removal").unwrap().push(nm.clone()); }
        if t_phasing.contains(&i) || rb & ROLE_PHASING != 0 { roles.get_mut("phasing_protection").unwrap().push(nm.clone()); }
        if t_counter.contains(&i) || rb & ROLE_STACK_COUNTER != 0 { roles.get_mut("stack_counters").unwrap().push(nm.clone()); }
        if t_hate_gy.contains(&i) || t_sweep_gy.contains(&i) { roles.get_mut("graveyard_hate").unwrap().push(nm.clone()); }
        if t_ramp.contains(&i) { roles.get_mut("ramp").unwrap().push(nm.clone()); }
        if t_life.contains(&i) || t_drain.contains(&i) { roles.get_mut("lifegain").unwrap().push(nm.clone()); }
        if t_lpay.contains(&i) || rb & ROLE_SELF_LIFE_LOSS != 0 { roles.get_mut("self_life_loss").unwrap().push(nm.clone()); }
        if t_mld.contains(&i) || is_oracle_mld_fallback(pack.oracles.get(i)) {
            mld_cards.push(nm.clone());
        }
        if t_extra_turn.contains(&i) || is_oracle_extra_turn_fallback(pack.oracles.get(i)) {
            extra_turn_cards.push(nm.clone());
        }
        if t_tutor.contains(&i) && !t_tutor_land.contains(&i) && !t_ramp.contains(&i) && (pack.flags[i] & FLAG_IS_LAND == 0) {
            nonland_tutor_cards.push(nm.clone());
        }
    }

    let role_counts: BTreeMap<String, usize> = roles.iter().map(|(k, v)| (k.clone(), v.len())).collect();
    let mut top_tags_vec: Vec<(String, usize)> = ftag_counts
        .into_iter()
        .map(|(tid, cnt)| (pack.tag_slugs.get(tid as usize).to_string(), cnt))
        .collect();
    top_tags_vec.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let top_functional_tags: Vec<TagCount> = top_tags_vec
        .into_iter()
        .take(15)
        .map(|(tag, count)| TagCount { tag, count })
        .collect();

    let rc = |k: &str| *role_counts.get(k).unwrap_or(&0);
    let is_draw_theme =
        rc("draw_matters") >= 2 || rc("opponent_draw_trigger") >= 3 || rc("second_draw_matters") >= 1;
    let mut gaps = Vec::new();
    if is_draw_theme && rc("draw_engine") >= 10 && (rc("own_draw_damage") <= 3 || rc("own_draw_board") == 0 || rc("second_draw_matters") <= 1) {
        gaps.push(GapFinding {
            id: "own_draw_payoffs".into(),
            severity: "high".into(),
            summary: format!("High draw density ({} engines) with thin own-draw payoffs ({} damage, {} board).", rc("draw_engine"), rc("own_draw_damage"), rc("own_draw_board")),
            query: Some(GapQuerySpec {
                mode: "discover".into(),
                tags_all: Some(vec!["draw-matters".into()]),
                any_tag_groups: Some(vec![vec!["opponent-loses-life".into(), "repeatable-creature-tokens".into()]]),
                card_types: Some(vec!["permanent".into()]),
                mv_max: Some(4.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: true,
            }),
        });
    }
    if is_draw_theme && rc("draw_engine") >= 10 && rc("own_draw_damage") <= 4 {
        gaps.push(GapFinding {
            id: "draw_engine_with_damage".into(),
            severity: "medium".into(),
            summary: "Consider dual-purpose draw engines that also deal damage/drain or build board presence standalone.".into(),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: Some(vec!["draw-engine".into()]),
                any_tag_groups: Some(vec![vec!["opponent-loses-life".into(), "repeatable-creature-tokens".into()]]),
                card_types: Some(vec!["permanent".into()]),
                mv_max: Some(4.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if rc("token_producer") >= 8 && rc("token_payoff") <= 5 {
        gaps.push(GapFinding {
            id: "token_payoffs".into(),
            severity: "medium".into(),
            summary: format!("High token generation ({}) with relatively few token payoffs ({}).", rc("token_producer"), rc("token_payoff")),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: None,
                any_tag_groups: Some(vec![
                    vec!["tokenfall".into(), "synergy-token".into()],
                    vec!["opponent-loses-life".into(), "draw-engine".into()],
                ]),
                card_types: Some(vec!["permanent".into()]),
                mv_max: Some(4.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if rc("board_wipe") < 3 {
        gaps.push(GapFinding {
            id: "board_wipes".into(),
            severity: "medium".into(),
            summary: format!("Only {} board wipes; consider asymmetric or modal wipes.", rc("board_wipe")),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: Some(vec!["sweeper".into()]),
                any_tag_groups: None,
                card_types: None,
                mv_max: Some(5.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if rc("ramp") < 8 {
        gaps.push(GapFinding {
            id: "ramp".into(),
            severity: "medium".into(),
            summary: format!("Only {} ramp pieces detected (typical Commander baseline is 8-12).", rc("ramp")),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: Some(vec!["ramp".into()]),
                any_tag_groups: None,
                card_types: None,
                mv_max: Some(3.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: true,
                for_deck: false,
            }),
        });
    }
    if rc("spot_removal") < 6 {
        gaps.push(GapFinding {
            id: "spot_removal".into(),
            severity: "medium".into(),
            summary: format!("Only {} spot-removal spells detected (typical Commander baseline is 6-10).", rc("spot_removal")),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: Some(vec!["spot-removal".into()]),
                any_tag_groups: None,
                card_types: None,
                mv_max: Some(3.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if rc("graveyard_hate") < 2 {
        gaps.push(GapFinding {
            id: "graveyard_hate".into(),
            severity: "low".into(),
            summary: format!("Only {} graveyard-hate pieces.", rc("graveyard_hate")),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: None,
                any_tag_groups: Some(vec![vec!["hate-graveyard".into(), "sweeper-graveyard".into()]]),
                card_types: None,
                mv_max: Some(3.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if *curve.get("4").unwrap_or(&0) >= 16 && eff_4 >= 12 {
        gaps.push(GapFinding {
            id: "four_drop_crowding".into(),
            severity: "medium".into(),
            summary: format!("Heavy 4-MV cluster ({} total, {} effective sorcery-speed). Prefer MV <= 3 upgrades.", curve["4"], eff_4),
            query: Some(GapQuerySpec {
                mode: "discover".into(),
                tags_all: None,
                any_tag_groups: None,
                card_types: None,
                mv_max: Some(3.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: true,
                for_deck: true,
            }),
        });
    }
    if (ci_mask & 2 != 0) && rc("stack_counters") < 3 {
        gaps.push(GapFinding {
            id: "stack_counters".into(),
            severity: "low".into(),
            summary: format!("Blue deck with only {} stack counterspell(s).", rc("stack_counters")),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: Some(vec!["counterspell".into()]),
                any_tag_groups: None,
                card_types: None,
                mv_max: Some(3.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if total_submitted >= 80 && lands + mdfc_lands < 34 {
        gaps.push(GapFinding {
            id: "low_lands".into(),
            severity: "high".into(),
            summary: format!(
                "Only {} mana sources ({} lands + {} MDFCs) — Commander decks usually want 35–38 effective lands to hit turns 1–4 reliably.",
                lands + mdfc_lands,
                lands,
                mdfc_lands
            ),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: None,
                any_tag_groups: None,
                card_types: Some(vec!["land".into()]),
                mv_max: None,
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    if lands >= 20 && always_tapped_lands >= 10 && always_tapped_lands * 100 >= lands * 30 {
        gaps.push(GapFinding {
            id: "tapped_lands".into(),
            severity: "medium".into(),
            summary: format!(
                "{} of {} lands always enter tapped ({}%) — swapping several for conditional untapped duals (bonds, verges, pains, shocks) speeds up your curve.",
                always_tapped_lands,
                lands,
                (always_tapped_lands * 100) / lands.max(1)
            ),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: None,
                any_tag_groups: None,
                card_types: Some(vec!["land".into()]),
                mv_max: None,
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }

    if rc("self_life_loss") >= 15 && rc("lifegain") < 3 {
        gaps.push(GapFinding {
            id: "lifegain_offset".into(),
            severity: "low".into(),
            summary: format!(
                "High self-life-loss density ({}) with only {} lifegain/drain offset(s).",
                rc("self_life_loss"),
                rc("lifegain")
            ),
            query: Some(GapQuerySpec {
                mode: "find".into(),
                tags_all: None,
                any_tag_groups: Some(vec![vec!["repeatable-lifegain".into(), "drain-life".into()]]),
                card_types: Some(vec!["permanent".into()]),
                mv_max: Some(4.0),
                ci: ci_str.clone(),
                no_gc: true,
                exclude_lands: false,
                for_deck: false,
            }),
        });
    }
    // Estimate minimum Commander Bracket (December 14, 2026 official guidelines) with explicit justification.
    let (combos_checked, two_card_combos_count, two_card_combos, late_two_card_count, late_two_card_combos) = match combos {
        Some(cidx) => {
            let sum = cidx.summarize_bracket_combos(pack, &all_idxs, &cmdr_idxs);
            (
                true,
                sum.two_card_present_count,
                sum.two_card_combos,
                sum.late_two_card_count,
                sum.late_two_card_combos,
            )
        }
        None => (false, 0, Vec::new(), 0, Vec::new()),
    };

    let mut bracket_level: u8 = 2;
    let mut bracket_reasons: Vec<String> = Vec::new();

    // 1. Game Changers & Permanent Fast Mana Game Changers (Dec 14, 2026 rules)
    if gcs.len() >= 7 {
        bracket_level = bracket_level.max(5);
        bracket_reasons.push(format!(
            "{} Game Changers ({}) — exceeds Bracket 4's cap of 6, placing the deck in Bracket 5 (Unlimited).",
            gcs.len(),
            gcs.join(", ")
        ));
    } else if gcs.len() >= 4 {
        bracket_level = bracket_level.max(4);
        bracket_reasons.push(format!(
            "{} Game Changers ({}) — exceeds Bracket 3's cap of 3 (Bracket 4 allows up to 6).",
            gcs.len(),
            gcs.join(", ")
        ));
    } else if !gcs.is_empty() {
        bracket_level = bracket_level.max(3);
        bracket_reasons.push(format!(
            "{} Game Changer{} ({}) — within Bracket 3's limit of 3 (Brackets 1–2 allow 0).",
            gcs.len(),
            if gcs.len() == 1 { "" } else { "s" },
            gcs.join(", ")
        ));
    } else {
        bracket_reasons.push("0 Game Changers (meets Bracket 1–2 limit of 0).".into());
    }

    if fast_mana_gcs.len() >= 4 {
        bracket_level = bracket_level.max(5);
        bracket_reasons.push(format!(
            "{} Permanent Fast Mana Game Changers ({}) — exceeds Bracket 4's cap of 3, placing the deck in Bracket 5 (Unlimited).",
            fast_mana_gcs.len(),
            fast_mana_gcs.join(", ")
        ));
    } else if !fast_mana_gcs.is_empty() {
        bracket_level = bracket_level.max(4);
        bracket_reasons.push(format!(
            "{} Permanent Fast Mana Game Changer{} ({}) — prohibited in Bracket 3 (Bracket 4 allows up to 3).",
            fast_mana_gcs.len(),
            if fast_mana_gcs.len() == 1 { "" } else { "s" },
            fast_mana_gcs.join(", ")
        ));
    }

    // 2. Mass Land Denial -> Bracket 5 (Unlimited)
    if !mld_cards.is_empty() {
        bracket_level = bracket_level.max(5);
        bracket_reasons.push(format!(
            "{} Mass Land Denial card{} ({}) — restricted to Bracket 5 (Unlimited).",
            mld_cards.len(),
            if mld_cards.len() == 1 { "" } else { "s" },
            mld_cards.join(", ")
        ));
    }

    // 3. Two-card combos (full untruncated Spellbook scan) -> Early/High-Power Bracket 4+, Late-Game Bracket 3
    if combos_checked {
        if two_card_combos_count > 0 {
            bracket_level = bracket_level.max(4);
            let shown = two_card_combos.iter().take(2).cloned().collect::<Vec<_>>().join("; ");
            let extra = if two_card_combos_count > 2 {
                format!(" (+{} more)", two_card_combos_count - 2)
            } else {
                String::new()
            };
            bracket_reasons.push(format!(
                "{} two-card Spellbook combo{} detected ({}{}) — intentional two-card infinite/win combos are Bracket 4+.",
                two_card_combos_count,
                if two_card_combos_count == 1 { "" } else { "s" },
                shown,
                extra
            ));
        } else if late_two_card_count > 0 {
            bracket_level = bracket_level.max(3);
            let shown = late_two_card_combos.iter().take(2).cloned().collect::<Vec<_>>().join("; ");
            let extra = if late_two_card_count > 2 {
                format!(" (+{} more)", late_two_card_count - 2)
            } else {
                String::new()
            };
            bracket_reasons.push(format!(
                "{} late-game two-card combo{} detected ({}{}) — allowed in Bracket 3 (Clash).",
                late_two_card_count,
                if late_two_card_count == 1 { "" } else { "s" },
                shown,
                extra
            ));
        } else {
            bracket_reasons.push("0 two-card infinite/win combos detected in Commander Spellbook.".into());
        }
    } else {
        bracket_reasons.push(
            "Commander Spellbook combo check unavailable — two-card combos were not verified.".into(),
        );
    }

    // 4. Extra turns (low-quantity allowed in Bracket 2–3; 3+ chaining risk -> Bracket 4+)
    if extra_turn_cards.len() >= 3 {
        bracket_level = bracket_level.max(4);
        bracket_reasons.push(format!(
            "{} extra-turn spells ({}) — chaining extra turns is Bracket 4+.",
            extra_turn_cards.len(),
            extra_turn_cards.join(", ")
        ));
    } else if !extra_turn_cards.is_empty() {
        bracket_reasons.push(format!(
            "{} extra-turn spell{} ({}) — allowed in low quantity without chaining (informational).",
            extra_turn_cards.len(),
            if extra_turn_cards.len() == 1 { "" } else { "s" },
            extra_turn_cards.join(", ")
        ));
    }

    // 5. Nonland tutors (no numeric cap under current guidelines — informational only)
    if !nonland_tutor_cards.is_empty() {
        let sample = nonland_tutor_cards.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
        let extra = if nonland_tutor_cards.len() > 5 {
            format!(" (+{} more)", nonland_tutor_cards.len() - 5)
        } else {
            String::new()
        };
        bracket_reasons.push(format!(
            "{} nonland tutor{} detected ({}{}) — informational (efficient tutors are tracked via Game Changers).",
            nonland_tutor_cards.len(),
            if nonland_tutor_cards.len() == 1 { "" } else { "s" },
            sample,
            extra
        ));
    }

    // Only emit the Bracket 2 baseline note AFTER all checks (including combos!) agree on level 2.
    if bracket_level == 2 {
        bracket_reasons.push(
            "Fits estimated minimum Bracket 2 (Battlecruiser) based on detected cards; Bracket 1 (Exhibition) depends on theme and table intent.".into()
        );
    }

    let bracket_label = match bracket_level {
        1 => "Bracket 1 — Exhibition",
        2 => "Bracket 2 — Battlecruiser",
        3 => "Bracket 3 — Clash",
        4 => "Bracket 4 — High-Power",
        _ => "Bracket 5 — Unlimited",
    }
    .to_string();

    if gcs.len() >= 7 || fast_mana_gcs.len() >= 4 {
        gaps.push(GapFinding {
            id: "game_changers_over_cap".into(),
            severity: "medium".into(),
            summary: format!(
                "Deck runs {} Game Changers ({} Permanent Fast Mana), placing it in Bracket 5 (Unlimited). Bracket 4 caps at 6 Game Changers (max 3 Permanent Fast Mana).",
                gcs.len(),
                fast_mana_gcs.len()
            ),
            query: None,
        });
    } else if gcs.len() > 3 || !fast_mana_gcs.is_empty() {
        gaps.push(GapFinding {
            id: "game_changers_over_cap".into(),
            severity: "medium".into(),
            summary: format!(
                "Deck runs {} Game Changer{} ({}{}), placing it in Bracket 4 (High-Power). Bracket 3 allows up to 3 Game Changers with 0 Permanent Fast Mana.",
                gcs.len(),
                if gcs.len() == 1 { "" } else { "s" },
                gcs.join(", "),
                if !fast_mana_gcs.is_empty() {
                    format!("; {} Permanent Fast Mana", fast_mana_gcs.len())
                } else {
                    String::new()
                }
            ),
            query: None,
        });
    }

    let avg_mv = if mvs.is_empty() {
        0.0
    } else {
        (mvs.iter().sum::<f64>() / (mvs.len() as f64) * 100.0).round() / 100.0
    };

    Ok(GapReportOut {
        commanders: parsed.commanders,
        color_identity: ci_str,
        missing_from_oracle: missing,
        legality_issues: legality,
        bracket: BracketEstimate {
            level: bracket_level,
            label: bracket_label,
            game_changers: gcs.clone(),
            fast_mana_game_changers: fast_mana_gcs,
            mass_land_denial: mld_cards,
            extra_turns: extra_turn_cards,
            nonland_tutors: nonland_tutor_cards,
            two_card_combos_count,
            two_card_combos,
            late_two_card_combos_count: late_two_card_count,
            late_two_card_combos,
            combos_checked,
            reasons: bracket_reasons,
        },
        composition: GapComposition {
            total: total_submitted,
            resolved: all_idxs.len(),
            lands,
            mdfc_lands,
            untapped_lands,
            conditional_lands,
            always_tapped_lands,
            creatures,
            noncreatures,
            type_counts,
            effective_four_drops: eff_4,
            color_counts,
            mana_pips,
            mana_sources,
            land_sources,
            tokens_needed,
            total_price_usd: (total_usd_cents as f64) / 100.0,
            total_price_eur: (total_eur_cents as f64) / 100.0,
            priced_cards,
            avg_mv_nonland: avg_mv,
            curve,
            game_changers_count: gcs.len(),
            game_changers: gcs,
        },
        role_counts,
        roles,
        top_functional_tags,
        gaps,
    })
}
