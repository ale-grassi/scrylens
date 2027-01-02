"""Atomic Scryfall Oracle Cards, Oracle Tags, live Game Changers, and embedding cache refresher."""
from __future__ import annotations

import datetime
import gzip
import hashlib
import importlib.util
import inspect
import json
import os
import sys
import tempfile
import time
import urllib.request
import zipfile
from pathlib import Path
from typing import Any

import numpy as np
from scipy import sparse
from sklearn.decomposition import TruncatedSVD
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.preprocessing import normalize

from .cards import (
    build_card_search_texts,
    card_cache_key,
    embedding_code_hash,
    filter_commander_paper_cards,
)
from .config import USER_AGENT, CachePaths, atomic_write_bytes

UA_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}
BULK_DATA_URL = "https://api.scryfall.com/bulk-data"
LIVE_GC_QUERY_URL = "https://api.scryfall.com/cards/search?q=is%3Agamechanger&unique=cards"


def has_model2vec() -> bool:
    return importlib.util.find_spec("model2vec") is not None


def has_fastembed() -> bool:
    return importlib.util.find_spec("fastembed") is not None


def _atomic_write_json(dest: Path, obj: Any) -> str:
    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    atomic_write_bytes(dest, raw)
    return hashlib.sha256(raw).hexdigest()


def _atomic_save_npy(dest: Path, arr: np.ndarray) -> None:
    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".npy")
    tmp = Path(tmp_name)
    try:
        os.close(fd)
        np.save(tmp, arr)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _http_get_json(url: str, timeout: int = 60) -> dict[str, Any]:
    req = urllib.request.Request(url, headers=UA_HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _download_bulk_records(item: dict[str, Any], label: str) -> list[dict[str, Any]]:
    url = item.get("jsonl_download_uri") or item.get("download_uri")
    if not url:
        raise RuntimeError(f"Scryfall bulk-data item {label!r} has no download URI")
    print(f"[fetch] Downloading {label} from {url} ...", file=sys.stderr)
    t0 = time.time()
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=180) as resp:
        raw = resp.read()
    print(f"[fetch] Downloaded {label}: {len(raw) / 1e6:.2f} MB in {time.time() - t0:.1f}s", file=sys.stderr)
    if url.endswith(".jsonl.gz") or raw[:2] == b"\x1f\x8b":
        text = gzip.decompress(raw).decode("utf-8")
        records = [json.loads(line) for line in text.splitlines() if line.strip()]
    else:
        parsed = json.loads(raw.decode("utf-8"))
        records = parsed.get("data", parsed) if isinstance(parsed, dict) else parsed
    if not isinstance(records, list) or not records:
        raise RuntimeError(f"Downloaded {label} is empty or not a JSON list")
    return records


def fetch_live_game_changers() -> dict[str, str]:
    """Query Scryfall live `is:gamechanger` and return `{oracle_id: name}`."""
    out: dict[str, str] = {}
    url: str | None = LIVE_GC_QUERY_URL
    while url:
        data = _http_get_json(url, timeout=30)
        for c in data.get("data") or []:
            oid = c.get("oracle_id") or c.get("name")
            if oid:
                out[str(oid)] = str(c.get("name", oid))
        url = data.get("next_page") if data.get("has_more") else None
        if url:
            time.sleep(0.15)
    return out


def sync_live_game_changers(cards: list[dict[str, Any]], live_gcs: dict[str, str]) -> dict[str, list[str]]:
    """Synchronize `game_changer` flags on bulk cards against Scryfall's live `is:gamechanger`."""
    live_oids = set(live_gcs.keys())
    live_names = {n.lower() for n in live_gcs.values()}
    added: list[str] = []
    removed: list[str] = []
    for c in cards:
        oid = c.get("oracle_id")
        cname = c.get("name", "")
        should_be_gc = (oid in live_oids) or (cname.lower() in live_names)
        was_gc = bool(c.get("game_changer", False))
        if should_be_gc and not was_gc:
            c["game_changer"] = True
            added.append(cname)
        elif was_gc and not should_be_gc:
            c["game_changer"] = False
            removed.append(cname)
    return {"patched_added": sorted(added), "patched_removed": sorted(removed)}


def full_embedding_code_hash() -> str:
    """Hash both text normalization and SVD embedding builder code so config edits auto-invalidate."""
    h = hashlib.sha256()
    h.update(embedding_code_hash().encode("utf-8"))
    h.update(inspect.getsource(rebuild_embeddings).encode("utf-8"))
    return h.hexdigest()[:16]


def _npy_rows_ok(path: Path, expected_rows: int) -> bool:
    if not path.exists():
        return False
    try:
        arr = np.load(path, allow_pickle=False)
        return arr.ndim == 2 and arr.shape[0] == expected_rows and arr.size > 0
    except (ValueError, OSError, EOFError):
        return False


def rebuild_embeddings(
    *,
    cache_dir: Path | str | None = None,
    oracle_path: Path | None = None,
    force: bool = False,
    potion_encoder=None,
) -> dict[str, Any]:
    """Atomically rebuild SVD-192 (and optional Potion-32M) embeddings keyed on `oid:text_hash` + code hash.

    Prunes `emb_bge_small_v15.npz` with strict `allow_pickle=False` so corrupt or stale caches never execute code.
    Falls back cleanly to SVD-192 if optional `model2vec` is installed but Hugging Face is unreachable.
    """
    paths = CachePaths.from_dir(cache_dir)
    op = Path(oracle_path) if oracle_path is not None else paths.oracle_json
    if not op.exists():
        raise FileNotFoundError(f"Scryfall oracle cards cache not found at {op}. Run: scrylens refresh")
    raw = json.loads(op.read_text(encoding="utf-8"))
    cards = filter_commander_paper_cards(raw)
    n_cards = len(cards)
    card_keys = [card_cache_key(c) for c in cards]
    oracle_ids = [c.get("oracle_id", c["name"]) for c in cards]
    cur_code_hash = full_embedding_code_hash()
    want_potion = (potion_encoder is not None) or has_model2vec()

    cached_keys: list[str] | None = None
    if paths.emb_keys_cache.exists():
        try:
            cached_keys = json.loads(paths.emb_keys_cache.read_text(encoding="utf-8"))
        except Exception:
            cached_keys = None

    prev_code_hash: str | None = None
    prev_has_potion = False
    if paths.emb_meta_cache.exists():
        try:
            mdata = json.loads(paths.emb_meta_cache.read_text(encoding="utf-8"))
            prev_code_hash = mdata.get("code_hash")
            prev_has_potion = bool(mdata.get("has_potion", False))
        except Exception:
            prev_code_hash = None

    potion_ok = (not want_potion) or _npy_rows_ok(paths.potion_cache, n_cards)
    svd_ok = _npy_rows_ok(paths.svd_cache, n_cards)
    up_to_date = (
        not force
        and cached_keys == card_keys
        and prev_code_hash == cur_code_hash
        and (not want_potion or prev_has_potion)
        and potion_ok
        and svd_ok
    )
    if up_to_date:
        print(f"[embed] Embedding caches already aligned with {n_cards:,} cards.", file=sys.stderr)
        return {
            "rebuilt": False,
            "n_cards": n_cards,
            "code_hash": cur_code_hash,
            "has_potion": _npy_rows_ok(paths.potion_cache, n_cards),
        }

    t0 = time.time()
    rich_texts: list[str] = []
    clean_texts: list[str] = []
    for c in cards:
        rt, ct = build_card_search_texts(c, token="CARDNAME")
        rich_texts.append(rt)
        clean_texts.append(ct)

    # 1. Optional Potion-32M dense retrieval embeddings (falls back cleanly to SVD-only if offline)
    emb_potion: np.ndarray | None = None
    potion_warning: str | None = None
    if potion_encoder is not None:
        emb_potion = normalize(
            np.asarray(potion_encoder(rich_texts), dtype=np.float32), norm="l2", axis=1
        ).astype(np.float32)
    elif has_model2vec():
        try:
            from model2vec import StaticModel  # type: ignore[import-not-found]

            print(f"[embed] Encoding {n_cards:,} cards with minishlab/potion-retrieval-32M...", file=sys.stderr)
            m2v = StaticModel.from_pretrained("minishlab/potion-retrieval-32M")
            raw_p = m2v.encode(rich_texts).astype(np.float32)
            emb_potion = normalize(raw_p, norm="l2", axis=1).astype(np.float32)
        except Exception as e:
            potion_warning = f"Potion-32M unavailable ({e}); falling back to SVD-192 only."
            print(f"[warn] {potion_warning}", file=sys.stderr)
    else:
        print(
            "[embed] Optional `model2vec` not installed; building SVD-192 only (install `scrylens[dense]` for Potion-32M).",
            file=sys.stderr,
        )

    # 2. Word + Char TF-IDF + TruncatedSVD LSA (always rebuilt in lockstep)
    print(f"[embed] Building TruncatedSVD LSA for {n_cards:,} cards...", file=sys.stderr)
    min_df_w = 2 if n_cards >= 20 else 1
    max_df_w = 0.65 if n_cards >= 20 else 1.0
    word_vec = TfidfVectorizer(
        ngram_range=(1, 3),
        sublinear_tf=True,
        min_df=min_df_w,
        max_df=max_df_w,
        max_features=80000,
        token_pattern=r"(?u)\b[a-zA-Z0-9\+\-/']+\b",
    )
    x_word = normalize(word_vec.fit_transform(rich_texts), norm="l2", axis=1)

    min_df_c = 12 if n_cards >= 100 else 1
    max_df_c = 0.70 if n_cards >= 20 else 1.0
    char_vec = TfidfVectorizer(
        analyzer="char_wb",
        ngram_range=(3, 5),
        sublinear_tf=True,
        min_df=min_df_c,
        max_df=max_df_c,
        max_features=25000,
    )
    x_char = char_vec.fit_transform(clean_texts)
    x_combined = sparse.hstack([x_word * 0.70, x_char * 0.30]).tocsr()
    n_comp = min(192, max(2, min(x_combined.shape) - 1))
    svd = TruncatedSVD(n_components=n_comp, n_iter=4, random_state=42)
    emb_svd = normalize(svd.fit_transform(x_combined).astype(np.float32), norm="l2", axis=1).astype(np.float32)

    # 3. Atomic swap of embeddings, keys, and code-hash metadata
    if emb_potion is not None:
        _atomic_save_npy(paths.potion_cache, emb_potion)
    elif paths.potion_cache.exists():
        paths.potion_cache.unlink()
    _atomic_save_npy(paths.svd_cache, emb_svd)
    _atomic_write_json(paths.emb_keys_cache, card_keys)
    _atomic_write_json(
        paths.emb_meta_cache,
        {"code_hash": cur_code_hash, "n_cards": n_cards, "has_potion": emb_potion is not None},
    )
    _atomic_write_json(paths.potion_ids_cache, oracle_ids)

    # 4. Zero-pickle prune of BGE cache (never load pickled object arrays!)
    bge_kept = 0
    bge_dropped = 0
    if paths.bge_cache.exists():
        valid_key_set = set(card_keys)
        code_changed = (prev_code_hash is not None) and (prev_code_hash != cur_code_hash)
        try:
            with np.load(paths.bge_cache, allow_pickle=False) as z:
                src_keys = [str(k) for k in (z["keys"] if "keys" in z.files else z["oids"])]
                src_embs = np.asarray(z["embs"], dtype=np.float32)
        except (ValueError, OSError, EOFError, KeyError, zipfile.BadZipFile) as e:
            print(f"[warn] Discarding corrupt or incompatible BGE cache ({e}).", file=sys.stderr)
            src_keys = []
            src_embs = np.zeros((0, 384), dtype=np.float32)
            bge_dropped = 1

        kept_keys: list[str] = []
        kept_vecs: list[np.ndarray] = []
        for ks, v in zip(src_keys, src_embs, strict=False):
            if (not code_changed) and (ks in valid_key_set):
                kept_keys.append(ks)
                kept_vecs.append(v.astype(np.float32))
            else:
                bge_dropped += 1
        bge_kept = len(kept_keys)
        bge_target = paths.bge_cache.resolve() if paths.bge_cache.is_symlink() else paths.bge_cache
        fd, tmp_name = tempfile.mkstemp(dir=str(bge_target.parent), prefix=".bge.", suffix=".npz")
        tmp = Path(tmp_name)
        try:
            os.close(fd)
            if kept_vecs:
                np.savez_compressed(
                    tmp,
                    keys=np.asarray(kept_keys, dtype=str),
                    oids=np.asarray([k.split(":", 1)[0] for k in kept_keys], dtype=str),
                    embs=np.vstack(kept_vecs).astype(np.float32),
                )
            else:
                np.savez_compressed(
                    tmp,
                    keys=np.asarray([], dtype="<U1"),
                    oids=np.asarray([], dtype="<U1"),
                    embs=np.zeros((0, 384), dtype=np.float32),
                )
            os.replace(tmp, bge_target)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise

    elapsed = round(time.time() - t0, 2)
    out: dict[str, Any] = {
        "rebuilt": True,
        "n_cards": n_cards,
        "has_potion": emb_potion is not None,
        "potion_shape": list(emb_potion.shape) if emb_potion is not None else None,
        "svd_shape": list(emb_svd.shape),
        "bge_kept": bge_kept,
        "bge_dropped": bge_dropped,
        "elapsed_s": elapsed,
    }
    if potion_warning:
        out["warning"] = potion_warning
    return out


def refresh_all(
    *,
    cache_dir: Path | str | None = None,
    skip_embeddings: bool = False,
    force_embeddings: bool = False,
    with_combos: bool = False,
    with_chronology: bool = False,
    with_synergy: bool = False,
) -> dict[str, Any]:
    """Download Scryfall `oracle_cards`, `oracle_tags`, live `is:gamechanger`, and build local indices."""
    paths = CachePaths.from_dir(cache_dir)
    paths.root.mkdir(parents=True, exist_ok=True)

    prev_gcs: set[str] = set()
    if paths.oracle_json.exists():
        try:
            old_cards = json.loads(paths.oracle_json.read_text(encoding="utf-8"))
            prev_gcs = {c["name"] for c in old_cards if c.get("game_changer")}
        except Exception:
            pass

    bulk = _http_get_json(BULK_DATA_URL, timeout=30)
    by_type = {item["type"]: item for item in bulk.get("data") or []}
    if "oracle_cards" not in by_type or "oracle_tags" not in by_type:
        raise RuntimeError(f"Scryfall bulk-data missing oracle_cards or oracle_tags: {list(by_type)}")

    cards = _download_bulk_records(by_type["oracle_cards"], "oracle_cards")
    if len(cards) < 25000:
        raise RuntimeError(f"Unexpectedly small oracle_cards payload: {len(cards)} cards")

    tags = _download_bulk_records(by_type["oracle_tags"], "oracle_tags")
    if len(tags) < 2000:
        raise RuntimeError(f"Unexpectedly small oracle_tags payload: {len(tags)} tags")

    print("[gc] Querying live Scryfall `is:gamechanger`...", file=sys.stderr)
    live_gcs = fetch_live_game_changers()
    if len(live_gcs) < 30:
        raise RuntimeError(f"Unexpectedly small live Game Changers result: {len(live_gcs)}")
    gc_patch = sync_live_game_changers(cards, live_gcs)

    new_gcs = sorted({c["name"] for c in cards if c.get("game_changer")})
    gc_added_vs_prev = sorted(set(new_gcs) - prev_gcs)
    gc_removed_vs_prev = sorted(prev_gcs - set(new_gcs))

    oracle_sha = _atomic_write_json(paths.oracle_json, cards)
    tags_sha = _atomic_write_json(paths.oracle_tags_json, tags)

    emb_info: dict[str, Any] = {"rebuilt": False, "skipped": skip_embeddings}
    if not skip_embeddings:
        emb_info = rebuild_embeddings(cache_dir=paths.root, oracle_path=paths.oracle_json, force=force_embeddings)
        # Warm the sparse BM25 + TF-IDF + Functional Tag-IDF indices now so the first CLI query is fast
        print("[index] Building local BM25 + TF-IDF + Functional Tag-IDF indices...", file=sys.stderr)
        from .index import CardSearchIndex

        CardSearchIndex(cache_dir=paths.root, load_dense=False, quiet=True)

    # Write core Scryfall manifest FIRST so optional downstream downloads never leave stale manifest metadata
    manifest = {
        "refreshed_at": datetime.datetime.now(datetime.UTC).isoformat(),
        "oracle_cards_updated_at": by_type["oracle_cards"].get("updated_at"),
        "oracle_tags_updated_at": by_type["oracle_tags"].get("updated_at"),
        "oracle_cards_count": len(cards),
        "commander_legal_count": len(filter_commander_paper_cards(cards)),
        "oracle_tags_count": len(tags),
        "oracle_cards_sha256": oracle_sha,
        "oracle_tags_sha256": tags_sha,
        "live_gc_synced": True,
        "spellbook_combos_synced": False,
        "first_printings_synced": False,
        "synergy_128_synced": False,
        "game_changers_count": len(new_gcs),
        "game_changers": new_gcs,
        "gc_live_patch_vs_bulk": gc_patch,
        "gc_added_vs_previous_cache": gc_added_vs_prev,
        "gc_removed_vs_previous_cache": gc_removed_vs_prev,
        "embeddings": emb_info,
    }
    _atomic_write_json(paths.manifest_json, manifest)

    manifest_dirty = False
    if with_combos:
        from .combos import download_spellbook_variants

        download_spellbook_variants(cache_dir=paths.root, force=True)
        manifest["spellbook_combos_synced"] = True
        manifest_dirty = True

    if with_chronology:
        from .chronology import build_first_printings_table

        build_first_printings_table(cache_dir=paths.root, force=True)
        manifest["first_printings_synced"] = True
        manifest_dirty = True

    if with_synergy or paths.synergy_model_npz.exists():
        from .synergy_model import (
            build_synergy_cache,
            download_cold_onnx_encoder,
            download_synergy_model,
            has_cold_onnx_runtime,
        )

        try:
            if with_synergy:
                download_synergy_model(cache_dir=paths.root)
                if has_cold_onnx_runtime():
                    try:
                        download_cold_onnx_encoder(cache_dir=paths.root)
                    except Exception as exc:
                        print(
                            f"[warn] Cold ONNX encoder unavailable ({exc}); using v2 sidecar/ResMLP.",
                            file=sys.stderr,
                        )
            if paths.synergy_model_npz.exists():
                syn_info = build_synergy_cache(
                    cache_dir=paths.root,
                    oracle_path=paths.oracle_json,
                    tags_path=paths.oracle_tags_json,
                    force=force_embeddings,
                )
                manifest["synergy_128_synced"] = True
                manifest["synergy_128"] = syn_info
                manifest_dirty = True
        except Exception as exc:
            if with_synergy:
                raise
            print(
                f"[warn] Skipping stale or invalid cached ScryLens v4 artifact ({exc}); "
                "re-download with `scrylens refresh --with-synergy`.",
                file=sys.stderr,
            )

    if manifest_dirty:
        _atomic_write_json(paths.manifest_json, manifest)
    return manifest
