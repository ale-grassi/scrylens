#!/usr/bin/env python3
"""Offline relevance evaluator for scrylens (Python & Rust WASM): MRR, Recall@20, NDCG@10, and Polarity Precision@10."""
from __future__ import annotations

import argparse
import json
import math
import shutil
import subprocess
import sys
import tempfile
from collections import defaultdict
from pathlib import Path
from typing import Any

from scrylens import Scrylens


def _dcg(rels: list[int]) -> float:
    return sum((1.0 / math.log2(i + 2)) for i, r in enumerate(rels) if r > 0)


def _score_query(returned: list[str], gold: list[str], traps: list[str], k_rec: int = 20, k_ndcg: int = 10) -> dict[str, float]:
    gold_set = {g.lower() for g in gold}
    gold_front = {g.split(" // ")[0].lower() for g in gold}
    trap_set = {t.lower() for t in traps}
    trap_front = {t.split(" // ")[0].lower() for t in traps}

    def is_gold(nm: str) -> bool:
        lo = nm.lower()
        return lo in gold_set or lo.split(" // ")[0] in gold_front

    def is_trap(nm: str) -> bool:
        lo = nm.lower()
        return lo in trap_set or lo.split(" // ")[0] in trap_front

    mrr = 0.0
    for i, nm in enumerate(returned[:k_rec], 1):
        if is_gold(nm):
            mrr = 1.0 / i
            break

    hits_rec = sum(1 for nm in returned[:k_rec] if is_gold(nm))
    denom = min(len(gold), k_rec) or 1
    recall = hits_rec / denom

    rels = [1 if is_gold(nm) else 0 for nm in returned[:k_ndcg]]
    ideal = [1] * min(len(gold), k_ndcg)
    ndcg = _dcg(rels) / _dcg(ideal) if ideal and _dcg(ideal) > 0 else 0.0

    top10 = returned[:10]
    trap_hits = sum(1 for nm in top10 if is_trap(nm))
    pol_clean = 1.0 - (trap_hits / max(1, len(top10))) if traps else 1.0
    return {"mrr": mrr, "recall20": recall, "ndcg10": ndcg, "pol_clean10": pol_clean, "trap_hits10": float(trap_hits)}


def run_python_eval(
    queries: list[dict[str, Any]],
    *,
    cache_dir: Path | str | None,
    load_dense: bool = False,
) -> dict[str, list[str]]:
    client = Scrylens(cache_dir=cache_dir, load_dense=load_dense).warm()
    out: dict[str, list[str]] = {}
    for q in queries:
        res = client.discover(
            concept=q.get("concept"),
            tags=q.get("tags"),
            any_tags=q.get("any_tags"),
            ci=q.get("ci"),
            mv_max=q.get("mv_max"),
            strict_structured=bool(q.get("tags") or q.get("any_tags")),
            top=20,
        )
        out[q["id"]] = [r.name for r in res.top]
    return out


def run_wasm_eval(
    queries: list[dict[str, Any]],
    *,
    cache_dir: Path | str | None,
) -> dict[str, list[str]]:
    repo_root = Path(__file__).resolve().parents[1]
    wasm_path = repo_root / "wasm" / "target" / "wasm32-unknown-unknown" / "release" / "scrylens_wasm.wasm"
    node_bin = shutil.which("node")
    if not wasm_path.exists() or not node_bin:
        raise RuntimeError("Missing compiled scrylens_wasm.wasm or node binary.")

    sys.path.insert(0, str(repo_root / "web"))
    try:
        import pack_builder  # type: ignore[import-not-found]
    finally:
        sys.path.pop(0)

    raw_pack, _ = pack_builder.build_pack_bytes(cache_dir=cache_dir)
    with tempfile.TemporaryDirectory() as td:
        pack_file = Path(td) / "eval.slpk"
        q_file = Path(td) / "queries.json"
        pack_file.write_bytes(raw_pack)
        q_file.write_text(json.dumps(queries), encoding="utf-8")

        js_runner = r"""
const fs = require("fs");
(async () => {
  const wasmBytes = fs.readFileSync(process.argv[1]);
  const packBytes = fs.readFileSync(process.argv[2]);
  const queries = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const w = instance.exports;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function callRaw(fnName, buf) {
    const ptr = w.alloc(buf.length);
    new Uint8Array(w.memory.buffer, ptr, buf.length).set(buf);
    const rc = w[fnName](ptr, buf.length);
    w.dealloc(ptr, buf.length);
    const out = new Uint8Array(w.memory.buffer, w.out_ptr(), w.out_len()).slice();
    return { rc, data: JSON.parse(dec.decode(out)) };
  }
  function callJson(fnName, obj) {
    return callRaw(fnName, enc.encode(JSON.stringify(obj)));
  }

  const m = callRaw("load_pack", packBytes);
  if (m.rc !== 0) throw new Error(JSON.stringify(m));
  if (w.build_index() !== 0) throw new Error("build_index failed");

  const results = {};
  for (const q of queries) {
    const req = {
      concept: q.concept || null,
      tags: q.tags || null,
      any_tags: q.any_tags || null,
      ci: q.ci || null,
      mv_max: q.mv_max ?? null,
      strict_structured: Boolean(q.tags || q.any_tags),
      top: 20,
    };
    const res = callJson("discover", req);
    if (res.rc !== 0) throw new Error(`${q.id}: ${JSON.stringify(res)}`);
    results[q.id] = (res.data.top || []).map(r => r.name);
  }
  console.log(JSON.stringify(results));
})();
"""
        proc = subprocess.run(
            [node_bin, "-e", js_runner, str(wasm_path), str(pack_file), str(q_file)],
            capture_output=True,
            text=True,
            check=True,
            timeout=120,
        )
        return json.loads(proc.stdout)


def summarize(label: str, queries: list[dict[str, Any]], results: dict[str, list[str]], show_worst: int = 0) -> dict[str, Any]:
    by_cat: dict[str, list[dict[str, float]]] = defaultdict(list)
    all_rows: list[tuple[dict[str, Any], dict[str, float], list[str]]] = []
    for q in queries:
        ret = results.get(q["id"], [])
        sc = _score_query(ret, q["gold"], q.get("traps") or [])
        by_cat[q["category"]].append(sc)
        all_rows.append((q, sc, ret))

    print(f"\n=== {label} ({len(queries)} queries) ===")
    print(f"{'Category':<14} {'N':>4} {'MRR':>7} {'NDCG@10':>9} {'Rec@20':>8} {'PolClean@10':>12} {'Traps@10':>9}")
    print("-" * 68)
    for cat in ("slang", "paraphrase", "polarity", "plain", "same_ability"):
        rows = by_cat.get(cat, [])
        if not rows:
            continue
        n = len(rows)
        mrr = sum(r["mrr"] for r in rows) / n
        ndcg = sum(r["ndcg10"] for r in rows) / n
        rec = sum(r["recall20"] for r in rows) / n
        pol = sum(r["pol_clean10"] for r in rows) / n
        traps = sum(r["trap_hits10"] for r in rows) / n
        pol_s = f"{pol:11.3f}" if cat == "polarity" else f"{'—':>11}"
        trap_s = f"{traps:9.2f}" if cat == "polarity" else f"{'—':>9}"
        print(f"{cat:<14} {n:>4} {mrr:>7.3f} {ndcg:>9.3f} {rec:>8.3f} {pol_s:>12} {trap_s}")

    n_all = len(all_rows)
    ov_mrr = sum(sc["mrr"] for _, sc, _ in all_rows) / n_all
    ov_ndcg = sum(sc["ndcg10"] for _, sc, _ in all_rows) / n_all
    ov_rec = sum(sc["recall20"] for _, sc, _ in all_rows) / n_all
    pol_rows = by_cat.get("polarity", [])
    ov_pol = sum(r["pol_clean10"] for r in pol_rows) / max(1, len(pol_rows))
    print("-" * 68)
    print(f"{'OVERALL':<14} {n_all:>4} {ov_mrr:>7.3f} {ov_ndcg:>9.3f} {ov_rec:>8.3f} {ov_pol:>12.3f}")

    if show_worst > 0:
        print(f"\nWorst {show_worst} queries ({label}):")
        worst = sorted(all_rows, key=lambda x: (x[1]["ndcg10"], x[1]["pol_clean10"]))[:show_worst]
        for q, sc, ret in worst:
            print(f"  {q['id']:<8} [{q['category']}] ndcg={sc['ndcg10']:.2f} traps={int(sc['trap_hits10'])} | {q.get('concept') or q.get('tags')} -> top3={ret[:3]}")

    return {"mrr": ov_mrr, "ndcg10": ov_ndcg, "recall20": ov_rec, "pol_clean10": ov_pol}


def main() -> None:
    ap = argparse.ArgumentParser(description="Run scrylens offline relevance benchmark.")
    ap.add_argument("--eval-file", type=Path, default=Path(__file__).resolve().parent / "relevance_eval.json")
    ap.add_argument("--cache-dir", default=None)
    ap.add_argument("--mode", choices=("python", "python-dense", "wasm", "all"), default="all")
    ap.add_argument("--worst", type=int, default=8)
    args = ap.parse_args()

    data = json.loads(args.eval_file.read_text(encoding="utf-8"))
    queries = data["queries"]

    # Validate every gold/trap card exists in oracle (catches typos immediately!)
    client = Scrylens(cache_dir=args.cache_dir, load_dense=False).warm()
    sidx = client.engine.ensure_ready()[0]
    missing: list[str] = []
    for q in queries:
        for nm in list(q["gold"]) + list(q.get("traps") or []):
            if nm not in sidx.name_to_idx and nm.lower() not in sidx.lower_name_to_idx:
                missing.append(f"{q['id']}:{nm}")
    if missing:
        print(f"[warn] Unresolved benchmark cards ({len(missing)}): {missing[:10]}", file=sys.stderr)

    if args.mode in ("python", "all"):
        res = run_python_eval(queries, cache_dir=args.cache_dir, load_dense=False)
        summarize("Python Sparse (BM25 + TF-IDF + Tag-IDF)", queries, res, show_worst=args.worst)
    if args.mode in ("python-dense", "all"):
        res = run_python_eval(queries, cache_dir=args.cache_dir, load_dense=True)
        summarize("Python Full (+ SVD-192 + Potion-32M)", queries, res, show_worst=0)
    if args.mode in ("wasm", "all"):
        res = run_wasm_eval(queries, cache_dir=args.cache_dir)
        summarize("Rust WASM", queries, res, show_worst=args.worst)


if __name__ == "__main__":
    main()
