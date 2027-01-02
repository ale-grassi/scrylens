//! Deterministic MTG mechanical guardrails & trigger semantics (Rust WASM parity with Python `guardrails.py`).
//!
//! Suppresses practically unsupported cards (e.g. Kederekt Parasite needing a red permanent in WUB)
//! via heavy soft penalties + explicit warnings without falsely marking them Commander-illegal.

use crate::gaps::is_permanent_fast_mana_gc;
use crate::pack::{Pack, FLAG_GC, FLAG_IS_LAND, ROLE_OPP_DRAW_TRIGGER};

const COLOR_WORDS: [(&str, u8, &str); 5] = [
    ("white", 1 << 0, "white"),
    ("blue", 1 << 1, "blue"),
    ("black", 1 << 2, "black"),
    ("red", 1 << 3, "red"),
    ("green", 1 << 4, "green"),
];

const LAND_WORDS: [(&str, u8, &str); 5] = [
    ("plains", 1 << 0, "white"),
    ("island", 1 << 1, "blue"),
    ("swamp", 1 << 2, "black"),
    ("mountain", 1 << 3, "red"),
    ("forest", 1 << 4, "green"),
];

const KNOWN_SUBTYPES: &[&str] = &[
    "angel", "demon", "dragon", "human", "dinosaur", "elf", "goblin", "zombie",
    "vampire", "wizard", "warrior", "knight", "soldier", "merfolk", "sliver",
    "pirate", "cat", "dog", "bird", "faerie", "spirit", "rogue", "cleric",
    "shaman", "druid", "beast", "elemental", "giant", "hydra", "sphinx", "kraken",
    "artifact",
];

fn strip_reminder(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut depth = 0usize;
    for ch in text.chars() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

fn contains_word_phrase(hay: &str, phrase: &str) -> bool {
    let bytes = hay.as_bytes();
    let pb = phrase.as_bytes();
    if pb.is_empty() || pb.len() > bytes.len() {
        return false;
    }
    let mut start = 0usize;
    while let Some(pos) = hay[start..].find(phrase) {
        let abs = start + pos;
        let left_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        let end = abs + pb.len();
        let right_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if left_ok && right_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

/// Bitmask of WUBRG colors mechanically required by the card's own rules text outside its `ci_bits`.
pub fn card_required_off_color_bits(pack: &Pack, idx: usize) -> u8 {
    let ci = pack.ci_bits[idx];
    let ot = strip_reminder(pack.oracles.get(idx)).to_ascii_lowercase();
    if ot.is_empty() {
        return 0;
    }
    let mut needed = 0u8;
    for &(word, bit, _) in &COLOR_WORDS {
        if (ci & bit) != 0 {
            continue;
        }
        let pats = [
            format!("if you control a {word}"),
            format!("if you control another {word}"),
            format!("as long as you control a {word}"),
            format!("as long as you control another {word}"),
            format!("whenever you cast a {word}"),
            format!("whenever you cast another {word}"),
            format!("{word} creature you control"),
            format!("{word} creatures you control"),
            format!("{word} permanent you control"),
            format!("{word} permanents you control"),
            format!("{word} spell you control"),
            format!("{word} spells you control"),
        ];
        if pats.iter().any(|p| contains_word_phrase(&ot, p)) {
            needed |= bit;
        }
    }
    for &(land, bit, _) in &LAND_WORDS {
        if (ci & bit) != 0 {
            continue;
        }
        let pats = [
            format!("if you control a {land}"),
            format!("if you control two or more {land}"),
            format!("as long as you control a {land}"),
            format!("as long as you control two or more {land}"),
            format!("for each {land} you control"),
            format!("affinity for {land}"),
            format!("affinity for {land}s"),
        ];
        if pats.iter().any(|p| contains_word_phrase(&ot, p)) {
            needed |= bit;
        }
    }
    needed
}

fn parse_cmdr_cheat_types(ot_lower: &str) -> (bool, Vec<String>) {
    let marker = "onto the battlefield tapped and attacking";
    let Some(end_pos) = ot_lower.find(marker) else {
        return (false, Vec::new());
    };
    let prefix = &ot_lower[..end_pos];
    let clause_start = prefix
        .rfind("put a")
        .or_else(|| prefix.rfind(['.', '\n']).map(|i| i + 1))
        .unwrap_or(0);
    let snippet = &prefix[clause_start..];
    let mut found: Vec<String> = Vec::new();
    for word in snippet.split(|c: char| !c.is_ascii_alphabetic()) {
        if KNOWN_SUBTYPES.contains(&word) && !found.iter().any(|x| x == word) {
            found.push(word.to_string());
        }
    }
    (true, found)
}

fn has_scoped_off_turn_opp_draw(ot_lower: &str) -> bool {
    if ot_lower.contains("each player may draw a card")
        || ot_lower.contains("you and target opponent each draw")
    {
        return true;
    }
    ot_lower.split(['.', '\n']).any(|clause| {
        (clause.contains("beginning of your end step")
            || clause.contains("beginning of your upkeep")
            || clause.contains("beginning of your combat"))
            && clause.contains("opponent")
            && clause.contains("draw")
    })
}

/// True when `ot_lower` contains a self-attack trigger ("Whenever ~ attacks" / "Whenever this creature attacks")
/// that fails to trigger when cheated onto the battlefield already attacking — excluding global/defensive triggers
/// such as "Whenever a creature attacks you", "Whenever a player attacks", or "Whenever one or more creatures attack".
fn has_self_only_attack_trigger(ot_lower: &str) -> bool {
    ot_lower.lines().any(|ln| {
        let s = ln.trim();
        let Some(wpos) = s.find("whenever ") else {
            return false;
        };
        let rest = &s[wpos + "whenever ".len()..];
        let Some(apos) = rest.find(" attacks") else {
            return false;
        };
        if s.contains("enters") {
            return false;
        }
        let subj = rest[..apos].trim();
        if subj.is_empty() || subj.len() > 56 || subj.matches(',').count() > 1 {
            return false;
        }
        let after = &rest[apos + " attacks".len()..];
        if after.starts_with(" you") || after.starts_with(" a player") || after.starts_with(" an opponent") {
            return false;
        }
        let is_global_subj = subj.starts_with("a ")
            || subj.starts_with("an ")
            || subj.starts_with("another ")
            || subj.starts_with("one or more ")
            || subj.starts_with("any ")
            || subj.starts_with("each ")
            || subj.starts_with("target ")
            || subj.contains("player")
            || subj.contains("opponent")
            || subj.contains("creatures");
        !is_global_subj
    })
}

#[derive(Debug, Clone, Default)]
pub struct DeckGuardrailProfile {
    pub deck_ci_bits: u8,
    pub cmdr_no_max_hand: bool,
    pub cmdr_cheat_types: Vec<String>,
    pub cmdr_enters_attacking: bool,
    pub cmdr_off_turn_opp_draw: bool,
    pub opp_draw_punisher_count: usize,
    pub second_draw_count: usize,
    pub monarch_count: usize,
    pub deck_gc_count: usize,
    pub nonland_count: usize,
    pub high_mv7_count: usize,
    pub avg_nonland_mv: f32,
    pub compressed_high_curve: bool,
}

impl DeckGuardrailProfile {
    pub fn from_deck(pack: &Pack, cmdr_idxs: &[usize], nonland_idxs: &[usize], deck_ci_bits: u8) -> Self {
        let mut p = Self {
            deck_ci_bits,
            ..Self::default()
        };

        for &ci in cmdr_idxs {
            let ot = strip_reminder(pack.oracles.get(ci)).to_ascii_lowercase();
            if ot.contains("no maximum hand size") {
                p.cmdr_no_max_hand = true;
            }
            let (enters_atk, types) = parse_cmdr_cheat_types(&ot);
            if enters_atk {
                p.cmdr_enters_attacking = true;
                for t in types {
                    if !p.cmdr_cheat_types.iter().any(|x| x == &t) {
                        p.cmdr_cheat_types.push(t);
                    }
                }
            }
            if has_scoped_off_turn_opp_draw(&ot) {
                p.cmdr_off_turn_opp_draw = true;
            }
        }

        let mut mv_sum = 0.0f32;
        for &idx in cmdr_idxs.iter().chain(nonland_idxs.iter()) {
            if (pack.flags[idx] & FLAG_GC) != 0 || is_permanent_fast_mana_gc(pack.names.get(idx)) {
                p.deck_gc_count += 1;
            }
            let ot = strip_reminder(pack.oracles.get(idx)).to_ascii_lowercase();
            if (pack.role_bits[idx] & ROLE_OPP_DRAW_TRIGGER) != 0
                || ot.contains("whenever an opponent draws")
                || ot.contains("whenever a player draws")
            {
                p.opp_draw_punisher_count += 1;
            }
            if ot.contains("whenever you draw your second card") {
                p.second_draw_count += 1;
            }
            if ot.contains("you become the monarch") {
                p.monarch_count += 1;
            }
        }

        for &idx in nonland_idxs {
            if (pack.flags[idx] & FLAG_IS_LAND) != 0 {
                continue;
            }
            p.nonland_count += 1;
            let mv = pack.cmc_x2[idx] as f32 * 0.5;
            mv_sum += mv;
            if mv >= 7.0 {
                p.high_mv7_count += 1;
            }
        }
        p.avg_nonland_mv = if p.nonland_count > 0 {
            mv_sum / p.nonland_count as f32
        } else {
            0.0
        };
        p.compressed_high_curve =
            p.nonland_count >= 40 && p.high_mv7_count <= 5 && p.avg_nonland_mv <= 3.40;
        p
    }
}

fn format_ci_bits(bits: u8) -> String {
    let mut s = String::new();
    for (i, ch) in ['W', 'U', 'B', 'R', 'G'].iter().enumerate() {
        if (bits & (1u8 << i)) != 0 {
            s.push(*ch);
        }
    }
    if s.is_empty() { "C".into() } else { s }
}

/// Evaluate mechanical guardrails for candidate `idx` against `profile`.
/// Returns `(score_multiplier, warnings)`.
pub fn evaluate_card_guardrails(
    pack: &Pack,
    idx: usize,
    profile: &DeckGuardrailProfile,
    has_explicit_mv_filter: bool,
) -> (f32, Vec<String>) {
    let mut mult = 1.0f32;
    let mut warnings: Vec<String> = Vec::new();
    let ot_clean = strip_reminder(pack.oracles.get(idx));
    let ot_l = ot_clean.to_ascii_lowercase();
    let front_tl = pack.type_lines.get(idx).split(" // ").next().unwrap_or("");
    let front_tl_l = front_tl.to_ascii_lowercase();
    let mv = pack.cmc_x2[idx] as f32 * 0.5;

    // 1. Off-color mechanical prerequisite (e.g. Kederekt Parasite requiring red permanent in WUB)
    let req_bits = card_required_off_color_bits(pack, idx);
    let missing = req_bits & !profile.deck_ci_bits;
    if missing != 0 {
        mult *= 0.15;
        let labels: Vec<&str> = COLOR_WORDS
            .iter()
            .filter(|&&(_, b, _)| (missing & b) != 0)
            .map(|&(_, _, lbl)| lbl)
            .collect();
        warnings.push(format!(
            "Needs a {} permanent/land (0 native in {} deck)",
            labels.join("/"),
            format_ci_bits(profile.deck_ci_bits)
        ));
    }

    // 2. Cheat-into-play commander deployment & attack-trigger semantics
    if !profile.cmdr_cheat_types.is_empty() && front_tl_l.contains("creature") {
        let is_changeling = ot_l.contains("changeling");
        let matches_tribe = is_changeling
            || front_tl_l
                .split(|c: char| !c.is_ascii_alphabetic())
                .any(|tok| profile.cmdr_cheat_types.iter().any(|t| t == tok));
        if !matches_tribe && mv >= 5.0 {
            mult *= 0.72;
            let mut want: Vec<String> = profile
                .cmdr_cheat_types
                .iter()
                .map(|t| {
                    let mut chars = t.chars();
                    match chars.next() {
                        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                        None => String::new(),
                    }
                })
                .collect();
            want.sort();
            warnings.push(format!("Not a {} (cannot cheat with commander)", want.join("/")));
        } else if matches_tribe && profile.cmdr_enters_attacking {
            if ot_l.contains("put a commander you own from the command zone onto the battlefield") {
                mult *= 0.70;
                warnings.push("Commander is already on the battlefield when cheated".into());
            } else if mv >= 4.0 {
                if has_self_only_attack_trigger(&ot_l) {
                    mult *= 0.85;
                    warnings.push("Enters attacking ≠ attacks (attack trigger misses when cheated)".into());
                }
            }
        }
    }

    // 3. Commander static-ability redundancy
    if profile.cmdr_no_max_hand && ot_l.contains("no maximum hand size") {
        mult *= 0.78;
        warnings.push("Redundant: commander already removes max hand size".into());
    }

    // 4. Trigger-window & strategy nonbos
    if profile.cmdr_off_turn_opp_draw
        && ot_l.contains("whenever a player draws their second card during their turn")
    {
        mult *= 0.90;
        warnings.push("Only triggers on each player's own turn (misses off-turn draws)".into());
    }

    if profile.opp_draw_punisher_count >= 4
        && ot_l.contains("if an opponent would draw a card")
        && ot_l.contains("instead")
    {
        mult *= 0.55;
        warnings.push("Replaces opponent draws (shuts off your draw punishers)".into());
    }

    if profile.second_draw_count >= 3 && ot_l.contains("skip your draw step") {
        mult *= 0.80;
        warnings.push("Skips your draw step (hurts your second-draw triggers)".into());
    }

    let front_ot = ot_l.split("\n//\n").next().unwrap_or(&ot_l);
    if profile.monarch_count <= 1
        && (ot_l.contains("if you're the monarch") || ot_l.contains("if you are the monarch"))
        && !front_ot.contains("you become the monarch")
    {
        mult *= 0.92;
        warnings.push("Requires holding the monarch (low monarch support in deck)".into());
    }

    // 5. Curve-compression taper
    if profile.compressed_high_curve && !has_explicit_mv_filter && !front_tl_l.contains("land") {
        if mv >= 8.0 {
            mult *= 0.82;
            warnings.push("High MV (8+) in a curve-compressed deck".into());
        } else if mv >= 7.0 {
            mult *= 0.88;
            warnings.push("High MV (7+) in a curve-compressed deck".into());
        }
    }

    (mult, warnings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::combos::classify_combo_kind;

    #[test]
    fn combo_kind_distinguishes_finite_burst_from_infinite_loop() {
        assert_eq!(
            classify_combo_kind(
                "Near-infinite lifeloss",
                &[
                    "Teferi's Ageless Insight".into(),
                    "Windfall".into(),
                    "Psychosis Crawler".into(),
                    "Scrawling Crawler".into(),
                ]
            ),
            "finite_burst"
        );
        assert_eq!(
            classify_combo_kind(
                "Near-infinite lifeloss",
                &["Bloodchief Ascension".into(), "Mindcrank".into()]
            ),
            "near_infinite_loop"
        );
        assert_eq!(
            classify_combo_kind(
                "Infinite colored mana",
                &["Worldgorger Dragon".into(), "Animate Dead".into()]
            ),
            "infinite_loop"
        );
        assert_eq!(
            classify_combo_kind("Win the game", &["Thassa's Oracle".into(), "Demonic Consultation".into()]),
            "win_or_lock"
        );
    }

    #[test]
    fn cheat_commander_parser_detects_kaalia_tribes() {
        let ot = "flying\nwhenever kaalia of the vast attacks an opponent, you may put an angel, demon, or dragon creature card from your hand onto the battlefield tapped and attacking that opponent.";
        let (enters_atk, types) = parse_cmdr_cheat_types(ot);
        assert!(enters_atk);
        assert!(types.contains(&"angel".to_string()));
        assert!(types.contains(&"demon".to_string()));
        assert!(types.contains(&"dragon".to_string()));
    }

    #[test]
    fn self_only_attack_trigger_ignores_global_and_defensive_triggers() {
        assert!(has_self_only_attack_trigger("flying\nwhenever aurelia, the warleader attacks for the first time each turn, untap all creatures."));
        assert!(has_self_only_attack_trigger("whenever this creature attacks, draw a card."));
        assert!(!has_self_only_attack_trigger("whenever a player attacks with three or more creatures, draw a card."));
        assert!(!has_self_only_attack_trigger("whenever a creature attacks you, you gain 1 life."));
        assert!(!has_self_only_attack_trigger("whenever one or more creatures attack an opponent, create a treasure."));
        assert!(!has_self_only_attack_trigger("whenever this creature enters or attacks, draw a card."));
    }

    #[test]
    fn scoped_off_turn_opp_draw_requires_same_clause() {
        assert!(has_scoped_off_turn_opp_draw("at the beginning of your combat, target opponent draws a card."));
        assert!(has_scoped_off_turn_opp_draw("at the beginning of your end step, each opponent may draw a card."));
        assert!(!has_scoped_off_turn_opp_draw("at the beginning of your end step, create a token.\nwhenever an opponent casts a spell, draw a card."));
    }
}
