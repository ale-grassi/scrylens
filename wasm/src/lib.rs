//! `scrylens_wasm` — Compact Rust -> WASM search & deck analysis engine (`extern "C"` linear-memory bridge).

pub mod combos;
pub mod dense;
pub mod gaps;
pub mod guardrails;
pub mod index;
pub mod lexicon;
pub mod pack;
pub mod query;
pub mod text;

use combos::ComboIndex;
use dense::{DenseModels, QuantizedMatrix};
use index::SearchIndex;
use pack::Pack;
use query::QueryRequest;
use serde::Deserialize;
use serde_json::json;
use std::cell::RefCell;

struct EngineState {
    pack: Option<Pack>,
    index: Option<SearchIndex>,
    dense: DenseModels,
    combos: Option<ComboIndex>,
    js_mask: Option<Vec<u8>>,
    out_buf: Vec<u8>,
}

impl EngineState {
    const fn new() -> Self {
        Self {
            pack: None,
            index: None,
            dense: DenseModels::new(),
            combos: None,
            js_mask: None,
            out_buf: Vec::new(),
        }
    }

    fn model_status_json(&self) -> serde_json::Value {
        let mut active: Vec<&'static str> = Vec::new();
        if self.dense.has_synergy() {
            active.push("synergy");
        }
        if self.dense.has_svd() {
            active.push("svd");
        }
        if self.dense.has_potion() {
            active.push("potion");
        }
        json!({
            "synergy": self.dense.has_synergy(),
            "synergy_dim": self.dense.synergy.as_ref().map(|m| m.dim),
            "synergy_b2": self.dense.has_synergy_b2(),
            "synergy_v4": self.dense.has_synergy_v4(),
            "svd": self.dense.has_svd(),
            "svd_dim": self.dense.svd.as_ref().map(|m| m.dim),
            "potion": self.dense.has_potion(),
            "potion_cards": self.dense.has_potion_cards(),
            "potion_dim": self.dense.potion_cards.as_ref().map(|m| m.dim),
            "index_built": self.index.is_some(),
            "combos_loaded": self.combos.is_some(),
            "active": active,
        })
    }

    fn set_ok<T: serde::Serialize>(&mut self, val: &T) -> i32 {
        self.out_buf = serde_json::to_vec(val).unwrap_or_else(|e| {
            format!("{{\"error\":\"serialize failed: {e}\"}}").into_bytes()
        });
        0
    }

    fn set_err(&mut self, msg: &str) -> i32 {
        self.out_buf = serde_json::to_vec(&json!({ "error": msg })).unwrap_or_default();
        1
    }
}

thread_local! {
    static STATE: RefCell<EngineState> = const { RefCell::new(EngineState::new()) };
}

fn read_input_slice<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() || len == 0 {
        &[]
    } else {
        unsafe { std::slice::from_raw_parts(ptr, len) }
    }
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let buf = vec![0u8; len.max(1)].into_boxed_slice();
    Box::into_raw(buf) as *mut u8
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        unsafe {
            let slice = std::ptr::slice_from_raw_parts_mut(ptr, len.max(1));
            drop(Box::from_raw(slice));
        }
    }
}

fn take_owned_vec(ptr: *mut u8, len: usize) -> Vec<u8> {
    if ptr.is_null() {
        return Vec::new();
    }
    let mut v = unsafe {
        let slice = std::ptr::slice_from_raw_parts_mut(ptr, len.max(1));
        Box::from_raw(slice).into_vec()
    };
    if len == 0 {
        v.clear();
    }
    v
}

#[no_mangle]
pub extern "C" fn out_ptr() -> *const u8 {
    STATE.with(|st| st.borrow().out_buf.as_ptr())
}

#[no_mangle]
pub extern "C" fn out_len() -> usize {
    STATE.with(|st| st.borrow().out_buf.len())
}

#[no_mangle]
pub extern "C" fn load_pack(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        match Pack::parse(bytes) {
            Ok(p) => {
                let meta = p.meta.clone();
                s.pack = Some(p);
                s.index = None;
                s.dense.clear();
                s.combos = None;
                s.js_mask = None;
                s.set_ok(&meta)
            }
            Err(e) => s.set_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn build_index() -> i32 {
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        let idx = SearchIndex::build(p);
        let summary = json!({
            "n_cards": idx.n_cards,
            "tfidf_vocab": idx.tf_post.idf.len(),
            "bm25_vocab": idx.bm_post.idf.len(),
            "tag_vocab": idx.tag_idf.len(),
        });
        s.index = Some(idx);
        s.set_ok(&summary)
    })
}

#[no_mangle]
pub extern "C" fn set_mask(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        if bytes.is_empty() {
            s.js_mask = None;
        } else {
            s.js_mask = Some(bytes.to_vec());
        }
        s.set_ok(&json!({ "ok": true }))
    })
}

/// Export all card oracle texts separated by `\x1e` so JS worker can run fast native `RegExp` filters.
#[no_mangle]
pub extern "C" fn get_oracles() -> i32 {
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        let mut out = Vec::with_capacity(p.oracles.data.len() + p.n_cards);
        for i in 0..p.n_cards {
            if i > 0 {
                out.push(0x1e);
            }
            out.extend_from_slice(p.oracles.get(i).as_bytes());
        }
        s.out_buf = out;
        0
    })
}

#[no_mangle]
pub extern "C" fn find(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: QueryRequest = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid query JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        let res = query::run_find(p, s.index.as_ref(), s.combos.as_ref(), &req, s.js_mask.as_deref());
        match res {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

/// Take ownership of an `alloc(len)` buffer containing `SLMV` v1 Synergy-128 weights.
/// Caller MUST NOT call `dealloc(ptr, len)` after invoking this function.
#[no_mangle]
pub extern "C" fn load_synergy_owned(ptr: *mut u8, len: usize) -> i32 {
    let buf = take_owned_vec(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let (n_cards, key_hash) = match s.pack {
            Some(ref p) => (p.n_cards, p.meta.card_keys_sha12.clone()),
            None => return s.set_err("Pack not loaded"),
        };
        match QuantizedMatrix::from_slmv_owned(buf, Some(n_cards), Some(&key_hash)) {
            Ok(mat) => {
                s.dense.synergy = Some(mat);
                let status = s.model_status_json();
                s.set_ok(&status)
            }
            Err(e) => s.set_err(&e),
        }
    })
}

/// Take ownership of an `alloc(len)` buffer containing `SLMV` v1 SVD-192 weights.
/// Caller MUST NOT call `dealloc(ptr, len)` after invoking this function.
#[no_mangle]
pub extern "C" fn load_svd_owned(ptr: *mut u8, len: usize) -> i32 {
    let buf = take_owned_vec(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let (n_cards, key_hash) = match s.pack {
            Some(ref p) => (p.n_cards, p.meta.card_keys_sha12.clone()),
            None => return s.set_err("Pack not loaded"),
        };
        match QuantizedMatrix::from_slmv_owned(buf, Some(n_cards), Some(&key_hash)) {
            Ok(mat) => {
                s.dense.svd = Some(mat);
                let status = s.model_status_json();
                s.set_ok(&status)
            }
            Err(e) => s.set_err(&e),
        }
    })
}

/// Take ownership of an `alloc(len)` buffer containing `SLMV` v1 Potion-32M card embeddings.
/// Caller MUST NOT call `dealloc(ptr, len)` after invoking this function.
#[no_mangle]
pub extern "C" fn load_potion_cards_owned(ptr: *mut u8, len: usize) -> i32 {
    let buf = take_owned_vec(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let (n_cards, key_hash) = match s.pack {
            Some(ref p) => (p.n_cards, p.meta.card_keys_sha12.clone()),
            None => return s.set_err("Pack not loaded"),
        };
        match QuantizedMatrix::from_slmv_owned(buf, Some(n_cards), Some(&key_hash)) {
            Ok(mat) => {
                if let Some(ref toks) = s.dense.potion_tokens {
                    if toks.dim != mat.dim {
                        s.dense.potion_tokens = None;
                    }
                }
                s.dense.potion_cards = Some(mat);
                let status = s.model_status_json();
                s.set_ok(&status)
            }
            Err(e) => s.set_err(&e),
        }
    })
}

/// Take ownership of an `alloc(len)` buffer containing `SLMV` v1 Potion-32M token embeddings.
/// Caller MUST NOT call `dealloc(ptr, len)` after invoking this function.
#[no_mangle]
pub extern "C" fn load_potion_tokens_owned(ptr: *mut u8, len: usize) -> i32 {
    let buf = take_owned_vec(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        if s.pack.is_none() {
            return s.set_err("Pack not loaded");
        }
        match QuantizedMatrix::from_slmv_owned(buf, None, None) {
            Ok(mat) => {
                if let Some(cards_dim) = s.dense.potion_cards.as_ref().map(|c| c.dim) {
                    if cards_dim != mat.dim {
                        return s.set_err(&format!(
                            "Potion token dimension mismatch (tokens={}, cards={cards_dim})",
                            mat.dim
                        ));
                    }
                }
                s.dense.potion_tokens = Some(mat);
                let status = s.model_status_json();
                s.set_ok(&status)
            }
            Err(e) => s.set_err(&e),
        }
    })
}

#[derive(Deserialize)]
struct UnloadModelReq {
    model: Option<String>,
}

#[no_mangle]
pub extern "C" fn unload_model(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let which = if bytes.is_empty() {
            "all".to_string()
        } else {
            match serde_json::from_slice::<UnloadModelReq>(bytes) {
                Ok(r) => r.model.unwrap_or_else(|| "all".to_string()),
                Err(e) => return s.set_err(&format!("Invalid unload_model JSON: {e}")),
            }
        };
        match which.as_str() {
            "synergy" => s.dense.synergy = None,
            "svd" => s.dense.svd = None,
            "potion" => {
                s.dense.potion_cards = None;
                s.dense.potion_tokens = None;
            }
            "all" | "" => s.dense.clear(),
            other => return s.set_err(&format!("Unknown model '{other}'")),
        }
        let status = s.model_status_json();
        s.set_ok(&status)
    })
}

#[no_mangle]
pub extern "C" fn model_status() -> i32 {
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let status = s.model_status_json();
        s.set_ok(&status)
    })
}

#[no_mangle]
pub extern "C" fn load_combos_owned(ptr: *mut u8, len: usize) -> i32 {
    let buf = take_owned_vec(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let (n_cards, key_hash) = match s.pack {
            Some(ref p) => (p.n_cards, p.meta.card_keys_sha12.clone()),
            None => return s.set_err("Pack not loaded"),
        };
        match ComboIndex::from_slcb_bytes(&buf, n_cards, &key_hash) {
            Ok(cidx) => {
                let info = json!({
                    "loaded": true,
                    "n_variants": cidx.n_variants,
                    "snapshot_date": cidx.snapshot_date,
                });
                s.combos = Some(cidx);
                s.set_ok(&info)
            }
            Err(e) => s.set_err(&e),
        }
    })
}

#[derive(Deserialize)]
struct CheckCombosReq {
    deck: String,
    limit: Option<usize>,
}

#[no_mangle]
pub extern "C" fn check_combos(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: CheckCombosReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid check_combos JSON: {e}")),
        };
        let (Some(ref p), Some(ref cidx)) = (&s.pack, &s.combos) else {
            return s.set_err("Combo index not loaded");
        };
        match cidx.scan_deck_text(p, &req.deck, req.limit.unwrap_or(30)) {
            Ok(rep) => s.set_ok(&rep),
            Err(e) => s.set_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn discover(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: QueryRequest = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid query JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        let res = query::run_discover(p, s.index.as_ref(), &s.dense, s.combos.as_ref(), &req, s.js_mask.as_deref());
        match res {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn similar(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: QueryRequest = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid query JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        let res = query::run_similar(p, s.index.as_ref(), &s.dense, &req, s.js_mask.as_deref());
        match res {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[derive(Deserialize)]
struct GapsReq {
    deck: String,
}

#[no_mangle]
pub extern "C" fn gaps(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: GapsReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid gaps JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        match gaps::analyze_gaps(p, s.combos.as_ref(), &req.deck) {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[derive(Deserialize)]
struct DeckCutsReq {
    deck: String,
    limit: Option<usize>,
    synergy_beta_k: Option<f32>,
}

#[no_mangle]
pub extern "C" fn deck_cuts(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: DeckCutsReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid deck_cuts JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        match query::deck_cuts(
            p,
            &s.dense,
            s.combos.as_ref(),
            &req.deck,
            req.limit.unwrap_or(12),
            req.synergy_beta_k.unwrap_or(8.0),
        ) {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn build_skeleton(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: query::SkeletonRequest = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid build_skeleton JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        match query::build_skeleton(p, s.index.as_ref(), &s.dense, &req) {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn discover_commanders(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: query::DiscoverCommandersReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid discover_commanders JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        match query::discover_commanders(p, s.index.as_ref(), &s.dense, &req) {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[no_mangle]
pub extern "C" fn deck_cards(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: GapsReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid deck_cards JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        match query::deck_cards(p, s.index.as_ref(), &req.deck) {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[derive(Deserialize)]
struct TagsReq {
    query: Option<String>,
    limit: Option<usize>,
}

#[no_mangle]
pub extern "C" fn tags(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: TagsReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid tags JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        let list = query::run_tags(p, req.query.as_deref().unwrap_or(""), req.limit.unwrap_or(50));
        s.set_ok(&list)
    })
}

#[derive(Deserialize)]
struct DetailReq {
    card: String,
}

#[no_mangle]
pub extern "C" fn card_detail(ptr: *const u8, len: usize) -> i32 {
    let bytes = read_input_slice(ptr, len);
    STATE.with(|st| {
        let mut s = st.borrow_mut();
        let req: DetailReq = match serde_json::from_slice(bytes) {
            Ok(r) => r,
            Err(e) => return s.set_err(&format!("Invalid card_detail JSON: {e}")),
        };
        let Some(ref p) = s.pack else {
            return s.set_err("Pack not loaded");
        };
        match query::card_detail(p, s.index.as_ref(), &req.card) {
            Ok(val) => s.set_ok(&val),
            Err(e) => s.set_err(&e),
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_self_name_and_color_aliases() {
        assert_eq!(
            text::normalize_self_name("Sheoldred, the Apocalypse", "When Sheoldred enters, draw.", true),
            "When CARDNAME enters, draw."
        );
        assert_eq!(
            text::normalize_self_name("Destroy the Evidence", "Destroy target land.", false),
            "Destroy target land."
        );
        assert_eq!(text::parse_color_identity_bits("esper").unwrap(), 1 | 2 | 4);
        assert_eq!(text::parse_color_identity_bits("sultai").unwrap(), 2 | 4 | 16);
        assert_eq!(text::parse_color_identity_bits("colorless").unwrap(), 0);
        assert!(text::parse_color_identity_bits("notacolor").is_err());
    }

    #[test]
    fn test_decklist_parser_edge_cases() {
        let raw = "\u{feff}Commander (1)\n1 Atraxa, Praetors' Voice (CMM)\n\n1 Sol Ring (CMM) 123 *F*\n1 Arcane Signet #ramp\nSB: 1 Swan Song\n";
        let d = gaps::parse_decklist_text(raw).unwrap();
        assert_eq!(d.commanders, vec!["Atraxa, Praetors' Voice"]);
        assert_eq!(d.mainboard.len(), 2);
        assert_eq!(d.mainboard[0].0, "Sol Ring");
        assert_eq!(d.mainboard[1].0, "Arcane Signet");
    }

    #[test]
    fn test_archidekt_multi_tag_and_spaces_in_label() {
        let raw = "1x Tymna the Weaver [Legends,Commander{top}] ^Have,#37d67a^\n1x Black Lotus [Maybeboard] ^Dont Have,#f47373^\n1x Teferi's Protection [Commander Protection]\n1X Sol Ring [Ramp] #fast\n";
        let d = gaps::parse_decklist_text(raw).unwrap();
        assert_eq!(d.commanders, vec!["Tymna the Weaver"]);
        assert_eq!(
            d.mainboard,
            vec![
                ("Teferi's Protection".to_string(), "Commander Protection".to_string()),
                ("Sol Ring".to_string(), "Ramp".to_string()),
            ]
        );
    }

    #[test]
    fn test_accented_foil_names_and_qty_cap() {
        let raw = "Commander\n1 Lord of the Nazgûl *F*\n\nDeck\n1 Nazgûl *F*\n1 Dandân *F*\n1 Séance *F*\n";
        let d = gaps::parse_decklist_text(raw).unwrap();
        assert_eq!(d.commanders, vec!["Lord of the Nazgûl"]);
        assert_eq!(d.mainboard.len(), 3);
        assert_eq!(d.mainboard[0].0, "Nazgûl");
        assert_eq!(d.mainboard[1].0, "Dandân");
        assert_eq!(d.mainboard[2].0, "Séance");

        assert!(gaps::parse_decklist_text("999999999 Sol Ring\n").is_err());
        assert!(gaps::parse_decklist_text("0 Sol Ring\n").is_err());

        // Moxfield MTGO export: mainboard -> SIDEBOARD: -> blank -> trailing Commander
        let mox_sb = "1 Sol Ring\n1 Arcane Signet\n\nSIDEBOARD:\n1 The One Ring\n\n1 Kaalia of the Vast\n";
        let dm = gaps::parse_decklist_text(mox_sb).unwrap();
        assert_eq!(dm.commanders, vec!["Kaalia of the Vast"]);
        assert_eq!(dm.mainboard.len(), 2);

        // ManaBox [COMMANDER] + [CREATURES] + [ARTIFACTS]
        let mb = "[COMMANDER]\n1 Kaalia of the Vast (2X2) 235\n[CREATURES]\n1 Avacyn, Angel of Hope\n[ARTIFACTS]\n1 Sol Ring\n[SIDEBOARD]\n1 The One Ring\n";
        let dmb = gaps::parse_decklist_text(mb).unwrap();
        assert_eq!(dmb.commanders, vec!["Kaalia of the Vast"]);
        assert_eq!(dmb.mainboard.len(), 2);

        // Deckstats inline #!Commander
        let ds = "1 Kaalia of the Vast #!Commander\n1 Sol Ring\n";
        let dds = gaps::parse_decklist_text(ds).unwrap();
        assert_eq!(dds.commanders, vec!["Kaalia of the Vast"]);
        assert_eq!(dds.mainboard.len(), 1);
    }

    fn write_str_col(vals: &[&str]) -> Vec<u8> {
        let mut data = Vec::new();
        let mut offsets = vec![0u32];
        for s in vals {
            data.extend_from_slice(s.as_bytes());
            offsets.push(data.len() as u32);
        }
        let mut out = Vec::new();
        out.extend_from_slice(&(vals.len() as u32).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        for o in offsets {
            out.extend_from_slice(&o.to_le_bytes());
        }
        out.extend_from_slice(&data);
        out
    }

    #[test]
    fn test_slpk_pack_parse_index_discover_similar_and_gaps() {
        let n = 3usize;
        let meta = serde_json::to_vec(&json!({
            "format": "SLPK",
            "version": 1,
            "built_at": "2026-12-27T00:00:00Z",
            "oracle_updated_at": "2026-12-27",
            "n_cards": n,
            "n_tags": 1,
            "n_game_changers": 0,
            "n_nonlegal": 1
        }))
        .unwrap();

        let mut fixed = Vec::new();
        for i in 0..n {
            let mut u = [0u8; 16];
            u[0] = (i as u8) + 1;
            fixed.extend_from_slice(&u);
        }
        for v in [6u16, 8, 4] {
            fixed.extend_from_slice(&v.to_le_bytes()); // cmc_x2: 3, 4, 2
        }
        for v in [350u32, 4600, 1900] {
            fixed.extend_from_slice(&v.to_le_bytes()); // edhrec_rank
        }
        for v in [20161111u32, 20221118, 20200424] {
            fixed.extend_from_slice(&v.to_le_bytes()); // released
        }
        fixed.extend_from_slice(&[1 | 4, 4, 2]); // ci_bits: WB, B, U
        fixed.extend_from_slice(&[1 | 4, 4, 2]); // color_bits
        fixed.extend_from_slice(&[pack::FLAG_SINGLE_CMDR, pack::FLAG_SLEEPER, 0]); // flags
        fixed.extend_from_slice(&[0, pack::ROLE_OWN_DRAW_DAMAGE, pack::ROLE_OWN_DRAW_BOARD]); // role_bits
        fixed.extend_from_slice(&[pack::TRIG_YOU, pack::TRIG_YOU, pack::TRIG_YOU]); // trig_bits
        for v in [4i16, 8, i16::MIN] {
            fixed.extend_from_slice(&v.to_le_bytes()); // power_x2
        }
        for v in [4i16, 6, i16::MIN] {
            fixed.extend_from_slice(&v.to_le_bytes()); // toughness_x2
        }

        let mut strings = Vec::new();
        strings.extend(write_str_col(&["Tymna the Weaver", "Gixian Puppeteer", "Ominous Seas"]));
        strings.extend(write_str_col(&["{1}{W}{B}", "{3}{B}", "{1}{U}"]));
        strings.extend(write_str_col(&[
            "Legendary Creature — Human Cleric",
            "Creature — Phyrexian Warlock",
            "Enchantment",
        ]));
        strings.extend(write_str_col(&["2/2", "4/3", ""]));
        strings.extend(write_str_col(&["", "", ""]));
        strings.extend(write_str_col(&["c16", "bro", "iko"]));
        strings.extend(write_str_col(&["Lifelink Partner", "", "Cycling"]));
        strings.extend(write_str_col(&[
            "Lifelink\nPay X life and draw X cards.",
            "Whenever you draw your second card each turn, each opponent loses 2 life and you gain 2 life.",
            "Whenever you draw a card, put a foreshadow counter on Ominous Seas.",
        ]));

        // Tags section: 1 tag ("draw-matters") matching cards 1 and 2
        let mut tags = Vec::new();
        tags.extend_from_slice(&1u32.to_le_bytes());
        tags.extend(write_str_col(&["draw-matters"]));
        tags.extend(write_str_col(&["Triggers on card draw."]));
        tags.extend_from_slice(&0u32.to_le_bytes()); // 0 edges
        let postings = vec![2u8, 1u8, 1u8]; // count=2, delta1=1 (doc 1), delta2=1 (doc 2)
        tags.extend_from_slice(&(postings.len() as u32).to_le_bytes());
        tags.extend_from_slice(&postings);
        let aliases = b"{}";
        tags.extend_from_slice(&(aliases.len() as u32).to_le_bytes());
        tags.extend_from_slice(aliases);

        let nonlegal = serde_json::to_vec(&vec!["Black Lotus"]).unwrap();

        let secs: Vec<(u32, Vec<u8>)> = vec![
            (pack::SECTION_META, meta),
            (pack::SECTION_FIXED, fixed),
            (pack::SECTION_STRINGS, strings),
            (pack::SECTION_TAGS, tags),
            (pack::SECTION_NONLEGAL, nonlegal),
        ];

        let mut offset = 16 + secs.len() * 16;
        offset = (offset + 7) & !7;
        let mut table = Vec::new();
        let mut body = Vec::new();
        for (sid, sbytes) in secs {
            table.extend_from_slice(&sid.to_le_bytes());
            table.extend_from_slice(&(offset as u32).to_le_bytes());
            table.extend_from_slice(&(sbytes.len() as u32).to_le_bytes());
            table.extend_from_slice(&0u32.to_le_bytes());
            body.extend_from_slice(&sbytes);
            offset += sbytes.len();
            while offset & 7 != 0 {
                body.push(0);
                offset += 1;
            }
        }
        let mut slpk = Vec::new();
        slpk.extend_from_slice(pack::PACK_MAGIC);
        slpk.extend_from_slice(&pack::PACK_VERSION.to_le_bytes());
        slpk.extend_from_slice(&(n as u32).to_le_bytes());
        slpk.extend_from_slice(&5u32.to_le_bytes());
        slpk.extend_from_slice(&table);
        slpk.extend_from_slice(&body);

        let p = Pack::parse(&slpk).expect("parse valid SLPK");
        assert_eq!(p.n_cards, 3);
        let sidx = SearchIndex::build(&p);
        let req = QueryRequest {
            concept: Some("whenever you draw your second card each turn each opponent loses life".into()),
            ci: Some("esper".into()),
            top: Some(3),
            ..Default::default()
        };
        let disc = query::run_discover(&p, Some(&sidx), &DenseModels::new(), None, &req, None).expect("discover ok");
        assert_eq!(disc.top[0].name, "Gixian Puppeteer");

        // Zero-build lightweight mode (no SearchIndex — used on Cloudflare Workers Free!)
        let disc_light = query::run_discover(&p, None, &DenseModels::new(), None, &req, None).expect("discover light ok");
        assert_eq!(disc_light.top[0].name, "Gixian Puppeteer");

        let sim_req = QueryRequest {
            like: Some(vec!["Gixian Puppeteer".into()]),
            top: Some(2),
            ..Default::default()
        };
        let sim = query::run_similar(&p, Some(&sidx), &DenseModels::new(), &sim_req, None).expect("similar ok");
        assert!(!sim.top.is_empty());
        let sim_light = query::run_similar(&p, None, &DenseModels::new(), &sim_req, None).expect("similar light ok");
        assert!(!sim_light.top.is_empty());

        // Test QuantizedMatrix (SLMV v1) + DenseModels SVD & Potion scoring + hash validation
        fn make_slmv(rows: &[Vec<f32>], key_hash: &str) -> Vec<u8> {
            let n_r = rows.len() as u32;
            let dim = rows[0].len() as u32;
            let mut out = Vec::new();
            out.extend_from_slice(dense::SLMV_MAGIC);
            out.extend_from_slice(&dense::SLMV_VERSION.to_le_bytes());
            out.extend_from_slice(&n_r.to_le_bytes());
            out.extend_from_slice(&dim.to_le_bytes());
            let mut kh = [0u8; 12];
            let kb = key_hash.as_bytes();
            kh[..kb.len().min(12)].copy_from_slice(&kb[..kb.len().min(12)]);
            out.extend_from_slice(&kh);
            let mut qbytes = Vec::new();
            for row in rows {
                let max_a = row.iter().map(|v| v.abs()).fold(0.0f32, f32::max);
                let sc = if max_a > 1e-12 { max_a / 127.0 } else { 1.0 };
                out.extend_from_slice(&sc.to_le_bytes());
                for &v in row {
                    let q = (v / sc).round().clamp(-127.0, 127.0) as i8;
                    qbytes.push(q as u8);
                }
            }
            out.extend_from_slice(&qbytes);
            out
        }

        let svd_buf = make_slmv(
            &[
                vec![1.0, 0.0, 0.0, 0.0],
                vec![0.0, 1.0, 0.0, 0.0],
                vec![0.0, 0.99, 0.14, 0.0],
            ],
            "abc123def456",
        );
        // Hash mismatch rejected
        assert!(QuantizedMatrix::from_slmv_owned(svd_buf.clone(), Some(3), Some("deadbeef0000")).is_err());
        // Row count mismatch rejected
        assert!(QuantizedMatrix::from_slmv_owned(svd_buf.clone(), Some(4), Some("abc123def456")).is_err());

        let mut dm = DenseModels::new();
        dm.svd = Some(QuantizedMatrix::from_slmv_owned(svd_buf, Some(3), Some("abc123def456")).unwrap());
        let sim_svd = query::run_similar(&p, Some(&sidx), &dm, &sim_req, None).expect("similar with svd");
        assert_eq!(sim_svd.active_models, vec!["svd"]);
        assert_eq!(sim_svd.top[0].name, "Ominous Seas");

        // Potion cards + tokens scoring (tokens point strongly to card 2: Ominous Seas)
        let pot_c = make_slmv(
            &[
                vec![1.0, 0.0, 0.0, 0.0],
                vec![0.0, 1.0, 0.0, 0.0],
                vec![0.0, 0.0, 1.0, 0.0],
            ],
            "abc123def456",
        );
        let pot_t = make_slmv(&[vec![0.0, 0.0, 0.0, 1.0], vec![0.0, 0.0, 20.0, 0.0]], "");
        dm.potion_cards = Some(QuantizedMatrix::from_slmv_owned(pot_c, Some(3), Some("abc123def456")).unwrap());
        dm.potion_tokens = Some(QuantizedMatrix::from_slmv_owned(pot_t, None, None).unwrap());
        let pot_req = QueryRequest {
            concept: Some("kraken tokens".into()),
            potion_token_ids: Some(vec![1]),
            top: Some(3),
            ..Default::default()
        };
        let disc_pot = query::run_discover(&p, Some(&sidx), &dm, None, &pot_req, None).expect("discover with potion");
        assert_eq!(disc_pot.active_models, vec!["potion"]);
        assert_eq!(disc_pot.top[0].name, "Ominous Seas");

        // Deck CI intersection guard: passing explicit `ci="WUBRG"` with an Orzhov (WB) commander
        // must intersect to WB and NEVER leak Blue card ("Ominous Seas")!
        let deck_ci_req = QueryRequest {
            for_deck_text: Some("Commander\n1 Tymna the Weaver\n".into()),
            ci: Some("WUBRG".into()),
            top: Some(5),
            ..Default::default()
        };
        let disc_deck = query::run_discover(&p, Some(&sidx), &dm, None, &deck_ci_req, None).expect("discover deck ci ok");
        assert!(
            disc_deck.top.iter().all(|c| !c.color_identity.contains('U')),
            "Off-color card leaked when explicit ci=WUBRG combined with WB commander: {:?}",
            disc_deck.top.iter().map(|c| (&c.name, &c.color_identity)).collect::<Vec<_>>()
        );

        // Synergy-128 gate: (a) `similar` must be 100% byte-identical with synergy loaded vs unloaded,
        // (b) `discover` with `for_deck_text` activates "synergy" and keeps `channel_groups = ["for_deck"]`!
        let sim_before = serde_json::to_string(&query::run_similar(&p, Some(&sidx), &dm, &sim_req, None).unwrap()).unwrap();
        let syn_buf = make_slmv(
            &[
                vec![1.0, 0.0, 0.0, 0.0],
                vec![0.95, 0.31, 0.0, 0.0],
                vec![0.0, 1.0, 0.0, 0.0],
            ],
            "abc123def456",
        );
        dm.synergy = Some(QuantizedMatrix::from_slmv_owned(syn_buf, Some(3), Some("abc123def456")).unwrap());
        let sim_after = serde_json::to_string(&query::run_similar(&p, Some(&sidx), &dm, &sim_req, None).unwrap()).unwrap();
        assert_eq!(sim_before, sim_after, "Synergy-128 must have zero effect on `similar`");
        let disc_syn = query::run_discover(&p, Some(&sidx), &dm, None, &deck_ci_req, None).expect("discover with synergy ok");
        assert!(disc_syn.active_models.iter().any(|m| m == "synergy"));
        assert_eq!(disc_syn.channel_groups, vec!["for_deck"]);
        assert_eq!(disc_syn.top[0].name, "Gixian Puppeteer");
        let disc_syn_light = query::run_discover(&p, None, &dm, None, &deck_ci_req, None).expect("discover light synergy ok");
        assert!(disc_syn_light.active_models.iter().any(|m| m == "synergy"));
        assert_eq!(disc_syn_light.top[0].name, "Gixian Puppeteer");

        let rep = gaps::analyze_gaps(&p, None, "Commander\n1 Tymna the Weaver\n\nDeck\n1 Black Lotus\n").expect("gaps ok");
        assert!(rep.missing_from_oracle.is_empty());
        assert!(rep.legality_issues.iter().any(|s| s.contains("not Commander-legal")));
        assert!(!rep.bracket.combos_checked);

        // Build a synthetic SLCB v2 buffer for the 3-card test pack:
        // Variant 0: 2-card exact combo [0: Tymna, 1: Gixian Puppeteer], bracket E (3), pop=500, salt=1.8, res="Infinite lifeloss"
        // Variant 1: 2-card template combo [0: Tymna, 2: Ominous Seas], tid0=42 (conditional)
        // Variant 2: 2-card exact combo [0: Tymna, 2: Ominous Seas] (off-color U for Tymna WB!)
        let mut slcb = Vec::new();
        slcb.extend_from_slice(combos::SLCB_MAGIC);
        slcb.extend_from_slice(&combos::SLCB_VERSION.to_le_bytes());
        slcb.extend_from_slice(&3u32.to_le_bytes()); // n_variants
        slcb.extend_from_slice(&3u32.to_le_bytes()); // n_cards
        slcb.extend_from_slice(&1u32.to_le_bytes()); // n_results
        slcb.extend_from_slice(&6u32.to_le_bytes()); // total_refs
        let mut kh12 = [0u8; 12];
        kh12.copy_from_slice(b"abc123def456");
        slcb.extend_from_slice(&kh12);
        slcb.extend_from_slice(b"20261227");
        for cid in [100u32, 200u32, 300u32] {
            slcb.extend_from_slice(&cid.to_le_bytes());
        }
        slcb.extend(write_str_col(&["Infinite lifeloss"]));
        slcb.extend_from_slice(&[2u8, 2u8, 2u8]); // n_pieces
        // flags: v0=(bracket 3<<4)=48, v1=(bracket 2<<4 | FLAG_HAS_TEMPLATE)=33, v2=(bracket 3<<4)=48
        slcb.extend_from_slice(&[3u8 << 4, (2u8 << 4) | combos::FLAG_HAS_TEMPLATE, 3u8 << 4]);
        slcb.extend_from_slice(&[0u8, 0u8, 0u8]); // cmdr_bits
        for pop in [500u16, 100u16, 50u16] {
            slcb.extend_from_slice(&pop.to_le_bytes());
        }
        for salt_x100 in [180u16, 0u16, 0u16] {
            slcb.extend_from_slice(&salt_x100.to_le_bytes());
        }
        for rid in [0u16, 0u16, 0u16] {
            slcb.extend_from_slice(&rid.to_le_bytes());
        }
        for t0 in [0u16, 42u16, 0u16] {
            slcb.extend_from_slice(&t0.to_le_bytes());
        }
        for t1 in [0u16, 0u16, 0u16] {
            slcb.extend_from_slice(&t1.to_le_bytes());
        }
        for pc in [0u16, 1u16, 0u16, 2u16, 0u16, 2u16] {
            slcb.extend_from_slice(&pc.to_le_bytes());
        }

        // Hash & card-count mismatch rejected
        assert!(ComboIndex::from_slcb_bytes(&slcb, 3, "deadbeef0000").is_err());
        assert!(ComboIndex::from_slcb_bytes(&slcb, 4, "abc123def456").is_err());
        let cidx = ComboIndex::from_slcb_bytes(&slcb, 3, "abc123def456").expect("valid SLCB");

        // Deck with ONLY Tymna (WB):
        // - Variant 0 (Tymna + Gixian Puppeteer, B <= WB) -> one_card_away!
        // - Variant 1 (template) -> ignored in one_card_away
        // - Variant 2 (Tymna + Ominous Seas, U not in WB) -> filtered out of one_card_away!
        let crep = cidx.scan_deck_text(&p, "Commander\n1 Tymna the Weaver\n", 10).expect("scan ok");
        assert_eq!(crep.present_count, 0);
        assert_eq!(crep.one_card_away_count, 1);
        assert_eq!(crep.one_card_away[0].id, "100-200");
        assert_eq!(crep.one_card_away[0].url, "https://commanderspellbook.com/combo/100-200/");
        assert_eq!(crep.one_card_away[0].missing_card.as_deref(), Some("Gixian Puppeteer"));

        // Deck with Tymna + Gixian Puppeteer -> present!
        let crep2 = cidx
            .scan_deck_text(&p, "Commander\n1 Tymna the Weaver\n\nDeck\n1 Gixian Puppeteer\n", 10)
            .expect("scan2 ok");
        assert_eq!(crep2.present_count, 1);
        assert_eq!(crep2.two_card_present_count, 1);
        assert_eq!(crep2.present[0].bracket_tag, "E");
        assert_eq!(crep2.present[0].salt, Some(1.8));

        // Unified bracket calculation incorporates untruncated 2-card combo -> Bracket 4 (High-Power) with zero contradictory reasons!
        let rep_combo = gaps::analyze_gaps(
            &p,
            Some(&cidx),
            "Commander\n1 Tymna the Weaver\n\nDeck\n1 Gixian Puppeteer\n",
        )
        .expect("gaps with combos ok");
        assert!(rep_combo.bracket.combos_checked);
        assert_eq!(rep_combo.bracket.two_card_combos_count, 1);
        assert_eq!(rep_combo.bracket.level, 4);
        assert!(rep_combo.bracket.label.contains("High-Power"));
        assert!(!rep_combo.bracket.reasons.iter().any(|r| r.contains("Battlecruiser")));

        // Discover & Find with exclude_two_card_combos=true excludes Gixian Puppeteer BEFORE top-K
        let no2c_req = QueryRequest {
            concept: Some("second card each turn opponent loses life".into()),
            combo_deck_text: Some("Commander\n1 Tymna the Weaver\n".into()),
            exclude_two_card_combos: Some(true),
            top: Some(5),
            ..Default::default()
        };
        let disc_no2c = query::run_discover(&p, Some(&sidx), &dm, Some(&cidx), &no2c_req, None).expect("discover no2c");
        assert!(disc_no2c.top.iter().all(|c| c.name != "Gixian Puppeteer"));

        // With exclude_two_card_combos=false, Gixian Puppeteer is kept AND annotated with two_card_combo_with=["Tymna the Weaver"]
        let badge_req = QueryRequest {
            combo_deck_text: Some("Commander\n1 Tymna the Weaver\n".into()),
            exclude_two_card_combos: Some(false),
            top: Some(5),
            ..Default::default()
        };
        let find_badge = query::run_find(&p, Some(&sidx), Some(&cidx), &badge_req, None).expect("find badge");
        let gix = find_badge.top.iter().find(|c| c.name == "Gixian Puppeteer").expect("gix present");
        assert_eq!(gix.two_card_combo_with.as_deref(), Some(&["Tymna the Weaver".to_string()][..]));
    }

    #[test]
    fn test_lexicon_polarity_and_same_ability_clauses() {
        use crate::lexicon::{
            has_same_ability_fit, infer_query_polarity, lexicon_entry_count, normalize_query_for_bm25,
            PayoffMatcher, Polarity, SameAbilitySpec, TrigMatcher,
        };

        assert!(lexicon_entry_count() >= 80, "embedded lexicon must load cleanly");

        // Word-boundary normalization (must not mangle 'centers the battlefield')
        assert_eq!(normalize_query_for_bm25("enters the battlefield"), "enters");
        assert_eq!(normalize_query_for_bm25("centers the battlefield"), "centers the battlefield");

        // Polarity edge cases matching Python
        assert_eq!(
            infer_query_polarity("whenever you draw your second card each turn opponents lose life"),
            Some(Polarity::You)
        );
        assert_eq!(
            infer_query_polarity("whenever an opponent\u{2019}s creature dies"),
            Some(Polarity::Opponent)
        );
        assert_eq!(
            infer_query_polarity("whenever opponents' creatures die"),
            Some(Polarity::Opponent)
        );
        assert_eq!(
            infer_query_polarity("at the beginning of each other player's upkeep"),
            Some(Polarity::Opponent)
        );
        assert_eq!(
            infer_query_polarity("  \"opponents can\u{2019}t gain life\"  "),
            Some(Polarity::Opponent)
        );
        assert_eq!(
            infer_query_polarity("whenever you draw, whenever an opponent draws"),
            None
        );

        // CR 603.1 multi-clause Same-Ability Fit:
        // 1. "At the beginning of your upkeep... If you do..." MUST match SubjectYou
        let spec_you = SameAbilitySpec {
            triggers: vec![],
            subject: Some(TrigMatcher::SubjectYou),
            payoffs: vec![PayoffMatcher::DrawEngine],
        };
        assert!(has_same_ability_fit(
            "At the beginning of your upkeep, exile the top two cards. If you do, draw a card.",
            &spec_you
        ));
        // 2. Effect-clause "you" MUST NOT match SubjectYou
        assert!(!has_same_ability_fit(
            "Whenever an opponent draws a card, you draw a card.",
            &spec_you
        ));
        // 3. "Activate only if an opponent has..." MUST NOT match SubjectOpp
        let spec_opp = SameAbilitySpec {
            triggers: vec![],
            subject: Some(TrigMatcher::SubjectOpp),
            payoffs: vec![PayoffMatcher::DrawEngine],
        };
        assert!(!has_same_ability_fit(
            "{2}: Draw a card. Activate only if an opponent has fewer cards in hand.",
            &spec_opp
        ));
        // 4. "attacks you or a planeswalker you control" MUST NOT match SubjectYou
        assert!(!has_same_ability_fit(
            "Whenever a creature attacks you or a planeswalker you control, draw a card.",
            &spec_you
        ));
    }

    #[test]
    fn test_slmv_v2_b2_adapter_and_f16() {
        // Verify IEEE 754 binary16 decoding
        assert_eq!(dense::f16_to_f32(0x0000), 0.0);
        assert_eq!(dense::f16_to_f32(0x3c00), 1.0);
        assert_eq!(dense::f16_to_f32(0xbc00), -1.0);
        assert_eq!(dense::f16_to_f32(0x3800), 0.5);
        assert!((dense::f16_to_f32(0x4100) - 2.5).abs() < 1e-6);
        assert!((dense::f16_to_f32(0x0001) - 5.9604645e-8).abs() < 1e-11);

        fn f32_to_f16_bits(v: f32) -> u16 {
            if v == 0.0 {
                return 0;
            }
            let bits = v.to_bits();
            let sign = ((bits >> 16) & 0x8000) as u16;
            let exp = ((bits >> 23) & 0xff) as i32 - 127 + 15;
            let mant = ((bits >> 13) & 0x03ff) as u16;
            if exp <= 0 {
                sign
            } else if exp >= 31 {
                sign | 0x7c00
            } else {
                sign | ((exp as u16) << 10) | mant
            }
        }

        let rows = vec![
            vec![1.0f32, 0.0, 0.0, 0.0],
            vec![0.8, 0.6, 0.0, 0.0],
            vec![0.0, 0.0, 1.0, 0.0],
            vec![0.2, 0.9, 0.3, 0.1],
        ];
        let n_r = rows.len();
        let dim = 4usize;
        let h_cnt = 3usize;
        let p_hid = 4usize;
        let s_hid = 2usize;

        let build_v2 = |mix_logit: f32, wc01: f32, alpha_vals: &[f32]| -> Vec<u8> {
            let mut out = Vec::new();
            out.extend_from_slice(dense::SLMV_MAGIC);
            out.extend_from_slice(&dense::SLMV_VERSION_V2.to_le_bytes());
            out.extend_from_slice(&(n_r as u32).to_le_bytes());
            out.extend_from_slice(&(dim as u32).to_le_bytes());
            out.extend_from_slice(b"abc123def456");
            let mut qbytes = Vec::new();
            for row in &rows {
                let max_a = row.iter().map(|v| v.abs()).fold(0.0f32, f32::max);
                let sc = if max_a > 1e-12 { max_a / 31.0 } else { 1.0 };
                out.extend_from_slice(&sc.to_le_bytes());
                for &v in row {
                    let q = (v / sc).round().clamp(-31.0, 31.0) as i8;
                    qbytes.push(q as u8);
                }
            }
            out.extend_from_slice(&qbytes);

            out.extend_from_slice(&dense::SLMV_FLAG_B2_ATTN4.to_le_bytes());
            out.extend_from_slice(&(h_cnt as u32).to_le_bytes());
            out.extend_from_slice(&(p_hid as u32).to_le_bytes());
            out.extend_from_slice(&(s_hid as u32).to_le_bytes());
            let alpha_scale = 1.5f32 / 127.0;
            out.extend_from_slice(&alpha_scale.to_le_bytes());
            out.extend_from_slice(&0.25f32.ln().to_le_bytes());
            out.extend_from_slice(&mix_logit.to_le_bytes());
            for &a in alpha_vals {
                let q = (a / alpha_scale).round().clamp(-127.0, 127.0) as i8;
                out.push(q as u8);
            }
            for _ in 0..(s_hid * 7 + s_hid + s_hid + 1) {
                out.extend_from_slice(&0.0f32.to_le_bytes());
            }
            for _ in 0..p_hid {
                out.extend_from_slice(&0.0f32.to_le_bytes());
            }
            for idx in 0..(h_cnt * dim) {
                let v = if idx % dim == (idx / dim) % dim { 1.0f32 } else { 0.0 };
                out.extend_from_slice(&v.to_le_bytes());
            }
            for d in 0..dim {
                for e in 0..dim {
                    let v = if d == 0 && e == 2 { wc01 } else { 0.0 };
                    out.extend_from_slice(&f32_to_f16_bits(v).to_le_bytes());
                }
            }
            for _ in 0..(dim * dim) {
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            for r in 0..dim {
                for c in 0..dim {
                    let v = if r == c { 1.0f32 } else { 0.0 };
                    out.extend_from_slice(&f32_to_f16_bits(v).to_le_bytes());
                }
            }
            for _ in 0..(h_cnt * dim * dim) {
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            for _ in 0..(p_hid * 2 * dim) {
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            for _ in 0..(h_cnt * dim * p_hid) {
                out.extend_from_slice(&0u16.to_le_bytes());
            }
            out
        };

        // 1. Identity equivalence: v2 matches v1 to < 1e-4
        let mut v1_buf = build_v2(-30.0, 0.0, &[0.0; 4]);
        let body_end = 28 + n_r * 4 + n_r * dim;
        v1_buf.truncate(body_end);
        v1_buf[4..8].copy_from_slice(&dense::SLMV_VERSION_V1.to_le_bytes());
        let m_v1 = QuantizedMatrix::from_slmv_owned(v1_buf, Some(n_r), Some("abc123def456")).unwrap();
        assert!(!m_v1.has_b2());

        let v2_id_buf = build_v2(-30.0, 0.0, &[0.0; 4]);
        let m_v2_id = QuantizedMatrix::from_slmv_owned(v2_id_buf, Some(n_r), Some("abc123def456")).unwrap();
        assert!(m_v2_id.has_b2());

        let s_v1 = m_v1.score_deck_synergy(&[0], &[1, 2], 0b00101, None, 8.0, 0.0);
        let s_v2_id = m_v2_id.score_deck_synergy(&[0], &[1, 2], 0b00101, None, 8.0, 0.0);
        for i in 0..n_r {
            assert!((s_v1[i] - s_v2_id[i]).abs() < 1e-4);
        }

        // 2. Non-zero asymmetric adapter boosts card 2
        let v2_shift_buf = build_v2(0.0, 2.0, &[0.0, -0.5, 1.0, 0.0]);
        let m_v2_shift = QuantizedMatrix::from_slmv_owned(v2_shift_buf, Some(n_r), Some("abc123def456")).unwrap();
        let s_shift = m_v2_shift.score_deck_synergy(&[0], &[1, 2], 0b00101, None, 8.0, 0.0);
        assert!(s_shift[2] > s_v1[2] + 0.2);

        // 3. Truncated SLMV v2 MUST fail (no silent downgrade)
        let mut trunc_v2 = build_v2(0.0, 0.0, &[0.0; 4]);
        trunc_v2.truncate(body_end);
        assert!(QuantizedMatrix::from_slmv_owned(trunc_v2, Some(n_r), Some("abc123def456")).is_err());

        // 4. Negative row scale MUST fail
        let mut neg_sc = build_v2(0.0, 0.0, &[0.0; 4]);
        neg_sc[28..32].copy_from_slice(&(-1.0f32).to_le_bytes());
        assert!(QuantizedMatrix::from_slmv_owned(neg_sc, Some(n_r), Some("abc123def456")).is_err());

        // 5. Deck parser hard cap (> 500 cards) MUST fail
        let huge_deck = (0..6).map(|i| format!("100 Card {i}")).collect::<Vec<_>>().join("\n");
        assert!(gaps::parse_decklist_text(&huge_deck).is_err());
    }

    #[test]
    fn test_slmv_v3_v41_settx_partner_symmetry_cold_cmdr_and_cfg() {
        fn f32_to_f16_bits(v: f32) -> u16 {
            if v == 0.0 {
                return 0;
            }
            let bits = v.to_bits();
            let sign = ((bits >> 16) & 0x8000) as u16;
            let exp = ((bits >> 23) & 0xff) as i32 - 127 + 15;
            let mant = ((bits >> 13) & 0x03ff) as u16;
            if exp <= 0 {
                sign
            } else if exp >= 31 {
                sign | 0x7c00
            } else {
                sign | ((exp as u16) << 10) | mant
            }
        }

        let rows = vec![
            vec![1.0f32, 0.0, 0.0, 0.0],
            vec![0.0, 1.0, 0.0, 0.0],
            vec![0.2, 0.1, 0.95, 0.0],
            vec![0.3, 0.7, 0.1, 0.6],
            vec![0.1, 0.2, 0.4, 0.88],
        ];
        let n_r = rows.len();
        let dim = 4usize;
        let h_cnt = 3usize;
        let p_hid = 4usize;
        let s_hid = 2usize;
        let n_tx_layers = 2usize;
        let n_tx_heads = 2usize;
        let d_h = dim / n_tx_heads;
        let partner_hid = 4usize;

        let mut out = Vec::new();
        out.extend_from_slice(dense::SLMV_MAGIC);
        out.extend_from_slice(&dense::SLMV_VERSION_V3.to_le_bytes());
        out.extend_from_slice(&(n_r as u32).to_le_bytes());
        out.extend_from_slice(&(dim as u32).to_le_bytes());
        out.extend_from_slice(b"v4hash123456");
        let mut qbytes = Vec::new();
        for row in &rows {
            let max_a = row.iter().map(|v| v.abs()).fold(0.0f32, f32::max);
            let sc = if max_a > 1e-12 { max_a / 31.0 } else { 1.0 };
            out.extend_from_slice(&sc.to_le_bytes());
            for &v in row {
                let q = (v / sc).round().clamp(-31.0, 31.0) as i8;
                qbytes.push(q as u8);
            }
        }
        out.extend_from_slice(&qbytes);

        // Trailer header
        out.extend_from_slice(&dense::SLMV_FLAG_V41_SETTX.to_le_bytes());
        out.extend_from_slice(&(h_cnt as u32).to_le_bytes());
        out.extend_from_slice(&(p_hid as u32).to_le_bytes());
        out.extend_from_slice(&(s_hid as u32).to_le_bytes());
        out.extend_from_slice(&(n_tx_layers as u32).to_le_bytes());
        out.extend_from_slice(&(n_tx_heads as u32).to_le_bytes());
        out.extend_from_slice(&(partner_hid as u32).to_le_bytes());
        let alpha_scale = 1.5f32 / 127.0;
        out.extend_from_slice(&alpha_scale.to_le_bytes());
        out.extend_from_slice(&(-2.0f32).to_le_bytes()); // raw_head_tau
        out.extend_from_slice(&2.0f32.to_le_bytes());    // head_mix_logit

        // alpha_in_i8 + is_bg_bits (card 1 is a Background!)
        for i in 0..n_r {
            let a = (i as f32) * 0.1 - 0.2;
            out.push(((a / alpha_scale).round().clamp(-127.0, 127.0) as i8) as u8);
        }
        out.push(0b0000_0010u8); // bit 1 set -> card 1 is Background

        // f32 small vectors & biases
        for j in 0..dim { out.extend_from_slice(&(0.05 * (j as f32 + 1.0)).to_le_bytes()); } // null_vis
        for j in 0..dim { out.extend_from_slice(&(-0.04 * (j as f32 + 1.0)).to_le_bytes()); } // null_cmdr
        for r in 0..3 {
            for j in 0..dim {
                out.extend_from_slice(&(0.03 * ((r + 1) as f32) * ((j + 1) as f32)).to_le_bytes());
            }
        }
        // state_w0 [s_hid, 8], state_b0 [s_hid], state_w1 [s_hid], state_b1 [1]
        for k in 0..(s_hid * 8) { out.extend_from_slice(&(0.05 * ((k % 5) as f32 - 2.0)).to_le_bytes()); }
        for _ in 0..s_hid { out.extend_from_slice(&0.02f32.to_le_bytes()); }
        for _ in 0..s_hid { out.extend_from_slice(&0.15f32.to_le_bytes()); }
        out.extend_from_slice(&(-0.1f32).to_le_bytes());
        // head_proto_b0 [p_hid], head_proto_b1 [h_cnt * dim]
        for _ in 0..p_hid { out.extend_from_slice(&0.01f32.to_le_bytes()); }
        for idx in 0..(h_cnt * dim) {
            let v = if idx % dim == (idx / dim) % dim { 0.5f32 } else { 0.05 };
            out.extend_from_slice(&v.to_le_bytes());
        }
        // partner_attn_b0 [partner_hid], partner_attn_w1 [partner_hid], partner_attn_b1 [1]
        for _ in 0..partner_hid { out.extend_from_slice(&0.02f32.to_le_bytes()); }
        for h in 0..partner_hid { out.extend_from_slice(&(0.1 * ((h as f32) - 1.0)).to_le_bytes()); }
        out.extend_from_slice(&0.0f32.to_le_bytes());

        // f16 dense matrices: wc_res, wd_res, head_key_w, head_wd, head_proto_w0, head_proto_w1, partner_attn_w0, partner_inter_w
        fn push_f16(out: &mut Vec<u8>, n: usize, scale: f32) {
            for k in 0..n {
                let v = scale * ((((k * 7 + 3) % 11) as f32) - 5.0);
                out.extend_from_slice(&f32_to_f16_bits(v).to_le_bytes());
            }
        }
        push_f16(&mut out, dim * dim, 0.02); // wc_res
        push_f16(&mut out, dim * dim, 0.02); // wd_res
        for r in 0..dim {
            for c in 0..dim {
                out.extend_from_slice(&f32_to_f16_bits(if r == c { 1.0 } else { 0.05 }).to_le_bytes());
            }
        }
        push_f16(&mut out, h_cnt * dim * dim, 0.02); // head_wd
        push_f16(&mut out, p_hid * 2 * dim, 0.05);   // head_proto_w0
        push_f16(&mut out, h_cnt * dim * p_hid, 0.05); // head_proto_w1
        push_f16(&mut out, partner_hid * 3 * dim, 0.05); // partner_attn_w0
        push_f16(&mut out, dim * dim, 0.04); // partner_inter_w

        // 2 SetTx layers
        for _ in 0..n_tx_layers {
            for _ in 0..dim { out.extend_from_slice(&1.0f32.to_le_bytes()); } // norm1_w
            for _ in 0..d_h { out.extend_from_slice(&1.0f32.to_le_bytes()); } // q_norm_w
            for _ in 0..d_h { out.extend_from_slice(&1.0f32.to_le_bytes()); } // k_norm_w
            for _ in 0..n_tx_heads { out.extend_from_slice(&(-1.5f32).to_le_bytes()); } // attn_bias
            for _ in 0..dim { out.extend_from_slice(&0.02f32.to_le_bytes()); } // ls1
            for _ in 0..dim { out.extend_from_slice(&1.0f32.to_le_bytes()); } // norm2_w
            for _ in 0..(2 * dim) { out.extend_from_slice(&0.01f32.to_le_bytes()); } // ff1_b
            for _ in 0..dim { out.extend_from_slice(&0.01f32.to_le_bytes()); } // ff2_b
            for _ in 0..dim { out.extend_from_slice(&0.02f32.to_le_bytes()); } // ls2
            push_f16(&mut out, 3 * dim * dim, 0.04); // qkv_w
            push_f16(&mut out, dim * dim, 0.04);     // out_w
            push_f16(&mut out, 2 * dim * dim, 0.04); // ff1_w
            push_f16(&mut out, dim * dim, 0.04);     // ff2_w
        }

        let m = QuantizedMatrix::from_slmv_owned(out, Some(n_r), Some("v4hash123456")).expect("parse SLMV v3");
        assert!(m.has_v41());
        assert!(!m.has_b2());

        // 1. Partner permutation invariance: [0, 1] === [1, 0] to < 1e-5!
        let s_ab = m.score_deck_synergy(&[0, 1], &[2, 3, 4], 0b00111, None, 8.0, 0.0);
        let s_ba = m.score_deck_synergy(&[1, 0], &[2, 3, 4], 0b00111, None, 8.0, 0.0);
        for i in 0..n_r {
            assert!(s_ab[i].is_finite());
            assert!((s_ab[i] - s_ba[i]).abs() < 1e-5, "partner asymmetry at {i}: {} vs {}", s_ab[i], s_ba[i]);
        }

        // 2. Cold commander (empty cmdrs, non-empty 99): zero NaN & non-zero scores!
        let s_cold = m.score_deck_synergy(&[], &[2, 3, 4], 0b00111, None, 8.0, 0.0);
        assert!(s_cold.iter().all(|v| v.is_finite()));
        assert!(s_cold.iter().any(|v| v.abs() > 0.1));

        // 3. Commander-only (k=0): zero NaN & non-zero scores!
        let s_cmdr = m.score_deck_synergy(&[0], &[], 0b00001, None, 8.0, 0.0);
        assert!(s_cmdr.iter().all(|v| v.is_finite()));
        assert!(s_cmdr.iter().any(|v| v.abs() > 0.1));

        // 4. Exact Commander-CFG Tactical Steering identity: s_cfg == s_full + gamma * (s_99 - s_cmdr)!
        let gamma = 0.35f32;
        let s_full = m.score_deck_synergy(&[0], &[2, 3, 4], 0b00111, None, 8.0, 0.0);
        let s_cfg = m.score_deck_synergy(&[0], &[2, 3, 4], 0b00111, None, 8.0, gamma);
        let s_cm_only = m.score_deck_synergy(&[0], &[], 0b00111, None, 8.0, 0.0);
        for i in 0..n_r {
            let expected = s_full[i] + gamma * (s_cold[i] - s_cm_only[i]);
            assert!((s_cfg[i] - expected).abs() < 1e-5, "CFG mismatch at {i}: {} vs {}", s_cfg[i], expected);
        }

        // 5. Amortized LOO fit scoring + explainability (deckmates + signal_source)
        let legal_mask = vec![true; n_r];
        let loo = m.score_deck_loo(&[0], &[2, 3, 4], 0b00111, &legal_mask, 8.0);
        assert_eq!(loo.len(), 3);
        for item in &loo {
            assert!(item.loo_score.is_finite());
            assert!((0.0..=100.0).contains(&item.fit_percentile));
        }
        let mates = m.explain_candidate_deckmates(1, &[0], &[2, 3, 4], 3);
        assert!(mates.len() <= 3);
        let sig = m.explain_signal_source(1, &[0], &[2, 3, 4], 0b00111, 8.0);
        assert!(matches!(sig, Some("commander" | "your_99" | "both")));
    }

    #[test]
    fn test_section_market_filters_prices_and_mana_sources() {
        let n = 4usize;
        let meta = serde_json::to_vec(&json!({
            "format": "SLPK",
            "version": 1,
            "built_at": "2026-12-30T00:00:00Z",
            "oracle_updated_at": "2026-12-30",
            "n_cards": n,
            "n_tags": 0,
            "n_game_changers": 0,
            "n_nonlegal": 0
        }))
        .unwrap();

        let mut fixed = Vec::new();
        for i in 0..n {
            let mut u = [0u8; 16];
            u[0] = (i as u8) + 10;
            fixed.extend_from_slice(&u);
        }
        // cmc_x2: 3, 2, 4, 0 (land)
        for v in [6u16, 4, 8, 0] {
            fixed.extend_from_slice(&v.to_le_bytes());
        }
        // edhrec_rank
        for v in [300u32, 1200, 8000, 50] {
            fixed.extend_from_slice(&v.to_le_bytes());
        }
        // released
        for v in [20161111u32, 20230623, 20240209, 20110617] {
            fixed.extend_from_slice(&v.to_le_bytes());
        }
        // ci_bits: WB (5), U (2), UB (6), WUBRG (31 -> Command Tower)
        fixed.extend_from_slice(&[1 | 4, 2, 2 | 4, 0]);
        // color_bits: WB (5), U (2), UB (6), C (0)
        fixed.extend_from_slice(&[1 | 4, 2, 2 | 4, 0]);
        // flags: Tymna cmdr, card1 normal, card2 normal, card3 land
        fixed.extend_from_slice(&[pack::FLAG_SINGLE_CMDR, 0, 0, pack::FLAG_IS_LAND]);
        fixed.extend_from_slice(&[0u8; 4]); // role_bits
        fixed.extend_from_slice(&[pack::TRIG_GENERIC_PARTNER, 0, 0, 0]); // trig_bits
        for v in [4i16, 2, 6, i16::MIN] {
            fixed.extend_from_slice(&v.to_le_bytes());
        }
        for v in [4i16, 2, 6, i16::MIN] {
            fixed.extend_from_slice(&v.to_le_bytes());
        }

        let mut strings = Vec::new();
        strings.extend(write_str_col(&[
            "Tymna the Weaver",
            "Budget Counter",
            "Expensive Mythic",
            "Command Tower",
        ]));
        strings.extend(write_str_col(&["{1}{W}{B}", "{U}{U}", "{2}{U}{B}", ""]));
        strings.extend(write_str_col(&[
            "Legendary Creature — Human Cleric",
            "Instant",
            "Creature — Horror",
            "Land",
        ]));
        strings.extend(write_str_col(&["2/2", "", "3/3", ""]));
        strings.extend(write_str_col(&["", "", "", ""]));
        strings.extend(write_str_col(&["c16", "ltr", "mkm", "cmd"]));
        strings.extend(write_str_col(&["Partner", "", "", ""]));
        strings.extend(write_str_col(&[
            "Partner\nPay X life and draw X cards.",
            "Counter target spell.",
            "This creature enters tapped. Draw two cards.",
            "{T}: Add one mana of any color in your commander's color identity.",
        ]));

        // Empty tags section
        let mut tags = Vec::new();
        tags.extend_from_slice(&0u32.to_le_bytes());
        tags.extend(write_str_col(&[]));
        tags.extend(write_str_col(&[]));
        tags.extend_from_slice(&0u32.to_le_bytes());
        tags.extend_from_slice(&0u32.to_le_bytes());
        let aliases = b"{}";
        tags.extend_from_slice(&(aliases.len() as u32).to_le_bytes());
        tags.extend_from_slice(aliases);

        let nonlegal = serde_json::to_vec(&Vec::<String>::new()).unwrap();

        // SECTION_MARKET: usd_cents, eur_cents, rarity (1=C,2=U,3=R,4=M), produced_mana_bits
        let mut market = Vec::new();
        for v in [3500u32, 150, 2400, 35] {
            market.extend_from_slice(&v.to_le_bytes());
        }
        for v in [2800u32, 120, 1950, 30] {
            market.extend_from_slice(&v.to_le_bytes());
        }
        market.extend_from_slice(&[4u8, 2, 4, 1]); // Mythic, Uncommon, Mythic, Common
        market.extend_from_slice(&[0u8, 0, 0, 1 | 2 | 4 | 8 | 16]); // Command Tower produces WUBRG

        let secs: Vec<(u32, Vec<u8>)> = vec![
            (pack::SECTION_META, meta),
            (pack::SECTION_FIXED, fixed),
            (pack::SECTION_STRINGS, strings),
            (pack::SECTION_TAGS, tags),
            (pack::SECTION_NONLEGAL, nonlegal),
            (pack::SECTION_MARKET, market),
        ];

        let mut offset = 16 + secs.len() * 16;
        offset = (offset + 7) & !7;
        let mut table = Vec::new();
        let mut body = Vec::new();
        for (sid, sbytes) in secs {
            table.extend_from_slice(&sid.to_le_bytes());
            table.extend_from_slice(&(offset as u32).to_le_bytes());
            table.extend_from_slice(&(sbytes.len() as u32).to_le_bytes());
            table.extend_from_slice(&0u32.to_le_bytes());
            body.extend_from_slice(&sbytes);
            offset += sbytes.len();
            while offset & 7 != 0 {
                body.push(0);
                offset += 1;
            }
        }
        let mut slpk = Vec::new();
        slpk.extend_from_slice(pack::PACK_MAGIC);
        slpk.extend_from_slice(&pack::PACK_VERSION.to_le_bytes());
        slpk.extend_from_slice(&(n as u32).to_le_bytes());
        slpk.extend_from_slice(&6u32.to_le_bytes());
        slpk.extend_from_slice(&table);
        slpk.extend_from_slice(&body);

        let p = Pack::parse(&slpk).expect("parse SLPK with SECTION_MARKET");
        assert_eq!(p.price_eur_cents[1], 120);
        assert_eq!(p.rarity[1], 2);
        assert_eq!(p.produced_mana_bits[3], 31);

        // 1. eur_max + sort=price_eur
        let budget_req = QueryRequest {
            eur_max: Some(5.0),
            sort: Some("price_eur".into()),
            top: Some(10),
            ..Default::default()
        };
        let res = query::run_find(&p, None, None, &budget_req, None).expect("budget find ok");
        assert_eq!(
            res.top.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(),
            vec!["Command Tower", "Budget Counter"]
        );
        assert_eq!(res.top[0].price_eur, Some(0.3));
        assert_eq!(res.top[0].produced_mana.as_deref(), Some("WUBRG"));

        // 2. rarity + not_rarities + colors exact + not_oracle_contains
        let rare_req = QueryRequest {
            rarities: Some(vec!["mythic".into()]),
            not_oracle_contains: Some(vec!["enters tapped".into()]),
            top: Some(10),
            ..Default::default()
        };
        let res_r = query::run_find(&p, None, None, &rare_req, None).expect("rarity find ok");
        assert_eq!(res_r.top.len(), 1);
        assert_eq!(res_r.top[0].name, "Tymna the Weaver");
        assert!(res_r.top[0].can_be_commander);
        assert!(res_r.top[0].is_partner_capable);

        let exact_u_req = QueryRequest {
            colors: Some("U".into()),
            color_mode: Some("exact".into()),
            top: Some(10),
            ..Default::default()
        };
        let res_u = query::run_find(&p, None, None, &exact_u_req, None).expect("exact color ok");
        assert_eq!(res_u.top.len(), 1);
        assert_eq!(res_u.top[0].name, "Budget Counter");

        let cmdr_req = QueryRequest {
            commander_only: Some(true),
            top: Some(10),
            ..Default::default()
        };
        let res_c = query::run_find(&p, None, None, &cmdr_req, None).expect("commander_only ok");
        assert_eq!(res_c.top.len(), 1);
        assert_eq!(res_c.top[0].name, "Tymna the Weaver");

        // 3. Gap analysis computes mana_pips, masked mana_sources, and deck price totals
        let deck = "Commander\n1 Tymna the Weaver\n\nDeck\n1 Command Tower\n";
        let rep = gaps::analyze_gaps(&p, None, deck).expect("gaps ok");
        assert_eq!(rep.composition.mana_pips.get("W"), Some(&1));
        assert_eq!(rep.composition.mana_pips.get("B"), Some(&1));
        // Command Tower masked to WB commander identity -> 1 W source, 1 B source, 0 U/R/G sources
        assert_eq!(rep.composition.mana_sources.get("W"), Some(&1));
        assert_eq!(rep.composition.mana_sources.get("B"), Some(&1));
        assert_eq!(rep.composition.mana_sources.get("U"), None);
        assert_eq!(rep.composition.priced_cards, 2);
        assert!((rep.composition.total_price_usd - 35.35).abs() < 0.01);
        assert!((rep.composition.total_price_eur - 28.30).abs() < 0.01);

        // 4. New filters: toughness_max, released_before, type_terms & not_type_terms
        let tterm_req = QueryRequest {
            type_terms: Some(vec!["cleric".into()]),
            top: Some(10),
            ..Default::default()
        };
        let res_tt = query::run_find(&p, None, None, &tterm_req, None).expect("type_terms ok");
        assert_eq!(res_tt.top.len(), 1);
        assert_eq!(res_tt.top[0].name, "Tymna the Weaver");

        let tmax_req = QueryRequest {
            toughness_max: Some(2.0),
            top: Some(10),
            ..Default::default()
        };
        let res_tm = query::run_find(&p, None, None, &tmax_req, None).expect("toughness_max ok");
        assert_eq!(res_tm.top.len(), 2);
        assert!(res_tm.top.iter().any(|c| c.name == "Tymna the Weaver"));
        assert!(res_tm.top.iter().all(|c| c.name != "Expensive Mythic"));

        let rbef_req = QueryRequest {
            released_before: Some("2020-01-01".into()),
            top: Some(10),
            ..Default::default()
        };
        let res_rb = query::run_find(&p, None, None, &rbef_req, None).expect("released_before ok");
        assert!(res_rb.top.iter().all(|c| c.released_at <= "2020-01-01".to_string()));
        assert!(res_rb.top.iter().any(|c| c.name == "Tymna the Weaver"));

        // 5. deck_cuts & build_skeleton run cleanly on pack
        let dm = DenseModels::new();
        let cuts = query::deck_cuts(
            &p,
            &dm,
            None,
            "Commander\n1 Tymna the Weaver\n\nDeck\n1 Budget Counter\n1 Expensive Mythic\n1 Command Tower\n",
            10,
            8.0,
        )
        .expect("deck_cuts ok");
        assert_eq!(cuts.total_scored, 2); // nonlands only

        let skel = query::build_skeleton(
            &p,
            None,
            &dm,
            &query::SkeletonRequest {
                commanders: vec!["Tymna the Weaver".into()],
                budget_eur: Some(10.0),
                budget_usd: None,
                no_gc: Some(true),
                theme: None,
                beta_k: Some(8.0),
            },
        )
        .expect("build_skeleton ok");
        assert_eq!(skel.commanders, vec!["Tymna the Weaver"]);
        assert!(skel.deck_text.contains("Commander\n1 Tymna the Weaver"));
        assert!(skel.deck_text.contains("Command Tower"));
    }
}
