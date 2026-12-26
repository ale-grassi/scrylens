"""Shared warm engine holding the loaded search index, full card lookup (incl. banned), and locks."""
from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

from .cards import EXCLUDED_LAYOUTS, _oracle_card_priority, check_cache_freshness
from .config import CachePaths, atomic_write_text
from .index import SLIM_SCHEMA_VERSION, CardSearchIndex, _oracle_file_sig, _slim_card
from .tags import OracleTagIndex


def _load_nonlegal_slim(paths: CachePaths, osig: str) -> list[dict[str, Any]]:
    """Load/cache slim records for non-Commander-legal paper cards (~2.4k cards) so `gaps`/`screen` stay <40ms."""
    if paths.nonlegal_slim_json.exists():
        try:
            payload = json.loads(paths.nonlegal_slim_json.read_text(encoding="utf-8"))
            if (
                payload.get("oracle_sig") == osig
                and payload.get("slim_v") == SLIM_SCHEMA_VERSION
                and isinstance(payload.get("cards"), list)
            ):
                return payload["cards"]
        except Exception:
            pass

    with paths.oracle_json.open("r", encoding="utf-8") as f:
        raw = json.load(f)
    nonlegal: list[dict[str, Any]] = []
    for c in raw:
        if not isinstance(c, dict) or not c.get("name"):
            continue
        if c.get("layout") in EXCLUDED_LAYOUTS:
            continue
        tl_low = (c.get("type_line") or "").lower()
        if tl_low.startswith("token ") or tl_low in ("emblem", "card"):
            continue
        if c.get("legalities", {}).get("commander") == "legal":
            continue
        nonlegal.append(_slim_card(c))

    atomic_write_text(
        paths.nonlegal_slim_json,
        json.dumps(
            {"oracle_sig": osig, "slim_v": SLIM_SCHEMA_VERSION, "cards": nonlegal},
            ensure_ascii=False,
        ),
    )
    return nonlegal


def _build_full_by_name(
    legal_cards: list[dict[str, Any]], nonlegal_cards: list[dict[str, Any]]
) -> dict[str, dict[str, Any]]:
    by_name: dict[str, dict[str, Any]] = {}
    for c in legal_cards + nonlegal_cards:
        prio = _oracle_card_priority(c)
        name = c["name"]
        keys = [name] + ([name.split(" // ")[0]] if " // " in name else [])
        for key in keys:
            prev = by_name.get(key)
            if prev is None or prio > _oracle_card_priority(prev):
                by_name[key] = c
    return by_name


class ScrylensEngine:
    """Thread-safe warm runtime shared by the Python SDK, CLI shortcuts, and MCP server."""

    def __init__(
        self,
        cache_dir: Path | str | None = None,
        *,
        load_dense: bool = True,
        quiet: bool = True,
    ) -> None:
        self.paths = CachePaths.from_dir(cache_dir)
        self.load_dense = load_dense
        self.quiet = quiet
        self._load_lock = threading.RLock()
        self.ledger_lock = threading.RLock()
        self._ready_event = threading.Event()
        self._bg_started = False
        self._bg_error: BaseException | None = None
        self._manifest_sig: str | None = None
        self._sidx: CardSearchIndex | None = None
        self._all_by_name: dict[str, dict[str, Any]] | None = None
        self._nonlegal_cards: list[dict[str, Any]] = []

    def _current_manifest_sig(self) -> str:
        parts: list[str] = []
        for p in (self.paths.manifest_json, self.paths.oracle_json, self.paths.oracle_tags_json):
            if p.exists():
                st = p.stat()
                parts.append(f"{p.name}:{st.st_size}:{int(st.st_mtime)}")
        return "|".join(parts)

    def _load_locked(self) -> None:
        sig = self._current_manifest_sig()
        if self._sidx is not None and self._manifest_sig == sig:
            return
        sidx = CardSearchIndex(
            cache_dir=self.paths.root,
            load_dense=self.load_dense,
            quiet=self.quiet,
        )
        osig = _oracle_file_sig(self.paths.oracle_json)
        nonlegal = _load_nonlegal_slim(self.paths, osig)
        self._sidx = sidx
        self._nonlegal_cards = nonlegal
        self._all_by_name = _build_full_by_name(sidx.cards, nonlegal)
        self._manifest_sig = sig

    def start_background_warmup(self) -> None:
        """Start loading the index on a daemon thread so MCP can answer protocol discovery immediately."""
        with self._load_lock:
            if self._bg_started or self._sidx is not None:
                return
            self._bg_started = True

        def _worker() -> None:
            try:
                with self._load_lock:
                    self._load_locked()
            except BaseException as exc:  # noqa: BLE001
                self._bg_error = exc
            finally:
                self._ready_event.set()

        t = threading.Thread(target=_worker, name="scrylens-warmup", daemon=True)
        t.start()

    def ensure_ready(self) -> tuple[CardSearchIndex, dict[str, dict[str, Any]], OracleTagIndex]:
        """Wait for any in-flight warmup, auto-reload if cache refreshed on disk, and return warm structures."""
        if self._bg_started and not self._ready_event.is_set():
            self._ready_event.wait()
        with self._load_lock:
            if self._bg_error is not None:
                # Re-try load in case user ran `scrylens refresh` after background failure
                self._bg_error = None
            self._load_locked()
            assert self._sidx is not None and self._all_by_name is not None
            return self._sidx, self._all_by_name, self._sidx.tag_idx

    @property
    def sidx(self) -> CardSearchIndex:
        return self.ensure_ready()[0]

    @property
    def all_by_name(self) -> dict[str, dict[str, Any]]:
        return self.ensure_ready()[1]

    @property
    def tag_idx(self) -> OracleTagIndex:
        return self.ensure_ready()[2]

    def freshness(self, *, strict: bool = False, warn: bool = False) -> dict[str, Any]:
        return check_cache_freshness(strict=strict, warn=warn, cache_dir=self.paths.root)
