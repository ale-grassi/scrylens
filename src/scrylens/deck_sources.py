"""Universal Commander deck resolution: local files, stdin (`-`), pasted text, and Archidekt/Moxfield URLs."""
from __future__ import annotations

import base64
import json
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .config import USER_AGENT, CachePaths, atomic_write_text
from .decklist import parse_decklist_text

MAX_REMOTE_DECK_BYTES = 10 * 1024 * 1024  # 10 MB safety cap
MAX_DECK_FRAGMENT_BYTES = 256 * 1024  # 256 KB decompressed URL fragment cap
MAX_MEMO_ENTRIES = 128
DEFAULT_DECK_CACHE_TTL_SECONDS = 600.0  # 10 minutes
REMOTE_TIMEOUT_SECONDS = 15

_ARCHIDEKT_HOSTS = frozenset({"archidekt.com", "www.archidekt.com"})
_MOXFIELD_HOSTS = frozenset({"moxfield.com", "www.moxfield.com"})
_ARCHIDEKT_PATH_RE = re.compile(r"^/decks/(\d+)(?:/.*)?$")
_MOXFIELD_PATH_RE = re.compile(r"^/decks/([A-Za-z0-9_-]{6,64})(?:/.*)?$")

_MEMO_LOCK = threading.Lock()
_DECK_MEMO: dict[str, tuple[float, Deck]] = {}
_STDIN_CACHE_LOCK = threading.Lock()
_LAST_STDIN_TEXT: str | None = None


@dataclass(frozen=True)
class Deck:
    """Normalized Commander deck representation independent of import format or origin."""

    commanders: list[str]
    mainboard: list[tuple[str, str]]
    source: str
    title: str | None = None
    url: str | None = None

    @property
    def all_card_names(self) -> list[str]:
        return list(self.commanders) + [nm for nm, _ in self.mainboard]

    def to_plain_text(self) -> str:
        lines: list[str] = []
        if self.commanders:
            lines.append("Commander")
            for c in self.commanders:
                lines.append(f"1 {c}")
            lines.append("")
        lines.append("Deck")
        counts: dict[str, int] = {}
        order: list[str] = []
        for nm, _ in self.mainboard:
            if nm not in counts:
                counts[nm] = 0
                order.append(nm)
            counts[nm] += 1
        for nm in order:
            lines.append(f"{counts[nm]} {nm}")
        return "\n".join(lines) + "\n"


def is_deck_url(value: Any) -> bool:
    """Return True if `value` looks like an HTTP(S) URL (checked BEFORE any `Path()` call)."""
    return isinstance(value, str) and value.strip().lower().startswith(("http://", "https://"))


def _parse_remote_deck_url(raw_url: str) -> tuple[str, str, str]:
    """Validate URL strictly against Archidekt/Moxfield allowlists and construct the exact API URL."""
    parsed = urllib.parse.urlparse(raw_url.strip())
    if parsed.scheme.lower() != "https":
        raise ValueError(f"Only HTTPS deck URLs are supported (got {raw_url!r}).")
    host = (parsed.hostname or "").lower()
    if host in _ARCHIDEKT_HOSTS:
        m = _ARCHIDEKT_PATH_RE.match(parsed.path)
        if not m:
            raise ValueError(f"Unrecognized Archidekt deck URL {raw_url!r}; expected https://archidekt.com/decks/<id>.")
        deck_id = m.group(1)
        return "archidekt", deck_id, f"https://archidekt.com/api/decks/{deck_id}/"
    if host in _MOXFIELD_HOSTS:
        m = _MOXFIELD_PATH_RE.match(parsed.path)
        if not m:
            raise ValueError(f"Unrecognized Moxfield deck URL {raw_url!r}; expected https://www.moxfield.com/decks/<id>.")
        deck_id = m.group(1)
        return "moxfield", deck_id, f"https://api2.moxfield.com/v3/decks/all/{deck_id}"
    raise ValueError(
        f"Unsupported deck URL host {host!r}. Supported hosts: archidekt.com, moxfield.com "
        "(or export your list as text and pass a file path or '-' for stdin)."
    )


class _SameHostRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse cross-host redirects to prevent SSRF."""

    def __init__(self, allowed_host: str):
        super().__init__()
        self.allowed_host = allowed_host.lower()

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlparse(newurl)
        if target.scheme.lower() != "https" or (target.hostname or "").lower() != self.allowed_host:
            raise ValueError(f"Refused cross-host redirect to {newurl!r}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch_bounded_json(url: str, *, provider: str) -> dict[str, Any]:
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    opener = urllib.request.build_opener(_SameHostRedirectHandler(host))
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    try:
        with opener.open(req, timeout=REMOTE_TIMEOUT_SECONDS) as resp:
            chunks: list[bytes] = []
            total = 0
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_REMOTE_DECK_BYTES:
                    raise RuntimeError(f"Remote deck payload from {provider} exceeded {MAX_REMOTE_DECK_BYTES // (1024 * 1024)} MB cap.")
                chunks.append(chunk)
            raw = b"".join(chunks)
    except urllib.error.HTTPError as e:
        if provider == "moxfield" and e.code == 403:
            raise RuntimeError(
                "Moxfield refused the request (HTTP 403). Use Export -> Copy on Moxfield, "
                "then pipe it via stdin (e.g. `scrylens check -`)."
            ) from e
        raise RuntimeError(f"{provider.capitalize()} returned HTTP {e.code} for {url}") from e
    data = json.loads(raw.decode("utf-8"))
    if not isinstance(data, dict):
        raise RuntimeError(f"Unexpected non-object JSON payload from {provider}")
    return data


def _parse_archidekt_json(data: dict[str, Any], *, url: str) -> Deck:
    title = str(data.get("name") or "").strip() or None
    cat_excluded: set[str] = set()
    for c in data.get("categories") or []:
        if isinstance(c, dict) and c.get("name") and c.get("includedInDeck") is False:
            cat_excluded.add(str(c["name"]).strip().lower())

    commanders: list[str] = []
    mainboard: list[tuple[str, str]] = []
    for entry in data.get("cards") or []:
        if not isinstance(entry, dict) or entry.get("deletedAt"):
            continue
        card_obj = entry.get("card") or {}
        oracle_card = card_obj.get("oracleCard") or {}
        name = str(oracle_card.get("name") or card_obj.get("name") or "").strip()
        if not name:
            continue
        qty = max(1, min(100, int(entry.get("quantity") or 1)))
        cats = [str(x).strip() for x in (entry.get("categories") or []) if str(x).strip()]
        cats_low = [c.lower() for c in cats]
        is_cmdr = any(c in ("commander", "commanders") or c.startswith("commander{") for c in cats_low)
        is_excluded = any(c in cat_excluded or "maybeboard" in c or "sideboard" in c for c in cats_low)
        if is_excluded and not is_cmdr:
            continue
        primary_cat = cats[0] if cats else "Main"
        for _ in range(qty):
            if is_cmdr:
                commanders.append(name)
            else:
                mainboard.append((name, primary_cat))
    return Deck(commanders=commanders, mainboard=mainboard, source=url, title=title, url=url)


def _parse_moxfield_json(data: dict[str, Any], *, url: str) -> Deck:
    title = str(data.get("name") or "").strip() or None
    boards = data.get("boards") or {}

    def _board_cards(board_key: str) -> list[tuple[str, int]]:
        board = boards.get(board_key) if isinstance(boards, dict) else None
        if isinstance(board, dict) and isinstance(board.get("cards"), dict):
            raw_map = board["cards"]
        elif isinstance(data.get(board_key), dict):
            raw_map = data[board_key]
        else:
            return []
        out: list[tuple[str, int]] = []
        for entry in raw_map.values():
            if not isinstance(entry, dict):
                continue
            card_obj = entry.get("card") or {}
            name = str(card_obj.get("name") or "").strip()
            if not name:
                continue
            qty = max(1, min(100, int(entry.get("quantity") or 1)))
            out.append((name, qty))
        return out

    commanders: list[str] = []
    for nm, qty in _board_cards("commanders"):
        commanders.extend([nm] * qty)
    mainboard: list[tuple[str, str]] = []
    for nm, qty in _board_cards("mainboard"):
        for _ in range(qty):
            mainboard.append((nm, "Main"))
    return Deck(commanders=commanders, mainboard=mainboard, source=url, title=title, url=url)


def fetch_remote_deck(
    url: str,
    *,
    cache_dir: Path | str | None = None,
    refresh: bool = False,
    ttl_seconds: float = DEFAULT_DECK_CACHE_TTL_SECONDS,
) -> Deck:
    """Fetch a Commander deck from Archidekt or Moxfield with 10-min disk + in-process caching."""
    provider, deck_id, api_url = _parse_remote_deck_url(url)
    decks_dir = CachePaths.from_dir(cache_dir).decks_dir
    memo_key = f"{decks_dir}:{provider}:{deck_id}"
    now = time.time()

    if not refresh:
        with _MEMO_LOCK:
            hit = _DECK_MEMO.get(memo_key)
            if hit is not None and (now - hit[0]) <= ttl_seconds:
                return hit[1]

    cache_file = decks_dir / f"{provider}_{deck_id}.json"

    data: dict[str, Any] | None = None
    if not refresh and cache_file.exists():
        age = now - cache_file.stat().st_mtime
        if age <= ttl_seconds:
            try:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(cached, dict):
                    data = cached
            except Exception:
                data = None

    if data is None:
        data = _fetch_bounded_json(api_url, provider=provider)
        atomic_write_text(cache_file, json.dumps(data, ensure_ascii=False))

    deck = _parse_archidekt_json(data, url=url) if provider == "archidekt" else _parse_moxfield_json(data, url=url)
    with _MEMO_LOCK:
        if len(_DECK_MEMO) >= MAX_MEMO_ENTRIES and memo_key not in _DECK_MEMO:
            oldest = min(_DECK_MEMO.items(), key=lambda kv: kv[1][0])[0]
            _DECK_MEMO.pop(oldest, None)
        _DECK_MEMO[memo_key] = (time.time(), deck)
    return deck


def resolve_deck(
    source: Deck | Path | str,
    *,
    cache_dir: Path | str | None = None,
    refresh: bool = False,
    stdin_text: str | None = None,
) -> Deck:
    """Resolve a `Deck` from a `Deck` object, Archidekt/Moxfield URL, `'-'` (stdin), file path, or multi-line text."""
    if isinstance(source, Deck):
        return source

    if is_deck_url(source):
        return fetch_remote_deck(str(source), cache_dir=cache_dir, refresh=refresh)

    if isinstance(source, str):
        stripped = source.strip()
        if stripped == "-":
            if stdin_text is not None:
                raw_txt = stdin_text
            else:
                global _LAST_STDIN_TEXT
                with _STDIN_CACHE_LOCK:
                    raw_txt = sys.stdin.read()
                    if raw_txt:
                        _LAST_STDIN_TEXT = raw_txt
                    elif _LAST_STDIN_TEXT is not None:
                        raw_txt = _LAST_STDIN_TEXT
            cmdrs, main = parse_decklist_text(raw_txt, source_label="<stdin>")
            return Deck(commanders=cmdrs, mainboard=main, source="<stdin>")
        if "\n" in source:
            cmdrs, main = parse_decklist_text(source, source_label="<text>")
            return Deck(commanders=cmdrs, mainboard=main, source="<text>")

    p = Path(source)
    cmdrs, main = parse_decklist_text(p.read_text(encoding="utf-8-sig", errors="replace"), source_label=str(p))
    return Deck(commanders=cmdrs, mainboard=main, source=str(p), title=p.stem)


def encode_deck_fragment(deck: Deck) -> str:
    """Compress a decklist to URL-safe base64 for passing to the static GitHub Pages UI via `#deck=...`."""
    raw = deck.to_plain_text().encode("utf-8")
    comp = zlib.compress(raw, level=9)
    return base64.urlsafe_b64encode(comp).decode("ascii").rstrip("=")


def decode_deck_fragment(fragment: str) -> str:
    """Decode a `#deck=...` URL fragment back into plain-text decklist lines (bounded to 256 KB)."""
    pad = "=" * (-len(fragment) % 4)
    comp = base64.urlsafe_b64decode(fragment + pad)
    decomp = zlib.decompressobj()
    raw = decomp.decompress(comp, MAX_DECK_FRAGMENT_BYTES + 1)
    if len(raw) > MAX_DECK_FRAGMENT_BYTES or decomp.unconsumed_tail:
        raise ValueError(f"Deck URL fragment exceeds {MAX_DECK_FRAGMENT_BYTES // 1024} KB safety limit.")
    raw += decomp.flush()
    if len(raw) > MAX_DECK_FRAGMENT_BYTES:
        raise ValueError(f"Deck URL fragment exceeds {MAX_DECK_FRAGMENT_BYTES // 1024} KB safety limit.")
    return raw.decode("utf-8")
