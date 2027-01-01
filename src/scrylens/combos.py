"""Local Commander Spellbook binary combo engine (`SLCB` v1) — instant offline deck & candidate screening."""
from __future__ import annotations

import gzip
import hashlib
import json
import struct
import sys
import urllib.request
from pathlib import Path
from typing import Any

from .cards import base_name, card_cache_key, filter_commander_paper_cards
from .config import USER_AGENT, CachePaths, atomic_write_bytes

SLCB_MAGIC = b"SLCB"
SLCB_VERSION = 2
SLCB_BUILDER_VERSION = 2
SPELLBOOK_VARIANTS_URL = "https://json.commanderspellbook.com/variants.json.gz"

FLAG_HAS_TEMPLATE = 1 << 0
FLAG_HAS_NOTABLE_PREREQ = 1 << 1
FLAG_HAS_MUST_CMDR = 1 << 2
FLAG_HAS_QTY_GT1 = 1 << 3

_BRACKET_TO_CODE = {"": 0, "R": 1, "S": 2, "E": 3, "P": 4, "O": 5, "C": 6, "B": 7}
_CODE_TO_BRACKET = {v: k for k, v in _BRACKET_TO_CODE.items()}

_PRIMARY_RESULT_PRIORITY = (
    "Win the game",
    "Each opponent loses the game",
    "Lock",
    "Infinite damage",
    "Infinite lifeloss",
    "Infinite turns",
    "Infinite combat phases",
    "Infinite colored mana",
    "Infinite colorless mana",
    "Infinite card draw",
    "Infinite mill",
    "Infinite creature tokens",
    "Infinite lifegain",
)


def _pack_string_column(values: list[str]) -> bytes:
    buf = bytearray()
    offsets = [0]
    for s in values:
        b = s.encode("utf-8")
        buf.extend(b)
        offsets.append(len(buf))
    return struct.pack(f"<II{len(offsets)}I", len(values), len(buf), *offsets) + bytes(buf)


_ONE_SHOT_BURST_CARDS = frozenset({
    "windfall",
    "wheel of fortune",
    "wheel of misfortune",
    "wheel and deal",
    "peer into the abyss",
    "whispering madness",
    "echo of eons",
    "timetwister",
    "time spiral",
    "dark deal",
    "day's undoing",
    "teferi's ageless insight",
    "enter the infinite",
})


def classify_combo_kind(result: str, card_names: list[str] | tuple[str, ...] = ()) -> str:
    """Classify a Spellbook combo result into `infinite_loop`, `near_infinite_loop`, `finite_burst`, `win_or_lock`, or `synergy`.

    Distinguishes repeatable infinite loops from bounded one-shot bursts (e.g. Teferi's Ageless Insight +
    Windfall + Psychosis Crawler + Scrawling Crawler = finite 3N life loss, not a recursive loop).
    """
    rl = (result or "").strip().lower()
    if any(k in rl for k in ("win the game", "loses the game", "lock")):
        return "win_or_lock"
    if "near-infinite" in rl:
        lower_names = {n.split(" // ")[0].strip().lower() for n in card_names}
        if lower_names & _ONE_SHOT_BURST_CARDS:
            return "finite_burst"
        return "near_infinite_loop"
    if "infinite" in rl:
        return "infinite_loop"
    return "synergy"


def _pick_primary_result(produces: list[dict[str, Any]]) -> str:
    names = [str((p.get("feature") or {}).get("name") or "").strip() for p in produces]
    names = [n for n in names if n]
    if not names:
        return "Combo"
    for pri in _PRIMARY_RESULT_PRIORITY:
        for n in names:
            if pri.lower() in n.lower():
                return n
    return names[0]


def download_spellbook_variants(*, cache_dir: Path | str | None = None, force: bool = False) -> Path:
    """Download Commander Spellbook's official bulk `variants.json.gz` into the local cache."""
    paths = CachePaths.from_dir(cache_dir)
    dest = paths.spellbook_variants_gz
    if dest.exists() and not force:
        return dest
    print(f"[spellbook] Downloading {SPELLBOOK_VARIANTS_URL} ...", file=sys.stderr)
    req = urllib.request.Request(SPELLBOOK_VARIANTS_URL, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=180) as resp:
        raw_gz = resp.read()
    if raw_gz[:2] != b"\x1f\x8b":
        raise RuntimeError("Downloaded Spellbook variants payload is not valid gzip")
    try:
        parsed = json.loads(gzip.decompress(raw_gz).decode("utf-8"))
    except Exception as exc:
        raise RuntimeError(f"Downloaded Spellbook variants payload failed gzip/JSON validation: {exc}") from exc
    if not (isinstance(parsed, dict) and isinstance(parsed.get("variants"), list) and len(parsed["variants"]) > 0):
        raise RuntimeError("Downloaded Spellbook variants payload is missing a non-empty 'variants' list")
    atomic_write_bytes(dest, raw_gz)
    print(f"[spellbook] Saved {len(raw_gz) / 1e6:.2f} MB -> {dest}", file=sys.stderr)
    return dest


def build_slcb_bytes(
    *,
    cache_dir: Path | str | None = None,
    oracle_path: Path | None = None,
    variants_gz_path: Path | None = None,
    cards: list[dict[str, Any]] | None = None,
    card_keys_sha12: str | None = None,
) -> tuple[bytes, dict[str, Any]]:
    """Compile Commander Spellbook `variants.json.gz` into compact `SLCB` v1 aligned with `SLPK` cards."""
    paths = CachePaths.from_dir(cache_dir)
    vp = Path(variants_gz_path) if variants_gz_path is not None else paths.spellbook_variants_gz
    if not vp.exists():
        raise FileNotFoundError(f"Missing Spellbook bulk file at {vp}")

    if cards is None:
        op = Path(oracle_path) if oracle_path is not None else paths.oracle_json
        raw_cards = json.loads(op.read_text(encoding="utf-8"))
        cards = filter_commander_paper_cards(raw_cards)

    n_cards = len(cards)
    if n_cards >= 65535:
        raise ValueError(f"SLCB v1 supports at most 65,534 cards (got {n_cards})")
    if card_keys_sha12 is None:
        ck = [card_cache_key(c) for c in cards]
        card_keys_sha12 = hashlib.sha256("\n".join(ck).encode("utf-8")).hexdigest()[:12]

    oid_to_idx: dict[str, int] = {}
    name_to_idx: dict[str, int] = {}
    for i, c in enumerate(cards):
        oid = c.get("oracle_id")
        if oid:
            oid_to_idx[str(oid)] = i
        nm = str(c["name"]).lower()
        name_to_idx[nm] = i
        bn = base_name(nm)
        name_to_idx.setdefault(bn, i)

    raw_bytes = vp.read_bytes()
    payload = json.loads(gzip.decompress(raw_bytes).decode("utf-8") if raw_bytes[:2] == b"\x1f\x8b" else raw_bytes.decode("utf-8"))
    variants = payload["variants"] if isinstance(payload, dict) and "variants" in payload else payload
    ts = str(payload.get("timestamp") or "") if isinstance(payload, dict) else ""
    snap_digits = "".join(ch for ch in ts[:10] if ch.isdigit())[:8].ljust(8, "0")
    snapshot_iso = f"{snap_digits[:4]}-{snap_digits[4:6]}-{snap_digits[6:8]}" if snap_digits != "00000000" else ""

    sb_card_ids = [0] * n_cards
    res_to_id: dict[str, int] = {}
    res_list: list[str] = []
    rows: list[tuple[int, int, list[int], int, int, int, int, int, int]] = []
    skipped_unmapped = 0

    for v in variants:
        if v.get("status") != "OK":
            continue
        if not (v.get("legalities") or {}).get("commander"):
            continue
        uses = v.get("uses") or []
        if len(uses) < 2 or len(uses) > 8:
            continue
        cidxs: list[int] = []
        cmask = 0
        has_qty_gt1 = False
        mapped_ok = True
        for k, u in enumerate(uses):
            co = u.get("card") or {}
            oid = str(co.get("oracleId") or "")
            idx = oid_to_idx.get(oid)
            if idx is None:
                nm = str(co.get("name") or "").lower()
                idx = name_to_idx.get(nm) or name_to_idx.get(base_name(nm))
            if idx is None:
                mapped_ok = False
                break
            sb_cid = int(co.get("id") or 0)
            if sb_cid > 0 and sb_card_ids[idx] == 0:
                sb_card_ids[idx] = sb_cid
            cidxs.append(idx)
            if u.get("mustBeCommander"):
                cmask |= 1 << k
            if int(u.get("quantity") or 1) > 1:
                has_qty_gt1 = True
        if not mapped_ok:
            skipped_unmapped += 1
            continue

        reqs = v.get("requires") or []
        tids = sorted(int((r.get("template") or {}).get("id") or 0) for r in reqs)
        tid0 = tids[0] if len(tids) >= 1 and tids[0] <= 65535 else 0
        tid1 = tids[1] if len(tids) >= 2 and tids[1] <= 65535 else 0
        if len(tids) > 2:
            # Extremely rare (>2 templates): mark as template + notable prereq
            pass

        bcode = _BRACKET_TO_CODE.get(str(v.get("bracketTag") or "").upper(), 0)
        fl = (bcode & 0x0F) << 4
        if reqs:
            fl |= FLAG_HAS_TEMPLATE
        if (v.get("notablePrerequisites") or "").strip():
            fl |= FLAG_HAS_NOTABLE_PREREQ
        if cmask:
            fl |= FLAG_HAS_MUST_CMDR
        if has_qty_gt1:
            fl |= FLAG_HAS_QTY_GT1

        rname = _pick_primary_result(v.get("produces") or [])
        rid = res_to_id.get(rname)
        if rid is None:
            rid = len(res_list)
            res_to_id[rname] = rid
            res_list.append(rname)

        pop = max(0, min(65535, int(v.get("popularity") or 0)))
        raw_salt = v.get("salt")
        salt_x100 = max(0, min(65535, int(round(float(raw_salt) * 100)))) if raw_salt is not None else 0
        rows.append((len(cidxs), -pop, cidxs, fl, cmask, rid, tid0, tid1, salt_x100))

    # Sort by piece count ascending (2-card combos first!), then popularity descending
    rows.sort(key=lambda r: (r[0], r[1], r[2]))
    n_variants = len(rows)

    n_pieces = bytearray(n_variants)
    flags = bytearray(n_variants)
    cmdr_bits = bytearray(n_variants)
    pops: list[int] = []
    salts_x100: list[int] = []
    rids: list[int] = []
    t0s: list[int] = []
    t1s: list[int] = []
    piece_cards: list[int] = []
    n_two_card = 0
    for i, (np_i, neg_pop, cidxs, fl, cmask, rid, tid0, tid1, sx100) in enumerate(rows):
        n_pieces[i] = np_i
        flags[i] = fl
        cmdr_bits[i] = cmask
        pops.append(-neg_pop)
        salts_x100.append(sx100)
        rids.append(rid)
        t0s.append(tid0)
        t1s.append(tid1)
        piece_cards.extend(cidxs)
        if np_i == 2 and (fl & FLAG_HAS_TEMPLATE) == 0:
            n_two_card += 1

    kh_bytes = card_keys_sha12.encode("ascii")[:12].ljust(12, b"\x00")
    snap_bytes = snap_digits.encode("ascii")[:8].ljust(8, b"0")
    header = struct.pack(
        "<4sIIIII12s8s",
        SLCB_MAGIC,
        SLCB_VERSION,
        n_variants,
        n_cards,
        len(res_list),
        len(piece_cards),
        kh_bytes,
        snap_bytes,
    )
    body = (
        struct.pack(f"<{n_cards}I", *sb_card_ids)
        + _pack_string_column(res_list)
        + bytes(n_pieces)
        + bytes(flags)
        + bytes(cmdr_bits)
        + struct.pack(f"<{n_variants}H", *pops)
        + struct.pack(f"<{n_variants}H", *salts_x100)
        + struct.pack(f"<{n_variants}H", *rids)
        + struct.pack(f"<{n_variants}H", *t0s)
        + struct.pack(f"<{n_variants}H", *t1s)
        + struct.pack(f"<{len(piece_cards)}H", *piece_cards)
    )
    meta = {
        "n_variants": n_variants,
        "n_two_card_exact": n_two_card,
        "n_results": len(res_list),
        "skipped_unmapped": skipped_unmapped,
        "snapshot_date": snapshot_iso,
        "card_keys_sha12": card_keys_sha12,
    }
    return header + body, meta


class LocalComboIndex:
    """Fast in-memory reader for `SLCB` v1 combo packs (Python parity with Rust `wasm/src/combos.rs`)."""

    def __init__(self, raw_bytes: bytes) -> None:
        if len(raw_bytes) < 44 or raw_bytes[:4] != SLCB_MAGIC:
            raise ValueError("Invalid SLCB v1 header")
        ver, n_variants, n_cards, n_results, total_refs, kh, snap = struct.unpack_from("<IIIII12s8s", raw_bytes, 4)
        if ver != SLCB_VERSION:
            raise ValueError(f"Unsupported SLCB version {ver}")
        self.n_variants = n_variants
        self.n_cards = n_cards
        self.card_keys_sha12 = kh.decode("ascii").rstrip("\x00")
        sd = snap.decode("ascii").rstrip("\x00")
        self.snapshot_date = f"{sd[:4]}-{sd[4:6]}-{sd[6:8]}" if len(sd) == 8 and sd != "00000000" else ""

        pos = 44
        self.sb_card_ids = struct.unpack_from(f"<{n_cards}I", raw_bytes, pos)
        pos += n_cards * 4

        nr, total_str_bytes = struct.unpack_from("<II", raw_bytes, pos)
        pos += 8
        if nr != n_results:
            raise ValueError("SLCB result column count mismatch")
        offs = struct.unpack_from(f"<{nr + 1}I", raw_bytes, pos)
        pos += (nr + 1) * 4
        sdata = raw_bytes[pos : pos + total_str_bytes]
        pos += total_str_bytes
        self.results = [sdata[offs[i] : offs[i + 1]].decode("utf-8") for i in range(nr)]

        self.n_pieces = raw_bytes[pos : pos + n_variants]
        pos += n_variants
        self.flags = raw_bytes[pos : pos + n_variants]
        pos += n_variants
        self.cmdr_bits = raw_bytes[pos : pos + n_variants]
        pos += n_variants
        self.pops = struct.unpack_from(f"<{n_variants}H", raw_bytes, pos)
        pos += n_variants * 2
        self.salts_x100 = struct.unpack_from(f"<{n_variants}H", raw_bytes, pos)
        pos += n_variants * 2
        self.rids = struct.unpack_from(f"<{n_variants}H", raw_bytes, pos)
        pos += n_variants * 2
        self.t0s = struct.unpack_from(f"<{n_variants}H", raw_bytes, pos)
        pos += n_variants * 2
        self.t1s = struct.unpack_from(f"<{n_variants}H", raw_bytes, pos)
        pos += n_variants * 2
        self.piece_cards = struct.unpack_from(f"<{total_refs}H", raw_bytes, pos)
        pos += total_refs * 2
        if pos != len(raw_bytes):
            raise ValueError(f"SLCB byte length mismatch ({pos} != {len(raw_bytes)})")

    def variant_id(self, pieces: tuple[int, ...], tid0: int, tid1: int) -> str:
        cids = sorted(self.sb_card_ids[c] for c in pieces)
        base = "-".join(str(x) for x in cids if x > 0)
        if tid0 > 0:
            base += f"--{tid0}"
        if tid1 > 0:
            base += f"--{tid1}"
        return base

    def two_card_completers_for_deck(
        self,
        deck_idxs: set[int],
        cmdr_idxs: set[int],
        card_names: list[str],
    ) -> tuple[set[int], dict[int, list[str]]]:
        """Fast 2-card exact combo completer lookup (stops immediately when k > 2)."""
        completers: set[int] = set()
        partners: dict[int, list[str]] = {}
        pos = 0
        for i in range(self.n_variants):
            k = self.n_pieces[i]
            pieces = self.piece_cards[pos : pos + k]
            pos += k
            if k > 2:
                break
            if k != 2:
                continue
            fl = self.flags[i]
            if fl & (FLAG_HAS_TEMPLATE | FLAG_HAS_QTY_GT1):
                continue
            cm = self.cmdr_bits[i]
            c0, c1 = pieces[0], pieces[1]
            in0 = (c0 in cmdr_idxs) if (cm & 1) else (c0 in deck_idxs)
            in1 = (c1 in cmdr_idxs) if (cm & 2) else (c1 in deck_idxs)
            if in0 and not in1 and (cm & 2) == 0:
                completers.add(c1)
                plist = partners.setdefault(c1, [])
                if len(plist) < 3 and card_names[c0] not in plist:
                    plist.append(card_names[c0])
            elif in1 and not in0 and (cm & 1) == 0:
                completers.add(c0)
                plist = partners.setdefault(c0, [])
                if len(plist) < 3 and card_names[c1] not in plist:
                    plist.append(card_names[c1])
        return completers, partners

    def all_one_away_completers_for_deck(
        self,
        deck_idxs: set[int],
        cmdr_idxs: set[int],
        card_names: list[str],
        *,
        infinite_only: bool = False,
    ) -> tuple[set[int], dict[int, list[str]]]:
        """Return ALL exact 1-card-away Spellbook combo completers (2+ card) against the full deck."""
        completers: set[int] = set()
        partners: dict[int, list[str]] = {}
        pos = 0
        for i in range(self.n_variants):
            k = self.n_pieces[i]
            pieces = self.piece_cards[pos : pos + k]
            pos += k
            fl = self.flags[i]
            if fl & (FLAG_HAS_TEMPLATE | FLAG_HAS_QTY_GT1):
                continue
            cm = self.cmdr_bits[i]
            missing = 0
            miss_idx = -1
            miss_needs_cmdr = False
            for j in range(k):
                c = pieces[j]
                needs_cmdr = bool(cm & (1 << j))
                in_ok = (c in cmdr_idxs) if needs_cmdr else (c in deck_idxs)
                if not in_ok:
                    missing += 1
                    miss_idx = c
                    miss_needs_cmdr = needs_cmdr
                    if missing > 1:
                        break
            if missing != 1 or miss_needs_cmdr:
                continue
            res_str = self.results[self.rids[i]]
            p_names = [card_names[c] for c in pieces]
            if infinite_only and classify_combo_kind(res_str, p_names) not in ("infinite_loop", "near_infinite_loop", "win_or_lock"):
                continue
            completers.add(miss_idx)
            plist = partners.setdefault(miss_idx, [])
            other = " + ".join(card_names[c] for c in pieces if c != miss_idx)
            if len(plist) < 3 and other not in plist:
                plist.append(other)
        return completers, partners

    def scan_deck(
        self,
        deck_idxs: set[int],
        cmdr_idxs: set[int],
        card_names: list[str],
        *,
        deck_ci: set[str] | None = None,
        card_cis: list[set[str]] | None = None,
        limit: int = 30,
    ) -> dict[str, Any]:
        """Scan all indexed combos for a deck -> present, conditional, one-card-away, and 2-card completers."""
        present: list[dict[str, Any]] = []
        conditional: list[dict[str, Any]] = []
        one_away: list[dict[str, Any]] = []
        two_card_completers: set[int] = set()
        present_total = 0
        cond_total = 0
        one_away_total = 0
        two_card_present = 0

        pos = 0
        for i in range(self.n_variants):
            k = self.n_pieces[i]
            pieces = self.piece_cards[pos : pos + k]
            pos += k

            fl = self.flags[i]
            if fl & FLAG_HAS_QTY_GT1:
                continue
            cmask = self.cmdr_bits[i]
            missing = 0
            miss_idx = -1
            miss_needs_cmdr = False
            for j in range(k):
                c = pieces[j]
                needs_cmdr = bool(cmask & (1 << j))
                in_ok = (c in cmdr_idxs) if needs_cmdr else (c in deck_idxs)
                if not in_ok:
                    missing += 1
                    miss_idx = c
                    miss_needs_cmdr = needs_cmdr
                    if missing > 1:
                        break
            if missing > 1:
                continue

            if missing == 1:
                if miss_needs_cmdr:
                    continue
                if deck_ci is not None and card_cis is not None and not card_cis[miss_idx].issubset(deck_ci):
                    continue

            has_tpl = bool(fl & FLAG_HAS_TEMPLATE)
            btag = _CODE_TO_BRACKET.get((fl >> 4) & 0x0F, "")
            vid = self.variant_id(pieces, self.t0s[i], self.t1s[i])
            sx100 = self.salts_x100[i]
            p_names = [card_names[c] for c in pieces]
            res_str = self.results[self.rids[i]]
            item = {
                "id": vid,
                "url": f"https://commanderspellbook.com/combo/{vid}/" if vid else "",
                "cards": p_names,
                "n_cards": k,
                "result": res_str,
                "combo_kind": classify_combo_kind(res_str, p_names),
                "bracket_tag": btag,
                "popularity": self.pops[i],
                "salt": round(sx100 / 100.0, 2) if sx100 > 0 else None,
                "has_template": has_tpl,
                "has_notable_prereq": bool(fl & FLAG_HAS_NOTABLE_PREREQ),
                "state": "conditional" if has_tpl else ("present" if missing == 0 else "one_card_away"),
            }

            if missing == 0:
                if has_tpl:
                    cond_total += 1
                    if len(conditional) < limit:
                        conditional.append(item)
                else:
                    present_total += 1
                    if k == 2:
                        two_card_present += 1
                    if len(present) < limit:
                        present.append(item)
            elif not has_tpl:
                one_away_total += 1
                item["missing_card"] = card_names[miss_idx]
                if k == 2:
                    two_card_completers.add(miss_idx)
                if len(one_away) < limit:
                    one_away.append(item)

        return {
            "snapshot_date": self.snapshot_date,
            "n_variants_indexed": self.n_variants,
            "present_count": present_total,
            "two_card_present_count": two_card_present,
            "conditional_count": cond_total,
            "one_card_away_count": one_away_total,
            "two_card_completer_count": len(two_card_completers),
            "present": present,
            "conditional": conditional,
            "one_card_away": one_away,
        }


def load_local_combos(
    cards: list[dict[str, Any]],
    *,
    cache_dir: Path | str | None = None,
) -> LocalComboIndex | None:
    """Load (and lazily compile/cache) the local `SLCB` v1 combo index aligned to `cards`.

    Returns `None` if `spellbook-variants.json.gz` has not been downloaded yet.
    Always validates the embedded `card_keys_sha12` and `n_cards` inside the `SLCB` binary itself
    so interleaved writers or stale sidecars can never silently serve misaligned card indices.
    """
    paths = CachePaths.from_dir(cache_dir)
    vp = paths.spellbook_variants_gz
    if not vp.exists():
        return None

    ck = [card_cache_key(c) for c in cards]
    kh = hashlib.sha256("\n".join(ck).encode("utf-8")).hexdigest()[:12]
    st = vp.stat()
    meta_file = paths.root / "combos.slcb.meta.json"
    bin_file = paths.root / "combos.slcb"

    if bin_file.exists() and meta_file.exists():
        try:
            m = json.loads(meta_file.read_text(encoding="utf-8"))
            if (
                m.get("builder_version") == SLCB_BUILDER_VERSION
                and m.get("card_keys_sha12") == kh
                and m.get("n_cards") == len(cards)
                and m.get("src_size") == st.st_size
                and m.get("src_mtime_ns") == st.st_mtime_ns
            ):
                cidx = LocalComboIndex(bin_file.read_bytes())
                if cidx.card_keys_sha12 == kh and cidx.n_cards == len(cards):
                    return cidx
        except Exception:
            pass

    raw, _ = build_slcb_bytes(cache_dir=paths.root, variants_gz_path=vp, cards=cards, card_keys_sha12=kh)
    try:
        atomic_write_bytes(bin_file, raw)
        atomic_write_bytes(
            meta_file,
            json.dumps(
                {
                    "builder_version": SLCB_BUILDER_VERSION,
                    "card_keys_sha12": kh,
                    "n_cards": len(cards),
                    "src_size": st.st_size,
                    "src_mtime_ns": st.st_mtime_ns,
                }
            ).encode("utf-8"),
        )
    except OSError:
        pass
    return LocalComboIndex(raw)
