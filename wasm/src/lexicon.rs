//! MTG slang lexicon (shared single source of truth via `include_str!`), tag/alias/description matcher,
//! free-text trigger-subject polarity parser, and CR 603.1 comma-bounded same-ability fit scorer.

use crate::pack::Pack;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

const LEXICON_JSON: &str = include_str!("../../src/scrylens/data/mtg_lexicon.json");
const TAG_PHRASES_JSON: &str = include_str!("../../src/scrylens/data/tag_phrases.json");

struct TagPhraseEntry {
    slug: String,
    phrase_sets: Vec<HashSet<String>>,
}

struct TagPhraseIndex {
    entries: Vec<TagPhraseEntry>,
    idf: HashMap<String, f32>,
}

const PHRASE_STOPWORDS: &[&str] = &[
    "a", "an", "and", "any", "are", "as", "at", "be", "but", "by", "can", "card", "cards",
    "each", "effect", "effects", "for", "from", "get", "has", "have", "i", "in", "into",
    "is", "it", "its", "let", "make", "me", "more", "my", "of", "on", "or", "other",
    "out", "per", "piece", "some", "something", "that", "the", "their", "them", "they",
    "thing", "things", "this", "to", "up", "way", "ways", "when", "whenever", "with",
    "you", "your",
];

fn map_phrase_synonym(w: &str) -> &str {
    match w {
        "enemies" | "enemy" | "foe" | "foes" | "opponents" => "opponent",
        "players" | "everyone" | "anyone" => "player",
        "decks" | "deck" | "libraries" => "library",
        "swing" | "swings" | "swinging" | "attacks" | "attacking" | "attackers" | "attacker" => "attack",
        "battle" => "combat",
        "sac" | "sacs" | "saccing" | "sacrificing" => "sacrifice",
        "board" | "table" => "battlefield",
        "wrath" | "wipes" | "wiping" => "wipe",
        "hits" | "hit" => "damage",
        "dead" | "dies" | "dying" | "death" => "die",
        "creatures" => "creature",
        "permanents" => "permanent",
        "artifacts" => "artifact",
        "enchantments" => "enchantment",
        "graveyards" => "graveyard",
        "spells" => "spell",
        "lands" => "land",
        "tokens" => "token",
        "counters" => "counter",
        "abilities" => "ability",
        "triggers" | "triggering" => "trigger",
        "turns" => "turn",
        "hands" => "hand",
        "targets" => "target",
        "blockers" | "blocking" | "blocks" | "blocked" => "block",
        "searching" | "searches" | "find" | "fetch" => "search",
        "casting" | "casts" => "cast",
        "entering" | "enters" => "enter",
        "tapping" | "taps" => "tap",
        "gaining" | "gains" => "gain",
        "drawing" | "draws" => "draw",
        "discarding" | "discards" => "discard",
        "creating" | "creates" => "create",
        "cheaper" | "cheaply" => "cheap",
        "twice" => "double",
        "harmless" | "powerless" | "weak" => "vanilla",
        "stealing" | "stolen" => "steal",
        "protecting" | "protects" | "shield" | "save" => "protect",
        "preventing" | "prevents" | "stop" | "stopping" | "shut" | "keep" => "prevent",
        "punishing" | "punishes" | "hurt" | "hurts" => "punish",
        "paying" | "pays" => "pay",
        "costing" | "costs" => "cost",
        "copies" | "duplicate" => "copy",
        "returning" | "returns" | "bring" | "recover" | "send" => "return",
        "destroying" | "destroys" => "destroy",
        "exiling" | "exiles" => "exile",
        "clearing" | "rid" | "empty" => "clear",
        "fly" => "flying",
        "instants" => "instant",
        "sorceries" => "sorcery",
        "treasures" => "treasure",
        "equipments" => "equipment",
        "nonbasics" => "nonbasic",
        "reanimate" | "resurrect" => "reanimation",
        "tutoring" | "tutors" => "tutor",
        "bouncing" => "bounce",
        "additional" | "another" => "extra",
        "unlimited" | "maximum" => "nomax",
        other => other,
    }
}

fn extract_phrase_tokens(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    for raw in extract_norm_words(s) {
        if PHRASE_STOPWORDS.contains(&raw.as_str()) {
            continue;
        }
        let tok = map_phrase_synonym(&raw);
        if tok.len() < 2 || PHRASE_STOPWORDS.contains(&tok) {
            continue;
        }
        out.push(tok.to_string());
    }
    out
}

fn tag_phrase_index() -> &'static TagPhraseIndex {
    static TP: OnceLock<TagPhraseIndex> = OnceLock::new();
    TP.get_or_init(|| {
        let raw: HashMap<String, Vec<String>> =
            serde_json::from_str(TAG_PHRASES_JSON).expect("embedded tag_phrases.json must be valid JSON");
        let mut slugs: Vec<String> = raw.keys().cloned().collect();
        slugs.sort();
        let mut entries = Vec::with_capacity(slugs.len());
        let mut df: HashMap<String, u32> = HashMap::new();
        for slug in slugs {
            let mut phrase_sets: Vec<HashSet<String>> = Vec::new();
            let slug_toks: HashSet<String> = extract_phrase_tokens(&slug.replace('-', " ")).into_iter().collect();
            let mut tag_vocab: HashSet<String> = slug_toks.clone();
            if slug_toks.len() >= 2 {
                phrase_sets.push(slug_toks);
            }
            if let Some(phrases) = raw.get(&slug) {
                for ph in phrases {
                    let pt: HashSet<String> = extract_phrase_tokens(ph).into_iter().collect();
                    if pt.len() >= 2 {
                        tag_vocab.extend(pt.iter().cloned());
                        phrase_sets.push(pt);
                    }
                }
            }
            if phrase_sets.is_empty() {
                continue;
            }
            for t in tag_vocab {
                *df.entry(t).or_insert(0) += 1;
            }
            entries.push(TagPhraseEntry { slug, phrase_sets });
        }
        let n_docs = entries.len().max(1) as f64;
        let mut idf = HashMap::with_capacity(df.len());
        for (t, d) in df {
            let v = (1.0 + (n_docs - (d as f64) + 0.5) / ((d as f64) + 0.5)).ln() as f32;
            idf.insert(t, v);
        }
        TagPhraseIndex { entries, idf }
    })
}

fn match_tag_phrases(query: &str, limit: usize) -> Vec<(&'static str, f32)> {
    let q_low = clean_apostrophes(query.trim()).to_ascii_lowercase();
    if q_low.starts_with("whenever ") || q_low.starts_with("when ") || q_low.starts_with("at the beginning ") {
        return Vec::new();
    }
    let q_toks = extract_phrase_tokens(&q_low);
    if q_toks.len() < 2 {
        return Vec::new();
    }
    let idx = tag_phrase_index();
    let q_uniq: HashSet<&str> = q_toks.iter().map(String::as_str).collect();
    let mut scored: Vec<(f32, f32, &'static str)> = Vec::new();
    for entry in &idx.entries {
        let mut best_sc = 0.0f32;
        let mut best_cov = 0.0f32;
        for pset in &entry.phrase_sets {
            let mut hits = 0usize;
            let mut idf_sum = 0.0f32;
            for tok in pset {
                if q_uniq.contains(tok.as_str()) {
                    hits += 1;
                    idf_sum += idx.idf.get(tok.as_str()).copied().unwrap_or(0.0);
                }
            }
            if hits < 2 {
                continue;
            }
            let cov = (hits as f32) / (pset.len() as f32);
            if cov < 0.55 {
                continue;
            }
            let sc = idf_sum * (0.65 + 0.35 * cov);
            if sc > best_sc {
                best_sc = sc;
                best_cov = cov;
            }
        }
        if best_sc >= 4.2 {
            scored.push((best_sc, best_cov, entry.slug.as_str()));
        }
    }
    if scored.is_empty() {
        return Vec::new();
    }
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.total_cmp(&a.1)).then_with(|| a.2.cmp(b.2)));
    let best = scored[0].0;
    let mut out = Vec::new();
    for (rank, (sc, _cov, slug)) in scored.into_iter().take(limit).enumerate() {
        if rank > 0 && sc < 0.78 * best {
            break;
        }
        out.push((slug, if rank == 0 { 0.90 } else { 0.70 }));
    }
    out
}

#[derive(Debug, Deserialize)]
struct LexiconEntry {
    phrases: Vec<String>,
    tags: Vec<String>,
    #[serde(default)]
    terms: String,
}

fn lexicon() -> &'static [LexiconEntry] {
    static LEX: OnceLock<Vec<LexiconEntry>> = OnceLock::new();
    LEX.get_or_init(|| serde_json::from_str(LEXICON_JSON).expect("embedded mtg_lexicon.json must be valid JSON"))
}

pub fn lexicon_entry_count() -> usize {
    lexicon().len()
}

const DESC_STOPWORDS: &[&str] = &[
    "a", "an", "and", "any", "are", "as", "at", "be", "but", "by", "can", "card", "cards",
    "for", "from", "has", "have", "in", "into", "is", "it", "its", "more", "not", "of",
    "on", "one", "or", "other", "player", "players", "see", "also", "that", "the", "their",
    "them", "they", "this", "to", "turn", "when", "whenever", "with", "you", "your", "effect",
    "effects", "piece", "spell", "spells", "target", "each", "all",
];

// Generic MTG nouns that Scryfall aliases to narrow tags (e.g. "counter" -> "counterspell")
const UNIGRAM_ALIAS_BLOCK: &[&str] = &[
    "counter", "counters", "token", "tokens", "graveyard", "creature", "creatures",
    "damage", "life", "draw", "draws", "discard", "land", "lands", "mana", "cost",
    "attack", "attacks", "block", "sacrifice", "exile", "destroy", "return", "copy",
    "search", "control", "cast", "play", "hand", "library", "battlefield", "permanent",
];

fn is_desc_stopword(w: &str) -> bool {
    DESC_STOPWORDS.contains(&w)
}

fn is_blocked_unigram_alias(w: &str) -> bool {
    UNIGRAM_ALIAS_BLOCK.contains(&w)
}

fn clean_apostrophes(s: &str) -> String {
    s.replace('\u{2019}', "'").replace('\u{2018}', "'")
}

fn extract_norm_words(s: &str) -> Vec<String> {
    let cleaned = clean_apostrophes(s);
    let mut out = Vec::new();
    let mut cur = String::new();
    for ch in cleaned.chars() {
        if ch == '\'' {
            continue;
        }
        let lc = ch.to_ascii_lowercase();
        if lc.is_ascii_alphanumeric() {
            cur.push(lc);
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn replace_word_phrase(haystack: &str, needle: &str, replacement: &str) -> String {
    let bytes = haystack.as_bytes();
    let nbytes = needle.as_bytes();
    let nlen = nbytes.len();
    if nlen == 0 || bytes.len() < nlen {
        return haystack.to_string();
    }
    let mut out = String::with_capacity(haystack.len());
    let mut i = 0;
    while i < bytes.len() {
        if i + nlen <= bytes.len() && &bytes[i..i + nlen] == nbytes {
            let left_ok = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
            let right_ok = i + nlen == bytes.len() || !bytes[i + nlen].is_ascii_alphanumeric();
            if left_ok && right_ok {
                out.push_str(replacement);
                i += nlen;
                continue;
            }
        }
        let ch = haystack[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Normalize legacy MTG phrasing to modern 2024+ Scryfall Oracle templating (word-boundary safe).
pub fn normalize_query_for_bm25(query: &str) -> String {
    let lower = clean_apostrophes(query).to_ascii_lowercase();
    let s1 = replace_word_phrase(&lower, "enters the battlefield", "enters");
    let s2 = replace_word_phrase(&s1, "enter the battlefield", "enter");
    replace_word_phrase(&s2, "under your control", "you control")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Polarity {
    You,
    Opponent,
}

fn find_word_positions(padded: &str, kw: &str) -> Vec<usize> {
    let mut out = Vec::new();
    let mut start = 0;
    while let Some(pos) = padded[start..].find(kw) {
        let abs = start + pos;
        out.push(abs);
        start = abs + kw.len().saturating_sub(1).max(1);
    }
    out
}

/// Infer `'you'` or `'opponent'` trigger-subject polarity from a natural-language MTG concept query.
/// Direct trigger subjects (`whenever you ...` / `whenever an opponent ...`) take precedence so
/// comma-less queries like `whenever you draw ... opponents lose life` resolve cleanly.
pub fn infer_query_polarity(query: &str) -> Option<Polarity> {
    let cleaned = clean_apostrophes(query.trim()).to_ascii_lowercase();
    if cleaned.is_empty() {
        return None;
    }
    // Collapse whitespace & strip surrounding quotes so quoted/double-spaced queries match identically to Python
    let collapsed: String = cleaned
        .replace('"', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return None;
    }
    let padded = format!(" {collapsed} ");

    let mut dir_you = padded.contains(" at the beginning of your ");
    let mut dir_opp = padded.contains(" at the beginning of each opponent")
        || padded.contains(" at the beginning of an opponent")
        || padded.contains(" at the beginning of each other player")
        || padded.contains(" at the beginning of an other player");
    let mut ctrl_you = false;
    let mut ctrl_opp = false;

    for pat in [
        " punish opponent",
        " prevent opponent",
        " stop opponent",
        " opponent can't ",
        " opponents can't ",
        " opponent cant ",
        " opponents cant ",
        " opponent cannot ",
        " opponents cannot ",
        " opponent would gain ",
        " opponents would gain ",
    ] {
        if padded.contains(pat) {
            ctrl_opp = true;
            break;
        }
    }

    // Scan every trigger keyword occurrence across all clauses (including comma-separated multi-triggers!)
    for sentence in collapsed.split(&['.', '\n', ';'][..]) {
        let s_pad = format!(" {} ", sentence.trim());
        for kw in [" whenever ", " when ", " every time ", " if "] {
            for pos in find_word_positions(&s_pad, kw) {
                let after = &s_pad[pos + kw.len()..];
                // Stop scanning at the next comma so effect-clause words don't bleed into control checks
                let up_to_comma = after.split(',').next().unwrap_or(after);
                let is_direct_opp = up_to_comma.starts_with("an opponent ")
                    || up_to_comma.starts_with("an opponent's ")
                    || up_to_comma.starts_with("a opponent ")
                    || up_to_comma.starts_with("opponent ")
                    || up_to_comma.starts_with("opponent's ")
                    || up_to_comma.starts_with("opponents ")
                    || up_to_comma.starts_with("opponents' ")
                    || up_to_comma.starts_with("each opponent ")
                    || up_to_comma.starts_with("each opponent's ")
                    || up_to_comma.starts_with("another player ")
                    || up_to_comma.starts_with("another player's ");
                if is_direct_opp {
                    dir_opp = true;
                } else if kw != " if " && up_to_comma.starts_with("you ") {
                    dir_you = true;
                } else if kw != " if " {
                    let window: String = up_to_comma.chars().take(50).collect();
                    let w_pad = format!(" {window} ");
                    if w_pad.contains(" opponent controls")
                        || w_pad.contains(" opponents control")
                        || w_pad.contains(" opponent's control")
                        || w_pad.contains(" an opponent's ")
                        || w_pad.contains(" opponents' ")
                    {
                        ctrl_opp = true;
                    }
                    if w_pad.contains(" you control")
                        || w_pad.contains(" under your control")
                        || w_pad.contains(" your graveyard")
                    {
                        ctrl_you = true;
                    }
                }
            }
        }
    }

    if dir_you && !dir_opp {
        return Some(Polarity::You);
    }
    if dir_opp && !dir_you {
        return Some(Polarity::Opponent);
    }
    if dir_you && dir_opp {
        return None;
    }
    match (ctrl_you, ctrl_opp) {
        (true, false) => Some(Polarity::You),
        (false, true) => Some(Polarity::Opponent),
        _ => None,
    }
}

pub struct QueryExpansion {
    /// Ordered `(tag_id, weight)` pairs for `score_tag_query`
    pub tag_weights: Vec<(u32, f32)>,
    pub tag_slugs: Vec<String>,
    pub extra_terms: String,
    pub polarity: Option<Polarity>,
}

fn find_subseq_spans(haystack: &[String], needle: &[String]) -> Vec<(usize, usize)> {
    let m = needle.len();
    if m == 0 || m > haystack.len() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for i in 0..=(haystack.len() - m) {
        if haystack[i..i + m] == *needle {
            out.push((i, i + m));
        }
    }
    out
}

pub fn expand_concept_query(pack: &Pack, query: &str) -> QueryExpansion {
    let clean = clean_apostrophes(query.trim());
    if clean.is_empty() {
        return QueryExpansion {
            tag_weights: Vec::new(),
            tag_slugs: Vec::new(),
            extra_terms: String::new(),
            polarity: None,
        };
    }

    let norm_words = extract_norm_words(&clean);
    let mut weight_map: HashMap<u32, f32> = HashMap::new();
    let mut order: Vec<u32> = Vec::new();
    let mut extra_parts: Vec<&str> = Vec::new();

    let mut add_tag = |raw_slug: &str, w: f32| {
        if let Some(tid) = pack.resolve_tag(raw_slug) {
            let entry = weight_map.entry(tid).or_insert_with(|| {
                order.push(tid);
                0.0
            });
            if w > *entry {
                *entry = w;
            }
        }
    };

    // 1. General MTG player-slang & mechanic lexicon with longest-span non-overlapping suppression
    let mut candidates: Vec<(usize, usize, usize, &LexiconEntry)> = Vec::new();
    for (idx_e, entry) in lexicon().iter().enumerate() {
        let mut best_span: Option<(usize, usize)> = None;
        for ph in &entry.phrases {
            let ph_toks = extract_norm_words(ph);
            for sp in find_subseq_spans(&norm_words, &ph_toks) {
                if best_span.map_or(true, |b| (sp.1 - sp.0) > (b.1 - b.0)) {
                    best_span = Some(sp);
                }
            }
        }
        if let Some((start, end)) = best_span {
            candidates.push((end - start, start, idx_e, entry));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.cmp(&b.2)));

    let mut claimed: Vec<(usize, usize)> = Vec::new();
    for (length, start, _, entry) in candidates {
        let end = start + length;
        if claimed.iter().any(|&(cs, ce)| cs <= start && end <= ce) {
            continue;
        }
        claimed.push((start, end));
        for (idx_t, t) in entry.tags.iter().enumerate() {
            add_tag(t, if idx_t == 0 { 1.0 } else { 0.75 });
        }
        if !entry.terms.is_empty() {
            extra_parts.push(&entry.terms);
        }
    }

    // 2. Direct Scryfall tag slug & alias matching over unclaimed 1-4 word n-grams
    let n_w = norm_words.len();
    for span in [4usize, 3, 2, 1] {
        if n_w < span {
            continue;
        }
        for i in 0..=(n_w - span) {
            let end = i + span;
            if claimed.iter().any(|&(cs, ce)| cs <= i && end <= ce) {
                continue;
            }
            if span == 1
                && (norm_words[i].len() < 4
                    || is_desc_stopword(&norm_words[i])
                    || is_blocked_unigram_alias(&norm_words[i]))
            {
                continue;
            }
            let cand = norm_words[i..end].join("-");
            if pack.resolve_tag(&cand).is_some() {
                claimed.push((i, end));
                add_tag(&cand, if span >= 2 { 1.0 } else { 0.7 });
            }
        }
    }

    // 2.5 Tag-Phrase Expansion matcher (high-precision per-phrase IDF + coverage)
    for (slug_cand, w_ph) in match_tag_phrases(&clean, 2) {
        add_tag(slug_cand, w_ph);
    }

    // 3. High-precision Scryfall tag description matching when no direct tag/lexicon matched
    if order.is_empty() {
        let q_terms: HashSet<&str> = norm_words
            .iter()
            .map(String::as_str)
            .filter(|w| w.len() >= 4 && !is_desc_stopword(w))
            .collect();
        if q_terms.len() >= 2 {
            let mut desc_hits: Vec<(f32, u32)> = Vec::new();
            for tid in 0..pack.tag_descs.len() {
                let desc = pack.tag_descs.get(tid);
                if desc.is_empty() {
                    continue;
                }
                let d_words = extract_norm_words(desc);
                let d_set: HashSet<&str> = d_words.iter().map(String::as_str).collect();
                let overlap = q_terms.iter().filter(|w| d_set.contains(**w)).count();
                if overlap >= 2 {
                    let frac = (overlap as f32) / (q_terms.len() as f32);
                    if frac >= 0.45 {
                        desc_hits.push((overlap as f32 + frac, tid as u32));
                    }
                }
            }
            desc_hits.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            for (_, tid) in desc_hits.into_iter().take(3) {
                if !weight_map.contains_key(&tid) {
                    order.push(tid);
                    weight_map.insert(tid, 0.6);
                }
            }
        }
    }

    let tag_weights: Vec<(u32, f32)> = order.iter().map(|&tid| (tid, weight_map[&tid])).collect();
    let tag_slugs: Vec<String> = order
        .iter()
        .map(|&tid| pack.tag_slugs.get(tid as usize).to_string())
        .collect();

    QueryExpansion {
        tag_weights,
        tag_slugs,
        extra_terms: extra_parts.join(" "),
        polarity: infer_query_polarity(&clean),
    }
}

// ------------------------------------------------------------------ CR 603.1 Same-Ability Fit

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrigMatcher {
    DrawMatters,
    SecondDraw,
    DrawHate,
    DeathTrigger,
    LeavesBattlefield,
    SacrificeOutlet,
    Tokenfall,
    EtbTrigger,
    AttackTrigger,
    CastTrigger,
    Magecraft,
    Lifegain,
    DiscardMatters,
    Landfall,
    SubjectYou,
    SubjectOpp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayoffMatcher {
    OppLifeLoss,
    Burn,
    CreatureTokens,
    AnyTokens,
    DrawEngine,
    Ramp,
    Lifegain,
    Mill,
    Reanimate,
}

pub struct SameAbilitySpec {
    pub triggers: Vec<TrigMatcher>,
    pub subject: Option<TrigMatcher>,
    pub payoffs: Vec<PayoffMatcher>,
}

pub fn build_same_ability_spec(
    pack: &Pack,
    tags: Option<&[String]>,
    any_tags: Option<&[Vec<String>]>,
    trigger_subject: Option<&str>,
) -> Option<SameAbilitySpec> {
    let mut slugs: Vec<String> = Vec::new();
    for t in tags.into_iter().flatten() {
        let sl = pack
            .resolve_tag(t)
            .map(|id| pack.tag_slugs.get(id as usize).to_string())
            .unwrap_or_else(|| t.trim().to_ascii_lowercase());
        slugs.push(sl);
    }
    for grp in any_tags.into_iter().flatten() {
        for t in grp {
            let sl = pack
                .resolve_tag(t)
                .map(|id| pack.tag_slugs.get(id as usize).to_string())
                .unwrap_or_else(|| t.trim().to_ascii_lowercase());
            slugs.push(sl);
        }
    }

    let mut triggers = Vec::new();
    let mut payoffs = Vec::new();
    for sl in &slugs {
        let tm = match sl.as_str() {
            "draw-matters" => Some(TrigMatcher::DrawMatters),
            "second-draw-matters" => Some(TrigMatcher::SecondDraw),
            "draw-hate" => Some(TrigMatcher::DrawHate),
            "death-trigger" => Some(TrigMatcher::DeathTrigger),
            "leaves-battlefield-trigger" => Some(TrigMatcher::LeavesBattlefield),
            "sacrifice-outlet" | "free-sacrifice-outlet" | "repeatable-sacrifice-outlet" => {
                Some(TrigMatcher::SacrificeOutlet)
            }
            "tokenfall" => Some(TrigMatcher::Tokenfall),
            "etb-trigger" => Some(TrigMatcher::EtbTrigger),
            "attack-trigger" => Some(TrigMatcher::AttackTrigger),
            "cast-trigger" => Some(TrigMatcher::CastTrigger),
            "magecraft" => Some(TrigMatcher::Magecraft),
            "lifegain-trigger" | "lifegain-matters" => Some(TrigMatcher::Lifegain),
            "discard-matters" => Some(TrigMatcher::DiscardMatters),
            "landfall" => Some(TrigMatcher::Landfall),
            _ => None,
        };
        if let Some(m) = tm {
            if !triggers.contains(&m) {
                triggers.push(m);
            }
        }
        let pm = match sl.as_str() {
            "opponent-loses-life" | "drain-life" | "burn-player" => Some(PayoffMatcher::OppLifeLoss),
            "burn" => Some(PayoffMatcher::Burn),
            "repeatable-creature-tokens" => Some(PayoffMatcher::CreatureTokens),
            "repeatable-token-generator" => Some(PayoffMatcher::AnyTokens),
            "draw-engine" | "repeatable-draw" => Some(PayoffMatcher::DrawEngine),
            "ramp" => Some(PayoffMatcher::Ramp),
            "lifegain" => Some(PayoffMatcher::Lifegain),
            "mill" => Some(PayoffMatcher::Mill),
            "reanimate" => Some(PayoffMatcher::Reanimate),
            _ => None,
        };
        if let Some(m) = pm {
            if !payoffs.contains(&m) {
                payoffs.push(m);
            }
        }
    }

    let subject = match trigger_subject {
        Some("you") => Some(TrigMatcher::SubjectYou),
        Some("opponent") => Some(TrigMatcher::SubjectOpp),
        _ => None,
    };

    if (!triggers.is_empty() || subject.is_some()) && !payoffs.is_empty() {
        Some(SameAbilitySpec {
            triggers,
            subject,
            payoffs,
        })
    } else {
        None
    }
}

fn strip_reminder_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut depth = 0u32;
    for ch in s.chars() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    out
}

/// Extract ALL comma-bounded trigger clauses in an ability paragraph (CR 603.1).
/// Only includes `"if "` replacement/conditional clauses when `allow_if == true` (matching Python `DrawMatters`/`DrawHate`),
/// so `"Activate only if an opponent..."` never falsely counts as a triggered ability.
fn trigger_clauses<'a>(ab_low: &'a str, allow_if: bool) -> Vec<&'a str> {
    let mut out = Vec::new();
    let kws: &[&str] = if allow_if {
        &["whenever ", "when ", "at the beginning of ", "if "]
    } else {
        &["whenever ", "when ", "at the beginning of "]
    };
    let bytes = ab_low.as_bytes();
    for &kw in kws {
        let mut search_from = 0;
        while let Some(rel) = ab_low[search_from..].find(kw) {
            let pos = search_from + rel;
            let left_ok = pos == 0 || !bytes[pos - 1].is_ascii_alphanumeric();
            if left_ok {
                let rest = &ab_low[pos..];
                let end = rest.find(&[',', '.'][..]).unwrap_or(rest.len());
                out.push(&rest[..end]);
            }
            search_from = pos + kw.len();
        }
    }
    out
}

fn matches_trigger(ab_low: &str, m: TrigMatcher) -> bool {
    if m == TrigMatcher::SacrificeOutlet {
        return ab_low.contains("sacrifice ");
    }
    if m == TrigMatcher::DrawHate && ab_low.contains("for each opponent who drew") {
        return true;
    }
    let allow_if = matches!(m, TrigMatcher::DrawMatters | TrigMatcher::DrawHate);
    let clauses = trigger_clauses(ab_low, allow_if);
    if clauses.is_empty() {
        return false;
    }
    clauses.into_iter().any(|clause| match m {
        TrigMatcher::DrawMatters => clause.contains("draw"),
        TrigMatcher::SecondDraw => clause.contains("second card"),
        TrigMatcher::DrawHate => {
            clause.contains("draw") && (clause.contains("opponent") || clause.contains("player"))
        }
        TrigMatcher::DeathTrigger => {
            clause.contains("dies") || clause.contains("die") || clause.contains("put into a graveyard")
        }
        TrigMatcher::LeavesBattlefield => {
            clause.contains("leaves the battlefield") || clause.contains("leave the battlefield")
        }
        TrigMatcher::SacrificeOutlet => true,
        TrigMatcher::Tokenfall => clause.contains("token"),
        TrigMatcher::EtbTrigger => clause.contains("enters") || clause.contains("enter "),
        TrigMatcher::AttackTrigger => clause.contains("attacks") || clause.contains("attack"),
        TrigMatcher::CastTrigger => clause.contains("cast"),
        TrigMatcher::Magecraft => clause.contains("cast") || clause.contains("copy"),
        TrigMatcher::Lifegain => clause.contains("gain life") || clause.contains("gains life"),
        TrigMatcher::DiscardMatters => clause.contains("discard"),
        TrigMatcher::Landfall => clause.contains("land") && (clause.contains("enters") || clause.contains("enter ")),
        TrigMatcher::SubjectYou => {
            if clause.contains("attacks you") {
                return false;
            }
            clause.starts_with("whenever you ")
                || clause.starts_with("when you ")
                || clause.starts_with("at the beginning of your ")
                || (clause.contains("you control") && !clause.contains("planeswalker you control"))
                || clause.contains("under your control")
                || clause.contains("your graveyard")
        }
        TrigMatcher::SubjectOpp => {
            clause.contains("opponent")
                || clause.contains("another player")
                || clause.contains("each player")
                || clause.contains("other player")
        }
    })
}

fn matches_payoff(ab_low: &str, m: PayoffMatcher) -> bool {
    match m {
        PayoffMatcher::OppLifeLoss => {
            (ab_low.contains("loses ") || ab_low.contains("lose "))
                && ab_low.contains("life")
                && (ab_low.contains("opponent") || ab_low.contains("that player") || ab_low.contains("each player"))
                || (ab_low.contains("damage to ")
                    && (ab_low.contains("opponent") || ab_low.contains("any target") || ab_low.contains("that player")))
        }
        PayoffMatcher::Burn => ab_low.contains("deals ") && ab_low.contains("damage"),
        PayoffMatcher::CreatureTokens => {
            (ab_low.contains("create ") && ab_low.contains("token"))
                || ab_low.contains("put a +1/+1 counter")
                || ab_low.contains("put +1/+1 counter")
                || ab_low.contains("foreshadow counter")
                || ab_low.contains("hoofprint counter")
        }
        PayoffMatcher::AnyTokens => ab_low.contains("create ") && ab_low.contains("token"),
        PayoffMatcher::DrawEngine => {
            ab_low.contains("draw a card")
                || ab_low.contains("draw two")
                || ab_low.contains("draws a card")
                || ab_low.contains("draw cards")
                || ab_low.contains("draw x cards")
        }
        PayoffMatcher::Ramp => {
            ab_low.contains("add {")
                || (ab_low.contains("create ") && ab_low.contains("treasure"))
                || (ab_low.contains("search your library for") && ab_low.contains("land"))
        }
        PayoffMatcher::Lifegain => {
            (ab_low.contains("gain ") && ab_low.contains("life"))
                || (ab_low.contains("gains ") && ab_low.contains("life"))
        }
        PayoffMatcher::Mill => ab_low.contains("mills ") || ab_low.contains("mill "),
        PayoffMatcher::Reanimate => {
            ab_low.contains("return") && ab_low.contains("graveyard") && ab_low.contains("battlefield")
        }
    }
}

pub fn has_same_ability_fit(oracle_text: &str, spec: &SameAbilitySpec) -> bool {
    if oracle_text.is_empty() {
        return false;
    }
    let cleaned = strip_reminder_text(oracle_text);
    for line in cleaned.lines() {
        let ab = line.trim();
        if ab.is_empty() || ab == "//" {
            continue;
        }
        let low = ab.to_ascii_lowercase();
        let ok_t = spec.triggers.is_empty() || spec.triggers.iter().any(|&t| matches_trigger(&low, t));
        let ok_s = spec.subject.map_or(true, |s| matches_trigger(&low, s));
        let ok_p = spec.payoffs.iter().any(|&p| matches_payoff(&low, p));
        if ok_t && ok_s && ok_p {
            return true;
        }
    }
    false
}
