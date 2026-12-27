"""Rung 0–2 Commander synergy models, cold-start Ridge projector, and clean Mechanical Synergy v0.

All models are RAM-safe on 6 CPU cores / 11 GB RAM (support-filtered warm vocabularies,
sparse CSR operations, low-rank `d=96` factors) and export directly to `SLMV` v1 int8.
"""
from __future__ import annotations

import hashlib
import json
import math
import struct
from pathlib import Path
from typing import Any

import numpy as np
from scipy import linalg, sparse
from scipy.sparse.linalg import eigsh
from sklearn.decomposition import TruncatedSVD
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.preprocessing import normalize

from ..cards import build_card_search_texts, card_cache_key, card_cmc, card_colors
from ..combos import FLAG_HAS_QTY_GT1, FLAG_HAS_TEMPLATE, LocalComboIndex
from ..find import front_stat
from ..gaps import card_role_bitmask, card_trigger_bitmask
from ..tags import OracleTagIndex
from .splits import DeckRecord, ci_to_mask

SLMV_MAGIC = b"SLMV"
SLMV_VERSION = 1

# Curated MTG mechanical producer <-> consumer / enabler <-> payoff Scryfall functional tag affinities
# Every slug below is verified against Scryfall's live functional oracle-tags catalog.
# Used exclusively by `MechanicalSynergyV0` (100%-clean Scryfall + Spellbook baseline, zero user decks).
_MECHANICAL_TAG_AFFINITIES: tuple[tuple[str, str, float], ...] = (
    ("draw", "draw-matters", 1.0),
    ("draw", "second-draw-matters", 0.9),
    ("draw-engine", "draw-matters", 1.0),
    ("draw-engine", "second-draw-matters", 1.0),
    ("wheel", "draw-hate", 1.0),
    ("wheel", "discard-matters", 0.9),
    ("wheel", "madness", 0.7),
    ("discard-outlet", "discard-matters", 1.0),
    ("discard-outlet", "madness", 1.0),
    ("discard-outlet", "reanimate", 0.85),
    ("mill-self", "reanimate", 1.0),
    ("mill-self", "cards-in-graveyard-matter", 1.0),
    ("mill-self", "recursion", 0.9),
    ("mill-self", "delve", 0.8),
    ("mill-self", "threshold", 0.8),
    ("repeatable-token-generator", "sacrifice-outlet", 1.0),
    ("repeatable-creature-tokens", "sacrifice-outlet", 1.0),
    ("repeatable-creature-tokens", "death-trigger", 0.95),
    ("repeatable-creature-tokens", "tokenfall", 1.0),
    ("repeatable-creature-tokens", "anthem", 0.9),
    ("sacrifice-outlet", "death-trigger", 1.0),
    ("sacrifice-outlet", "leaves-battlefield-trigger", 0.85),
    ("sacrifice-outlet", "reanimate", 0.8),
    ("lifegain", "lifegain-matters", 1.0),
    ("repeatable-lifegain", "lifegain-matters", 1.0),
    ("lifegain", "lifegain-to-damage", 1.0),
    ("lifegain", "lifegain-increaser", 0.9),
    ("lifegain", "drain-life", 0.85),
    ("flicker", "creaturefall", 1.0),
    ("flicker", "thingfall", 0.9),
    ("flicker", "impact-effect", 0.85),
    ("bounce-self", "creaturefall", 0.85),
    ("landfall", "extra-land", 1.0),
    ("landfall", "ramp", 0.7),
    ("landfall", "fetchland", 0.9),
    ("counters-matter", "repeatable-proliferate", 1.0),
    ("gives-p1-p1-counters", "repeatable-proliferate", 0.95),
    ("gives-p1-p1-counters", "p1-p1-counters-matter", 1.0),
    ("repeatable-p1-p1-counters", "p1-p1-counters-matter", 1.0),
    ("cantrip", "magecraft", 0.95),
    ("cantrip", "cast-trigger", 0.85),
    ("cost-reducer", "cast-trigger", 0.8),
    ("cost-reducer", "magecraft", 0.85),
    ("repeatable-treasures", "synergy-artifact", 0.9),
    ("repeatable-treasures", "synergy-treasure", 1.0),
    ("repeatable-clues", "synergy-artifact", 0.85),
    ("repeatable-clues", "synergy-clue", 1.0),
    ("repeatable-food", "lifegain-matters", 0.85),
    ("repeatable-food", "synergy-food", 1.0),
    ("synergy-aura", "enchantress", 1.0),
    ("synergy-enchantment", "enchantress", 0.95),
    ("enchantmentfall", "enchantress", 1.0),
    ("quick-attach", "synergy-equipment", 1.0),
    ("auto-equip", "synergy-equipment", 0.95),
    ("combat-trick", "attack-trigger", 0.75),
    ("extra-combat-phase", "attack-trigger", 1.0),
    ("synergy-goad", "pillowfort", 0.85),
    ("tax-attack", "pillowfort", 0.9),
    ("untapper", "tap-outlet", 0.9),
    ("untapper", "tap-fuel-creature", 0.85),
    ("tutor", "reanimate", 0.6),
)


def pack_slmv_bytes(mat: np.ndarray, *, card_keys_sha12: str = "") -> bytes:
    """Pack a 2D float matrix into `SLMV` v1 per-row int8 format (identical to `web/pack_builder.py`)."""
    arr = np.asarray(mat, dtype=np.float32)
    if arr.ndim != 2 or arr.shape[0] == 0 or arr.shape[1] == 0:
        raise ValueError(f"Expected non-empty 2D matrix, got shape {arr.shape}")
    max_abs = np.max(np.abs(arr), axis=1)
    scales = np.where(max_abs > 1e-12, max_abs / 127.0, 1.0).astype("<f4")
    q = np.clip(np.rint(arr / scales[:, None]), -127, 127).astype(np.int8)
    kh = card_keys_sha12.encode("ascii")[:12].ljust(12, b"\x00")
    header = struct.pack("<4sIII12s", SLMV_MAGIC, SLMV_VERSION, q.shape[0], q.shape[1], kh)
    return header + scales.tobytes() + q.tobytes()


def card_keys_hash(cards: list[dict[str, Any]]) -> str:
    keys = [card_cache_key(c) for c in cards]
    return hashlib.sha256("\n".join(keys).encode("utf-8")).hexdigest()[:12]


def _damped_l2_normalize(mat: np.ndarray, tau: float = 0.35) -> np.ndarray:
    """Damped normalization `v / (||v|| + tau)` preventing noisy low-count cards from getting unit norm."""
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    return (mat / (norms + tau)).astype(np.float32)


def _deck_matrix(
    decks: list[DeckRecord],
    n_cards: int,
    *,
    cold_card_mask: np.ndarray | None = None,
    commander_weight: float = 1.5,
) -> tuple[sparse.csr_matrix, np.ndarray]:
    """Build sparse `(n_decks × n_cards)` binary/weighted interaction matrix, masking out cold cards."""
    rows: list[int] = []
    cols: list[int] = []
    vals: list[float] = []
    counts = np.zeros(n_cards, dtype=np.int32)
    for di, d in enumerate(decks):
        cmdr_set = set(d.commanders)
        for ci in d.nonland_cards:
            if cold_card_mask is not None and cold_card_mask[ci]:
                continue
            rows.append(di)
            cols.append(ci)
            vals.append(commander_weight if ci in cmdr_set else 1.0)
            counts[ci] += 1
    x = sparse.csr_matrix(
        (np.asarray(vals, dtype=np.float32), (rows, cols)),
        shape=(len(decks), n_cards),
        dtype=np.float32,
    )
    return x, counts


# ------------------------------------------------------------------ Rung 0: CI-Conditioned Popularity
class ConditionalPopularityModel:
    """Rung 0 control: CI-conditioned inclusion probability `P(card | ci_mask)` with global backoff."""

    def __init__(self, alpha: float = 1.0) -> None:
        self.alpha = float(alpha)
        self.n_cards = 0
        self.ci_scores: dict[int, np.ndarray] = {}
        self.global_scores: np.ndarray = np.zeros(0, dtype=np.float32)

    def fit(
        self,
        train_decks: list[DeckRecord],
        n_cards: int,
        *,
        cold_card_mask: np.ndarray | None = None,
    ) -> ConditionalPopularityModel:
        self.n_cards = n_cards
        global_cnt = np.zeros(n_cards, dtype=np.float32)
        by_ci_cnt: dict[int, np.ndarray] = {}
        by_ci_n: dict[int, int] = {}

        for d in train_decks:
            cm = int(d.ci_mask)
            arr = by_ci_cnt.get(cm)
            if arr is None:
                arr = np.zeros(n_cards, dtype=np.float32)
                by_ci_cnt[cm] = arr
                by_ci_n[cm] = 0
            by_ci_n[cm] += 1
            for ci in d.nonland_cards:
                if cold_card_mask is not None and cold_card_mask[ci]:
                    continue
                arr[ci] += 1.0
                global_cnt[ci] += 1.0

        n_tot = max(1, len(train_decks))
        self.global_scores = (global_cnt + self.alpha) / (n_tot + 2.0 * self.alpha)
        self.ci_scores = {}
        for cm, arr in by_ci_cnt.items():
            denom = by_ci_n[cm] + 2.0 * self.alpha
            # Backoff smoothly toward global probability for rare color identities
            w = by_ci_n[cm] / (by_ci_n[cm] + 10.0)
            self.ci_scores[cm] = (w * ((arr + self.alpha) / denom) + (1.0 - w) * self.global_scores).astype(np.float32)
        return self

    def score_candidates(
        self,
        seed_idxs: list[int],
        ci_mask: int,
        exclude_idxs: set[int],
        era_year: int = 2025,
    ) -> np.ndarray:
        del seed_idxs, exclude_idxs, era_year
        return self.ci_scores.get(int(ci_mask), self.global_scores).copy()


# ------------------------------------------------------------------ Clean v0: Mechanical Synergy (Scryfall + Spellbook ONLY)
class MechanicalSynergyV0:
    """100%-clean mechanical synergy model using ONLY Scryfall Oracle + Functional Tags + Spellbook `SLCB`.

    Zero scraped user decklists required. Builds a `d`-dim normalized card embedding combining:
      1. IDF-weighted Scryfall functional tag representations + curated producer/consumer tag affinity propagation
      2. Optional Commander Spellbook normalized mechanical interaction graph SVD
    """

    def __init__(self, dim: int = 96, *, spellbook_weight: float = 0.25) -> None:
        self.dim = dim
        self.spellbook_weight = spellbook_weight
        self.embeddings: np.ndarray = np.zeros((0, dim), dtype=np.float32)

    def fit(
        self,
        cards: list[dict[str, Any]],
        tag_idx: OracleTagIndex,
        *,
        combos: LocalComboIndex | None = None,
        cold_card_mask: np.ndarray | None = None,
    ) -> MechanicalSynergyV0:
        n_cards = len(cards)
        bad_slugs = tag_idx.non_functional_slugs()
        func_slugs = sorted(s for s in tag_idx.by_slug if s not in bad_slugs)
        slug_to_tid = {s: i for i, s in enumerate(func_slugs)}
        n_tags = len(func_slugs)

        oid_to_idxs: dict[str, list[int]] = {}
        for i, c in enumerate(cards):
            oid_to_idxs.setdefault(str(c.get("oracle_id") or c["name"]), []).append(i)

        rows: list[int] = []
        cols: list[int] = []
        df = np.zeros(n_tags, dtype=np.float32)
        for slug, tid in slug_to_tid.items():
            docs: set[int] = set()
            for oid in tag_idx.direct_oids_by_slug.get(slug, set()):
                for di in oid_to_idxs.get(oid, ()):
                    # Mask out community tags on cold cards during temporal benchmarks for zero leakage
                    if cold_card_mask is not None and cold_card_mask[di]:
                        continue
                    docs.add(di)
            if not docs:
                continue
            df[tid] = float(len(docs))
            for di in docs:
                rows.append(di)
                cols.append(tid)

        if n_tags > 0 and rows:
            idf = np.log((n_cards + 1.0) / (df + 1.0)) + 1.0
            vals = idf[np.asarray(cols, dtype=np.int32)]
            x_tag = sparse.csr_matrix(
                (vals.astype(np.float32), (rows, cols)),
                shape=(n_cards, n_tags),
                dtype=np.float32,
            )
            x_tag = normalize(x_tag, norm="l2", axis=1)

            # Build symmetric producer<->consumer tag propagation matrix (I + 0.65 * A_aff)
            a_rows: list[int] = list(range(n_tags))
            a_cols: list[int] = list(range(n_tags))
            a_vals: list[float] = [1.0] * n_tags
            for s_a, s_b, w in _MECHANICAL_TAG_AFFINITIES:
                ta = slug_to_tid.get(tag_idx.resolve_slug(s_a) or s_a)
                tb = slug_to_tid.get(tag_idx.resolve_slug(s_b) or s_b)
                if ta is not None and tb is not None and ta != tb:
                    a_rows.extend((ta, tb))
                    a_cols.extend((tb, ta))
                    a_vals.extend((0.65 * w, 0.65 * w))
            prop = sparse.csr_matrix(
                (np.asarray(a_vals, dtype=np.float32), (a_rows, a_cols)),
                shape=(n_tags, n_tags),
                dtype=np.float32,
            )
            x_mech = normalize(x_tag @ prop, norm="l2", axis=1)
        else:
            x_mech = sparse.csr_matrix((n_cards, 1), dtype=np.float32)

        # Combine with normalized oracle text TF-IDF so tagless / new cards still get mechanical vectors
        rich_texts = [build_card_search_texts(c, token="CARDNAME")[0] for c in cards]
        vec = TfidfVectorizer(
            ngram_range=(1, 2),
            sublinear_tf=True,
            min_df=2 if n_cards >= 20 else 1,
            max_df=0.65 if n_cards >= 20 else 1.0,
            max_features=35000,
        )
        x_txt = normalize(vec.fit_transform(rich_texts), norm="l2", axis=1)
        blocks: list[sparse.spmatrix] = [x_mech * 0.72, x_txt * 0.28]

        # Optional Spellbook mechanical interaction graph (degree-normalized adjacency)
        if combos is not None and combos.n_cards == n_cards and combos.n_variants > 0 and self.spellbook_weight > 0:
            sb_rows: list[int] = []
            sb_cols: list[int] = []
            sb_vals: list[float] = []
            pos = 0
            for vi in range(combos.n_variants):
                k = combos.n_pieces[vi]
                pieces = combos.piece_cards[pos : pos + k]
                pos += k
                fl = combos.flags[vi]
                if fl & (FLAG_HAS_TEMPLATE | FLAG_HAS_QTY_GT1):
                    continue
                if cold_card_mask is not None and any(cold_card_mask[p] for p in pieces):
                    continue
                # Downweight 2-card combos slightly so normal 3-4 card mechanical engines shine too
                edge_w = 0.65 if k == 2 else (1.0 / max(1, k - 1))
                for a in range(k):
                    for b in range(a + 1, k):
                        u, v = pieces[a], pieces[b]
                        if u != v:
                            sb_rows.extend((u, v))
                            sb_cols.extend((v, u))
                            sb_vals.extend((edge_w, edge_w))
            if sb_rows:
                adj = sparse.csr_matrix(
                    (np.asarray(sb_vals, dtype=np.float32), (sb_rows, sb_cols)),
                    shape=(n_cards, n_cards),
                    dtype=np.float32,
                )
                adj.sum_duplicates()
                # Log-damp repeated combo variants between the same pair of cards
                adj.data = np.log1p(adj.data)
                deg = np.asarray(adj.sum(axis=1)).ravel().astype(np.float32)
                inv_sqrt = np.zeros_like(deg, dtype=np.float32)
                nz = deg > 0
                inv_sqrt[nz] = 1.0 / np.sqrt(deg[nz])
                d_mat = sparse.diags(inv_sqrt)
                adj_norm = (d_mat @ adj @ d_mat).tocsr()
                sb_dim = min(32, max(2, min(adj_norm.shape) - 1))
                sb_svd = TruncatedSVD(n_components=sb_dim, n_iter=4, random_state=42)
                sb_emb = normalize(sb_svd.fit_transform(adj_norm).astype(np.float32), norm="l2", axis=1)
                blocks.append(sparse.csr_matrix(sb_emb * self.spellbook_weight))

        x_all = sparse.hstack(blocks).tocsr()
        eff_dim = min(self.dim, max(2, min(x_all.shape) - 1))
        svd = TruncatedSVD(n_components=eff_dim, n_iter=5, random_state=42)
        raw = svd.fit_transform(x_all).astype(np.float32)
        self.embeddings = normalize(raw, norm="l2", axis=1).astype(np.float32)
        return self

    def score_candidates(
        self,
        seed_idxs: list[int],
        ci_mask: int,
        exclude_idxs: set[int],
        era_year: int = 2025,
    ) -> np.ndarray:
        del ci_mask, exclude_idxs, era_year
        if not seed_idxs or self.embeddings.shape[0] == 0:
            return np.zeros(self.embeddings.shape[0], dtype=np.float32)
        q = self.embeddings[seed_idxs].mean(axis=0)
        qn = float(np.linalg.norm(q))
        if qn > 1e-12:
            q = q / qn
        return (self.embeddings @ q).astype(np.float32)

    def export_slmv(self, card_keys_sha12: str) -> bytes:
        return pack_slmv_bytes(self.embeddings, card_keys_sha12=card_keys_sha12)


# ------------------------------------------------------------------ Rung 1: CI-Corrected PPMI-SVD
class CorrectedPPMISVD:
    """CI-conditioned Shifted PPMI + Positive-Eigenvalue SVD (`d=96`) with damped normalization."""

    def __init__(
        self,
        dim: int = 96,
        *,
        min_support: int = 3,
        alpha: float = 2.0,
        shift_k: float = 1.0,
        damp_tau: float = 0.35,
    ) -> None:
        self.dim = dim
        self.min_support = min_support
        self.alpha = alpha
        self.shift_k = shift_k
        self.damp_tau = damp_tau
        self.embeddings: np.ndarray = np.zeros((0, dim), dtype=np.float32)
        self.card_counts: np.ndarray = np.zeros(0, dtype=np.int32)
        self.warm_mask: np.ndarray = np.zeros(0, dtype=bool)

    def fit(
        self,
        train_decks: list[DeckRecord],
        n_cards: int,
        *,
        cold_card_mask: np.ndarray | None = None,
    ) -> CorrectedPPMISVD:
        x_full, counts = _deck_matrix(train_decks, n_cards, cold_card_mask=cold_card_mask, commander_weight=1.0)
        self.card_counts = counts
        warm_idxs = np.where(counts >= self.min_support)[0]
        self.warm_mask = np.zeros(n_cards, dtype=bool)
        self.warm_mask[warm_idxs] = True

        n_warm = len(warm_idxs)
        if n_warm < 4:
            self.embeddings = np.zeros((n_cards, self.dim), dtype=np.float32)
            return self

        x_w = x_full[:, warm_idxs].tocsr()
        cooc = (x_w.T @ x_w).tocoo()

        # CI-conditioned expected co-occurrence: E[c_ij] = sum_g N_g * P(i|g) * P(j|g)
        by_ci_decks: dict[int, list[int]] = {}
        for di, d in enumerate(train_decks):
            by_ci_decks.setdefault(int(d.ci_mask), []).append(di)

        ci_probs: list[tuple[float, np.ndarray]] = []
        for deck_ids in by_ci_decks.values():
            ng = float(len(deck_ids))
            cnt_g = np.asarray(x_w[deck_ids].sum(axis=0)).ravel().astype(np.float64)
            ci_probs.append((ng, cnt_g / max(1.0, ng)))

        # Compute smoothed CI-corrected PPMI only on observed non-zero co-occurrence entries!
        rows = cooc.row
        cols = cooc.col
        obs = cooc.data.astype(np.float64)
        exp = np.zeros_like(obs, dtype=np.float64)
        for ng, pg in ci_probs:
            exp += ng * pg[rows] * pg[cols]

        keep = rows != cols
        rows = rows[keep]
        cols = cols[keep]
        obs = obs[keep]
        exp = exp[keep]

        pmi = np.log((obs + self.alpha) / (exp + self.alpha)) - math.log(max(1e-6, self.shift_k))
        pos = pmi > 0.0
        ppmi = sparse.csr_matrix(
            (pmi[pos].astype(np.float32), (rows[pos], cols[pos])),
            shape=(n_warm, n_warm),
            dtype=np.float32,
        )
        # Ensure exact symmetry
        ppmi = 0.5 * (ppmi + ppmi.T)

        eff_dim = min(self.dim, n_warm - 2)
        if eff_dim < 2:
            self.embeddings = np.zeros((n_cards, self.dim), dtype=np.float32)
            return self

        if n_warm <= 40:
            vals, vecs = linalg.eigh(ppmi.toarray())
            order = np.argsort(-vals)[:eff_dim]
            vals = np.maximum(0.0, vals[order])
            vecs = vecs[:, order]
        else:
            try:
                vals, vecs = eigsh(ppmi.astype(np.float64), k=eff_dim, which="LA", maxiter=1000)
                order = np.argsort(-vals)
                vals = np.maximum(0.0, vals[order])
                vecs = vecs[:, order]
            except Exception:
                svd = TruncatedSVD(n_components=eff_dim, n_iter=5, random_state=42)
                # `fit_transform` returns U * S; divide by sqrt(S) so result matches U * sqrt(S)
                us = svd.fit_transform(ppmi).astype(np.float64)
                sv = np.maximum(1e-12, svd.singular_values_.astype(np.float64))
                vecs = us / np.sqrt(sv)[None, :]
                vals = np.ones(vecs.shape[1], dtype=np.float64)

        emb_w = (vecs * np.sqrt(np.maximum(0.0, vals))[None, :]).astype(np.float32)
        emb_w = _damped_l2_normalize(emb_w, tau=self.damp_tau)

        full_emb = np.zeros((n_cards, emb_w.shape[1]), dtype=np.float32)
        full_emb[warm_idxs] = emb_w
        self.embeddings = full_emb
        return self

    def score_candidates(
        self,
        seed_idxs: list[int],
        ci_mask: int,
        exclude_idxs: set[int],
        era_year: int = 2025,
    ) -> np.ndarray:
        del ci_mask, exclude_idxs, era_year
        if not seed_idxs or self.embeddings.shape[0] == 0:
            return np.zeros(self.embeddings.shape[0], dtype=np.float32)
        q = self.embeddings[seed_idxs].mean(axis=0)
        qn = float(np.linalg.norm(q))
        if qn > 1e-12:
            q = q / qn
        return (self.embeddings @ q).astype(np.float32)

    def export_slmv(self, card_keys_sha12: str) -> bytes:
        return pack_slmv_bytes(self.embeddings, card_keys_sha12=card_keys_sha12)


# ------------------------------------------------------------------ Rung 2a: RAM-Safe Sparse EASE-32
class SparseEASE:
    """Support-filtered, row-normalized Sparse EASE (Steck 2019) keeping top-K signed outgoing edges per card.

    Memory-safe on 11 GB RAM: filters to warm vocabulary (`min_support`, cap `max_vocab`), solves
    `(X^T X + reg * I)^{-1}` via float32 Cholesky in blocks, zeros the diagonal, and stores a
    compact sparse CSR weight matrix `B` with at most `top_k` neighbors per card!
    """

    def __init__(
        self,
        *,
        l2_reg: float = 250.0,
        min_support: int = 3,
        max_vocab: int = 12000,
        top_k: int = 32,
        keep_negatives: int = 4,
    ) -> None:
        self.l2_reg = float(l2_reg)
        self.min_support = min_support
        self.max_vocab = max_vocab
        self.top_k = top_k
        self.keep_negatives = keep_negatives
        self.n_cards = 0
        self.b_mat: sparse.csr_matrix = sparse.csr_matrix((0, 0), dtype=np.float32)
        self.warm_mask: np.ndarray = np.zeros(0, dtype=bool)
        self.card_counts: np.ndarray = np.zeros(0, dtype=np.int32)

    def fit(
        self,
        train_decks: list[DeckRecord],
        n_cards: int,
        *,
        cold_card_mask: np.ndarray | None = None,
    ) -> SparseEASE:
        self.n_cards = n_cards
        x_full, counts = _deck_matrix(train_decks, n_cards, cold_card_mask=cold_card_mask, commander_weight=1.4)
        self.card_counts = counts
        warm_idxs = np.where(counts >= self.min_support)[0]
        if len(warm_idxs) > self.max_vocab:
            order = np.argsort(-counts[warm_idxs])[: self.max_vocab]
            warm_idxs = np.sort(warm_idxs[order])

        self.warm_mask = np.zeros(n_cards, dtype=bool)
        self.warm_mask[warm_idxs] = True
        n_w = len(warm_idxs)
        if n_w < 3:
            self.b_mat = sparse.csr_matrix((n_cards, n_cards), dtype=np.float32)
            return self

        # Row-normalize each deck so 100-card decks contribute uniform norm
        x_w = normalize(x_full[:, warm_idxs].tocsr(), norm="l2", axis=1)
        gram = (x_w.T @ x_w).toarray().astype(np.float32)
        gram[np.diag_indices(n_w)] += np.float32(self.l2_reg)

        # Cholesky factorization + blockwise inverse solve (avoids allocating a second float64 copy)
        c_fac, lower = linalg.cho_factor(gram, overwrite_a=True, check_finite=False)
        p_inv = linalg.cho_solve((c_fac, lower), np.eye(n_w, dtype=np.float32), check_finite=False)
        diag_p = np.maximum(np.diag(p_inv), np.float32(1e-8))
        b_dense = -(p_inv / diag_p[None, :])
        np.fill_diagonal(b_dense, 0.0)

        # Prune each row (source card -> top_k positive + keep_negatives negative targets) into sparse CSR
        rows: list[int] = []
        cols: list[int] = []
        vals: list[float] = []
        k_pos = min(self.top_k, n_w - 1)
        k_neg = min(self.keep_negatives, max(0, n_w - 1 - k_pos))

        for r in range(n_w):
            row_v = b_dense[r]
            src_global = int(warm_idxs[r])
            if k_pos > 0:
                pos_idx = np.argpartition(-row_v, k_pos - 1)[:k_pos]
                for c in pos_idx:
                    v = float(row_v[c])
                    if v > 1e-6:
                        rows.append(src_global)
                        cols.append(int(warm_idxs[c]))
                        vals.append(v)
            if k_neg > 0:
                neg_idx = np.argpartition(row_v, k_neg - 1)[:k_neg]
                for c in neg_idx:
                    v = float(row_v[c])
                    if v < -1e-6:
                        rows.append(src_global)
                        cols.append(int(warm_idxs[c]))
                        vals.append(v)

        self.b_mat = sparse.csr_matrix(
            (np.asarray(vals, dtype=np.float32), (rows, cols)),
            shape=(n_cards, n_cards),
            dtype=np.float32,
        )
        return self

    def score_candidates(
        self,
        seed_idxs: list[int],
        ci_mask: int,
        exclude_idxs: set[int],
        era_year: int = 2025,
    ) -> np.ndarray:
        del ci_mask, exclude_idxs, era_year
        if not seed_idxs or self.b_mat.shape[0] == 0:
            return np.zeros(self.n_cards, dtype=np.float32)
        q = np.zeros(self.n_cards, dtype=np.float32)
        q[seed_idxs] = 1.0 / math.sqrt(len(seed_idxs))
        return np.asarray(q @ self.b_mat, dtype=np.float32).ravel()


# ------------------------------------------------------------------ Rung 2b: ELSA-96 (Low-Rank Tied Autoencoder)
class ELSA:
    """Scalable Low-Rank Tied Normalized Autoencoder (Vančura et al., RecSys 2022) in pure NumPy/SciPy.

    Learns a compact `|V| × d` L2-row-normalized embedding `A` minimizing
      `|| X_norm - X_norm (A A^T - I) ||_F^2`
    using mini-batch Adam on sparse decks. Memory footprint is O(|V| * d) (~12 MB for 32.6k × 96)
    and exports directly to `SLMV` v1!
    """

    def __init__(
        self,
        dim: int = 96,
        *,
        min_support: int = 3,
        epochs: int = 12,
        batch_size: int = 256,
        lr: float = 0.015,
        seed: int = 42,
    ) -> None:
        self.dim = dim
        self.min_support = min_support
        self.epochs = epochs
        self.batch_size = batch_size
        self.lr = lr
        self.seed = seed
        self.embeddings: np.ndarray = np.zeros((0, dim), dtype=np.float32)
        self.warm_mask: np.ndarray = np.zeros(0, dtype=bool)
        self.card_counts: np.ndarray = np.zeros(0, dtype=np.int32)

    def fit(
        self,
        train_decks: list[DeckRecord],
        n_cards: int,
        *,
        cold_card_mask: np.ndarray | None = None,
    ) -> ELSA:
        x_full, counts = _deck_matrix(train_decks, n_cards, cold_card_mask=cold_card_mask, commander_weight=1.4)
        self.card_counts = counts
        warm_idxs = np.where(counts >= self.min_support)[0]
        self.warm_mask = np.zeros(n_cards, dtype=bool)
        self.warm_mask[warm_idxs] = True

        n_w = len(warm_idxs)
        if n_w < 4 or len(train_decks) < 2:
            self.embeddings = np.zeros((n_cards, self.dim), dtype=np.float32)
            return self

        eff_dim = min(self.dim, n_w - 1)
        x_w = normalize(x_full[:, warm_idxs].tocsr(), norm="l2", axis=1).astype(np.float32)
        n_decks = x_w.shape[0]

        rng = np.random.default_rng(self.seed)
        # Warm-start from TruncatedSVD of X_w so convergence takes ~10 fast epochs on CPU!
        if eff_dim >= 2 and min(x_w.shape) > eff_dim:
            svd = TruncatedSVD(n_components=eff_dim, n_iter=3, random_state=self.seed)
            a_mat = svd.fit_transform(x_w.T).astype(np.float32)
        else:
            a_mat = rng.normal(0.0, 0.1, size=(n_w, eff_dim)).astype(np.float32)

        def _row_norm(m: np.ndarray) -> np.ndarray:
            nrm = np.maximum(np.linalg.norm(m, axis=1, keepdims=True), np.float32(1e-8))
            return m / nrm

        a_mat = _row_norm(a_mat)
        m_adam = np.zeros_like(a_mat)
        v_adam = np.zeros_like(a_mat)
        b1, b2, eps = np.float32(0.9), np.float32(0.999), np.float32(1e-8)
        step = 0

        for _ in range(self.epochs):
            perm = rng.permutation(n_decks)
            for start in range(0, n_decks, self.batch_size):
                b_ids = perm[start : start + self.batch_size]
                xb = x_w[b_ids]  # (B, n_w) sparse
                # Forward: H = X_b A (B × d), Recon = H A^T - X_b
                a_norm = _row_norm(a_mat)
                h = xb @ a_norm  # (B, d)
                # Exact gradient of 0.5 / B * || X_b (A A^T - I) - X_b ||_F^2 wrt A (symmetric tied weights):
                # Residual R = H A^T - 2 X_b; grad_A = (X_b^T R + R^T X_b) A / B
                # Computed WITHOUT forming dense (B × n_w) full reconstruction where possible:
                # Let M = X_b^T H (n_w × d), S = H^T H (d × d), C = X_b^T X_b A = X_b^T H = M!
                # Wait: (X_b^T (H A^T - 2 X_b)) A = M (A^T A) - 2 M, and (A H^T - 2 X_b^T) X_b A = A (H^T H) - 2 M!
                # Notice how O(|nnz| * d + n_w * d^2) NEVER allocates any (B × n_w) or (n_w × n_w) dense matrix!!
                m_mat = xb.T @ h  # (n_w, d)
                ata = a_norm.T @ a_norm  # (d, d)
                hth = h.T @ h  # (d, d)
                scale = np.float32(1.0 / max(1, len(b_ids)))
                grad = scale * (m_mat @ ata + a_norm @ hth - np.float32(4.0) * m_mat)
                # Project gradient onto unit-sphere tangent space so Adam never wastes steps radially
                radial = np.sum(grad * a_norm, axis=1, keepdims=True)
                grad = grad - radial * a_norm

                step += 1
                m_adam = b1 * m_adam + (np.float32(1.0) - b1) * grad
                v_adam = b2 * v_adam + (np.float32(1.0) - b2) * (grad * grad)
                m_hat = m_adam / np.float32(1.0 - float(b1) ** step)
                v_hat = v_adam / np.float32(1.0 - float(b2) ** step)
                a_mat = _row_norm(a_norm - np.float32(self.lr) * m_hat / (np.sqrt(v_hat) + eps))

        a_final = _row_norm(a_mat)
        # Damped scaling by log-support so rare cards don't overwhelm well-supported synergies
        sup = counts[warm_idxs].astype(np.float32)
        damp = (sup / (sup + np.float32(3.0)))[:, None]
        full_emb = np.zeros((n_cards, eff_dim), dtype=np.float32)
        full_emb[warm_idxs] = a_final * damp
        self.embeddings = full_emb
        return self

    def score_candidates(
        self,
        seed_idxs: list[int],
        ci_mask: int,
        exclude_idxs: set[int],
        era_year: int = 2025,
    ) -> np.ndarray:
        del ci_mask, exclude_idxs, era_year
        if not seed_idxs or self.embeddings.shape[0] == 0:
            return np.zeros(self.embeddings.shape[0], dtype=np.float32)
        q = self.embeddings[seed_idxs].mean(axis=0)
        qn = float(np.linalg.norm(q))
        if qn > 1e-12:
            q = q / qn
        return (self.embeddings @ q).astype(np.float32)

    def export_slmv(self, card_keys_sha12: str) -> bytes:
        return pack_slmv_bytes(self.embeddings, card_keys_sha12=card_keys_sha12)


# ------------------------------------------------------------------ Cold-Start Offline Ridge Projector (Frozen Transforms)
def build_card_content_features(
    cards: list[dict[str, Any]],
    *,
    tag_idx: OracleTagIndex | None = None,
    use_tags: bool = True,
    svd_emb_path: Path | None = None,
    emb_keys_path: Path | None = None,
    text_dim: int = 128,
    tag_dim: int = 64,
) -> np.ndarray:
    """Build strictly popularity-free card content features (NEVER includes `edhrec_rank`!).

    Supports BOTH `use_tags=True` (established cards with Scryfall tags) and `use_tags=False`
    (brand-new / spoiler cards before community tagging) for honest cold-start ablation.
    """
    n_cards = len(cards)

    # 1. Text / oracle features (reuse frozen SVD-192 ONLY when card_keys hash aligns exactly!)
    x_text: np.ndarray | None = None
    if svd_emb_path is not None and svd_emb_path.exists():
        keys_ok = False
        kp = emb_keys_path if emb_keys_path is not None else svd_emb_path.parent / "emb_keys.json"
        if kp.exists():
            try:
                cached_keys = json.loads(kp.read_text(encoding="utf-8"))
                if isinstance(cached_keys, list) and len(cached_keys) == n_cards:
                    cached_sha = hashlib.sha256("\n".join(str(k) for k in cached_keys).encode("utf-8")).hexdigest()[:12]
                    keys_ok = cached_sha == card_keys_hash(cards)
            except Exception:
                keys_ok = False
        if keys_ok:
            try:
                loaded = np.load(svd_emb_path, allow_pickle=False)
                if loaded.ndim == 2 and loaded.shape[0] == n_cards:
                    x_text = loaded.astype(np.float32)
            except Exception:
                x_text = None
    if x_text is None:
        rich_texts = [build_card_search_texts(c, token="CARDNAME")[0] for c in cards]
        vec = TfidfVectorizer(
            ngram_range=(1, 2),
            sublinear_tf=True,
            min_df=2 if n_cards >= 20 else 1,
            max_df=0.70 if n_cards >= 20 else 1.0,
            max_features=40000,
        )
        xt = normalize(vec.fit_transform(rich_texts), norm="l2", axis=1)
        eff_t = min(text_dim, max(2, min(xt.shape) - 1))
        x_text = normalize(
            TruncatedSVD(n_components=eff_t, n_iter=4, random_state=42).fit_transform(xt).astype(np.float32),
            norm="l2",
            axis=1,
        )

    # 2. Structural card stats (32-dim: CI, colors, MV buckets, types, P/T, trigger & role bits — NO edhrec_rank!)
    stats = np.zeros((n_cards, 32), dtype=np.float32)
    type_tokens = ("creature", "instant", "sorcery", "artifact", "enchantment", "planeswalker", "land", "legendary")
    for i, c in enumerate(cards):
        ci = ci_to_mask(c.get("color_identity") or [])
        cols = ci_to_mask(card_colors(c))
        for b in range(5):
            stats[i, b] = 1.0 if (ci & (1 << b)) else 0.0
            stats[i, 5 + b] = 1.0 if (cols & (1 << b)) else 0.0
        mv = min(10.0, float(card_cmc(c)))
        stats[i, 10] = mv / 10.0
        stats[i, 11] = 1.0 if mv <= 2.0 else 0.0
        stats[i, 12] = 1.0 if mv >= 6.0 else 0.0
        tl = str(c.get("type_line") or "").lower()
        for ti, tok in enumerate(type_tokens):
            stats[i, 13 + ti] = 1.0 if tok in tl else 0.0
        pw = front_stat(c, "power")
        tg = front_stat(c, "toughness")
        stats[i, 21] = (min(12.0, max(0.0, pw)) / 12.0) if pw is not None else 0.0
        stats[i, 22] = (min(12.0, max(0.0, tg)) / 12.0) if tg is not None else 0.0
        tb = card_trigger_bitmask(c)
        stats[i, 23] = 1.0 if (tb & 1) else 0.0
        stats[i, 24] = 1.0 if (tb & 2) else 0.0
        stats[i, 25] = 1.0 if (tb & 4) else 0.0
        rb = card_role_bitmask(c)
        for ri in range(6):
            stats[i, 26 + ri] = 1.0 if (rb & (1 << ri)) else 0.0
    stats = normalize(stats, norm="l2", axis=1).astype(np.float32)

    parts = [x_text * 0.70, stats * 0.30]

    # 3. Optional Scryfall Functional Tag SVD-64
    if use_tags and tag_idx is not None:
        bad = tag_idx.non_functional_slugs()
        slugs = sorted(s for s in tag_idx.by_slug if s not in bad)
        if slugs:
            oid_to_idxs: dict[str, list[int]] = {}
            for i, c in enumerate(cards):
                oid_to_idxs.setdefault(str(c.get("oracle_id") or c["name"]), []).append(i)
            t_rows: list[int] = []
            t_cols: list[int] = []
            for tid, sl in enumerate(slugs):
                for oid in tag_idx.direct_oids_by_slug.get(sl, set()):
                    for di in oid_to_idxs.get(oid, ()):
                        t_rows.append(di)
                        t_cols.append(tid)
            if t_rows:
                xm = sparse.csr_matrix(
                    (np.ones(len(t_rows), dtype=np.float32), (t_rows, t_cols)),
                    shape=(n_cards, len(slugs)),
                    dtype=np.float32,
                )
                xm = normalize(xm, norm="l2", axis=1)
                eff_g = min(tag_dim, max(2, min(xm.shape) - 1))
                x_tags = normalize(
                    TruncatedSVD(n_components=eff_g, n_iter=4, random_state=42).fit_transform(xm).astype(np.float32),
                    norm="l2",
                    axis=1,
                )
                parts = [x_text * 0.50, x_tags * 0.35, stats * 0.15]

    return np.hstack(parts).astype(np.float32)


class ColdStartProjector:
    """Offline Ridge projector from frozen content features -> warm collaborative space + smooth `n/(n+tau)` blend."""

    def __init__(self, *, ridge_alpha: float = 25.0, blend_tau: float = 5.0, cold_damp_tau: float = 0.50) -> None:
        self.ridge_alpha = float(ridge_alpha)
        self.blend_tau = float(blend_tau)
        self.cold_damp_tau = float(cold_damp_tau)
        self.weights: np.ndarray = np.zeros((0, 0), dtype=np.float32)
        self.projected_all: np.ndarray = np.zeros((0, 0), dtype=np.float32)
        self.blended_all: np.ndarray = np.zeros((0, 0), dtype=np.float32)

    def fit(
        self,
        features: np.ndarray,
        warm_embeddings: np.ndarray,
        card_counts: np.ndarray,
        warm_mask: np.ndarray,
    ) -> ColdStartProjector:
        """Fit closed-form Ridge `(F_w^T F_w + alpha I)^{-1} F_w^T Y_w` strictly on warm cards.

        Centers features on the warm distribution and uses damped normalization on projected vectors
        so uncertain/low-norm cold predictions never collapse onto a unit-norm global mean vector.
        """
        x_w = features[warm_mask].astype(np.float64)
        y_w = warm_embeddings[warm_mask].astype(np.float64)
        n_w, f_dim = x_w.shape
        out_dim = y_w.shape[1]
        if n_w == 0 or f_dim == 0 or out_dim == 0:
            self.weights = np.zeros((f_dim, out_dim), dtype=np.float32)
            self.projected_all = np.zeros_like(warm_embeddings, dtype=np.float32)
            self.blended_all = warm_embeddings.astype(np.float32).copy()
            return self

        # Center warm features and warm targets so cold predictions stay zero-centered rather than mean-collapsed
        x_mean = x_w.mean(axis=0, keepdims=True)
        y_mean = y_w.mean(axis=0, keepdims=True)
        xc = x_w - x_mean
        yc = y_w - y_mean
        reg = np.eye(f_dim, dtype=np.float64) * self.ridge_alpha
        w_mat = linalg.solve(xc.T @ xc + reg, xc.T @ yc, assume_a="pos")
        self.weights = w_mat.astype(np.float32)

        proj = ((features.astype(np.float64) - x_mean) @ w_mat + 0.15 * y_mean).astype(np.float32)
        # Preserve Ridge prediction confidence via damped normalization (never inflate near-zero vectors to norm 1!)
        proj_damped = _damped_l2_normalize(proj, tau=self.cold_damp_tau)
        self.projected_all = proj_damped

        # Smooth shrinkage blend: n / (n + tau) * warm + tau / (n + tau) * cold_proj
        n_eff = np.where(warm_mask, card_counts.astype(np.float32), 0.0)
        alpha_w = (n_eff / (n_eff + np.float32(self.blend_tau)))[:, None]
        self.blended_all = (
            alpha_w * warm_embeddings.astype(np.float32) + (np.float32(1.0) - alpha_w) * proj_damped
        ).astype(np.float32)
        return self

    def score_candidates(
        self,
        seed_idxs: list[int],
        ci_mask: int,
        exclude_idxs: set[int],
        era_year: int = 2025,
    ) -> np.ndarray:
        del ci_mask, exclude_idxs, era_year
        if not seed_idxs or self.blended_all.shape[0] == 0:
            return np.zeros(self.blended_all.shape[0], dtype=np.float32)
        q = self.blended_all[seed_idxs].mean(axis=0)
        qn = float(np.linalg.norm(q))
        if qn > 1e-12:
            q = q / qn
        return (self.blended_all @ q).astype(np.float32)

    def export_slmv(self, card_keys_sha12: str) -> bytes:
        return pack_slmv_bytes(self.blended_all, card_keys_sha12=card_keys_sha12)
