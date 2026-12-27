// Web Worker running the `scrylens_wasm` linear-memory engine, Cache API pack loader,
// and opt-in async model loader (`SVD-192` + `Potion-32M` with pure-JS WordPiece tokenization).
const PACK_CACHE_NAME = "scrylens-packs-v1";
const MODEL_CACHE_NAME = "scrylens-models-v1";
const COMBO_CACHE_NAME = "scrylens-combos-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let wasm = null;
let currentManifest = null;
let oracles = [];
let nCards = 0;

// Optional Potion-32M WordPiece tokenizer state (loaded on opt-in only)
let potionVocab = null;
let potionUnkId = 1;
let potionLoaded = false;

// Lazy on-demand local Commander Spellbook combo pack state (0 bytes on cold boot)
let combosLoaded = false;
let combosLoadPromise = null;

// Per-model concurrency & cancellation guards
const modelLoadGen = { synergy: 0, svd: 0, potion: 0 };
const modelAborts = { synergy: null, svd: null, potion: null };

const CTRL_RE = /[\p{Cc}\p{Cf}]/u;
const SPACE_SEP_RE = /\p{Zs}/u;
const COMBINING_RE = /\p{Mn}/gu;
const PUNCT_RE = /\p{P}/u;

function isCjk(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b73f) ||
    (cp >= 0x2b740 && cp <= 0x2b81f) ||
    (cp >= 0x2b820 && cp <= 0x2ceaf) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x2f800 && cp <= 0x2fa1f)
  );
}

function isBertPunct(ch) {
  const cp = ch.codePointAt(0);
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true;
  }
  return PUNCT_RE.test(ch);
}

/**
 * Pure-JS mirror of Hugging Face `BertNormalizer` + `BertPreTokenizer` + `WordPiece`
 * for `minishlab/potion-retrieval-32M` (no `[CLS]`/`[SEP]`, drops `[UNK]` before pooling).
 */
function tokenizeWordPiece(text) {
  if (!potionVocab || !text || !text.trim()) return [];
  const cleaned = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === 0 || cp === 0xfffd || CTRL_RE.test(ch)) {
      if (ch === "\t" || ch === "\n" || ch === "\r") cleaned.push(" ");
      continue;
    }
    if (SPACE_SEP_RE.test(ch)) {
      cleaned.push(" ");
      continue;
    }
    if (isCjk(cp)) {
      cleaned.push(" ", ch, " ");
    } else {
      cleaned.push(ch);
    }
  }
  const norm = cleaned.join("").toLowerCase().normalize("NFD").replace(COMBINING_RE, "");

  const words = [];
  let cur = "";
  for (const ch of norm) {
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      if (cur) {
        words.push(cur);
        cur = "";
      }
    } else if (isBertPunct(ch)) {
      if (cur) {
        words.push(cur);
        cur = "";
      }
      words.push(ch);
    } else {
      cur += ch;
    }
  }
  if (cur) words.push(cur);

  const ids = [];
  for (const word of words) {
    const chars = Array.from(word);
    if (chars.length > 100) continue;
    let start = 0;
    const subIds = [];
    let bad = false;
    while (start < chars.length) {
      let end = chars.length;
      let found = undefined;
      while (start < end) {
        const piece = (start > 0 ? "##" : "") + chars.slice(start, end).join("");
        const tid = potionVocab.get(piece);
        if (tid !== undefined) {
          found = tid;
          break;
        }
        end -= 1;
      }
      if (found === undefined) {
        bad = true;
        break;
      }
      subIds.push(found);
      start = end;
    }
    if (!bad) {
      for (const tid of subIds) {
        if (tid !== potionUnkId) ids.push(tid);
      }
    }
  }
  return ids;
}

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

async function fetchCachedPack(packFile) {
  const url = new URL(`./${packFile}`, self.location.href).href;
  let resp = null;
  if ("caches" in self) {
    try {
      const cache = await caches.open(PACK_CACHE_NAME);
      resp = await cache.match(url);
      if (!resp) {
        const fetched = await fetch(url);
        if (!fetched.ok) throw new Error(`HTTP ${fetched.status} fetching ${packFile}`);
        await cache.put(url, fetched.clone());
        // Prune older pack versions (models live in a separate cache store!)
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

  const ds = new DecompressionStream("gzip");
  const decompressed = new Response(resp.body.pipeThrough(ds));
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

async function inspectCachedModels(manifest) {
  const info = { synergy: false, svd: false, potion: false, cachedBytes: 0 };
  if (!("caches" in self)) return info;
  try {
    if (!(await caches.has(MODEL_CACHE_NAME))) return info;
    const cache = await caches.open(MODEL_CACHE_NAME);
    const mSpec = (manifest && manifest.models) || {};
    const validFiles = new Set();
    if (mSpec.synergy && mSpec.synergy.file) validFiles.add(mSpec.synergy.file);
    if (mSpec.svd && mSpec.svd.file) validFiles.add(mSpec.svd.file);
    if (mSpec.potion && mSpec.potion.cards_file) validFiles.add(mSpec.potion.cards_file);
    if (mSpec.potion && mSpec.potion.tokens_file) validFiles.add(mSpec.potion.tokens_file);

    // Prune orphaned model files from previous deploys so stale bytes never linger on disk
    const keys = await cache.keys();
    let remaining = 0;
    const present = new Set();
    for (const k of keys) {
      const base = new URL(k.url).pathname.split("/").pop() || "";
      if (!validFiles.has(base)) {
        await cache.delete(k);
        continue;
      }
      remaining += 1;
      present.add(base);
    }
    if (remaining === 0) {
      await caches.delete(MODEL_CACHE_NAME);
      return info;
    }

    if (mSpec.synergy && mSpec.synergy.file && present.has(mSpec.synergy.file)) {
      info.synergy = true;
      info.cachedBytes += Number(mSpec.synergy.gzip_bytes || 0);
    }
    if (mSpec.svd && mSpec.svd.file && present.has(mSpec.svd.file)) {
      info.svd = true;
      info.cachedBytes += Number(mSpec.svd.gzip_bytes || 0);
    }
    if (mSpec.potion && mSpec.potion.cards_file && mSpec.potion.tokens_file) {
      const hasC = present.has(mSpec.potion.cards_file);
      const hasT = present.has(mSpec.potion.tokens_file);
      if (hasC) info.cachedBytes += Number(mSpec.potion.cards_gzip_bytes || 0);
      if (hasT) info.cachedBytes += Number(mSpec.potion.tokens_gzip_bytes || 0);
      if (hasC && hasT) info.potion = true;
    }
  } catch {
    // ignore cache inspection failures (e.g. private browsing restrictions)
  }
  return info;
}

async function fetchModelGzipBytes(filename, prefix, expectedGzipBytes, expectedSha12, signal, onChunk) {
  const url = new URL(`./${filename}`, self.location.href).href;
  let cache = null;
  if ("caches" in self) {
    try {
      cache = await caches.open(MODEL_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) {
        const gz = new Uint8Array(await cached.arrayBuffer());
        if (gz.byteLength > 0) {
          const gotHash = expectedSha12 ? await sha256Hex12(gz) : null;
          if (!expectedSha12 || !gotHash || gotHash === expectedSha12) {
            onChunk(gz.byteLength, gz.byteLength, true);
            return { gz, fromCache: true };
          }
        }
        await cache.delete(url);
      }
    } catch {
      cache = null;
    }
  }

  const resp = await fetch(url, { signal });
  if (resp.status === 404) {
    try {
      const mResp = await fetch("./manifest.json", { cache: "no-cache", signal });
      if (mResp.ok) {
        const fresh = await mResp.json();
        if (
          !currentManifest ||
          fresh.pack_file !== currentManifest.pack_file ||
          JSON.stringify(fresh.models || {}) !== JSON.stringify(currentManifest.models || {})
        ) {
          const err = new Error(
            "A newer card pack was deployed while this tab was open — reload the page to download models."
          );
          err.staleManifest = true;
          throw err;
        }
      }
    } catch (e) {
      if (e && e.staleManifest) throw e;
    }
    throw new Error(`HTTP 404 fetching ${filename}`);
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${filename}`);
  }

  const headerLen = Number(resp.headers.get("content-length") || 0);
  const total = headerLen > 0 ? headerLen : Number(expectedGzipBytes || 0);

  let gz;
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastEmit = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      const now = performance.now();
      if (now - lastEmit >= 75) {
        onChunk(loaded, Math.max(total, loaded), false);
        lastEmit = now;
      }
    }
    onChunk(loaded, Math.max(total, loaded), false);
    gz = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) {
      gz.set(c, off);
      off += c.byteLength;
    }
  } else {
    gz = new Uint8Array(await resp.arrayBuffer());
    onChunk(gz.byteLength, Math.max(total, gz.byteLength), false);
  }

  // Validate SHA-256 prefix before caching so corrupt downloads never poison the browser cache
  if (expectedSha12) {
    const gotHash = await sha256Hex12(gz);
    if (gotHash && gotHash !== expectedSha12) {
      throw new Error(`Integrity check failed for ${filename} (expected ${expectedSha12}, got ${gotHash})`);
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
      // Prune stale versions of the SAME file prefix only (keep other models intact!)
      const keys = await cache.keys();
      for (const k of keys) {
        if (k.url === url) continue;
        const base = new URL(k.url).pathname.split("/").pop() || "";
        if (base.startsWith(prefix)) {
          await cache.delete(k);
        }
      }
    } catch {
      // ignore storage quota errors; model still loads into WASM for this session
    }
  }
  return { gz, fromCache: false };
}

async function pruneStaleCombosCache(manifest) {
  if (!("caches" in self)) return;
  try {
    if (!(await caches.has(COMBO_CACHE_NAME))) return;
    const cache = await caches.open(COMBO_CACHE_NAME);
    const curFile = manifest && manifest.combos && manifest.combos.file ? manifest.combos.file : "";
    const keys = await cache.keys();
    let remaining = 0;
    for (const k of keys) {
      const base = new URL(k.url).pathname.split("/").pop() || "";
      if (!curFile || base !== curFile) {
        await cache.delete(k);
      } else {
        remaining += 1;
      }
    }
    if (remaining === 0) {
      await caches.delete(COMBO_CACHE_NAME);
    }
  } catch {
    // ignore storage errors
  }
}

async function fetchComboGzipBytes(filename, expectedSha12) {
  const url = new URL(`./${filename}`, self.location.href).href;
  let cache = null;
  if ("caches" in self) {
    try {
      cache = await caches.open(COMBO_CACHE_NAME);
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
  if (resp.status === 404) {
    try {
      const mResp = await fetch("./manifest.json", { cache: "no-cache" });
      if (mResp.ok) {
        const fresh = await mResp.json();
        if (
          !currentManifest ||
          fresh.pack_file !== currentManifest.pack_file ||
          JSON.stringify(fresh.combos || {}) !== JSON.stringify(currentManifest.combos || {})
        ) {
          const err = new Error(
            "A newer card pack was deployed while this tab was open — reload the page to check combos."
          );
          err.staleManifest = true;
          throw err;
        }
      }
    } catch (e) {
      if (e && e.staleManifest) throw e;
    }
    throw new Error(`HTTP 404 fetching ${filename}`);
  }
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${filename}`);
  }
  const gz = new Uint8Array(await resp.arrayBuffer());
  if (expectedSha12) {
    const gotHash = await sha256Hex12(gz);
    if (gotHash && gotHash !== expectedSha12) {
      throw new Error(`Integrity check failed for ${filename} (expected ${expectedSha12}, got ${gotHash})`);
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

async function ensureCombosLoaded() {
  if (combosLoaded) return true;
  if (combosLoadPromise) return combosLoadPromise;
  const spec = currentManifest && currentManifest.combos;
  if (!spec || !spec.file) {
    throw new Error("Local Commander Spellbook combo pack is not included in this build.");
  }
  combosLoadPromise = (async () => {
    const first = await fetchComboGzipBytes(spec.file, spec.sha256_12 || "");
    let raw;
    try {
      raw = await gunzipBytes(first.gz);
    } catch (err) {
      if (!first.fromCache) throw err;
      if ("caches" in self) {
        try {
          const cache = await caches.open(COMBO_CACHE_NAME);
          await cache.delete(new URL(`./${spec.file}`, self.location.href).href);
        } catch {
          // ignore
        }
      }
      const retry = await fetchComboGzipBytes(spec.file, spec.sha256_12 || "");
      raw = await gunzipBytes(retry.gz);
    }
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

async function fetchDecompressedModel(filename, prefix, expectedGzipBytes, expectedSha12, signal, onChunk) {
  const first = await fetchModelGzipBytes(filename, prefix, expectedGzipBytes, expectedSha12, signal, onChunk);
  try {
    const raw = await gunzipBytes(first.gz);
    return { raw, fromCache: first.fromCache };
  } catch (err) {
    if (!first.fromCache) throw err;
    // Cached copy was corrupt; evict and re-fetch cleanly once
    if ("caches" in self) {
      try {
        const cache = await caches.open(MODEL_CACHE_NAME);
        await cache.delete(new URL(`./${filename}`, self.location.href).href);
      } catch {
        // ignore
      }
    }
    const retry = await fetchModelGzipBytes(filename, prefix, expectedGzipBytes, expectedSha12, signal, onChunk);
    const raw = await gunzipBytes(retry.gz);
    return { raw, fromCache: false };
  }
}

function parseSlptAndExtractSlmv(slptBytes) {
  if (slptBytes.byteLength < 24) {
    throw new Error(`SLPT buffer too small (${slptBytes.byteLength} bytes)`);
  }
  const magic = decoder.decode(slptBytes.subarray(0, 4));
  if (magic !== "SLPT") {
    throw new Error(`Invalid SLPT magic header (${magic})`);
  }
  const dv = new DataView(slptBytes.buffer, slptBytes.byteOffset, slptBytes.byteLength);
  const version = dv.getUint32(4, true);
  if (version !== 1) {
    throw new Error(`Unsupported SLPT version ${version}`);
  }
  const nTokens = dv.getUint32(8, true);
  const unkId = dv.getUint32(16, true);
  const vocabBytesLen = dv.getUint32(20, true);
  const vocabEnd = 24 + vocabBytesLen;
  const slmvOffset = (vocabEnd + 3) & ~3;
  if (slmvOffset >= slptBytes.byteLength) {
    throw new Error("SLPT vocab section exceeds buffer length");
  }
  const vocabLines = decoder.decode(slptBytes.subarray(24, vocabEnd)).split("\n");
  if (vocabLines.length !== nTokens) {
    throw new Error(`SLPT vocab count mismatch (${vocabLines.length} vs ${nTokens})`);
  }
  const map = new Map();
  for (let i = 0; i < vocabLines.length; i++) {
    map.set(vocabLines[i], i);
  }
  return {
    vocab: map,
    unkId,
    slmvBytes: slptBytes.subarray(slmvOffset),
  };
}

async function handleLoadModel(model, autoRestored = false) {
  if (!wasm || !currentManifest) {
    throw new Error("Engine not ready yet");
  }
  const modelsMeta = currentManifest.models || {};
  if (model !== "synergy" && model !== "svd" && model !== "potion") {
    throw new Error(`Unknown model: ${model}`);
  }
  const spec = modelsMeta[model];
  if (!spec) {
    throw new Error(`Model '${model}' is not included in this build.`);
  }

  // Cancel any prior in-flight load of the same model and bump generation counter
  if (modelAborts[model]) {
    modelAborts[model].abort();
  }
  const gen = ++modelLoadGen[model];
  const ctrl = new AbortController();
  modelAborts[model] = ctrl;
  const t0 = performance.now();

  try {
    if (model === "synergy" || model === "svd") {
      const totalExp = Number(spec.gzip_bytes || 0);
      const filePrefix = model === "synergy" ? "synergy-" : "svd-";
      const wasmLoader = model === "synergy" ? "load_synergy_owned" : "load_svd_owned";
      self.postMessage({
        type: "model_progress",
        model,
        loaded: 0,
        total: totalExp,
        phase: "downloading",
        fromCache: false,
      });
      const { raw, fromCache } = await fetchDecompressedModel(
        spec.file,
        filePrefix,
        totalExp,
        spec.sha256_12 || "",
        ctrl.signal,
        (loaded, total, cached) => {
          if (gen !== modelLoadGen[model]) return;
          self.postMessage({
            type: "model_progress",
            model,
            loaded,
            total,
            phase: "downloading",
            fromCache: cached,
          });
        }
      );
      if (gen !== modelLoadGen[model]) return;
      self.postMessage({
        type: "model_progress",
        model,
        loaded: totalExp,
        total: totalExp,
        phase: "loading",
        fromCache,
      });
      const status = callOwned(wasmLoader, raw);
      if (gen !== modelLoadGen[model]) {
        callJson("unload_model", { model });
        return;
      }
      const cachedModels = await inspectCachedModels(currentManifest);
      if (gen !== modelLoadGen[model]) return;
      self.postMessage({
        type: "model_ready",
        model,
        status,
        fromCache,
        autoRestored,
        cachedModels,
        load_ms: Math.round(performance.now() - t0),
      });
    } else if (model === "potion") {
      const cardsExp = Number(spec.cards_gzip_bytes || 0);
      const toksExp = Number(spec.tokens_gzip_bytes || 0);
      const totalExp = cardsExp + toksExp;
      self.postMessage({
        type: "model_progress",
        model,
        loaded: 0,
        total: totalExp,
        phase: "downloading",
        fromCache: false,
      });

      const cardsRes = await fetchDecompressedModel(
        spec.cards_file,
        "potion-cards-",
        cardsExp,
        spec.cards_sha256_12 || "",
        ctrl.signal,
        (loaded, total, cached) => {
          if (gen !== modelLoadGen[model]) return;
          self.postMessage({
            type: "model_progress",
            model,
            loaded,
            total: Math.max(totalExp, total + toksExp),
            phase: "downloading",
            fromCache: cached,
          });
        }
      );
      if (gen !== modelLoadGen[model]) return;

      const toksRes = await fetchDecompressedModel(
        spec.tokens_file,
        "potion-tok-",
        toksExp,
        spec.tokens_sha256_12 || "",
        ctrl.signal,
        (loaded, total, cached) => {
          if (gen !== modelLoadGen[model]) return;
          self.postMessage({
            type: "model_progress",
            model,
            loaded: cardsExp + loaded,
            total: Math.max(totalExp, cardsExp + total),
            phase: "downloading",
            fromCache: cardsRes.fromCache && cached,
          });
        }
      );
      if (gen !== modelLoadGen[model]) return;

      const fromCache = cardsRes.fromCache && toksRes.fromCache;
      self.postMessage({
        type: "model_progress",
        model,
        loaded: totalExp,
        total: totalExp,
        phase: "loading",
        fromCache,
      });

      // Parse SLPT header & vocab BEFORE mutating WASM state so malformed tokens never leave half a model loaded
      const parsed = parseSlptAndExtractSlmv(toksRes.raw);
      callOwned("load_potion_cards_owned", cardsRes.raw);
      const status = callOwned("load_potion_tokens_owned", parsed.slmvBytes);
      if (gen !== modelLoadGen[model]) {
        callJson("unload_model", { model: "potion" });
        return;
      }
      potionVocab = parsed.vocab;
      potionUnkId = parsed.unkId;
      potionLoaded = Boolean(status.potion);

      const cachedModels = await inspectCachedModels(currentManifest);
      if (gen !== modelLoadGen[model]) return;
      self.postMessage({
        type: "model_ready",
        model,
        status,
        fromCache,
        autoRestored,
        cachedModels,
        load_ms: Math.round(performance.now() - t0),
      });
    }
  } catch (err) {
    if (model === "potion") {
      potionVocab = null;
      potionLoaded = false;
      if (wasm) {
        try {
          callJson("unload_model", { model: "potion" });
        } catch {
          // ignore cleanup failure
        }
      }
    }
    if (err && err.name === "AbortError") return;
    if (gen !== modelLoadGen[model]) return;
    self.postMessage({
      type: "model_error",
      model,
      error: String(err && err.message ? err.message : err),
      staleManifest: Boolean(err && err.staleManifest),
    });
  } finally {
    if (modelAborts[model] === ctrl) {
      modelAborts[model] = null;
    }
  }
}

function handleUnloadModel(model) {
  if (model === "synergy" || model === "svd" || model === "potion") {
    modelLoadGen[model] += 1;
    if (modelAborts[model]) {
      modelAborts[model].abort();
      modelAborts[model] = null;
    }
  } else {
    for (const k of ["synergy", "svd", "potion"]) {
      modelLoadGen[k] += 1;
      if (modelAborts[k]) {
        modelAborts[k].abort();
        modelAborts[k] = null;
      }
    }
  }
  if (model === "potion" || model === "all") {
    potionVocab = null;
    potionLoaded = false;
  }
  let status = { synergy: false, svd: false, potion: false, active: [] };
  if (wasm) {
    try {
      status = callJson("unload_model", { model });
    } catch {
      // ignore if engine isn't initialized yet
    }
  }
  self.postMessage({ type: "model_unloaded", model, status });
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
  currentManifest = manifest;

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
  potionVocab = null;
  potionLoaded = false;
  combosLoaded = false;
  combosLoadPromise = null;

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
  const cachedModels = await inspectCachedModels(manifest);
  await pruneStaleCombosCache(manifest);
  self.postMessage({ type: "ready", manifest, meta, stats, cachedModels });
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

  if (msg.type === "load_model") {
    handleLoadModel(msg.model, Boolean(msg.autoRestored));
    return;
  }

  if (msg.type === "unload_model") {
    handleUnloadModel(msg.model || "all");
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
        staleManifest: Boolean(err && err.staleManifest),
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
    if (op === "discover" && potionLoaded && potionVocab && typeof req.concept === "string" && req.concept.trim()) {
      const ids = tokenizeWordPiece(req.concept);
      if (ids.length > 0) {
        req.potion_token_ids = ids;
      }
    }
    if (op === "discover" && currentManifest && currentManifest.models && currentManifest.models.synergy && typeof currentManifest.models.synergy.beta_k === "number") {
      req.synergy_beta_k = currentManifest.models.synergy.beta_k;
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
