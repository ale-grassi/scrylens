// Web Worker running the `scrylens_wasm` linear-memory engine, Cache API pack loader,
// built-in custom ScryLens v4 deck synergy loader, and lazy local Spellbook combo loader.
const PACK_CACHE_NAME = "scrylens-packs-v1";
const MODEL_CACHE_NAME = "scrylens-models-v1";
const COMBO_CACHE_NAME = "scrylens-combos-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let wasm = null;
let currentManifest = null;
let oracles = null;
let nCards = 0;

let synergyLoaded = false;
let synergyLoadPromise = null;
let combosLoaded = false;
let combosLoadPromise = null;
let indexBuilt = false;
let indexTimer = null;
let currentMeta = null;

function writeBytes(bytes) {
  const ptr = wasm.alloc(bytes.length);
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

/** Transfer `bytes` directly into a `*_owned` WASM loader (Rust takes ownership; caller never deallocs). */
function callOwned(fnName, bytes) {
  const ptr = writeBytes(bytes);
  const rc = wasm[fnName](ptr, bytes.length);
  const out = JSON.parse(decoder.decode(readOutputBytes()));
  if (rc !== 0) {
    throw new Error(out.error || `WASM ${fnName} failed`);
  }
  return out;
}

async function gunzipBytes(gzBytes) {
  const ds = new DecompressionStream("gzip");
  const decompressed = new Response(new Response(gzBytes).body.pipeThrough(ds));
  return new Uint8Array(await decompressed.arrayBuffer());
}

async function sha256Hex12(bytes) {
  if (!self.crypto || !self.crypto.subtle) return null;
  const hashBuf = await self.crypto.subtle.digest("SHA-256", bytes);
  const arr = new Uint8Array(hashBuf);
  let hex = "";
  for (let i = 0; i < 6; i++) {
    hex += arr[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function fetchCachedGzip(cacheName, filename, expectedSha12) {
  const url = new URL(`./${filename}`, self.location.href).href;
  let cache = null;
  if ("caches" in self) {
    try {
      cache = await caches.open(cacheName);
      const cached = await cache.match(url);
      if (cached) {
        const gz = new Uint8Array(await cached.arrayBuffer());
        if (gz.byteLength > 0) {
          const gotHash = expectedSha12 ? await sha256Hex12(gz) : null;
          if (!expectedSha12 || !gotHash || gotHash === expectedSha12) {
            return { gz, fromCache: true };
          }
        }
        await cache.delete(url);
      }
    } catch {
      cache = null;
    }
  }

  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${filename}`);
  }
  const gz = new Uint8Array(await resp.arrayBuffer());
  if (expectedSha12) {
    const gotHash = await sha256Hex12(gz);
    if (gotHash && gotHash !== expectedSha12) {
      throw new Error(`Integrity check failed for ${filename}`);
    }
  }

  if (cache) {
    try {
      await cache.put(
        url,
        new Response(gz, {
          headers: {
            "Content-Type": "application/gzip",
            "Content-Length": String(gz.byteLength),
          },
        })
      );
      const keys = await cache.keys();
      for (const k of keys) {
        if (k.url !== url) await cache.delete(k);
      }
    } catch {
      // ignore storage quota errors
    }
  }
  return { gz, fromCache: false };
}

async function fetchDecompressedCached(cacheName, filename, expectedSha12) {
  const first = await fetchCachedGzip(cacheName, filename, expectedSha12);
  try {
    return await gunzipBytes(first.gz);
  } catch (err) {
    if (!first.fromCache) throw err;
    if ("caches" in self) {
      try {
        const cache = await caches.open(cacheName);
        await cache.delete(new URL(`./${filename}`, self.location.href).href);
      } catch {
        // ignore
      }
    }
    const retry = await fetchCachedGzip(cacheName, filename, expectedSha12);
    return await gunzipBytes(retry.gz);
  }
}

async function pruneOldCache(cacheName, validFilename) {
  if (!("caches" in self)) return;
  try {
    if (!(await caches.has(cacheName))) return;
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();
    let remaining = 0;
    for (const k of keys) {
      const base = new URL(k.url).pathname.split("/").pop() || "";
      if (!validFilename || base !== validFilename) {
        await cache.delete(k);
      } else {
        remaining += 1;
      }
    }
    if (remaining === 0) await caches.delete(cacheName);
  } catch {
    // ignore storage restrictions
  }
}

async function ensureSynergyLoaded() {
  if (synergyLoaded) return true;
  if (synergyLoadPromise) return synergyLoadPromise;
  const spec = currentManifest && currentManifest.models && currentManifest.models.synergy;
  if (!spec || !spec.file) return false;
  synergyLoadPromise = (async () => {
    const raw = await fetchDecompressedCached(MODEL_CACHE_NAME, spec.file, spec.sha256_12 || "");
    callOwned("load_synergy_owned", raw);
    synergyLoaded = true;
    self.postMessage({ type: "synergy_ready" });
    return true;
  })();
  try {
    return await synergyLoadPromise;
  } catch {
    // Non-fatal: deck search still works cleanly via BM25 + TF-IDF + Tag-IDF
    return false;
  } finally {
    synergyLoadPromise = null;
  }
}

async function ensureCombosLoaded() {
  if (combosLoaded) return true;
  if (combosLoadPromise) return combosLoadPromise;
  const spec = currentManifest && currentManifest.combos;
  if (!spec || !spec.file) {
    throw new Error("Local Commander Spellbook combo pack is not included in this build.");
  }
  combosLoadPromise = (async () => {
    const raw = await fetchDecompressedCached(COMBO_CACHE_NAME, spec.file, spec.sha256_12 || "");
    const info = callOwned("load_combos_owned", raw);
    combosLoaded = true;
    return info;
  })();
  try {
    return await combosLoadPromise;
  } finally {
    combosLoadPromise = null;
  }
}

function ensureOraclesLoaded() {
  if (oracles !== null) return oracles;
  if (wasm && wasm.get_oracles() === 0) {
    const raw = decoder.decode(readOutputBytes());
    oracles = raw.split("\x1e");
  } else {
    oracles = [];
  }
  return oracles;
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
  const list = ensureOraclesLoaded();
  const rx = new RegExp(pattern, "i");
  const byteLen = Math.ceil(nCards / 8);
  const bits = new Uint8Array(byteLen);
  for (let i = 0; i < nCards; i++) {
    if (rx.test(list[i] || "")) {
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
  currentManifest = manifest;

  self.postMessage({ type: "status", text: "Loading card index…" });
  const [packBytes, wasmResp] = await Promise.all([
    fetchDecompressedCached(PACK_CACHE_NAME, manifest.pack_file, manifest.pack_sha256_12 || ""),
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
  oracles = null;
  synergyLoaded = false;
  synergyLoadPromise = null;
  combosLoaded = false;
  combosLoadPromise = null;
  indexBuilt = false;
  if (indexTimer) {
    clearTimeout(indexTimer);
    indexTimer = null;
  }

  const pPtr = writeBytes(packBytes);
  let rc = 1;
  try {
    rc = wasm.load_pack(pPtr, packBytes.length);
  } finally {
    wasm.dealloc(pPtr, packBytes.length);
  }
  const meta = JSON.parse(decoder.decode(readOutputBytes()));
  if (rc !== 0) throw new Error(meta.error || "Failed to parse card pack");
  currentMeta = meta;
  nCards = meta.n_cards;

  // Unlock interactive light-mode immediately (~250ms), and schedule full TF-IDF/BM25 build
  // in the background so both deck and standalone search sessions warm cleanly without stalling.
  self.postMessage({ type: "pack_ready", manifest, meta });
  scheduleFullIndexBuild(1800);
}

function scheduleFullIndexBuild(delayMs = 1500) {
  if (!wasm || indexBuilt || indexTimer) return;
  indexTimer = setTimeout(() => {
    indexTimer = null;
    buildFullIndexBackground();
  }, delayMs);
}

async function buildFullIndexBackground() {
  if (!wasm || indexBuilt || !currentManifest || !currentMeta) return;
  try {
    const t0 = performance.now();
    const brc = wasm.build_index();
    const stats = JSON.parse(decoder.decode(readOutputBytes()));
    if (brc !== 0) throw new Error(stats.error || "Failed to build search index");
    stats.build_ms = Math.round(performance.now() - t0);
    indexBuilt = true;

    // Prune any orphaned SVD/Potion/old Synergy or Combo files from previous deploys
    const synFile = currentManifest.models && currentManifest.models.synergy ? currentManifest.models.synergy.file : "";
    const comboFile = currentManifest.combos ? currentManifest.combos.file : "";
    await Promise.all([
      pruneOldCache(MODEL_CACHE_NAME, synFile),
      pruneOldCache(COMBO_CACHE_NAME, comboFile),
    ]);

    self.postMessage({ type: "ready", manifest: currentManifest, meta: currentMeta, stats });
  } catch (err) {
    // Non-fatal: zero-build light mode keeps serving all queries cleanly
    self.postMessage({
      type: "ready",
      manifest: currentManifest,
      meta: currentMeta,
      stats: { light_only: true, error: String(err && err.message ? err.message : err) },
    });
  }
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

  if (msg.type === "load_synergy") {
    ensureSynergyLoaded().finally(() => scheduleFullIndexBuild(1200));
    return;
  }

  if (msg.type === "ensure_combos") {
    try {
      const info = await ensureCombosLoaded();
      self.postMessage({ type: "combos_ready", id: msg.id, info });
    } catch (err) {
      self.postMessage({
        type: "combos_error",
        id: msg.id,
        error: String(err && err.message ? err.message : err),
      });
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
    if (
      (op === "discover" || op === "deck_cuts" || op === "build_skeleton") &&
      currentManifest &&
      currentManifest.models &&
      currentManifest.models.synergy &&
      typeof currentManifest.models.synergy.beta_k === "number"
    ) {
      if (op === "build_skeleton") req.beta_k = currentManifest.models.synergy.beta_k;
      else req.synergy_beta_k = currentManifest.models.synergy.beta_k;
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
