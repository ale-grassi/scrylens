"""Earliest paper printing chronology table keyed by Scryfall `oracle_id`.

Scryfall's `oracle-cards.json` stores the *default* (often most recent reprint) `released_at`
date, which misdates classic reprints like Sol Ring or Swords to Plowshares as recent cards.
This module streams Scryfall's `default_cards` bulk JSONL (~56 MB gz) with bounded memory to
compute the true earliest paper printing date per `oracle_id` for cold-start ML splits and
historical deck evaluation.
"""
from __future__ import annotations

import datetime
import gzip
import json
import sys
import urllib.request
from pathlib import Path
from typing import Any

from .cards import EXCLUDED_LAYOUTS
from .config import USER_AGENT, CachePaths, atomic_write_text

BULK_DATA_URL = "https://api.scryfall.com/bulk-data"
UA_HEADERS = {"User-Agent": USER_AGENT, "Accept": "application/json"}


def build_first_printings_table(
    *,
    cache_dir: Path | str | None = None,
    default_cards_url: str | None = None,
) -> dict[str, Any]:
    """Stream Scryfall `default_cards` bulk data and atomically save `first_printings.json`."""
    paths = CachePaths.from_dir(cache_dir)
    paths.root.mkdir(parents=True, exist_ok=True)

    url = default_cards_url
    updated_at: str | None = None
    if not url:
        req = urllib.request.Request(BULK_DATA_URL, headers=UA_HEADERS)
        with urllib.request.urlopen(req, timeout=30) as resp:
            bulk = json.loads(resp.read().decode("utf-8"))
        by_type = {it["type"]: it for it in (bulk.get("data") or [])}
        item = by_type.get("default_cards")
        if not item:
            raise RuntimeError("Scryfall bulk-data missing default_cards item")
        url = item.get("jsonl_download_uri") or item.get("download_uri")
        updated_at = item.get("updated_at")
    if not url:
        raise RuntimeError("Missing default_cards download URI")

    print(f"[chronology] Streaming Scryfall default_cards from {url} ...", file=sys.stderr)
    earliest_paper: dict[str, tuple[str, str]] = {}
    earliest_any: dict[str, tuple[str, str]] = {}
    n_seen = 0

    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=240) as resp:
        is_gz = url.endswith(".gz") or resp.headers.get("Content-Encoding") == "gzip"
        stream = gzip.GzipFile(fileobj=resp) if is_gz else resp
        for raw_line in stream:
            line = raw_line.strip()
            if not line or line in (b"[", b"]"):
                continue
            if line.endswith(b","):
                line = line[:-1]
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(rec, dict):
                continue
            if rec.get("layout") in EXCLUDED_LAYOUTS:
                continue
            oid = rec.get("oracle_id")
            rel = str(rec.get("released_at") or "")[:10]
            if not oid or len(rel) != 10:
                continue
            n_seen += 1
            sc = str(rec.get("set") or "")
            games = rec.get("games") or []
            set_type = str(rec.get("set_type") or "")
            is_paper = ("paper" in games) and (not rec.get("digital", False)) and (set_type != "memorabilia")

            cur_any = earliest_any.get(oid)
            if cur_any is None or rel < cur_any[0]:
                earliest_any[oid] = (rel, sc)
            if is_paper:
                cur_p = earliest_paper.get(oid)
                if cur_p is None or rel < cur_p[0]:
                    earliest_paper[oid] = (rel, sc)

    by_oracle: dict[str, dict[str, Any]] = {}
    for oid, (rel_any, set_any) in earliest_any.items():
        if oid in earliest_paper:
            rel_p, set_p = earliest_paper[oid]
            by_oracle[oid] = {"first_released_at": rel_p, "first_set": set_p, "paper": True}
        else:
            by_oracle[oid] = {"first_released_at": rel_any, "first_set": set_any, "paper": False}

    payload = {
        "schema_version": 1,
        "built_at": datetime.datetime.now(datetime.UTC).isoformat(),
        "default_cards_updated_at": updated_at,
        "printings_scanned": n_seen,
        "oracle_ids_count": len(by_oracle),
        "by_oracle_id": by_oracle,
    }
    atomic_write_text(paths.first_printings_json, json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    print(
        f"[chronology] Saved {len(by_oracle):,} oracle first-printing dates "
        f"(scanned {n_seen:,} printings) -> {paths.first_printings_json}",
        file=sys.stderr,
    )
    return {
        "oracle_ids_count": len(by_oracle),
        "printings_scanned": n_seen,
        "path": str(paths.first_printings_json),
    }


def load_first_printings(cache_dir: Path | str | None = None) -> dict[str, str]:
    """Return `{oracle_id: 'YYYY-MM-DD'}` earliest paper release map if cached, else `{}`."""
    p = CachePaths.from_dir(cache_dir).first_printings_json
    if not p.exists():
        return {}
    data = json.loads(p.read_text(encoding="utf-8"))
    by_oid = data.get("by_oracle_id") or {}
    return {oid: str(rec.get("first_released_at") or "") for oid, rec in by_oid.items() if rec.get("first_released_at")}
