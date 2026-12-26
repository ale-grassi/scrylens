"""Candidate screening across local Scryfall Oracle, cached EDHREC pages, and Commander Spellbook."""
from __future__ import annotations

import json
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from .cards import (
    base_name,
    card_cmc,
    card_image_urls,
    card_is_new_release,
    card_is_sleeper,
    card_layout_label,
    card_mana_cost,
    card_oracle_text,
    card_pt_loyalty,
    load_oracle,
    parse_color_identity,
    scryfall_card_url,
)
from .config import USER_AGENT, CachePaths, atomic_write_bytes
from .deck_sources import Deck, resolve_deck
from .tags import OracleTagIndex, load_oracle_tags

SPELLBOOK_COMBOS_URL = "https://backend.commanderspellbook.com/find-my-combos"
SPELLBOOK_BRACKET_URL = "https://backend.commanderspellbook.com/estimate-bracket"
MAX_SPELLBOOK_PAGES = 40


def fetch_edhrec_page(
    page_path: str,
    sort_by: str = "synergy",
    *,
    cache_dir: Path | str | None = None,
    use_cache: bool = True,
    refresh: bool = False,
    max_age_hours: float = 24.0,
) -> list[dict[str, Any]]:
    """Fetch any EDHREC page JSON (e.g. `commanders/slug` or `tags/second-draw`) with optional 24h disk cache.

    Raises loud `RuntimeError` on HTTP 403/404 or empty cardlists because EDHREC slugs can be irregular.
    """
    clean = page_path.strip().strip("/")
    if clean.endswith(".json"):
        clean = clean[:-5]
    url = f"https://json.edhrec.com/pages/{clean}.json"

    cache_file: Path | None = None
    if use_cache:
        edhrec_dir = CachePaths.from_dir(cache_dir).edhrec_dir
        safe_slug = re.sub(r"[^a-zA-Z0-9._-]+", "__", clean)
        cache_file = edhrec_dir / f"{safe_slug}.json"

    data: dict[str, Any] | None = None
    if cache_file and cache_file.exists() and not refresh:
        age_h = (time.time() - cache_file.stat().st_mtime) / 3600.0
        if age_h <= max_age_hours:
            try:
                data = json.loads(cache_file.read_text(encoding="utf-8"))
            except Exception:
                data = None

    if data is None:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                raw_bytes = resp.read()
                data = json.loads(raw_bytes.decode("utf-8"))
        except urllib.error.HTTPError as e:
            raise RuntimeError(f"EDHREC HTTP {e.code} for {url} (irregular slug or blocked page)") from e
        if cache_file is not None and isinstance(data, dict) and data.get("container", {}).get("json_dict", {}).get("cardlists"):
            atomic_write_bytes(cache_file, raw_bytes)

    cardlists = data.get("container", {}).get("json_dict", {}).get("cardlists", [])
    if not cardlists:
        raise RuntimeError(f"EDHREC returned 0 cardlists for {url}")
    seen: dict[str, dict[str, Any]] = {}
    for cl in cardlists:
        header = cl.get("header", "")
        for cv in cl.get("cardviews", []):
            nm = cv.get("name")
            if not nm:
                continue
            row = {
                "name": nm,
                "edhrec_page": clean,
                "edhrec_section": header,
                "edhrec_synergy": round(100.0 * float(cv.get("synergy") or 0.0), 1),
                "edhrec_lift": round(float(cv.get("lift") or 0.0), 3),
                "edhrec_num_decks": int(cv.get("num_decks") or 0),
                "edhrec_potential": int(cv.get("potential_decks") or 0),
            }
            if nm not in seen or row["edhrec_synergy"] > seen[nm]["edhrec_synergy"]:
                seen[nm] = row

    rows = list(seen.values())
    if sort_by == "lift":
        rows.sort(key=lambda r: (-r["edhrec_lift"], -r["edhrec_synergy"]))
    elif sort_by == "decks":
        rows.sort(key=lambda r: (-r["edhrec_num_decks"], -r["edhrec_synergy"]))
    else:
        rows.sort(key=lambda r: (-r["edhrec_synergy"], -r["edhrec_num_decks"]))
    return rows


def fetch_edhrec_candidates(slug: str, sort_by: str = "synergy", **kwargs: Any) -> list[dict[str, Any]]:
    """Fetch a commander page JSON from EDHREC and return deduplicated sorted card entries."""
    return fetch_edhrec_page(f"commanders/{slug}", sort_by=sort_by, **kwargs)


def canonicalize_spellbook_name(name: str, by_name: dict[str, dict[str, Any]] | None = None) -> str:
    """Resolve short front-face MDFC/DFC/split names (e.g. `Sink into Stupor`) to full Scryfall names."""
    clean = name.strip()
    if not clean or not by_name:
        return clean
    c = by_name.get(clean) or by_name.get(base_name(clean))
    if c is None:
        low = clean.lower()
        c = next((v for k, v in by_name.items() if k.lower() == low), None)
    if c and c.get("name"):
        return str(c["name"])
    return clean


def _query_spellbook_with_map(
    deck_path: Deck | Path | str,
    extra_cards: list[str] | None = None,
    *,
    by_name: dict[str, dict[str, Any]] | None = None,
    cache_dir: Path | str | None = None,
    refresh_deck: bool = False,
) -> tuple[dict[str, Any], dict[str, list[dict[str, Any]]]]:
    """Query Commander Spellbook across ALL result pages and return `(public_report, completes_map)`."""
    if by_name is None:
        oracle_path = CachePaths.from_dir(cache_dir).oracle_json
        if oracle_path.exists():
            try:
                _, by_name = load_oracle(oracle_path, commander_legal_only=True)
            except Exception:
                by_name = None

    deck = resolve_deck(deck_path, cache_dir=cache_dir, refresh=refresh_deck)
    cmdrs_raw, main_pairs = deck.commanders, deck.mainboard
    main_raw = [n for n, _ in main_pairs] + list(extra_cards or [])
    cmdrs = [canonicalize_spellbook_name(c, by_name) for c in cmdrs_raw]
    main_names = [canonicalize_spellbook_name(n, by_name) for n in main_raw]
    payload = {
        "commanders": [{"card": c, "quantity": 1} for c in cmdrs],
        "main": [{"card": n, "quantity": 1} for n in main_names],
    }
    raw_body = json.dumps(payload).encode("utf-8")
    headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}

    distinct_submitted = len({n.lower() for n in cmdrs + main_names})
    out: dict[str, Any] = {
        "deck": deck.source,
        "extra_cards": list(extra_cards or []),
        "submitted_cards": len(cmdrs) + len(main_names),
        "distinct_submitted_cards": distinct_submitted,
    }

    included: list[dict[str, Any]] = []
    almost: list[dict[str, Any]] = []
    seen_inc_ids: set[str] = set()
    seen_almost_ids: set[str] = set()
    seen_urls: set[str] = set()

    next_url: str | None = SPELLBOOK_COMBOS_URL
    pages_fetched = 0
    while next_url:
        if next_url in seen_urls or pages_fetched >= MAX_SPELLBOOK_PAGES:
            break
        seen_urls.add(next_url)
        req_c = urllib.request.Request(next_url, data=raw_body, headers=headers)
        with urllib.request.urlopen(req_c, timeout=25) as r:
            dc = json.loads(r.read().decode("utf-8"))
        if not isinstance(dc, dict) or not isinstance(dc.get("results"), dict):
            raise ValueError("Unexpected Commander Spellbook response: missing 'results' object")
        res = dc["results"]
        if "included" not in res or "almostIncluded" not in res:
            raise ValueError("Unexpected Commander Spellbook response: missing 'included' or 'almostIncluded'")
        for v in res["included"]:
            vid = str(v.get("id") or len(included))
            if vid not in seen_inc_ids:
                seen_inc_ids.add(vid)
                included.append(v)
        for v in res["almostIncluded"]:
            vid = str(v.get("id") or f"a-{len(almost)}")
            if vid not in seen_almost_ids:
                seen_almost_ids.add(vid)
                almost.append(v)
        pages_fetched += 1
        next_url = dc.get("next") or None

    def fmt_combo(v: dict[str, Any]) -> dict[str, Any]:
        cards = [u["card"]["name"] for u in v.get("uses", []) if u.get("card")]
        produces = [p["feature"]["name"] for p in v.get("produces", []) if p.get("feature")]
        return {"id": v.get("id"), "cards": cards, "bracketTag": v.get("bracketTag"), "produces": produces[:4]}

    out["pages_fetched"] = pages_fetched
    out["included_combos_count"] = len(included)
    out["included_combos"] = [fmt_combo(v) for v in included]
    out["almost_included_count"] = len(almost)

    deck_lower = {n.lower() for n in cmdrs + main_names} | {base_name(n).lower() for n in cmdrs + main_names}
    completes_map: dict[str, list[dict[str, Any]]] = {}
    for v in almost:
        fc = fmt_combo(v)
        missing = [c for c in fc["cards"] if c.lower() not in deck_lower and base_name(c).lower() not in deck_lower]
        if len(missing) == 1:
            m_low = missing[0].lower()
            bn_low = base_name(missing[0]).lower()
            completes_map.setdefault(m_low, []).append(fc)
            if bn_low != m_low:
                completes_map.setdefault(bn_low, []).append(fc)

    req_b = urllib.request.Request(SPELLBOOK_BRACKET_URL, data=raw_body, headers=headers)
    try:
        with urllib.request.urlopen(req_b, timeout=25) as r2:
            db = json.loads(r2.read().decode("utf-8"))
        out["bracket_tag"] = db.get("bracketTag")
        if isinstance(db.get("cards"), list):
            out["recognized_cards"] = len(db["cards"])
    except Exception as e:
        out["bracket_error"] = str(e)
    return out, completes_map


def query_spellbook(
    deck_path: Deck | Path | str,
    extra_cards: list[str] | None = None,
    *,
    by_name: dict[str, dict[str, Any]] | None = None,
    cache_dir: Path | str | None = None,
    refresh_deck: bool = False,
) -> dict[str, Any]:
    """Query Commander Spellbook `find-my-combos` (all pages) and `estimate-bracket` for a decklist."""
    out, _ = _query_spellbook_with_map(
        deck_path, extra_cards=extra_cards, by_name=by_name, cache_dir=cache_dir, refresh_deck=refresh_deck
    )
    return out


def screen_candidates(
    *,
    cards: list[str] | None = None,
    query_rows: list[dict[str, Any]] | None = None,
    edhrec_pages: list[str] | None = None,
    edhrec_sort: str = "synergy",
    edhrec_top: int = 40,
    use_edhrec_cache: bool = True,
    refresh_edhrec: bool = False,
    allow_partial_edhrec: bool = False,
    ci: str | None = None,
    no_gc: bool = False,
    exclude_lands: bool = False,
    exclude_deck: Deck | Path | str | None = None,
    refresh_deck: bool = False,
    tags_all: list[str] | None = None,
    oracle_regexes: list[str] | None = None,
    spellbook_deck: Deck | Path | str | None = None,
    test_add: list[str] | None = None,
    cache_dir: Path | str | None = None,
    by_name: dict[str, dict[str, Any]] | None = None,
    tag_idx: OracleTagIndex | None = None,
) -> dict[str, Any]:
    """Screen candidate cards against local Scryfall Oracle, EDHREC pages, and Commander Spellbook."""
    allowed_ci = parse_color_identity(ci) if ci is not None else None
    if by_name is None:
        _, by_name = load_oracle(cache_dir=cache_dir)

    req_tag_oid_sets: list[set[str]] = []
    if tags_all:
        t_idx = tag_idx if tag_idx is not None else load_oracle_tags(cache_dir=cache_dir)
        for t in tags_all:
            slug = t_idx.resolve_slug(t)
            if not slug:
                raise ValueError(f"Unknown Scryfall oracle tag: {t!r}")
            req_tag_oid_sets.append(t_idx.oids_for_tag(slug, include_children=True))
    oracle_res = [re.compile(p, re.IGNORECASE) for p in (oracle_regexes or [])]

    by_name_lower = {k.lower(): v for k, v in by_name.items()}
    deck_excl: set[str] = set()
    if exclude_deck:
        excl_d = resolve_deck(exclude_deck, cache_dir=cache_dir, refresh=refresh_deck)
        unresolved: list[str] = []
        for nm in excl_d.all_card_names:
            if nm not in by_name and base_name(nm) not in by_name and nm.lower() not in by_name_lower:
                unresolved.append(nm)
            deck_excl.add(nm.lower())
            deck_excl.add(base_name(nm).lower())
        if unresolved:
            uniq = list(dict.fromkeys(unresolved))
            print(f"[warn] Unresolved card(s) in --exclude-deck {excl_d.source}: {', '.join(uniq[:10])}", file=sys.stderr)

    cand_meta: dict[str, dict[str, Any]] = {}
    cand_order: list[str] = []

    def add_cand(name: str, extra: dict[str, Any] | None = None) -> None:
        key = name.strip()
        if not key:
            return
        if key not in cand_meta:
            cand_meta[key] = {}
            cand_order.append(key)
        if extra:
            existing_src = cand_meta[key].get("source")
            cand_meta[key].update(extra)
            if existing_src is not None:
                cand_meta[key]["source"] = existing_src

    for nm in cards or []:
        add_cand(nm, {"source": "cli"})

    for row in query_rows or []:
        if not isinstance(row, dict) or not row.get("name") or row.get("error"):
            continue
        extra: dict[str, Any] = {"source": "query_json"}
        for keep_k in ("sim", "rrf_score", "channel_groups", "channel_count", "tags", "functional_tags"):
            if row.get(keep_k) is not None:
                extra[keep_k] = row.get(keep_k)
        add_cand(str(row["name"]), extra)

    edhrec_page_rows: list[tuple[str, list[dict[str, Any]]]] = []
    edhrec_errors: list[str] = []
    for page in edhrec_pages or []:
        try:
            erows = fetch_edhrec_page(
                page,
                sort_by=edhrec_sort,
                cache_dir=cache_dir,
                use_cache=use_edhrec_cache,
                refresh=refresh_edhrec,
            )
            edhrec_page_rows.append((page, erows))
        except Exception as e:
            msg = f"EDHREC fetch failed for {page!r}: {e}"
            edhrec_errors.append(msg)
            print(f"[error] {msg}", file=sys.stderr)

    spellbook_res: dict[str, Any] | None = None
    spellbook_failed = False
    completes_map: dict[str, list[dict[str, Any]]] = {}
    if spellbook_deck:
        try:
            spellbook_res, completes_map = _query_spellbook_with_map(
                spellbook_deck,
                extra_cards=test_add,
                by_name=by_name,
                cache_dir=cache_dir,
                refresh_deck=refresh_deck,
            )
        except Exception as e:
            spellbook_failed = True
            spellbook_res = {"deck": str(spellbook_deck), "error": str(e)}
            print(f"[error] Commander Spellbook check failed: {e}", file=sys.stderr)

    def build_screened_row(raw_name: str, meta: dict[str, Any]) -> dict[str, Any] | None:
        card = by_name.get(raw_name) or by_name.get(base_name(raw_name)) or by_name_lower.get(raw_name.lower())
        if not card:
            return {"name": raw_name, "error": "not found in local oracle-cards.json"}

        cname = card["name"]
        bn = base_name(cname)
        if deck_excl and (cname.lower() in deck_excl or bn.lower() in deck_excl):
            return None
        card_ci = set(card.get("color_identity") or [])
        if allowed_ci is not None and not card_ci.issubset(allowed_ci):
            return None
        is_gc = bool(card.get("game_changer", False))
        if no_gc and is_gc:
            return None
        tline = card.get("type_line") or ""
        if exclude_lands and "Land" in tline.split(" // ")[0]:
            return None
        oid = card.get("oracle_id") or ""
        if req_tag_oid_sets and any(oid not in s for s in req_tag_oid_sets):
            return None
        raw_ot = card_oracle_text(card)
        if oracle_res and any(not rx.search(raw_ot) for rx in oracle_res):
            return None

        if spellbook_failed or not spellbook_deck:
            combo_count: int | None = None
            combo_partners: list[list[str]] | None = None
        else:
            combo_hits = completes_map.get(cname.lower()) or completes_map.get(bn.lower()) or []
            combo_count = len(combo_hits)
            combo_partners = [c["cards"] for c in combo_hits[:3]]

        img_front, img_back = card_image_urls(card)
        return {
            "id": card.get("id") or "",
            "name": cname,
            "mana_cost": card_mana_cost(card),
            "cmc": card_cmc(card),
            "color_identity": "".join(x for x in "WUBRG" if x in card_ci) or "C",
            "type_line": tline,
            "layout": card.get("layout") or "normal",
            "layout_label": card_layout_label(card),
            "stats": card_pt_loyalty(card),
            "commander_legal": card.get("legalities", {}).get("commander") == "legal",
            "game_changer": is_gc,
            "released_at": card.get("released_at") or "",
            "is_new_release": card_is_new_release(card),
            "is_sleeper": card_is_sleeper(card),
            "edhrec_rank": card.get("edhrec_rank"),
            "completes_spellbook_combos": combo_count,
            "combo_partners": combo_partners,
            "image_url": img_front,
            "back_image_url": img_back,
            "scryfall_url": scryfall_card_url(card),
            "oracle": raw_ot.replace("\n", " / "),
            **meta,
        }

    screened: list[dict[str, Any]] = []
    seen_rows: dict[str, dict[str, Any]] = {}
    for raw_name in cand_order:
        row = build_screened_row(raw_name, cand_meta[raw_name])
        if row is None:
            continue
        rkey = row["name"].lower()
        if rkey not in seen_rows:
            seen_rows[rkey] = row
            screened.append(row)

    for page, erows in edhrec_page_rows:
        kept_on_page = 0
        for er in erows:
            if edhrec_top > 0 and kept_on_page >= edhrec_top:
                break
            raw_name = (er.get("name") or "").strip()
            if not raw_name:
                continue
            meta = {
                "source": "edhrec",
                "edhrec_page": page,
                "edhrec_pages": [page],
                **{k: v for k, v in er.items() if k != "name"},
            }
            row = build_screened_row(raw_name, meta)
            if row is None or "error" in row:
                continue
            kept_on_page += 1
            rkey = row["name"].lower()
            if rkey in seen_rows:
                prev = seen_rows[rkey]
                pages_list = prev.setdefault(
                    "edhrec_pages", [prev["edhrec_page"]] if prev.get("edhrec_page") else []
                )
                if page not in pages_list:
                    pages_list.append(page)
            else:
                seen_rows[rkey] = row
                screened.append(row)

    upstream_ok = not (spellbook_failed or (edhrec_errors and not allow_partial_edhrec))
    return {
        "upstream_ok": upstream_ok,
        "spellbook": spellbook_res,
        "edhrec_errors": edhrec_errors,
        "candidates": screened,
    }
