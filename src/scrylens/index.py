"""Unified multi-view MTG card search index (BM25 + TF-IDF + Functional Oracle-Tag IDF + Dense + RRF)."""
from __future__ import annotations

import difflib
import hashlib
import inspect
import json
import math
import os
import re
import sys
import tempfile
import threading
import time
import zipfile
from collections import Counter
from collections.abc import Iterable
from pathlib import Path
from typing import Any

import numpy as np
from scipy import sparse
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.preprocessing import normalize

from . import synergy_model as synergy_mod
from .cards import (
    EXCLUDED_LAYOUTS,
    base_name,
    build_card_search_texts,
    canonical_cid,
    card_cache_key,
    card_cmc,
    card_image_urls,
    card_is_new_release,
    card_is_sleeper,
    card_layout_label,
    card_mana_cost,
    card_oracle_text,
    card_pt_loyalty,
    embedding_code_hash,
    parse_color_identity,
    scryfall_card_url,
    validate_iso_date,
)
from .config import CachePaths, atomic_write_text
from .refresh import full_embedding_code_hash, has_fastembed, has_model2vec
from .tags import NON_FUNCTIONAL_TAG_EXTRA, NON_FUNCTIONAL_TAG_ROOTS, OracleTagIndex, load_oracle_tags

# Default multi-view fusion weights
SEED_RRF_WEIGHTS: dict[str, float] = {"tfidf": 1.6, "tag": 1.4, "svd": 0.65, "potion": 0.20}
SEED_BLEND_WEIGHTS: dict[str, float] = {"tfidf": 0.45, "tag": 0.35, "svd": 0.17, "potion": 0.03}
CONCEPT_RRF_WEIGHTS: dict[str, float] = {"bm25": 1.5, "potion": 0.25, "tfidf": 0.90, "tag_prf": 0.40}
DEFAULT_POP_TIEBREAK_WEIGHT: float = 0.30
DEFAULT_RRF_K: int = 45

BM25_TOKEN_RE = re.compile(r"\{[^}]+\}|[+-]\d+/[+-]\d+|[a-z0-9]+(?:'[a-z]+)?", re.IGNORECASE)
MTG_STOPWORDS = frozenset({
    "the", "of", "to", "and", "in", "is", "it", "for", "on", "with", "as", "by", "at", "be",
    "this", "that", "from", "or", "an", "if", "are", "was", "has", "have", "its", "their",
})

SLIM_SCHEMA_VERSION = 4
SLIM_CARD_FIELDS = (
    "id", "name", "oracle_id", "mana_cost", "cmc", "color_identity", "colors",
    "type_line", "oracle_text", "keywords", "power", "toughness", "loyalty", "defense",
    "set", "released_at", "reprint", "edhrec_rank", "game_changer",
    "legalities", "layout", "games", "set_type",
)
_CI_BIT_MAP = {"W": 1, "U": 2, "B": 4, "R": 8, "G": 16}


def _atomic_save_npz(dest: Path, matrix: sparse.csr_matrix) -> None:
    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".npz")
    tmp = Path(tmp_name)
    try:
        os.close(fd)
        sparse.save_npz(tmp, matrix, compressed=True)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def tokenize_mtg(text: str) -> list[str]:
    """MTG-aware tokenizer preserving mana symbols `{2}{B}`, P/T mods `+1/+1`, exact inflection, and bigrams.

    Exact verb/number inflection (`draws` vs `draw`, `creatures` vs `creature`) is intentionally
    preserved because MTG rules text encodes subject and scope via inflection.
    """
    raw = [m.group(0).lower() for m in BM25_TOKEN_RE.finditer(text or "")]
    out: list[str] = []
    for tok in raw:
        if len(tok) == 1 and tok not in ("x", "1", "2", "3", "4", "5", "6", "7", "8"):
            continue
        if tok in MTG_STOPWORDS:
            continue
        out.append(tok)
    words = [t for t in out if not t.startswith("{")]
    for a, b in zip(words, words[1:], strict=False):
        out.append(f"{a}_{b}")
    return out


def rrf_fuse(
    ranked_lists: dict[str, list[int]],
    *,
    weights: dict[str, float] | None = None,
    k: int = 60,
) -> list[tuple[int, float, dict[str, int]]]:
    """Reciprocal Rank Fusion over named ranked index lists.

    Returns `[(card_idx, rrf_score, {channel: 1_based_rank}), ...]` sorted descending by score.
    """
    wmap = weights or {}
    scores: dict[int, float] = {}
    ranks_by_idx: dict[int, dict[str, int]] = {}
    for ch, idxs in ranked_lists.items():
        w = float(wmap.get(ch, 1.0))
        if w <= 0 or not idxs:
            continue
        seen_in_ch: set[int] = set()
        rank = 0
        for idx in idxs:
            if idx in seen_in_ch:
                continue
            seen_in_ch.add(idx)
            rank += 1
            scores[idx] = scores.get(idx, 0.0) + w / (k + rank)
            ranks_by_idx.setdefault(idx, {})[ch] = rank
    out = [(idx, sc, ranks_by_idx[idx]) for idx, sc in scores.items()]
    out.sort(key=lambda x: (-x[1], -len(x[2]), min(x[2].values()), x[0]))
    return out


def _slim_card(c: dict[str, Any]) -> dict[str, Any]:
    out = {k: c.get(k) for k in SLIM_CARD_FIELDS if k in c}
    if c.get("card_faces"):
        out["card_faces"] = [
            {
                k: f.get(k)
                for k in ("name", "mana_cost", "type_line", "oracle_text", "colors", "power", "toughness", "loyalty", "defense")
                if k in f
            }
            for f in c["card_faces"]
        ]
    return out


def _oracle_file_sig(oracle_path: Path) -> str:
    st = oracle_path.stat()
    return f"{st.st_size}:{int(st.st_mtime)}"


def _code_config_hash() -> str:
    """Hash retrieval-relevant code and tag-filter configuration so edits auto-invalidate disk caches."""
    h = hashlib.sha256()
    h.update(embedding_code_hash().encode("utf-8"))
    h.update(BM25_TOKEN_RE.pattern.encode("utf-8"))
    h.update(",".join(sorted(MTG_STOPWORDS)).encode("utf-8"))
    h.update(inspect.getsource(tokenize_mtg).encode("utf-8"))
    h.update(inspect.getsource(CardSearchIndex._load_or_build_sparse_indices).encode("utf-8"))
    h.update(inspect.getsource(OracleTagIndex.non_functional_slugs).encode("utf-8"))
    h.update(inspect.getsource(OracleTagIndex.ancestors_of_tag).encode("utf-8"))
    h.update(",".join(sorted(NON_FUNCTIONAL_TAG_ROOTS)).encode("utf-8"))
    h.update(",".join(sorted(NON_FUNCTIONAL_TAG_EXTRA)).encode("utf-8"))
    return h.hexdigest()[:16]


def _fingerprint_files(card_keys: list[str], tag_path: Path) -> str:
    h = hashlib.sha256()
    h.update(f"v6|code:{_code_config_hash()}|".encode())
    for ck in card_keys:
        h.update(ck.encode("utf-8"))
        h.update(b"\n")
    if tag_path.exists():
        st = tag_path.stat()
        h.update(f"tags:{st.st_size}:{int(st.st_mtime)}".encode())
    return h.hexdigest()[:24]


class CardSearchIndex:
    """Multi-view search & retrieval index over all Commander-legal paper MTG cards."""

    def __init__(
        self,
        *,
        cache_dir: Path | str | None = None,
        oracle_path: Path | str | None = None,
        tags_path: Path | str | None = None,
        load_dense: bool = True,
        quiet: bool = False,
    ):
        t0 = time.time()
        self.paths = CachePaths.from_dir(cache_dir)
        self.oracle_path = Path(oracle_path) if oracle_path is not None else self.paths.oracle_json
        self.tags_path = Path(tags_path) if tags_path is not None else self.paths.oracle_tags_json
        self.cache_dir = self.paths.root
        self.use_disk_cache = (
            self.oracle_path.resolve() == self.paths.oracle_json.resolve()
            and self.tags_path.resolve() == self.paths.oracle_tags_json.resolve()
        )

        if not self.oracle_path.exists():
            raise FileNotFoundError(
                f"Scryfall oracle cards cache not found at {self.oracle_path}. Run: scrylens refresh"
            )

        self.cards: list[dict[str, Any]] = []
        self.card_keys: list[str] = []
        osig = _oracle_file_sig(self.oracle_path)
        code_sig = embedding_code_hash()
        loaded_slim = False
        if self.use_disk_cache and self.paths.slim_cards_json.exists():
            try:
                spay = json.loads(self.paths.slim_cards_json.read_text(encoding="utf-8"))
                if (
                    spay.get("oracle_sig") == osig
                    and spay.get("code_sig") == code_sig
                    and spay.get("slim_v") == SLIM_SCHEMA_VERSION
                    and isinstance(spay.get("cards"), list)
                    and isinstance(spay.get("card_keys"), list)
                    and len(spay["card_keys"]) == len(spay["cards"])
                ):
                    self.cards = spay["cards"]
                    self.card_keys = spay["card_keys"]
                    loaded_slim = True
            except Exception:
                loaded_slim = False

        if not loaded_slim:
            with self.oracle_path.open("r", encoding="utf-8") as f:
                raw = json.load(f)
            for c in raw:
                if c.get("legalities", {}).get("commander") != "legal":
                    continue
                if c.get("layout") in EXCLUDED_LAYOUTS:
                    continue
                tl_low = (c.get("type_line") or "").lower()
                if tl_low.startswith("token ") or tl_low in ("emblem", "card"):
                    continue
                sc = _slim_card(c)
                self.cards.append(sc)
                self.card_keys.append(card_cache_key(sc))
            if self.use_disk_cache:
                atomic_write_text(
                    self.paths.slim_cards_json,
                    json.dumps(
                        {
                            "oracle_sig": osig,
                            "code_sig": code_sig,
                            "slim_v": SLIM_SCHEMA_VERSION,
                            "cards": self.cards,
                            "card_keys": self.card_keys,
                        },
                        ensure_ascii=False,
                    ),
                )

        self.n_cards = len(self.cards)
        self.tag_idx: OracleTagIndex = (
            load_oracle_tags(self.tags_path) if self.tags_path.exists() else OracleTagIndex([])
        )

        self.oracle_ids: list[str] = []
        self._rich_texts: list[str] | None = None
        self._clean_texts: list[str] | None = None
        self.cids: list[str] = []
        self.name_to_idx: dict[str, int] = {}
        self.lower_name_to_idx: dict[str, int] = {}

        for i, c in enumerate(self.cards):
            name = c["name"]
            self.oracle_ids.append(c.get("oracle_id", name))
            self.name_to_idx[name] = i
            self.lower_name_to_idx[name.lower()] = i
            if " // " in name:
                front = name.split(" // ")[0]
                self.name_to_idx.setdefault(front, i)
                self.lower_name_to_idx.setdefault(front.lower(), i)
            self.cids.append(canonical_cid(c.get("color_identity") or []))

        self._load_or_build_sparse_indices()
        self.X_bm25_csc = self.X_bm25_tf.tocsc()
        self._build_filter_arrays()

        self.emb_potion: np.ndarray | None = None
        self.emb_svd: np.ndarray | None = None
        self.emb_synergy: np.ndarray | None = None
        self.synergy_b2: dict[str, Any] | None = None
        self.synergy_v4: dict[str, Any] | None = None
        self.synergy_beta_k: float = synergy_mod.DEFAULT_SYNERGY_BETA_K
        self._potion_model = None
        self.bge_map: dict[str, np.ndarray] = {}
        self._bge_model = None
        self._dense_lock = threading.Lock()

        if load_dense and self.use_disk_cache:
            self._load_dense_caches()

        if not quiet:
            print(
                f"[scrylens] Index ready in {time.time() - t0:.2f}s | {self.n_cards:,} cards | "
                f"BM25 {self.X_bm25_tf.shape} | TF-IDF {self.X_tfidf.shape} | TagIDF {self.X_tags.shape}",
                file=sys.stderr,
            )

    def _ensure_search_texts(self) -> None:
        if self._rich_texts is None or self._clean_texts is None:
            rich: list[str] = []
            clean: list[str] = []
            for c in self.cards:
                rt, ct = build_card_search_texts(c, token="CARDNAME")
                rich.append(rt)
                clean.append(ct)
            self._rich_texts = rich
            self._clean_texts = clean

    @property
    def rich_texts(self) -> list[str]:
        self._ensure_search_texts()
        return self._rich_texts  # type: ignore[return-value]

    @property
    def clean_texts(self) -> list[str]:
        self._ensure_search_texts()
        return self._clean_texts  # type: ignore[return-value]

    def _load_or_build_sparse_indices(self) -> None:
        fp = _fingerprint_files(self.card_keys, self.tags_path)
        can_load = (
            self.use_disk_cache
            and self.paths.index_meta_json.exists()
            and self.paths.tfidf_npz.exists()
            and self.paths.tfidf_vocab_json.exists()
            and self.paths.bm25_npz.exists()
            and self.paths.bm25_meta_json.exists()
            and self.paths.tag_idf_npz.exists()
            and self.paths.tag_idf_meta_json.exists()
        )
        if can_load:
            try:
                meta = json.loads(self.paths.index_meta_json.read_text(encoding="utf-8"))
                if meta.get("fingerprint") == fp and meta.get("n_cards") == self.n_cards:
                    self.X_tfidf = sparse.load_npz(self.paths.tfidf_npz).tocsr()
                    tv = json.loads(self.paths.tfidf_vocab_json.read_text(encoding="utf-8"))
                    self.tfidf_vocab: dict[str, int] = tv["vocab"]
                    self.tfidf_idf: np.ndarray = np.asarray(tv["idf"], dtype=np.float32)

                    self.X_bm25_tf = sparse.load_npz(self.paths.bm25_npz).tocsr()
                    bm = json.loads(self.paths.bm25_meta_json.read_text(encoding="utf-8"))
                    self.bm25_vocab: dict[str, int] = bm["vocab"]
                    self.bm25_idf: np.ndarray = np.asarray(bm["idf"], dtype=np.float32)
                    self.bm25_doc_len: np.ndarray = np.asarray(bm["doc_len"], dtype=np.float32)
                    self.bm25_avgdl: float = float(bm["avgdl"])

                    self.X_tags = sparse.load_npz(self.paths.tag_idf_npz).tocsr()
                    tm = json.loads(self.paths.tag_idf_meta_json.read_text(encoding="utf-8"))
                    self.tag_slugs: list[str] = tm["slugs"]
                    self.tag_to_col: dict[str, int] = {s: i for i, s in enumerate(self.tag_slugs)}
                    self.tag_idf: np.ndarray = np.asarray(tm["idf"], dtype=np.float32)
                    return
            except Exception:
                pass

        # 1. Word 1-3 n-gram TF-IDF
        min_df_w = 2 if self.n_cards >= 20 else 1
        max_df_w = 0.65 if self.n_cards >= 20 else 1.0
        word_vec = TfidfVectorizer(
            ngram_range=(1, 3),
            sublinear_tf=True,
            min_df=min_df_w,
            max_df=max_df_w,
            max_features=80000,
            token_pattern=r"(?u)\b[a-zA-Z0-9\+\-/']+\b",
        )
        self.X_tfidf = normalize(word_vec.fit_transform(self.rich_texts), norm="l2", axis=1).tocsr().astype(np.float32)
        self.tfidf_vocab = {str(k): int(v) for k, v in word_vec.vocabulary_.items()}
        self.tfidf_idf = word_vec.idf_.astype(np.float32)

        # 2. MTG-aware BM25 over name + type + normalized oracle + keywords + functional tag phrases
        doc_counters: list[Counter[str]] = []
        df_counter: Counter[str] = Counter()
        doc_lens = np.zeros(self.n_cards, dtype=np.float32)
        for i, c in enumerate(self.cards):
            oid = self.oracle_ids[i]
            ftags = sorted(self.tag_idx.functional_tags_for_oid(oid))
            tag_text = " ".join(t.replace("-", " ") for t in ftags)
            kws = " ".join(c.get("keywords") or [])
            full_doc = f"{c['name']} {self.rich_texts[i]} {kws} {tag_text}"
            toks = tokenize_mtg(full_doc)
            cnt = Counter(toks)
            doc_counters.append(cnt)
            doc_lens[i] = float(len(toks))
            for tok in cnt:
                df_counter[tok] += 1

        min_bm25_df = 2 if self.n_cards >= 50 else 1
        bm25_terms = sorted(t for t, df in df_counter.items() if df >= min_bm25_df)
        self.bm25_vocab = {t: j for j, t in enumerate(bm25_terms)}
        n_terms = len(bm25_terms)
        self.bm25_idf = np.zeros(n_terms, dtype=np.float32)
        for t, j in self.bm25_vocab.items():
            df = df_counter[t]
            self.bm25_idf[j] = math.log(1.0 + (self.n_cards - df + 0.5) / (df + 0.5))

        rows: list[int] = []
        cols: list[int] = []
        vals: list[float] = []
        for i, cnt in enumerate(doc_counters):
            for tok, tf in cnt.items():
                col = self.bm25_vocab.get(tok)
                if col is not None:
                    rows.append(i)
                    cols.append(col)
                    vals.append(float(tf))
        self.X_bm25_tf = sparse.csr_matrix(
            (np.asarray(vals, dtype=np.float32), (rows, cols)),
            shape=(self.n_cards, max(1, n_terms)),
            dtype=np.float32,
        )
        self.bm25_doc_len = doc_lens
        self.bm25_avgdl = float(doc_lens.mean()) if self.n_cards > 0 else 1.0

        # 3. Functional Scryfall Oracle-Tag IDF matrix (direct=1.0, ancestor=0.5)
        bad_slugs = self.tag_idx.non_functional_slugs()
        func_slugs = sorted(s for s in self.tag_idx.by_slug if s not in bad_slugs)
        self.tag_slugs = func_slugs
        self.tag_to_col = {s: j for j, s in enumerate(func_slugs)}
        n_tags = len(func_slugs)

        t_rows: list[int] = []
        t_cols: list[int] = []
        t_vals: list[float] = []
        tag_df = np.zeros(max(1, n_tags), dtype=np.float32)

        if n_tags > 0:
            for i, oid in enumerate(self.oracle_ids):
                direct = self.tag_idx.functional_tags_for_oid(oid)
                if not direct:
                    continue
                weights_i: dict[int, float] = {}
                for slug in direct:
                    col = self.tag_to_col.get(slug)
                    if col is not None:
                        weights_i[col] = 1.0
                    for anc in self.tag_idx.ancestors_of_tag(slug):
                        acol = self.tag_to_col.get(anc)
                        if acol is not None and acol not in weights_i:
                            weights_i[acol] = 0.5
                for col, w in weights_i.items():
                    t_rows.append(i)
                    t_cols.append(col)
                    t_vals.append(w)
                    tag_df[col] += 1.0

            self.tag_idf = np.log((1.0 + self.n_cards) / (1.0 + tag_df[:n_tags])).astype(np.float32) + 1.0
            raw_tags = sparse.csr_matrix(
                (np.asarray(t_vals, dtype=np.float32), (t_rows, t_cols)),
                shape=(self.n_cards, n_tags),
                dtype=np.float32,
            )
            self.X_tags = normalize(raw_tags.multiply(self.tag_idf), norm="l2", axis=1).tocsr().astype(np.float32)
        else:
            self.tag_idf = np.zeros(0, dtype=np.float32)
            self.X_tags = sparse.csr_matrix((self.n_cards, 1), dtype=np.float32)

        if self.use_disk_cache:
            _atomic_save_npz(self.paths.tfidf_npz, self.X_tfidf)
            atomic_write_text(
                self.paths.tfidf_vocab_json,
                json.dumps({"vocab": self.tfidf_vocab, "idf": self.tfidf_idf.tolist()}),
            )
            _atomic_save_npz(self.paths.bm25_npz, self.X_bm25_tf)
            atomic_write_text(
                self.paths.bm25_meta_json,
                json.dumps({
                    "vocab": self.bm25_vocab,
                    "idf": self.bm25_idf.tolist(),
                    "doc_len": self.bm25_doc_len.tolist(),
                    "avgdl": self.bm25_avgdl,
                }),
            )
            _atomic_save_npz(self.paths.tag_idf_npz, self.X_tags)
            atomic_write_text(
                self.paths.tag_idf_meta_json,
                json.dumps({"slugs": self.tag_slugs, "idf": self.tag_idf.tolist()}),
            )
            atomic_write_text(self.paths.index_meta_json, json.dumps({"fingerprint": fp, "n_cards": self.n_cards}))

    def _save_bge_cache(self, path: Path | None = None) -> None:
        dest = path or self.paths.bge_cache
        target = dest.resolve() if dest.is_symlink() else dest
        target.parent.mkdir(parents=True, exist_ok=True)
        all_keys = sorted(self.bge_map.keys())
        fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=".bge.", suffix=".npz")
        tmp = Path(tmp_name)
        try:
            os.close(fd)
            if all_keys:
                all_embs = np.vstack([self.bge_map[k] for k in all_keys]).astype(np.float32)
                np.savez_compressed(
                    tmp,
                    keys=np.asarray(all_keys, dtype=str),
                    oids=np.asarray([k.split(":", 1)[0] for k in all_keys], dtype=str),
                    embs=all_embs,
                )
            else:
                np.savez_compressed(
                    tmp,
                    keys=np.asarray([], dtype="<U1"),
                    oids=np.asarray([], dtype="<U1"),
                    embs=np.zeros((0, 384), dtype=np.float32),
                )
            os.replace(tmp, target)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    def _load_bge_cache(self, path: Path | None = None) -> int:
        src = path or self.paths.bge_cache
        if not src.exists():
            return 0
        try:
            with np.load(src, allow_pickle=False) as z:
                raw_keys = [str(k) for k in z["keys"]] if "keys" in z.files else []
                raw_embs = (
                    np.asarray(z["embs"], dtype=np.float32)
                    if "embs" in z.files
                    else np.zeros((0, 384), dtype=np.float32)
                )
        except (ValueError, OSError, EOFError, KeyError, zipfile.BadZipFile) as e:
            print(f"[warn] Ignoring corrupt or incompatible BGE cache at {src} ({e}).", file=sys.stderr)
            return 0
        for k, vec in zip(raw_keys, raw_embs, strict=False):
            self.bge_map[k] = vec.astype(np.float32)
        return len(raw_keys)

    def _load_dense_caches(self) -> None:
        cur_code_hash = full_embedding_code_hash()
        want_potion = has_model2vec()
        meta_ok = False
        if self.paths.emb_meta_cache.exists():
            try:
                mdata = json.loads(self.paths.emb_meta_cache.read_text(encoding="utf-8"))
                meta_ok = mdata.get("code_hash") == cur_code_hash and (
                    not want_potion or bool(mdata.get("has_potion", False))
                )
            except Exception:
                meta_ok = False

        def _try_load_arrays() -> bool:
            if not self.paths.svd_cache.exists():
                return False
            try:
                svd = np.load(self.paths.svd_cache, allow_pickle=False).astype(np.float32)
                if svd.ndim != 2 or svd.shape[0] != self.n_cards:
                    return False
                pot: np.ndarray | None = None
                if self.paths.potion_cache.exists():
                    pot = np.load(self.paths.potion_cache, allow_pickle=False).astype(np.float32)
                    if pot.ndim != 2 or pot.shape[0] != self.n_cards:
                        return False
                self.emb_svd = svd
                self.emb_potion = pot
                return True
            except (ValueError, OSError, EOFError):
                return False

        aligned = False
        if meta_ok and self.paths.emb_keys_cache.exists():
            try:
                keys_ok = json.loads(self.paths.emb_keys_cache.read_text(encoding="utf-8")) == self.card_keys
                pot_ok = (not want_potion) or self.paths.potion_cache.exists()
                aligned = keys_ok and pot_ok and _try_load_arrays()
            except Exception:
                aligned = False

        if not aligned:
            from . import refresh

            refresh.rebuild_embeddings(cache_dir=self.paths.root, oracle_path=self.oracle_path, force=True)
            if not _try_load_arrays():
                raise RuntimeError(f"Failed to load rebuilt dense embeddings from {self.paths.root}")

        self._load_bge_cache(self.paths.bge_cache)
        self._load_synergy_cache()

    def _load_synergy_cache(self) -> None:
        """Load optional aligned ScryLens v4 synergy embeddings if present (or rebuild from local `synergy-v4.npz`)."""
        card_keys_sha12 = hashlib.sha256("\n".join(self.card_keys).encode("utf-8")).hexdigest()[:12]
        tags_sig = (
            f"{self.tags_path.stat().st_size}:{int(self.tags_path.stat().st_mtime)}"
            if self.tags_path.exists()
            else "none"
        )
        want_potion = self.emb_potion is not None
        sidecar_sig = synergy_mod._sidecar_cache_sig(self.paths.synergy_cold_sidecar_npz)
        onnx_sig = (
            synergy_mod._onnx_dir_sig(self.paths.synergy_cold_onnx_dir)
            if synergy_mod.has_cold_onnx_runtime()
            else "none"
        )

        def _try_load() -> bool:
            if not (self.paths.synergy_cache.exists() and self.paths.synergy_meta_cache.exists()):
                return False
            try:
                sm = json.loads(self.paths.synergy_meta_cache.read_text(encoding="utf-8"))
                onnx_ok = (not synergy_mod.has_cold_onnx_runtime()) or (sm.get("onnx_sig") == onnx_sig)
                if (
                    sm.get("card_keys_sha12") != card_keys_sha12
                    or int(sm.get("code_version", 0)) != synergy_mod.SYNERGY_CODE_VERSION
                    or sm.get("tags_sig") != tags_sig
                    or sm.get("sidecar_sig") != sidecar_sig
                    or not onnx_ok
                    or bool(sm.get("has_potion")) != want_potion
                ):
                    return False
                if synergy_mod.SYNERGY_RELEASE_SHA256 and sm.get("artifact_sha256") != synergy_mod.SYNERGY_RELEASE_SHA256:
                    return False
                arr = np.load(self.paths.synergy_cache, allow_pickle=False).astype(np.float32)
                if arr.ndim != 2 or arr.shape[0] != self.n_cards or arr.shape[1] == 0:
                    return False
                b2_loaded: dict[str, Any] | None = None
                v4_loaded: dict[str, Any] | None = None
                if bool(sm.get("has_v4")):
                    v4_loaded = synergy_mod.load_v4_adapters_npz(
                        self.paths.synergy_v4_cache, self.n_cards, int(arr.shape[1])
                    )
                    if v4_loaded is None:
                        return False
                elif bool(sm.get("has_b2")):
                    b2_loaded = synergy_mod.load_b2_adapters_npz(
                        self.paths.synergy_b2_cache, self.n_cards, int(arr.shape[1])
                    )
                    if b2_loaded is None:
                        return False
                self.emb_synergy = arr
                self.synergy_b2 = b2_loaded
                self.synergy_v4 = v4_loaded
                self.synergy_beta_k = float(sm.get("beta_k", synergy_mod.DEFAULT_SYNERGY_BETA_K))
                return True
            except Exception:
                return False

        if _try_load():
            return
        if self.paths.synergy_model_npz.exists():
            try:
                synergy_mod.build_synergy_cache(
                    cache_dir=self.paths.root,
                    oracle_path=self.oracle_path,
                    tags_path=self.tags_path,
                )
                _try_load()
            except Exception as exc:
                print(f"[warn] Skipping optional ScryLens v4 embeddings ({exc}).", file=sys.stderr)

    def resolve_card(self, name: str) -> int:
        if name in self.name_to_idx:
            return self.name_to_idx[name]
        low = name.strip().lower()
        if low in self.lower_name_to_idx:
            return self.lower_name_to_idx[low]
        close = difflib.get_close_matches(name, list(self.name_to_idx.keys()), n=5, cutoff=0.6)
        hint = f" Did you mean: {', '.join(close)}?" if close else ""
        raise ValueError(f"Card not found in Commander-legal DB: {name!r}.{hint}")

    def _build_filter_arrays(self) -> None:
        """Precompute compact numpy vectors once at load so `build_valid_mask` runs in ~1ms."""
        n = self.n_cards
        ci_bits = np.zeros(n, dtype=np.uint8)
        cmc_arr = np.zeros(n, dtype=np.float32)
        gc_arr = np.zeros(n, dtype=bool)
        land_arr = np.zeros(n, dtype=bool)
        perm_arr = np.zeros(n, dtype=bool)
        noncre_arr = np.zeros(n, dtype=bool)
        nonland_arr = np.zeros(n, dtype=bool)
        reprint_arr = np.zeros(n, dtype=bool)
        rel_arr = np.empty(n, dtype="<U10")
        trig_bits = np.zeros(n, dtype=np.uint8)
        tl_front_low: list[str] = []
        oid_to_idxs: dict[str, list[int]] = {}
        perm_types = ("creature", "artifact", "enchantment", "planeswalker", "battle")

        from .find import matches_trigger_subject
        from .gaps import is_permanent_fast_mana_gc

        for i, c in enumerate(self.cards):
            bits = 0
            for col in c.get("color_identity") or []:
                bits |= _CI_BIT_MAP.get(col, 0)
            ci_bits[i] = bits
            cmc_arr[i] = card_cmc(c)
            gc_arr[i] = bool(c.get("game_changer", False)) or is_permanent_fast_mana_gc(c.get("name") or "")
            reprint_arr[i] = bool(c.get("reprint", False))
            rel_arr[i] = str(c.get("released_at") or "")[:10]
            ot = card_oracle_text(c)
            tb = 0
            if matches_trigger_subject(ot, "you"):
                tb |= 1
            if matches_trigger_subject(ot, "opponent"):
                tb |= 2
            if matches_trigger_subject(ot, "any"):
                tb |= 4
            trig_bits[i] = tb
            tl = (c.get("type_line") or "").split(" // ")[0].lower()
            tl_front_low.append(tl)
            is_land = "land" in tl
            land_arr[i] = is_land
            nonland_arr[i] = not is_land
            perm_arr[i] = any(pt in tl for pt in perm_types)
            noncre_arr[i] = ("creature" not in tl) and (not is_land)
            oid_to_idxs.setdefault(self.oracle_ids[i], []).append(i)

        self._ci_bits = ci_bits
        self._cmc_arr = cmc_arr
        self._gc_arr = gc_arr
        self._land_arr = land_arr
        self._perm_arr = perm_arr
        self._noncre_arr = noncre_arr
        self._nonland_arr = nonland_arr
        self._reprint_arr = reprint_arr
        self._rel_arr = rel_arr
        self._trig_bits = trig_bits
        self._tl_front_low = tl_front_low
        self._oid_to_idxs = oid_to_idxs
        self._func_tag_descs: dict[str, str] = {
            slug: str((self.tag_idx.by_slug.get(slug) or {}).get("description") or "")
            for slug in self.tag_slugs
        }

    def _type_mask(self, types: list[str]) -> np.ndarray:
        """Vectorized mask matching any of `types` (identical semantics to `find.matches_type_filter`)."""
        m = np.zeros(self.n_cards, dtype=bool)
        for raw_t in types:
            t = raw_t.strip().lower()
            if not t:
                continue
            if t == "permanent":
                m |= self._perm_arr
            elif t == "noncreature":
                m |= self._noncre_arr
            elif t == "nonland":
                m |= self._nonland_arr
            else:
                hits = [i for i, tl in enumerate(self._tl_front_low) if t in tl]
                if hits:
                    m[hits] = True
        return m

    def _oids_to_mask(self, oids: set[str]) -> np.ndarray:
        m = np.zeros(self.n_cards, dtype=bool)
        idxs: list[int] = []
        for oid in oids:
            found = self._oid_to_idxs.get(oid)
            if found:
                idxs.extend(found)
        if idxs:
            m[idxs] = True
        return m

    def build_valid_mask(
        self,
        *,
        ci: str | None = None,
        no_gc: bool = False,
        exclude_lands: bool = False,
        exclude_names: set[str] | None = None,
        mv_min: float | None = None,
        mv_max: float | None = None,
        card_types: list[str] | None = None,
        not_types: list[str] | None = None,
        tags_all: list[str] | None = None,
        any_tag_groups: list[list[str]] | None = None,
        tags_not: list[str] | None = None,
        released_after: str | None = None,
        new_only: bool = False,
    ) -> np.ndarray:
        mask = np.ones(self.n_cards, dtype=bool)
        if ci is not None:
            allowed_ci = parse_color_identity(ci)
            allowed_bits = 0
            for col in allowed_ci:
                allowed_bits |= _CI_BIT_MAP.get(col, 0)
            mask &= (self._ci_bits & np.uint8(~allowed_bits & 0x1F)) == 0
        if no_gc:
            mask &= ~self._gc_arr
        if exclude_lands:
            mask &= ~self._land_arr
        if mv_min is not None:
            mask &= self._cmc_arr >= float(mv_min)
        if mv_max is not None:
            mask &= self._cmc_arr <= float(mv_max)
        if new_only:
            mask &= ~self._reprint_arr
        if released_after:
            rel_floor = validate_iso_date(released_after)
            mask &= self._rel_arr >= rel_floor

        want_types = [t.strip() for t in (card_types or []) if t.strip()]
        if want_types:
            mask &= self._type_mask(want_types)
        ban_types = [t.strip() for t in (not_types or []) if t.strip()]
        if ban_types:
            mask &= ~self._type_mask(ban_types)

        if exclude_names:
            excl_idxs: list[int] = []
            for nm in exclude_names:
                i1 = self.lower_name_to_idx.get(nm.lower())
                if i1 is not None:
                    excl_idxs.append(i1)
                i2 = self.lower_name_to_idx.get(base_name(nm).lower())
                if i2 is not None:
                    excl_idxs.append(i2)
            if excl_idxs:
                mask[excl_idxs] = False

        if tags_all or any_tag_groups or tags_not:
            def _resolve_or_raise(tag_name: str) -> str:
                slug = self.tag_idx.resolve_slug(tag_name)
                if slug:
                    return slug
                close = difflib.get_close_matches(tag_name.lower(), list(self.tag_idx.by_slug.keys()), n=5, cutoff=0.55)
                hint = f" Closest tags: {', '.join(close)}" if close else ""
                raise ValueError(f"Unknown Scryfall oracle tag: {tag_name!r}.{hint}")

            for t in tags_all or []:
                mask &= self._oids_to_mask(self.tag_idx.oids_for_tag(_resolve_or_raise(t), include_children=True))
            for grp in any_tag_groups or []:
                if not grp:
                    continue
                union_oids: set[str] = set()
                for t in grp:
                    union_oids.update(self.tag_idx.oids_for_tag(_resolve_or_raise(t), include_children=True))
                mask &= self._oids_to_mask(union_oids)
            if tags_not:
                not_oids: set[str] = set()
                for t in tags_not:
                    not_oids.update(self.tag_idx.oids_for_tag(_resolve_or_raise(t), include_children=True))
                mask &= ~self._oids_to_mask(not_oids)

        return mask

    # -------------------------------------------------------- scoring channels
    def score_bm25(self, query_text: str, k1: float = 1.5, b: float = 0.75) -> np.ndarray:
        """Okapi BM25 scores over all cards for a free-text/rules concept query."""
        toks = tokenize_mtg(query_text)
        if not toks or self.n_cards == 0:
            return np.zeros(self.n_cards, dtype=np.float32)
        q_counts = Counter(toks)
        scores = np.zeros(self.n_cards, dtype=np.float32)
        dl_norm = 1.0 - b + b * (self.bm25_doc_len / max(1.0, self.bm25_avgdl))
        x_csc = self.X_bm25_csc
        for tok, qtf in q_counts.items():
            col = self.bm25_vocab.get(tok)
            if col is None:
                continue
            idf = float(self.bm25_idf[col])
            q_weight = (1.35 if "_" in tok else 1.0) * (1.0 + math.log(qtf))
            cvec = x_csc.getcol(col)
            if cvec.nnz == 0:
                continue
            idxs = cvec.indices
            tfs = cvec.data
            denom = tfs + k1 * dl_norm[idxs]
            scores[idxs] += (idf * q_weight * (tfs * (k1 + 1.0)) / denom).astype(np.float32)
        return scores

    def score_tfidf_text(self, query_text: str) -> np.ndarray:
        """Word 1-3 n-gram TF-IDF cosine similarity for an arbitrary concept query."""
        if not query_text.strip() or self.n_cards == 0:
            return np.zeros(self.n_cards, dtype=np.float32)
        words = re.findall(r"(?u)\b[a-zA-Z0-9\+\-/']+\b", query_text.lower())
        grams: list[str] = []
        for n in (1, 2, 3):
            for i in range(len(words) - n + 1):
                grams.append(" ".join(words[i : i + n]))
        cnt = Counter(g for g in grams if g in self.tfidf_vocab)
        if not cnt:
            return np.zeros(self.n_cards, dtype=np.float32)
        cols = [self.tfidf_vocab[g] for g in cnt]
        vals = np.array(
            [(1.0 + math.log(cnt[g])) * float(self.tfidf_idf[self.tfidf_vocab[g]]) for g in cnt],
            dtype=np.float32,
        )
        norm = float(np.linalg.norm(vals))
        if norm <= 0:
            return np.zeros(self.n_cards, dtype=np.float32)
        qvec = sparse.csr_matrix((vals / norm, ([0] * len(cols), cols)), shape=(1, self.X_tfidf.shape[1]), dtype=np.float32)
        return (self.X_tfidf @ qvec.T).toarray().ravel().astype(np.float32)

    def score_tfidf_seeds(self, seed_idxs: list[int]) -> np.ndarray:
        q = normalize(np.asarray(self.X_tfidf[seed_idxs].mean(axis=0)))[0]
        return (self.X_tfidf @ q).ravel().astype(np.float32)

    def score_tag_query(self, tag_weights: dict[str, float]) -> np.ndarray:
        """Score all cards in Functional Oracle-Tag IDF space directly from weighted tag slugs."""
        if self.X_tags.shape[1] == 0 or not tag_weights:
            return np.zeros(self.n_cards, dtype=np.float32)
        cols: list[int] = []
        vals: list[float] = []
        for slug, w in tag_weights.items():
            col = self.tag_to_col.get(slug)
            if col is not None and w > 0:
                cols.append(col)
                vals.append(float(w) * float(self.tag_idf[col]))
        if not cols:
            return np.zeros(self.n_cards, dtype=np.float32)
        arr = np.asarray(vals, dtype=np.float32)
        norm = float(np.linalg.norm(arr))
        if norm <= 1e-8:
            return np.zeros(self.n_cards, dtype=np.float32)
        qvec = sparse.csr_matrix((arr / norm, ([0] * len(cols), cols)), shape=(1, self.X_tags.shape[1]), dtype=np.float32)
        return (self.X_tags @ qvec.T).toarray().ravel().astype(np.float32)

    def score_tag_seeds(self, seed_idxs: list[int]) -> np.ndarray:
        if self.X_tags.shape[1] == 0 or not seed_idxs:
            return np.zeros(self.n_cards, dtype=np.float32)
        mean_v = np.asarray(self.X_tags[seed_idxs].mean(axis=0))
        if float(np.linalg.norm(mean_v)) == 0.0:
            return np.zeros(self.n_cards, dtype=np.float32)
        q = normalize(mean_v)[0]
        return (self.X_tags @ q).ravel().astype(np.float32)

    def score_tag_prf(
        self,
        bm25_scores: np.ndarray,
        valid_mask: np.ndarray | None = None,
        *,
        top_k_feedback: int = 8,
    ) -> tuple[np.ndarray, list[str]]:
        """Pseudo-Relevance Feedback (PRF) in Functional Scryfall Oracle-Tag space."""
        fb_idxs = self.top_indices(bm25_scores, valid_mask, limit=top_k_feedback)
        if not fb_idxs or self.X_tags.shape[1] == 0:
            return np.zeros(self.n_cards, dtype=np.float32), []
        fb_weights = np.array([1.0 / (1.0 + 0.35 * r) for r in range(len(fb_idxs))], dtype=np.float32)
        fb_mat = self.X_tags[fb_idxs].toarray()
        centroid = (fb_weights[:, None] * fb_mat).sum(axis=0, keepdims=True)
        norm = float(np.linalg.norm(centroid))
        if norm <= 1e-8:
            return np.zeros(self.n_cards, dtype=np.float32), []
        q = (centroid / norm).astype(np.float32)[0]
        scores = (self.X_tags @ q).ravel().astype(np.float32)
        top_cols = np.argsort(-q)[:6]
        prf_tags = [self.tag_slugs[int(c)] for c in top_cols if q[int(c)] > 0.08]
        return scores, prf_tags

    def score_potion_seeds(self, seed_idxs: list[int]) -> np.ndarray:
        if self.emb_potion is None:
            return np.zeros(self.n_cards, dtype=np.float32)
        q = normalize(self.emb_potion[seed_idxs].mean(axis=0, keepdims=True))[0]
        return (self.emb_potion @ q).astype(np.float32)

    def score_svd_seeds(self, seed_idxs: list[int]) -> np.ndarray:
        if self.emb_svd is None:
            return np.zeros(self.n_cards, dtype=np.float32)
        q = normalize(self.emb_svd[seed_idxs].mean(axis=0, keepdims=True))[0]
        return (self.emb_svd @ q).astype(np.float32)

    def score_deck_synergy(
        self,
        cmdr_idxs: list[int],
        nonland_idxs: list[int],
        *,
        valid_mask: np.ndarray | None = None,
        beta_k: float | None = None,
        deck_ci_bits: int | None = None,
        cfg_gamma: float = 0.0,
    ) -> np.ndarray:
        """Score cards by commander-weighted Synergy deck completion (ScryLens v4, v3, or v1 fallback)."""
        if self.emb_synergy is None or self.n_cards == 0:
            return np.zeros(self.n_cards, dtype=np.float32)
        mat = self.emb_synergy
        bk = float(self.synergy_beta_k if beta_k is None else beta_k)

        if self.synergy_v4 is not None or self.synergy_b2 is not None:
            if deck_ci_bits is None:
                ci_b = 0
                src = cmdr_idxs if cmdr_idxs else nonland_idxs
                for idx in src:
                    if 0 <= idx < self.n_cards:
                        ci_b |= int(self._ci_bits[idx])
            else:
                ci_b = int(deck_ci_bits) & 31
            if self.synergy_v4 is not None:
                return synergy_mod.score_deck_synergy_v4(
                    mat,
                    self.synergy_v4,
                    cmdr_idxs,
                    nonland_idxs,
                    deck_ci_bits=ci_b,
                    valid_mask=valid_mask,
                    beta_k=bk,
                    cfg_gamma=cfg_gamma,
                )
            assert self.synergy_b2 is not None
            return synergy_mod.score_deck_synergy_b2(
                mat,
                self.synergy_b2,
                cmdr_idxs,
                nonland_idxs,
                deck_ci_bits=ci_b,
                valid_mask=valid_mask,
                beta_k=bk,
            )

        def _mean_unit(idxs: list[int]) -> tuple[np.ndarray | None, int]:
            if not idxs:
                return None, 0
            rows = mat[idxs].astype(np.float64, copy=False)
            norms = np.linalg.norm(rows, axis=1)
            ok = norms > 1e-8
            if not np.any(ok):
                return None, 0
            unit_rows = rows[ok] / norms[ok, None]
            return unit_rows.mean(axis=0), int(ok.sum())

        vc, _ = _mean_unit(cmdr_idxs)
        vv, k = _mean_unit(nonland_idxs)
        if vc is not None and vv is not None:
            beta = bk / (bk + float(k))
            q_raw = beta * vc + (1.0 - beta) * vv
        elif vc is not None:
            q_raw = vc
        elif vv is not None:
            q_raw = vv
        else:
            return np.zeros(self.n_cards, dtype=np.float32)
        qn = float(np.linalg.norm(q_raw))
        if qn <= 1e-12:
            return np.zeros(self.n_cards, dtype=np.float32)
        q = (q_raw / qn).astype(np.float32)
        if valid_mask is not None:
            out = np.zeros(self.n_cards, dtype=np.float32)
            v_idxs = np.where(valid_mask)[0]
            if len(v_idxs) > 0:
                out[v_idxs] = (mat[v_idxs] @ q).astype(np.float32)
            return out
        return (mat @ q).astype(np.float32)

    def score_seed_blend(self, seed_idxs: list[int]) -> np.ndarray:
        """Continuous multi-view cosine blend (TF-IDF + Functional Tag-IDF + SVD + optional Potion)."""
        w_tf = SEED_BLEND_WEIGHTS["tfidf"]
        w_tag = SEED_BLEND_WEIGHTS["tag"]
        w_svd = SEED_BLEND_WEIGHTS["svd"] if self.emb_svd is not None else 0.0
        w_pot = SEED_BLEND_WEIGHTS["potion"] if self.emb_potion is not None else 0.0
        w_sum = w_tf + w_tag + w_svd + w_pot
        total = (
            w_tf * self.score_tfidf_seeds(seed_idxs)
            + w_tag * self.score_tag_seeds(seed_idxs)
            + (w_svd * self.score_svd_seeds(seed_idxs) if w_svd > 0 else 0.0)
            + (w_pot * self.score_potion_seeds(seed_idxs) if w_pot > 0 else 0.0)
        )
        if w_sum > 0 and abs(w_sum - 1.0) > 1e-6:
            total = total / w_sum
        return np.asarray(total, dtype=np.float32)

    def score_potion_text(self, query_text: str) -> np.ndarray:
        if self.emb_potion is None or not query_text.strip() or not has_model2vec():
            return np.zeros(self.n_cards, dtype=np.float32)
        try:
            with self._dense_lock:
                if self._potion_model is None:
                    from model2vec import StaticModel  # type: ignore[import-not-found]

                    self._potion_model = StaticModel.from_pretrained("minishlab/potion-retrieval-32M")
                qv = self._potion_model.encode([query_text]).astype(np.float32)
            qv = normalize(qv, norm="l2", axis=1)[0]
            return (self.emb_potion @ qv).astype(np.float32)
        except Exception as e:
            print(f"[warn] Potion-32M query encoding unavailable ({e}); skipping dense query view.", file=sys.stderr)
            return np.zeros(self.n_cards, dtype=np.float32)

    def ensure_bge(self, candidate_indices: Iterable[int]) -> None:
        cands = sorted({int(i) for i in candidate_indices})
        with self._dense_lock:
            missing = [i for i in cands if self.card_keys[i] not in self.bge_map]
            if not missing:
                return
            if not has_fastembed():
                raise RuntimeError("`--bge` requires optional dependency `fastembed`. Install with: pip install 'scrylens[bge]'")
            from fastembed import TextEmbedding  # type: ignore[import-not-found]

            if self._bge_model is None:
                self._bge_model = TextEmbedding(
                    model_name="BAAI/bge-small-en-v1.5", threads=6, cache_dir=str(self.paths.fastembed_dir)
                )
            missing_texts = [build_card_search_texts(self.cards[i], token="CARDNAME")[0] for i in missing]
            vecs = list(self._bge_model.embed(missing_texts, batch_size=64))
            mat = normalize(np.vstack(vecs).astype(np.float32), norm="l2", axis=1).astype(np.float32)
            for idx, vec in zip(missing, mat, strict=True):
                self.bge_map[self.card_keys[idx]] = vec
            if self.use_disk_cache:
                self._save_bge_cache(self.paths.bge_cache)

    def score_bge_candidates(
        self,
        candidate_indices: list[int],
        *,
        seed_idxs: list[int] | None = None,
        query_text: str | None = None,
    ) -> dict[int, float]:
        """Compute `BAAI/bge-small-en-v1.5` cosine similarity on a shortlisted candidate pool."""
        need = set(candidate_indices) | set(seed_idxs or [])
        self.ensure_bge(need)
        q_vecs: list[np.ndarray] = []
        if seed_idxs:
            q_vecs.append(
                normalize(np.vstack([self.bge_map[self.card_keys[i]] for i in seed_idxs]).mean(axis=0, keepdims=True))[0]
            )
        if query_text and query_text.strip():
            if not has_fastembed():
                raise RuntimeError("`--bge` requires optional dependency `fastembed`. Install with: pip install 'scrylens[bge]'")
            from fastembed import TextEmbedding  # type: ignore[import-not-found]

            with self._dense_lock:
                if self._bge_model is None:
                    self._bge_model = TextEmbedding(
                        model_name="BAAI/bge-small-en-v1.5", threads=6, cache_dir=str(self.paths.fastembed_dir)
                    )
                tv = next(self._bge_model.embed([query_text]))
            q_vecs.append(normalize(np.asarray(tv, dtype=np.float32).reshape(1, -1))[0])
        if not q_vecs or not candidate_indices:
            return {}
        q = normalize(np.vstack(q_vecs).mean(axis=0, keepdims=True))[0]
        cmat = np.vstack([self.bge_map[self.card_keys[i]] for i in candidate_indices]).astype(np.float32)
        sims = (cmat @ q).astype(np.float32)
        return {idx: float(s) for idx, s in zip(candidate_indices, sims, strict=True)}

    def quality_tiebreak_order(
        self,
        candidate_indices: Iterable[int],
        *,
        new_release_anchor: int = 1500,
        new_release_slope: float = 0.35,
    ) -> list[int]:
        """Rank a shortlisted relevant pool by EDHREC playability with smooth protection for 2025+ non-reprints."""
        def _eff_rank(ci_i: int) -> tuple[float, int, int]:
            c = self.cards[ci_i]
            rk = c.get("edhrec_rank")
            rk_i = int(rk) if rk is not None else 30000
            if card_is_new_release(c) and rk_i > new_release_anchor:
                eff = new_release_anchor + new_release_slope * (rk_i - new_release_anchor)
            else:
                eff = float(rk_i)
            return (eff, rk_i, ci_i)

        return sorted({int(i) for i in candidate_indices}, key=_eff_rank)

    def top_indices(
        self,
        scores: np.ndarray,
        valid_mask: np.ndarray | None = None,
        *,
        limit: int = 100,
        min_score: float = 1e-6,
        exclude_idxs: set[int] | None = None,
    ) -> list[int]:
        arr = scores.copy()
        if valid_mask is not None:
            arr = np.where(valid_mask, arr, -1e9)
        if exclude_idxs:
            for ex in exclude_idxs:
                if 0 <= ex < len(arr):
                    arr[ex] = -1e9
        pos = np.where(arr > min_score)[0]
        if len(pos) == 0:
            return []
        # Deterministic tie-breaking: score descending, then card index ascending
        order_idx = np.lexsort((pos, -arr[pos]))
        if len(order_idx) > limit:
            order_idx = order_idx[:limit]
        return [int(pos[k]) for k in order_idx]

    def format_card_row(
        self,
        idx: int,
        *,
        extra: dict[str, Any] | None = None,
        include_tags: bool = True,
    ) -> dict[str, Any]:
        c = self.cards[idx]
        oid = self.oracle_ids[idx]
        faces = c.get("card_faces") or [{}]
        img_front, img_back = card_image_urls(c)
        row: dict[str, Any] = {
            "id": c.get("id") or "",
            "name": c["name"],
            "oracle_id": oid,
            "mana_cost": card_mana_cost(c),
            "cmc": card_cmc(c),
            "color_identity": self.cids[idx],
            "type_line": c.get("type_line") or "",
            "layout": c.get("layout") or "normal",
            "layout_label": card_layout_label(c),
            "stats": card_pt_loyalty(c),
            "power": c.get("power") if c.get("power") is not None else faces[0].get("power"),
            "toughness": c.get("toughness") if c.get("toughness") is not None else faces[0].get("toughness"),
            "loyalty": c.get("loyalty") if c.get("loyalty") is not None else faces[0].get("loyalty"),
            "set": c.get("set") or "",
            "released_at": c.get("released_at") or "",
            "reprint": bool(c.get("reprint", False)),
            "is_new_release": card_is_new_release(c),
            "is_sleeper": card_is_sleeper(c),
            "edhrec_rank": c.get("edhrec_rank"),
            "game_changer": bool(c.get("game_changer", False)),
            "keywords": list(c.get("keywords") or []),
            "image_url": img_front,
            "back_image_url": img_back,
            "scryfall_url": scryfall_card_url(c),
            "oracle": card_oracle_text(c),
        }
        if include_tags:
            ftags = self.tag_idx.functional_tags_for_oid(oid)
            row["functional_tags"] = sorted(
                ftags,
                key=lambda s: (-float(self.tag_idf[self.tag_to_col[s]]) if s in self.tag_to_col else 0.0, s),
            )[:12]
        if extra:
            row.update(extra)
        return row
