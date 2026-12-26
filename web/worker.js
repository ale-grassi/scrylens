// Web Worker running the `scrylens_wasm` linear-memory engine + Cache API pack loader.
const CACHE_NAME = "scrylens-packs-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let wasm = null;
let oracles = [];
let nCards = 0;

function writeBytes(bytes) {
  const ptr = wasm.alloc(bytes.length);
  // Always create fresh view after alloc in case linear memory grew
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

function readOutputBytes() {
  const ptr = wasm.out_ptr();
  const len = wasm.out_len();
  return new Uint8Array(wasm.memory.buffer, ptr, len).slice();
}

function callJson(fnName, payloadObj) {
  const input = encoder.encode(JSON.stringify(payloadObj));
  const ptr = writeBytes(input);
  let rc = 1;
  try {
    rc = wasm[fnName](ptr, input.length);
  } finally {
    wasm.dealloc(ptr, input.length);
  }
  const out = JSON.parse(decoder.decode(readOutputBytes()));
  if (rc !== 0) {
    throw new Error(out.error || `WASM ${fnName} failed`);
  }
  return out;
}

async function fetchCachedPack(packFile) {
  const url = new URL(`./${packFile}`, self.location.href).href;
  let resp = null;
  if ("caches" in self) {
    try {
      const cache = await caches.open(CACHE_NAME);
      resp = await cache.match(url);
      if (!resp) {
        const fetched = await fetch(url);
        if (!fetched.ok) throw new Error(`HTTP ${fetched.status} fetching ${packFile}`);
        await cache.put(url, fetched.clone());
        // Prune older pack versions
        const keys = await cache.keys();
        for (const k of keys) {
          if (k.url !== url) await cache.delete(k);
        }
        resp = fetched;
      }
    } catch {
      resp = null;
    }
  }
  if (!resp) {
    resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${packFile}`);
  }

  // Decompress gzip pack natively with DecompressionStream
  const ds = new DecompressionStream("gzip");
  const decompressed = new Response(resp.body.pipeThrough(ds));
  return new Uint8Array(await decompressed.arrayBuffer());
}

function applyJsRegexMask(pattern) {
  if (!pattern || !pattern.trim()) {
    const ptr = wasm.alloc(1);
    try {
      wasm.set_mask(ptr, 0);
    } finally {
      wasm.dealloc(ptr, 1);
    }
    return false;
  }
  const rx = new RegExp(pattern, "i");
  const byteLen = Math.ceil(nCards / 8);
  const bits = new Uint8Array(byteLen);
  for (let i = 0; i < nCards; i++) {
    if (rx.test(oracles[i])) {
      bits[i >> 3] |= 1 << (i & 7);
    }
  }
  const ptr = writeBytes(bits);
  try {
    wasm.set_mask(ptr, bits.length);
  } finally {
    wasm.dealloc(ptr, bits.length);
  }
  return true;
}

async function initEngine() {
  const mResp = await fetch("./manifest.json", { cache: "no-cache" });
  if (!mResp.ok) throw new Error(`Failed to load manifest.json (HTTP ${mResp.status})`);
  const manifest = await mResp.json();
  if (!manifest.wasm_file || !manifest.pack_file) {
    throw new Error("manifest.json is missing wasm_file or pack_file");
  }

  self.postMessage({ type: "status", text: "Downloading card pack & WASM…" });
  const [packBytes, wasmResp] = await Promise.all([
    fetchCachedPack(manifest.pack_file),
    fetch(`./${manifest.wasm_file}`),
  ]);
  if (!wasmResp.ok) throw new Error(`Failed to load ${manifest.wasm_file} (HTTP ${wasmResp.status})`);

  let inst;
  if (WebAssembly.instantiateStreaming) {
    try {
      const res = await WebAssembly.instantiateStreaming(wasmResp.clone(), {});
      inst = res.instance;
    } catch {
      const buf = await wasmResp.arrayBuffer();
      const res = await WebAssembly.instantiate(buf, {});
      inst = res.instance;
    }
  } else {
    const buf = await wasmResp.arrayBuffer();
    const res = await WebAssembly.instantiate(buf, {});
    inst = res.instance;
  }
  wasm = inst.exports;

  // Load binary SLPK pack (fast parse -> immediately enables name/tag/gaps)
  const pPtr = writeBytes(packBytes);
  let rc = 1;
  try {
    rc = wasm.load_pack(pPtr, packBytes.length);
  } finally {
    wasm.dealloc(pPtr, packBytes.length);
  }
  const meta = JSON.parse(decoder.decode(readOutputBytes()));
  if (rc !== 0) throw new Error(meta.error || "Failed to parse SLPK pack");
  nCards = meta.n_cards;

  // Extract oracle texts once for fast JS RegExp scans
  if (wasm.get_oracles() === 0) {
    const raw = decoder.decode(readOutputBytes());
    oracles = raw.split("\x1e");
  }

  self.postMessage({ type: "pack_ready", manifest, meta });

  // Build BM25 + TF-IDF + Tag-IDF index (~1.1s on 32.6k cards)
  const t0 = performance.now();
  const brc = wasm.build_index();
  const stats = JSON.parse(decoder.decode(readOutputBytes()));
  if (brc !== 0) throw new Error(stats.error || "Failed to build search index");
  stats.build_ms = Math.round(performance.now() - t0);
  self.postMessage({ type: "ready", manifest, meta, stats });
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (msg.type === "init") {
    try {
      await initEngine();
    } catch (err) {
      self.postMessage({ type: "error", id: msg.id, error: String(err && err.message ? err.message : err) });
    }
    return;
  }

  try {
    const { id, op, payload } = msg;
    const req = { ...(payload || {}) };
    if (op === "discover" || op === "find" || op === "similar") {
      const hasRx = applyJsRegexMask(req.oracle_regex || "");
      delete req.oracle_regex;
      if (hasRx) req.use_js_mask = true;
    }
    const result = callJson(op, req);
    self.postMessage({ type: "result", id, result });
  } catch (err) {
    const isTrap = typeof WebAssembly !== "undefined" && err instanceof WebAssembly.RuntimeError;
    self.postMessage({
      type: isTrap ? "fatal" : "error",
      id: msg.id,
      error: String(err && err.message ? err.message : err),
    });
  }
};
