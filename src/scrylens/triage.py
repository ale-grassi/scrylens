"""Versioned candidate triage ledger with append-only ingest runs and strict anti-drop auditing."""
from __future__ import annotations

import datetime
import difflib
import json
import re
from collections import Counter
from pathlib import Path
from typing import Any

from .cards import base_name, load_oracle
from .config import CachePaths, atomic_write_text

VALID_DECISIONS = ("pending", "keep", "reject", "spare")


def _norm_card(name: str) -> str:
    return base_name(name).strip().lower()


def _find_card_key(cards: dict[str, Any], name: str) -> str | None:
    """Match exact name, case-insensitive name, or shared split/DFC front face."""
    if name in cards:
        return name
    low = name.strip().lower()
    bn_low = _norm_card(name)
    for k in cards:
        if k.lower() == low or _norm_card(k) == bn_low:
            return k
    return None


def load_ledger(path: Path | str, *, must_exist: bool = False) -> dict[str, Any]:
    """Load a triage ledger JSON file. Raises `FileNotFoundError` if `must_exist=True` and missing."""
    p = Path(path)
    if not p.exists():
        if must_exist:
            raise FileNotFoundError(f"Triage ledger not found: {p}")
        return {"updated_at": None, "gaps": {}, "cards": {}}
    raw = json.loads(p.read_text(encoding="utf-8"))
    if not isinstance(raw, dict):
        raise ValueError(f"Malformed triage ledger at {p}: expected a JSON object.")
    raw.setdefault("gaps", {})
    raw.setdefault("cards", {})
    if not isinstance(raw["gaps"], dict) or not isinstance(raw["cards"], dict):
        raise ValueError(f"Malformed triage ledger at {p}: 'gaps' and 'cards' must be JSON objects.")
    return raw


def save_ledger(path: Path | str, ledger: dict[str, Any]) -> None:
    p = Path(path)
    ledger["updated_at"] = datetime.datetime.now(datetime.UTC).isoformat()
    atomic_write_text(p, json.dumps(ledger, indent=2, ensure_ascii=False) + "\n")


def extract_candidate_names(payload: Any) -> list[dict[str, Any]]:
    """Accept JSON output from `find`, `screen`, `discover`, `similar`, or a raw list of cards.

    Skips error placeholder entries (e.g. `screen --json` cards not found in oracle-cards.json).
    """
    if isinstance(payload, list):
        out_list: list[dict[str, Any]] = []
        for x in payload:
            if isinstance(x, str) and x.strip():
                out_list.append({"name": x.strip()})
            elif isinstance(x, dict) and x.get("name") and not x.get("error"):
                out_list.append(x)
        return out_list
    if isinstance(payload, dict):
        if "candidates" in payload and isinstance(payload["candidates"], list):
            return [c for c in payload["candidates"] if isinstance(c, dict) and c.get("name") and not c.get("error")]
        if "top" in payload and isinstance(payload["top"], list):
            out: list[dict[str, Any]] = []
            seen: set[str] = set()
            for bucket in (payload.get("top") or [], payload.get("structured_omitted_from_top") or []):
                if not isinstance(bucket, list):
                    continue
                for c in bucket:
                    if isinstance(c, dict) and c.get("name") and not c.get("error"):
                        nm = str(c["name"]).strip()
                        if nm and nm.lower() not in seen:
                            seen.add(nm.lower())
                            out.append(c)
            return out
    raise ValueError("Unsupported JSON payload for triage ingest")


def record_failed_source(ledger: dict[str, Any], *, gap: str, source: str, error: str) -> None:
    """Record a failed upstream channel fetch (e.g. EDHREC outage) so audit fails closed until resolved."""
    g_meta = ledger.setdefault("gaps", {}).setdefault(
        gap, {"sources": [], "pool_size": None, "source_stats": {}, "ingest_runs": []}
    )
    g_meta.setdefault("failed_sources", {})[source] = {
        "error": error,
        "failed_at": datetime.datetime.now(datetime.UTC).isoformat(),
    }


def ingest_candidates(
    ledger: dict[str, Any],
    candidates: list[dict[str, Any]],
    *,
    gap: str,
    source: str,
    pool_size: int | None = None,
) -> dict[str, int]:
    """Ingest a batch of candidates into a gap under `source` and record an append-only ingest run."""
    g_meta = ledger.setdefault("gaps", {}).setdefault(
        gap, {"sources": [], "pool_size": None, "source_stats": {}, "ingest_runs": []}
    )
    if source not in g_meta["sources"]:
        g_meta["sources"].append(source)
    # A successful ingest clears any previous failure recorded for this exact source
    if isinstance(g_meta.get("failed_sources"), dict):
        g_meta["failed_sources"].pop(source, None)
    if pool_size is not None:
        prev_size = g_meta.get("pool_size")
        g_meta["pool_size"] = pool_size if prev_size is None else min(prev_size, pool_size)
        prev_max = g_meta.get("max_pool_size")
        g_meta["max_pool_size"] = pool_size if prev_max is None else max(prev_max, pool_size)

    added = 0
    updated = 0
    run_card_names: list[str] = []
    seen_run: set[str] = set()
    cards = ledger.setdefault("cards", {})
    for row in candidates:
        if row.get("error"):
            continue
        name = str(row["name"]).strip()
        if not name:
            continue
        existing_key = _find_card_key(cards, name)
        canon_name = name
        if existing_key is None:
            cards[name] = {
                "name": name,
                "gaps": [gap],
                "sources": [source],
                "decision": "pending",
                "reason": "",
                "mana_cost": row.get("mana_cost", ""),
                "edhrec_rank": row.get("edhrec_rank"),
            }
            added += 1
        else:
            rec = cards[existing_key]
            if " // " in name and " // " not in existing_key:
                cards[name] = rec
                rec["name"] = name
                del cards[existing_key]
                canon_name = name
            else:
                canon_name = existing_key
            if gap not in rec["gaps"]:
                rec["gaps"].append(gap)
            if source not in rec["sources"]:
                rec["sources"].append(source)
            if not rec.get("mana_cost") and row.get("mana_cost"):
                rec["mana_cost"] = row["mana_cost"]
            if rec.get("edhrec_rank") is None and row.get("edhrec_rank") is not None:
                rec["edhrec_rank"] = row["edhrec_rank"]
            updated += 1
        norm_c = _norm_card(canon_name)
        if norm_c not in seen_run:
            seen_run.add(norm_c)
            run_card_names.append(canon_name)

    ing_cnt = len(run_card_names)
    g_meta["ingested_count"] = max(int(g_meta.get("ingested_count") or 0), ing_cnt)
    sstats = g_meta.setdefault("source_stats", {})
    prev_src = sstats.get(source) or {}
    src_ing = max(int(prev_src.get("ingested") or 0), ing_cnt)
    src_pool = pool_size if pool_size is not None else prev_src.get("pool_size")
    sstats[source] = {"ingested": src_ing, "pool_size": src_pool}

    runs = g_meta.setdefault("ingest_runs", [])
    runs.append({
        "source": source,
        "ingested": ing_cnt,
        "pool_size": pool_size,
        "cards": sorted(run_card_names),
        "ingested_at": datetime.datetime.now(datetime.UTC).isoformat(),
    })
    return {"added": added, "updated": updated}


def acknowledge_large_pool(ledger: dict[str, Any], *, gap: str, source: str, reason: str) -> None:
    """Acknowledge currently recorded large-pool run(s) for `(gap, source)` without pre-approving future runs."""
    if not (reason or "").strip():
        raise ValueError("A non-empty reason is required to acknowledge a sampled large pool.")
    g_meta = ledger.setdefault("gaps", {}).setdefault(
        gap, {"sources": [], "pool_size": None, "source_stats": {}, "ingest_runs": []}
    )
    ack_rec = {
        "reason": reason.strip(),
        "acknowledged_at": datetime.datetime.now(datetime.UTC).isoformat(),
    }
    runs = g_meta.get("ingest_runs") or []
    matched = False
    for r in runs:
        if r.get("source") == source:
            r["acknowledged"] = dict(ack_rec)
            matched = True
    if not matched:
        g_meta.setdefault("acknowledged_pools", {})[source] = dict(ack_rec)


def set_decision(
    ledger: dict[str, Any],
    card_name: str,
    decision: str,
    reason: str,
    gap: str | None = None,
) -> bool:
    """Record a decision (`pending|keep|reject|spare`) and reason. Returns True if a new manual entry was created."""
    if decision not in VALID_DECISIONS:
        raise ValueError(f"Invalid decision {decision!r}; expected one of {VALID_DECISIONS}")
    cards = ledger.setdefault("cards", {})
    key = _find_card_key(cards, card_name)
    if key is None:
        key = card_name
        cards[key] = {
            "name": key,
            "gaps": [gap] if gap else [],
            "sources": ["manual"],
            "decision": decision,
            "reason": reason,
        }
        return True
    cards[key]["decision"] = decision
    cards[key]["reason"] = reason
    if gap and gap not in cards[key]["gaps"]:
        cards[key]["gaps"].append(gap)
    return False


def spellcheck_card_hint(card_name: str, *, cache_dir: Path | str | None = None) -> str:
    """Return a close-match hint if `card_name` is missing from local `oracle-cards.json`."""
    oracle_path = CachePaths.from_dir(cache_dir).oracle_json
    if not oracle_path.exists():
        return ""
    try:
        _, by = load_oracle(oracle_path)
        if card_name not in by and base_name(card_name) not in by:
            close = difflib.get_close_matches(card_name, list(by.keys()), n=3, cutoff=0.6)
            if close:
                return f" Not found in oracle-cards.json! Did you mean: {', '.join(close)}?"
            return " Not found in oracle-cards.json!"
    except Exception:
        pass
    return ""


def audit_ledger(
    ledger: dict[str, Any],
    *,
    pool_max: int = 40,
    max_identical_rejects: int = 4,
    allow_sampled_large_pools: bool = False,
) -> dict[str, Any]:
    """Audit ledger for unreviewed multi-source cards, small/unknown/large pools, failures, and boilerplate rejects."""
    cards = ledger.get("cards") or {}
    gaps = ledger.get("gaps") or {}

    multi_source_pending = sorted(
        rec["name"]
        for rec in cards.values()
        if rec.get("decision", "pending") == "pending" and len(rec.get("sources") or []) >= 2
    )
    small_pool_pending: dict[str, list[str]] = {}
    unknown_pool_pending: dict[str, dict[str, list[str]]] = {}
    truncated_small_pools: dict[str, dict[str, Any]] = {}
    unread_large_pools: dict[str, dict[str, Any]] = {}
    failed_sources: dict[str, dict[str, Any]] = {}

    def _is_pending(name: str) -> bool:
        k = _find_card_key(cards, name)
        if k is None:
            return True
        return cards[k].get("decision", "pending") == "pending"

    for gname, gmeta in gaps.items():
        f_srcs = gmeta.get("failed_sources") or {}
        if f_srcs:
            failed_sources[gname] = dict(f_srcs)

        psize = gmeta.get("pool_size")
        max_psize = gmeta.get("max_pool_size", psize)
        members = [rec for rec in cards.values() if gname in (rec.get("gaps") or [])]
        ack_pools = gmeta.get("acknowledged_pools") or {}
        effective_size = psize if psize is not None else len(members)
        if effective_size <= pool_max:
            pend = sorted(rec["name"] for rec in members if rec.get("decision", "pending") == "pending")
            if pend:
                small_pool_pending[gname] = pend

        runs = gmeta.get("ingest_runs") or []
        if runs:
            # Combined normalized card coverage per source so split/partial runs + DFC renames resolve cleanly
            combined_by_source: dict[str, set[str]] = {}
            for r in runs:
                sname = r.get("source") or "unknown"
                combined_by_source.setdefault(sname, set()).update(_norm_card(nm) for nm in (r.get("cards") or []))

            for idx, r in enumerate(runs):
                sname = r.get("source") or "unknown"
                sp = r.get("pool_size")
                si_cnt = int(r.get("ingested") or 0)
                r_cards_raw = list(r.get("cards") or [])
                r_cards_norm = {_norm_card(nm) for nm in r_cards_raw}

                if sp is None:
                    pend_cards = sorted(nm for nm in r_cards_raw if _is_pending(nm))
                    if pend_cards:
                        key = sname if sname not in unknown_pool_pending.get(gname, {}) else f"{sname}#run{idx + 1}"
                        unknown_pool_pending.setdefault(gname, {})[key] = pend_cards
                    continue

                superseded = False
                for r2 in runs[idx + 1 :]:
                    sp2 = r2.get("pool_size")
                    ing2 = int(r2.get("ingested") or 0)
                    r2_norm = {_norm_card(nm) for nm in (r2.get("cards") or [])}
                    if r2.get("source") == sname and sp2 is not None and ing2 >= si_cnt and r_cards_norm.issubset(r2_norm):
                        if sp <= pool_max and ing2 >= sp2:
                            superseded = True
                            break
                        if sp > pool_max and sp2 == sp:
                            superseded = True
                            break
                if superseded:
                    continue

                if sp <= pool_max:
                    # Also resolved if combined runs on this source now cover >= sp distinct cards
                    if si_cnt < sp and len(combined_by_source.get(sname, set())) < sp:
                        key = sname if sname not in truncated_small_pools.get(gname, {}) else f"{sname}#run{idx + 1}"
                        truncated_small_pools.setdefault(gname, {})[key] = {
                            "ingested": max(si_cnt, len(combined_by_source.get(sname, set()))),
                            "pool_size": sp,
                        }
                else:
                    pend_n = sum(1 for nm in r_cards_raw if _is_pending(nm))
                    missing_n = max(0, sp - si_cnt)
                    is_ack = bool(r.get("acknowledged"))
                    if pend_n > 0 or (missing_n > 0 and not is_ack and not allow_sampled_large_pools):
                        key = sname if sname not in unread_large_pools.get(gname, {}) else f"{sname}#run{idx + 1}"
                        unread_large_pools.setdefault(gname, {})[key] = {
                            "ingested": si_cnt,
                            "pool_size": sp,
                            "pending": pend_n,
                            "uningested": missing_n,
                            "acknowledged": is_ack,
                        }
        else:
            sstats = gmeta.get("source_stats") or {}
            if sstats:
                for sname, srec in sstats.items():
                    sp = srec.get("pool_size")
                    si_cnt = int(srec.get("ingested") or 0)
                    src_members = [m for m in members if sname in (m.get("sources") or [])]
                    if sp is None:
                        pend_cards = sorted(m["name"] for m in src_members if m.get("decision", "pending") == "pending")
                        if pend_cards:
                            unknown_pool_pending.setdefault(gname, {})[sname] = pend_cards
                        continue
                    if sp <= pool_max and si_cnt < sp:
                        truncated_small_pools.setdefault(gname, {})[sname] = {"ingested": si_cnt, "pool_size": sp}
                    elif sp > pool_max:
                        pend_n = sum(1 for m in src_members if m.get("decision", "pending") == "pending")
                        missing_n = max(0, sp - si_cnt)
                        is_ack = bool(ack_pools.get(sname))
                        if pend_n > 0 or (missing_n > 0 and not is_ack and not allow_sampled_large_pools):
                            unread_large_pools.setdefault(gname, {})[sname] = {
                                "ingested": si_cnt,
                                "pool_size": sp,
                                "pending": pend_n,
                                "uningested": missing_n,
                                "acknowledged": is_ack,
                            }
            else:
                if psize is not None and psize <= pool_max and len(members) < psize:
                    truncated_small_pools[gname] = {"ingested": len(members), "pool_size": psize}
                if max_psize is not None and max_psize > pool_max:
                    pend_n = sum(1 for rec in members if rec.get("decision", "pending") == "pending")
                    missing_n = max(0, max_psize - len(members))
                    is_ack = bool(ack_pools)
                    if pend_n > 0 or (missing_n > 0 and not is_ack and not allow_sampled_large_pools):
                        unread_large_pools[gname] = {
                            "ingested": len(members),
                            "pool_size": max_psize,
                            "pending": pend_n,
                            "uningested": missing_n,
                            "acknowledged": is_ack,
                        }

    missing_reason = sorted(
        rec["name"]
        for rec in cards.values()
        if rec.get("decision") in ("keep", "reject", "spare") and not (rec.get("reason") or "").strip()
    )
    reject_reason_counts = Counter(
        (rec.get("reason") or "").strip().lower()
        for rec in cards.values()
        if rec.get("decision") == "reject" and (rec.get("reason") or "").strip()
    )
    boilerplate_reasons = {
        r: cnt for r, cnt in reject_reason_counts.items() if cnt > max_identical_rejects
    }
    counts = {d: sum(1 for r in cards.values() if r.get("decision") == d) for d in VALID_DECISIONS}
    return {
        "total_cards": len(cards),
        "counts": counts,
        "multi_source_pending": multi_source_pending,
        "small_pool_pending": small_pool_pending,
        "unknown_pool_pending": unknown_pool_pending,
        "truncated_small_pools": truncated_small_pools,
        "unread_large_pools": unread_large_pools,
        "failed_sources": failed_sources,
        "missing_reason": missing_reason,
        "boilerplate_reasons": boilerplate_reasons,
        "clean": not (
            multi_source_pending
            or small_pool_pending
            or unknown_pool_pending
            or truncated_small_pools
            or unread_large_pools
            or failed_sources
            or missing_reason
            or boilerplate_reasons
        ),
    }


def pending_cards(ledger: dict[str, Any], *, gap: str | None = None) -> list[dict[str, Any]]:
    """Return pending ledger records sorted by multi-source agreement, EDHREC rank, then name."""
    recs = [
        r
        for r in (ledger.get("cards") or {}).values()
        if r.get("decision", "pending") == "pending" and (not gap or gap in (r.get("gaps") or []))
    ]
    recs.sort(
        key=lambda r: (
            -len(r.get("sources") or []),
            r.get("edhrec_rank") if r.get("edhrec_rank") is not None else 10**9,
            r["name"],
        )
    )
    return recs


def _esc_md(text: str) -> str:
    return re.sub(r"[\r\n]+", " ", str(text or "")).replace("|", r"\|").strip()


def render_markdown(ledger: dict[str, Any]) -> str:
    lines = ["# Candidate Triage Ledger", ""]
    if ledger.get("updated_at"):
        lines.append(f"Updated: `{ledger['updated_at']}`")
        lines.append("")
    lines.append("| Card | Decision | Gap(s) | Sources | Reason |")
    lines.append("|---|---|---|---|---|")
    order = {"keep": 0, "spare": 1, "pending": 2, "reject": 3}
    recs = sorted(
        (ledger.get("cards") or {}).values(),
        key=lambda r: (order.get(r.get("decision", "pending"), 9), -len(r.get("sources") or []), r["name"]),
    )
    for r in recs:
        name = _esc_md(r["name"])
        gaps = _esc_md(", ".join(r.get("gaps") or []))
        srcs = _esc_md(", ".join(r.get("sources") or []))
        reason = _esc_md(r.get("reason") or "")
        lines.append(f"| **{name}** | `{r.get('decision', 'pending')}` | {gaps} | {srcs} | {reason} |")
    return "\n".join(lines) + "\n"
