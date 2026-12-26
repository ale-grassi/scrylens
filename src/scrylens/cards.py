"""Card metadata normalization, text preparation, validation, and Scryfall Oracle loading."""
from __future__ import annotations

import datetime
import hashlib
import inspect
import json
import re
import sys
from pathlib import Path
from typing import Any

from .colors import resolve_color_identity_alias
from .config import CachePaths

EXCLUDED_LAYOUTS: frozenset[str] = frozenset({
    "token",
    "double_faced_token",
    "emblem",
    "art_series",
    "planar",
    "scheme",
    "vanguard",
    "augment",
    "host",
})

WUBRG = ("W", "U", "B", "R", "G")
_VALID_CI_CHARS = frozenset({"W", "U", "B", "R", "G", "C"})
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def parse_color_identity(ci: str) -> set[str]:
    """Validate and parse a color identity string or alias (e.g. `WUB`, `esper`, `sultai`, `C`) into a color set."""
    resolved = resolve_color_identity_alias(ci)
    cleaned = resolved.strip().upper()
    if not cleaned:
        raise ValueError("Color identity cannot be empty; use W/U/B/R/G/C or a color name like 'esper', 'sultai', or 'colorless'.")
    bad = sorted(set(cleaned) - _VALID_CI_CHARS)
    if bad:
        raise ValueError(
            f"Invalid color identity {ci!r} (unexpected character(s): {', '.join(bad)}). "
            "Use letters from W, U, B, R, G, or C, or an MTG color name like 'esper', 'dimir', 'sultai', or 'colorless'."
        )
    return set(cleaned) - {"C"}


def validate_iso_date(value: str) -> str:
    """Validate a `YYYY-MM-DD` date string."""
    s = value.strip()
    if not _ISO_DATE_RE.match(s):
        raise ValueError(f"Invalid date {value!r}; expected ISO format YYYY-MM-DD (e.g. 2025-01-01).")
    try:
        datetime.date.fromisoformat(s)
    except ValueError as e:
        raise ValueError(f"Invalid calendar date {value!r}: {e}") from e
    return s


def base_name(name: str) -> str:
    """Return the front-face name for split/DFC/MDFC cards."""
    return name.split(" // ")[0].strip()


def canonical_cid(colors: Any) -> str:
    """Return canonical WUBRG-ordered color identity string (or 'C' for colorless)."""
    s = set(colors or [])
    return "".join(c for c in WUBRG if c in s) or "C"


def card_cmc(card: dict[str, Any]) -> float:
    return float(card.get("cmc", 0.0))


def card_mana_cost(card: dict[str, Any]) -> str:
    mc = card.get("mana_cost")
    if mc:
        return str(mc).split(" // ")[0].strip()
    faces = card.get("card_faces") or []
    return str(faces[0].get("mana_cost", "")) if faces else ""


def card_colors(card: dict[str, Any]) -> set[str]:
    """True card colors in hand (front face for MDFCs/DFCs; lands return empty set)."""
    if card.get("colors") is not None:
        return set(card["colors"])
    faces = card.get("card_faces") or []
    if faces and faces[0].get("colors") is not None:
        return set(faces[0]["colors"])
    return set()


def card_oracle_text(card: dict[str, Any]) -> str:
    if card.get("oracle_text"):
        return str(card["oracle_text"])
    return "\n//\n".join(
        str(f.get("oracle_text", "")) for f in (card.get("card_faces") or []) if f.get("oracle_text")
    )


def normalize_self_name(
    name: str,
    text: str,
    token: str = "CARDNAME",
    *,
    is_legendary: bool = True,
) -> str:
    """Replace self-references in oracle text with a canonical token (case-sensitive word boundaries)."""
    if not text:
        return ""
    res = text
    candidates: set[str] = set()
    for part in (p.strip() for p in name.split(" // ")):
        if len(part) >= 3:
            candidates.add(part)
        if "," in part:
            short = part.split(",", 1)[0].strip()
            if len(short) >= 4:
                candidates.add(short)
        if is_legendary and " the " in part:
            short = part.split(" the ", 1)[0].strip()
            if len(short) >= 5:
                candidates.add(short)
    for cand in sorted(candidates, key=len, reverse=True):
        res = re.sub(rf"(?<!\w){re.escape(cand)}(?!\w)", token, res)
    return res


def build_card_search_texts(card: dict[str, Any], token: str = "CARDNAME") -> tuple[str, str]:
    """Return `(rich_text, clean_text)` with unified self-name normalization across all search views."""
    ot = card_oracle_text(card)
    tline = card.get("type_line") or ""
    is_leg = "Legendary" in tline
    norm_rich = re.sub(
        r"\s+", " ", normalize_self_name(card.get("name") or "", ot, token=token, is_legendary=is_leg)
    ).strip()
    ot_no_rem = re.sub(r"\([^)]*\)", "", ot)
    norm_clean = re.sub(
        r"\s+", " ", normalize_self_name(card.get("name") or "", ot_no_rem, token=token, is_legendary=is_leg)
    ).strip()
    base_type = tline.split("—")[0].strip()
    rich = f"{base_type}. {norm_rich}" if norm_rich else base_type
    clean = f"{base_type}. {norm_clean}" if norm_clean else base_type
    return rich, clean


def card_is_new_release(card: dict[str, Any], since_year: int | None = None) -> bool:
    """True for non-reprint cards whose Scryfall oracle printing is from `since_year` or later.

    Defaults to `current_year - 1` (e.g., 2025+ during 2026). Note that Scryfall's bulk
    `oracle_cards` snapshot carries the default printing's `released_at` and `reprint` flag.
    """
    cutoff = since_year if since_year is not None else (datetime.datetime.now(datetime.UTC).year - 1)
    rel = str(card.get("released_at") or "")
    return (not bool(card.get("reprint", False))) and rel[:4].isdigit() and int(rel[:4]) >= cutoff


def card_is_sleeper(card: dict[str, Any], *, min_rank: int = 3500) -> bool:
    """True for low-popularity cards (`edhrec_rank >= min_rank` or unranked), orthogonal to new releases."""
    rk = card.get("edhrec_rank")
    return rk is None or rk >= min_rank


def card_pt_loyalty(card: dict[str, Any]) -> str:
    """Compact inline combat/loyalty/defense summary across faces (e.g. `3/2 // 3/3`, `L=3`, `D=5`)."""
    def _face_stat(f: dict[str, Any]) -> str:
        if f.get("power") is not None and f.get("toughness") is not None:
            return f"{f['power']}/{f['toughness']}"
        if f.get("loyalty") is not None:
            return f"L={f['loyalty']}"
        if f.get("defense") is not None:
            return f"D={f['defense']}"
        return ""

    top = _face_stat(card)
    if top:
        return top
    faces = card.get("card_faces") or []
    parts = [_face_stat(f) for f in faces]
    non_empty = [p for p in parts if p]
    if not non_empty:
        return ""
    if len(parts) >= 2 and all(parts[:2]):
        return " // ".join(parts[:2])
    return non_empty[0]


def card_layout_label(card: dict[str, Any]) -> str:
    """Return non-normal Scryfall layout label (e.g. `modal_dfc`, `transform`, `adventure`) or empty string."""
    lay = str(card.get("layout") or "normal").strip()
    return "" if lay in ("", "normal") else lay


def card_image_urls(card: dict[str, Any], *, size: str = "normal") -> tuple[str | None, str | None]:
    """Return `(front_image_url, back_image_url)` from Scryfall UUID or explicit `image_uris`."""
    uris = card.get("image_uris")
    if isinstance(uris, dict) and uris.get(size):
        return str(uris[size]), None
    faces = card.get("card_faces") or []
    face_urls = [
        str(f["image_uris"][size])
        for f in faces
        if isinstance(f, dict) and isinstance(f.get("image_uris"), dict) and f["image_uris"].get(size)
    ]
    if face_urls:
        return face_urls[0], (face_urls[1] if len(face_urls) >= 2 else None)
    cid = str(card.get("id") or "").strip().lower()
    if len(cid) >= 32 and "-" in cid:
        front = f"https://cards.scryfall.io/{size}/front/{cid[0]}/{cid[1]}/{cid}.jpg"
        lay = str(card.get("layout") or "")
        back = (
            f"https://cards.scryfall.io/{size}/back/{cid[0]}/{cid[1]}/{cid}.jpg"
            if lay in ("transform", "modal_dfc")
            else None
        )
        return front, back
    return None, None


def scryfall_card_url(card: dict[str, Any]) -> str:
    """Return a stable clickable Scryfall web URL for a card."""
    cid = str(card.get("id") or "").strip()
    if cid:
        return f"https://scryfall.com/card/{cid}"
    oid = str(card.get("oracle_id") or "").strip()
    if oid:
        return f"https://scryfall.com/search?q=oracleid%3A{oid}"
    name = str(card.get("name") or "").strip()
    return f"https://scryfall.com/search?q=%21%22{name}%22"


def card_text_hash(card: dict[str, Any]) -> str:
    """Short deterministic hash of rules-relevant card text (invalidates caches on errata)."""
    payload = "|".join([
        card.get("name") or "",
        card.get("type_line") or "",
        card_mana_cost(card),
        str(card.get("cmc", "")),
        card_oracle_text(card),
    ])
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def card_cache_key(card: dict[str, Any]) -> str:
    """Stable cache key combining `oracle_id` and rules-text hash."""
    oid = card.get("oracle_id") or card.get("name") or ""
    return f"{oid}:{card_text_hash(card)}"


def embedding_code_hash() -> str:
    """Hash text-normalization helpers so dense caches auto-rebuild on code changes."""
    h = hashlib.sha256()
    h.update(inspect.getsource(card_oracle_text).encode("utf-8"))
    h.update(inspect.getsource(normalize_self_name).encode("utf-8"))
    h.update(inspect.getsource(build_card_search_texts).encode("utf-8"))
    return h.hexdigest()[:16]


def filter_commander_paper_cards(raw_cards: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Filter Scryfall bulk oracle cards to Commander-legal paper cards."""
    out: list[dict[str, Any]] = []
    for c in raw_cards:
        if c.get("legalities", {}).get("commander") != "legal":
            continue
        if c.get("layout") in EXCLUDED_LAYOUTS:
            continue
        tl_low = (c.get("type_line") or "").lower()
        if tl_low.startswith("token ") or tl_low in ("emblem", "card"):
            continue
        out.append(c)
    return out


def _oracle_card_priority(card: dict[str, Any]) -> tuple[int, int, int]:
    """Higher tuple wins when two Scryfall entries share a name or front face."""
    legal = 1 if card.get("legalities", {}).get("commander") == "legal" else 0
    paper = 1 if "paper" in (card.get("games") or ["paper"]) else 0
    non_funny = 0 if card.get("set_type") in ("funny", "memorabilia", "minigame", "token") else 1
    return (legal, non_funny, paper)


def load_oracle(
    path: Path | str | None = None,
    *,
    cache_dir: Path | str | None = None,
    commander_legal_only: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    """Load cached Scryfall Oracle cards and build a canonical name + front-face lookup map."""
    p = Path(path) if path is not None else CachePaths.from_dir(cache_dir).oracle_json
    if not p.exists():
        raise FileNotFoundError(
            f"Scryfall oracle cards cache not found at {p}. Run: scrylens refresh"
        )
    with p.open("r", encoding="utf-8") as f:
        raw = json.load(f)
    if not isinstance(raw, list):
        raise ValueError(f"Corrupt oracle cache at {p}: expected a JSON list. Run: scrylens refresh")
    cards: list[dict[str, Any]] = []
    by_name: dict[str, dict[str, Any]] = {}
    for c in raw:
        if not isinstance(c, dict) or not c.get("name"):
            continue
        if c.get("layout") in EXCLUDED_LAYOUTS:
            continue
        tl_low = (c.get("type_line") or "").lower()
        if tl_low.startswith("token ") or tl_low in ("emblem", "card"):
            continue
        if commander_legal_only and c.get("legalities", {}).get("commander") != "legal":
            continue
        cards.append(c)
        prio = _oracle_card_priority(c)
        keys = [c["name"]] + ([c["name"].split(" // ")[0]] if " // " in c["name"] else [])
        for key in keys:
            prev = by_name.get(key)
            if prev is None or prio > _oracle_card_priority(prev):
                by_name[key] = c
    return cards, by_name


def check_cache_freshness(
    max_age_days: int = 7,
    *,
    strict: bool = False,
    warn: bool = True,
    cache_dir: Path | str | None = None,
    manifest_path: Path | None = None,
    oracle_path: Path | None = None,
) -> dict[str, Any]:
    """Check age and manifest health of local Scryfall data."""
    paths = CachePaths.from_dir(cache_dir)
    mp = Path(manifest_path) if manifest_path is not None else paths.manifest_json
    op = Path(oracle_path) if oracle_path is not None else paths.oracle_json

    now = datetime.datetime.now(datetime.UTC)
    info: dict[str, Any] = {
        "cache_dir": str(paths.root),
        "has_manifest": mp.exists(),
        "stale": False,
        "age_days": None,
        "refreshed_at": None,
        "live_gc_synced": False,
    }
    if not op.exists():
        info["stale"] = True
        info["error"] = f"oracle cache missing: {op}"
    elif mp.exists():
        try:
            manifest = json.loads(mp.read_text(encoding="utf-8"))
            ts_str = manifest.get("refreshed_at")
            if not ts_str:
                info["stale"] = True
                info["error"] = "manifest missing refreshed_at"
            else:
                ts = datetime.datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
                age_days = (now - ts).total_seconds() / 86400.0
                info["refreshed_at"] = ts_str
                info["age_days"] = round(age_days, 2)
                info["live_gc_synced"] = bool(manifest.get("live_gc_synced", False))
                info["game_changer_count"] = len(manifest.get("game_changers") or [])
                if not info["live_gc_synced"]:
                    info["stale"] = True
                    info["error"] = "manifest live_gc_synced is False"
                else:
                    info["stale"] = age_days > max_age_days
        except Exception as e:
            info["stale"] = True
            info["error"] = str(e)
    else:
        mtime = datetime.datetime.fromtimestamp(op.stat().st_mtime, tz=datetime.UTC)
        info["age_days"] = round((now - mtime).total_seconds() / 86400.0, 2)
        info["stale"] = True

    if info["stale"]:
        msg = (
            f"[warn] Local Scryfall cache is stale or unmanifested "
            f"(age_days={info['age_days']}, has_manifest={info['has_manifest']}). "
            f"Run: scrylens refresh"
        )
        if strict:
            raise RuntimeError(msg)
        if warn:
            print(msg, file=sys.stderr)
    return info
