//! MTG-aware self-name normalization and tokenizers matching Python's `cards.py` & `index.py`.

use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};

#[derive(Default)]
pub struct FxHasher(u64);

impl Hasher for FxHasher {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        for chunk in bytes.chunks(8) {
            let mut arr = [0u8; 8];
            arr[..chunk.len()].copy_from_slice(chunk);
            self.write_u64(u64::from_le_bytes(arr));
        }
    }

    fn write_u64(&mut self, x: u64) {
        self.0 = (self.0.rotate_left(5) ^ x).wrapping_mul(0x517cc1b727220a95);
        self.0 ^= self.0 >> 29;
    }

    fn write_u8(&mut self, x: u8) {
        self.write_u64(x as u64);
    }

    fn write_usize(&mut self, x: usize) {
        self.write_u64(x as u64);
    }
}

pub type FxMap<K, V> = HashMap<K, V, BuildHasherDefault<FxHasher>>;

pub const MTG_STOPWORDS: &[&str] = &[
    "the", "of", "to", "and", "in", "is", "it", "for", "on", "with", "as", "by", "at", "be",
    "this", "that", "from", "or", "an", "if", "are", "was", "has", "have", "its", "their",
];

#[inline]
fn is_word_char(c: Option<char>) -> bool {
    c.is_some_and(|ch| ch.is_alphanumeric() || ch == '_')
}

fn replace_word_boundary(text: &str, needle: &str, token: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    let mut last = 0usize;
    let mut from = 0usize;
    while let Some(pos) = text[from..].find(needle) {
        let s = from + pos;
        let e = s + needle.len();
        let left_ok = !is_word_char(text[..s].chars().next_back());
        let right_ok = !is_word_char(text[e..].chars().next());
        if left_ok && right_ok {
            out.push_str(&text[last..s]);
            out.push_str(token);
            last = e;
            from = e;
        } else {
            let step = text[s..].chars().next().map_or(1, char::len_utf8);
            from = s + step;
        }
    }
    out.push_str(&text[last..]);
    out
}

pub fn normalize_self_name(name: &str, text: &str, is_legendary: bool) -> String {
    if text.is_empty() {
        return String::new();
    }
    let mut cands: Vec<String> = Vec::new();
    let clen = |s: &str| s.chars().count();
    for part in name.split(" // ").map(str::trim) {
        if clen(part) >= 3 {
            cands.push(part.to_string());
        }
        if let Some((a, _)) = part.split_once(',') {
            let a = a.trim();
            if clen(a) >= 4 {
                cands.push(a.to_string());
            }
        }
        if is_legendary {
            if let Some((a, _)) = part.split_once(" the ") {
                let a = a.trim();
                if clen(a) >= 5 {
                    cands.push(a.to_string());
                }
            }
        }
    }
    cands.sort_by_key(|s| std::cmp::Reverse(clen(s)));
    cands.dedup();

    let mut res = text.to_string();
    for cand in &cands {
        if res.contains(cand.as_str()) {
            res = replace_word_boundary(&res, cand, "CARDNAME");
        }
    }
    res
}

pub fn build_rich_text(name: &str, type_line: &str, oracle_text: &str) -> String {
    let norm = normalize_self_name(name, oracle_text, type_line.contains("Legendary"));
    let collapsed = norm.split_whitespace().collect::<Vec<_>>().join(" ");
    let base_type = type_line.split('—').next().unwrap_or(type_line).trim();
    if collapsed.is_empty() {
        base_type.to_string()
    } else {
        format!("{base_type}. {collapsed}")
    }
}

/// Match Python's `(?u)\b[a-zA-Z0-9\+\-/']+\b` tokenizer used for Word 1-3 TF-IDF.
pub fn tfidf_tokens<'a>(s: &'a str, out: &mut Vec<&'a str>) {
    let b = s.as_bytes();
    let cls = |c: u8| c.is_ascii_alphanumeric() || matches!(c, b'+' | b'-' | b'/' | b'\'');
    let word_at = |i: usize| -> bool {
        if i >= b.len() {
            return false;
        }
        if b[i] < 128 {
            b[i].is_ascii_alphanumeric() || b[i] == b'_'
        } else {
            let mut k = i;
            while k > 0 && !s.is_char_boundary(k) {
                k -= 1;
            }
            is_word_char(s[k..].chars().next())
        }
    };
    let is_boundary = |i: usize| (i > 0 && word_at(i - 1)) != word_at(i);

    let mut i = 0usize;
    while i < b.len() {
        if cls(b[i]) && is_boundary(i) {
            let mut e = i;
            while e < b.len() && cls(b[e]) {
                e += 1;
            }
            let mut j = e;
            while j > i && !is_boundary(j) {
                j -= 1;
            }
            if j > i {
                out.push(&s[i..j]);
                i = j;
                continue;
            }
        }
        i += 1;
    }
}

/// Match Python's `BM25_TOKEN_RE` (`\{[^}]+\}|[+-]\d+/[+-]\d+|[a-z0-9]+(?:'[a-z]+)?`).
pub fn bm25_raw_tokens<'a>(s: &'a str, out: &mut Vec<&'a str>) {
    let b = s.as_bytes();
    let n = b.len();
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if c == b'{' {
            let mut e = i + 1;
            while e < n && b[e] != b'}' {
                e += 1;
            }
            if e < n && e > i + 1 {
                out.push(&s[i..=e]);
                i = e + 1;
                continue;
            }
        }
        if c == b'+' || c == b'-' {
            let mut e = i + 1;
            let d = e;
            while e < n && b[e].is_ascii_digit() {
                e += 1;
            }
            if e > d && e + 1 < n && b[e] == b'/' && (b[e + 1] == b'+' || b[e + 1] == b'-') {
                let mut f = e + 2;
                let g = f;
                while f < n && b[f].is_ascii_digit() {
                    f += 1;
                }
                if f > g {
                    out.push(&s[i..f]);
                    i = f;
                    continue;
                }
            }
        }
        if c.is_ascii_alphanumeric() {
            let mut e = i;
            while e < n && b[e].is_ascii_alphanumeric() {
                e += 1;
            }
            if e + 1 < n && b[e] == b'\'' && b[e + 1].is_ascii_alphabetic() {
                e += 1;
                while e < n && b[e].is_ascii_alphabetic() {
                    e += 1;
                }
            }
            out.push(&s[i..e]);
            i = e;
            continue;
        }
        i += 1;
    }
}

#[inline]
pub fn keep_bm25_token(tok: &str) -> bool {
    if tok.len() == 1 && !matches!(tok, "x" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8") {
        return false;
    }
    !MTG_STOPWORDS.contains(&tok)
}

/// Resolve MTG color-identity aliases (guilds, shards, wedges, 4c, 5c, mono, colorless) to 5-bit mask.
pub fn parse_color_identity_bits(raw: &str) -> Result<u8, String> {
    let norm = raw
        .trim()
        .to_lowercase()
        .split(|c: char| c.is_whitespace() || c == '_')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");

    let resolved: &str = match norm.as_str() {
        "colorless" | "colourless" => "C",
        "white" | "mono-white" => "W",
        "blue" | "mono-blue" => "U",
        "black" | "mono-black" => "B",
        "red" | "mono-red" => "R",
        "green" | "mono-green" => "G",
        "azorius" => "WU",
        "dimir" => "UB",
        "rakdos" => "BR",
        "gruul" => "RG",
        "selesnya" => "WG",
        "orzhov" | "silverquill" => "WB",
        "izzet" | "prismari" => "UR",
        "golgari" | "witherbloom" => "BG",
        "boros" | "lorehold" => "WR",
        "simic" | "quandrix" => "UG",
        "bant" | "brokers" => "WUG",
        "esper" | "obscura" => "WUB",
        "grixis" | "maestros" => "UBR",
        "jund" | "riveteers" => "BRG",
        "naya" | "cabaretti" => "WRG",
        "abzan" => "WBG",
        "jeskai" => "WUR",
        "sultai" => "UBG",
        "mardu" => "WBR",
        "temur" => "URG",
        "glint" | "glint-eye" | "sans-white" | "non-white" => "UBRG",
        "dune" | "dune-brood" | "sans-blue" | "non-blue" => "WBRG",
        "ink" | "ink-treader" | "sans-black" | "non-black" => "WURG",
        "witch" | "witch-maw" | "sans-red" | "non-red" => "WUBG",
        "yore" | "yore-tiller" | "sans-green" | "non-green" => "WUBR",
        "wubrg" | "five-color" | "five-colour" | "5-color" | "5c" | "rainbow" | "all" => "WUBRG",
        _ => raw.trim(),
    };

    if resolved.is_empty() {
        return Err("Color identity cannot be empty".into());
    }
    let mut bits = 0u8;
    for ch in resolved.chars() {
        match ch.to_ascii_uppercase() {
            'W' => bits |= 1,
            'U' => bits |= 2,
            'B' => bits |= 4,
            'R' => bits |= 8,
            'G' => bits |= 16,
            'C' => {}
            other => {
                return Err(format!(
                    "Invalid color identity '{raw}' (unexpected '{other}'). Use W/U/B/R/G/C or an MTG name like 'esper' or 'sultai'."
                ));
            }
        }
    }
    Ok(bits)
}
