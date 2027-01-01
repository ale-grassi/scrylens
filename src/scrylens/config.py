"""XDG-compliant cache path resolution and atomic disk I/O helpers."""
from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass
from pathlib import Path

from ._version import __version__

ENV_CACHE_DIR = "SCRYLENS_CACHE_DIR"
USER_AGENT = f"scrylens/{__version__} (+https://github.com/ale-grassi/scrylens)"


def default_cache_dir() -> Path:
    """Resolve the local Scryfall/index cache directory (`SCRYLENS_CACHE_DIR` -> XDG cache)."""
    env_val = os.environ.get(ENV_CACHE_DIR)
    if env_val and env_val.strip():
        return Path(env_val).expanduser().resolve()
    xdg = os.environ.get("XDG_CACHE_HOME")
    base = Path(xdg).expanduser() if (xdg and xdg.strip()) else (Path.home() / ".cache")
    return (base / "scrylens").resolve()


@dataclass(frozen=True)
class CachePaths:
    """Resolved file paths inside a scrylens cache directory."""

    root: Path

    @classmethod
    def from_dir(cls, cache_dir: Path | str | None = None) -> CachePaths:
        root = Path(cache_dir).expanduser().resolve() if cache_dir is not None else default_cache_dir()
        return cls(root=root)

    @property
    def oracle_json(self) -> Path:
        return self.root / "oracle-cards.json"

    @property
    def oracle_tags_json(self) -> Path:
        return self.root / "oracle-tags.json"

    @property
    def manifest_json(self) -> Path:
        return self.root / "manifest.json"

    @property
    def first_printings_json(self) -> Path:
        return self.root / "first_printings.json"

    @property
    def spellbook_variants_gz(self) -> Path:
        return self.root / "spellbook-variants.json.gz"

    @property
    def slim_cards_json(self) -> Path:
        return self.root / "search_cards_slim.json"

    @property
    def nonlegal_slim_json(self) -> Path:
        return self.root / "search_nonlegal_slim.json"

    @property
    def index_meta_json(self) -> Path:
        return self.root / "search_index_meta.json"

    @property
    def tfidf_npz(self) -> Path:
        return self.root / "search_tfidf_csr.npz"

    @property
    def tfidf_vocab_json(self) -> Path:
        return self.root / "search_tfidf_vocab.json"

    @property
    def bm25_npz(self) -> Path:
        return self.root / "search_bm25_tf.npz"

    @property
    def bm25_meta_json(self) -> Path:
        return self.root / "search_bm25_meta.json"

    @property
    def tag_idf_npz(self) -> Path:
        return self.root / "search_tag_idf.npz"

    @property
    def tag_idf_meta_json(self) -> Path:
        return self.root / "search_tag_idf_meta.json"

    @property
    def potion_cache(self) -> Path:
        return self.root / "emb_potion_32m.npy"

    @property
    def potion_ids_cache(self) -> Path:
        return self.root / "emb_potion_ids.json"

    @property
    def emb_keys_cache(self) -> Path:
        return self.root / "emb_keys.json"

    @property
    def emb_meta_cache(self) -> Path:
        return self.root / "emb_meta.json"

    @property
    def svd_cache(self) -> Path:
        return self.root / "emb_svd_192.npy"

    @property
    def bge_cache(self) -> Path:
        return self.root / "emb_bge_small_v15.npz"

    @property
    def synergy_model_npz(self) -> Path:
        return self.root / "synergy-v4.npz"

    @property
    def synergy_cold_sidecar_npz(self) -> Path:
        return self.root / "cold-synergy-v4.npz"

    @property
    def synergy_cold_onnx_dir(self) -> Path:
        return self.root / "cold-encoder-v4-onnx"

    @property
    def synergy_cold_encoder_cache(self) -> Path:
        return self.root / "cold_v4_encoder_cache.npz"

    @property
    def synergy_cache(self) -> Path:
        return self.root / "emb_synergy_192.npy"

    @property
    def synergy_b2_cache(self) -> Path:
        return self.root / "emb_synergy_b2.npz"

    @property
    def synergy_v4_cache(self) -> Path:
        return self.root / "emb_synergy_v4.npz"

    @property
    def synergy_meta_cache(self) -> Path:
        return self.root / "emb_synergy_meta.json"

    @property
    def fastembed_dir(self) -> Path:
        return self.root / "fastembed"

    @property
    def edhrec_dir(self) -> Path:
        return self.root / "edhrec"

    @property
    def decks_dir(self) -> Path:
        return self.root / "decks"


def atomic_write_bytes(dest: Path, data: bytes) -> None:
    """Atomically write bytes to `dest`, preserving symlinks and private mkstemp permissions."""
    target = dest.resolve() if dest.is_symlink() else dest
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(target.parent), prefix=f".{target.name}.", suffix=".tmp")
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, target)
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def atomic_write_text(dest: Path, text: str) -> None:
    atomic_write_bytes(dest, text.encode("utf-8"))
