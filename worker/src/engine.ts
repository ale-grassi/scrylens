/**
 * In-isolate Rust WASM runtime for the ScryLens Cloudflare Worker AI Gateway.
 *
 * Loads `manifest.json`, `pack-*.bin.gz`, `synergy-*.bin.gz`, and `combos-*.bin.gz`
 * from the static ScryLens GitHub Pages bundle (or a custom local loader in tests)
 * into a single `scrylens_wasm.wasm` instance.
 *
 * Memory design (stays comfortably inside Cloudflare Workers' 128 MB isolate cap):
 *   - Pack + 130k Spellbook combos alone: ~25.5 MiB WASM linear memory (card/gaps/combos/tags run here!)
 *   - Full lazy SearchIndex (Apriori + u16 postings) + ScryLens v4: ~74-82 MiB WASM linear memory.
 */

export interface SiteManifest {
  format: string;
  version: number;
  built_at: string;
  oracle_updated_at?: string | null;
  card_keys_sha12?: string;
  n_cards: number;
  n_tags: number;
  n_game_changers: number;
  n_nonlegal: number;
  pack_file: string;
  pack_sha256_12?: string;
  models?: {
    synergy?: {
      file: string;
      sha256_12?: string;
      dim?: number;
      version?: number;
      set_tx_v4?: boolean;
      b2_attn4?: boolean;
      beta_k?: number;
    };
  };
  combos?: {
    file: string;
    sha256_12?: string;
    n_variants?: number;
    snapshot_date?: string;
  };
}

interface WasmExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  out_ptr(): number;
  out_len(): number;
  load_pack(ptr: number, len: number): number;
  build_index(): number;
  set_mask(ptr: number, len: number): number;
  get_oracles(): number;
  load_synergy_owned(ptr: number, len: number): number;
  load_combos_owned(ptr: number, len: number): number;
  model_status(): number;
  find(ptr: number, len: number): number;
  discover(ptr: number, len: number): number;
  similar(ptr: number, len: number): number;
  gaps(ptr: number, len: number): number;
  check_combos(ptr: number, len: number): number;
  deck_cuts(ptr: number, len: number): number;
  build_skeleton(ptr: number, len: number): number;
  discover_commanders(ptr: number, len: number): number;
  tags(ptr: number, len: number): number;
  card_detail(ptr: number, len: number): number;
}

export interface DataFetcher {
  fetchJson<T>(relativePath: string): Promise<T>;
  fetchBytes(relativePath: string): Promise<Uint8Array>;
}

export class EngineError extends Error {
  public readonly status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = "EngineError";
    this.status = status;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const USER_AGENT = "scrylens-mcp-worker/0.4 (+https://scrylens.agras.si)";
const MAX_REGEX_LEN = 120;
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_TOTAL_VARIABLE_QUANTIFIERS = 3;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_ASSET_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const PARTIAL_RETRY_BACKOFF_MS = 60_000;
const STALE_REFRESH_BACKOFF_MS = 5 * 60_000;
const BACKREF_OR_LOOKAROUND_RE = /\\[1-9]|\(\?(?:P=|[=!<])/;

export function createHttpFetcher(baseUrl: string): DataFetcher {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  return {
    async fetchJson<T>(relativePath: string): Promise<T> {
      const url = `${cleanBase}/${relativePath.replace(/^\/+/, "")}`;
      const resp = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        cf: {
          cacheTtlByStatus: { "200-299": 300, "404": 30, "500-599": 0 },
        } as RequestInitCfProperties,
      } as RequestInit);
      if (!resp.ok) {
        throw new EngineError(`HTTP ${resp.status} fetching ${url}`, 503);
      }
      return (await resp.json()) as T;
    },
    async fetchBytes(relativePath: string): Promise<Uint8Array> {
      const url = `${cleanBase}/${relativePath.replace(/^\/+/, "")}`;
      const resp = await fetch(url, {
        headers: { "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        cf: {
          cacheTtlByStatus: { "200-299": 86400, "404": 30, "500-599": 0 },
        } as RequestInitCfProperties,
      } as RequestInit);
      if (!resp.ok) {
        throw new EngineError(`HTTP ${resp.status} fetching ${url}`, 503);
      }
      return new Uint8Array(await resp.arrayBuffer());
    },
  };
}

async function gunzipBytes(gzBytes: Uint8Array, maxOutBytes = MAX_ASSET_DECOMPRESSED_BYTES): Promise<Uint8Array> {
  // Handle already-decoded payloads transparently if an upstream proxy stripped Content-Encoding
  if (gzBytes.length >= 2 && !(gzBytes[0] === 0x1f && gzBytes[1] === 0x8b)) {
    if (gzBytes.byteLength > maxOutBytes) {
      throw new EngineError("Asset exceeds decompressed size budget", 502);
    }
    return gzBytes;
  }
  const ds = new DecompressionStream("gzip");
  const stream = new Response(gzBytes as unknown as BodyInit).body;
  if (!stream) throw new EngineError("Empty gzip stream", 502);
  const reader = stream.pipeThrough(ds).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxOutBytes) {
      await reader.cancel();
      throw new EngineError("Decompressed asset exceeds memory safety budget", 502);
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return merged;
}

/**
 * Reject ReDoS-prone regexes (hardened per Opus 5.6 1.3):
 * - Disallows lookarounds & backreferences
 * - Propagates both quantifiers (`*`, `+`, `?`, `{`) AND alternations (`|`) up through nested groups
 * - Caps total unbounded quantifiers (`*`, `+`, `{m,}`) and total length
 */
export function validateSafeRegex(pattern: string): void {
  if (pattern.length > MAX_REGEX_LEN) {
    throw new EngineError(`oracle_regex exceeds ${MAX_REGEX_LEN}-char safety limit; prefer Scryfall tags instead.`, 400);
  }
  if (BACKREF_OR_LOOKAROUND_RE.test(pattern)) {
    throw new EngineError("Unsafe oracle_regex (lookarounds/backreferences are disallowed); use simpler fragments or tags.", 400);
  }
  const stack: Array<[boolean, boolean]> = [];
  let inClass = false;
  let unboundedCount = 0;
  let variableQuantCount = 0;
  const bumpVarQuant = () => {
    variableQuantCount++;
    if (variableQuantCount > MAX_TOTAL_VARIABLE_QUANTIFIERS) {
      throw new EngineError(
        `Unsafe oracle_regex (at most ${MAX_TOTAL_VARIABLE_QUANTIFIERS} variable quantifiers allowed); use simpler fragments or tags.`,
        400
      );
    }
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      stack.push([false, false]);
      continue;
    }
    if (ch === ")") {
      const [hadQ, hadAlt] = stack.pop() || [false, false];
      const nxt = i + 1 < pattern.length ? pattern[i + 1] : "";
      const isQ = nxt === "*" || nxt === "+" || nxt === "?" || nxt === "{";
      if (isQ && (hadQ || hadAlt)) {
        throw new EngineError(
          "Unsafe oracle_regex (nested quantifiers or quantified alternations disallowed to prevent ReDoS); use simpler fragments or tags.",
          400
        );
      }
      if (stack.length > 0) {
        if (hadQ || isQ) stack[stack.length - 1][0] = true;
        if (hadAlt) stack[stack.length - 1][1] = true;
      }
      continue;
    }
    if (ch === "*" || ch === "+") {
      unboundedCount++;
      if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
        throw new EngineError(
          `Unsafe oracle_regex (at most ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers allowed); use simpler fragments or tags.`,
          400
        );
      }
      bumpVarQuant();
      if (stack.length > 0) stack[stack.length - 1][0] = true;
    } else if (ch === "?" || ch === "{") {
      if (ch === "?") {
        const prev = i > 0 ? pattern[i - 1] : "";
        if (prev !== "*" && prev !== "+" && prev !== "}" && prev !== "?") {
          bumpVarQuant();
        }
      } else {
        const close = pattern.indexOf("}", i + 1);
        if (close > i) {
          const inner = pattern.slice(i + 1, close);
          if (inner.includes(",") && !/^\d+,\d+$/.test(inner)) {
            unboundedCount++;
            if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
              throw new EngineError(
                `Unsafe oracle_regex (at most ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers allowed); use simpler fragments or tags.`,
                400
              );
            }
          }
          const parts = inner.split(",").map((x) => Number(x.trim()));
          if (parts.some((n) => Number.isFinite(n) && n > 12)) {
            throw new EngineError("Unsafe oracle_regex (brace quantifier limit is 12); use simpler fragments or tags.", 400);
          }
          if (inner.includes(",") && (parts.length < 2 || parts[0] !== parts[1])) {
            bumpVarQuant();
          }
        }
      }
      if (stack.length > 0) stack[stack.length - 1][0] = true;
    } else if (ch === "|" && stack.length > 0) {
      stack[stack.length - 1][1] = true;
    }
  }
}

export class ScrylensWasmEngine {
  private readonly wasmModule: WebAssembly.Module;
  private readonly fetcher: DataFetcher;
  private readonly ttlMs: number;

  private wasm: WasmExports | null = null;
  private manifest: SiteManifest | null = null;
  private loadedFingerprint = "";
  private lastCheckedAt = 0;
  private nextRetryAt = 0;
  private loadPromise: Promise<void> | null = null;
  private oracles: string[] | null = null;
  private nCards = 0;
  private combosLoaded = false;
  private combosError: string | null = null;
  private combosInfo: Record<string, unknown> | null = null;
  private synergyLoaded = false;
  private synergyError: string | null = null;
  private modelStatus: Record<string, unknown> = {};

  constructor(wasmModule: WebAssembly.Module, fetcher: DataFetcher, ttlMs = 6 * 3600 * 1000) {
    this.wasmModule = wasmModule;
    this.fetcher = fetcher;
    this.ttlMs = Math.max(60_000, ttlMs);
  }

  public isLoaded(): boolean {
    return this.wasm !== null && this.manifest !== null;
  }

  public getWasmMemoryMb(): number {
    if (!this.wasm) return 0;
    return Math.round((this.wasm.memory.buffer.byteLength / (1024 * 1024)) * 100) / 100;
  }

  public getStatus(): Record<string, unknown> {
    return {
      ready: this.isLoaded(),
      n_cards: this.manifest?.n_cards ?? 0,
      n_tags: this.manifest?.n_tags ?? 0,
      n_game_changers: this.manifest?.n_game_changers ?? 0,
      built_at: this.manifest?.built_at ?? null,
      oracle_updated_at: this.manifest?.oracle_updated_at ?? null,
      pack_sha256_12: this.manifest?.pack_sha256_12 ?? null,
      synergy_loaded: this.synergyLoaded,
      synergy_error: this.synergyError,
      models: this.modelStatus,
      combos_loaded: this.combosLoaded,
      combos_error: this.combosError,
      combos: this.combosInfo,
      wasm_memory_mb: this.getWasmMemoryMb(),
    };
  }

  public async ensureReady(waitUntil?: (p: Promise<unknown>) => void): Promise<void> {
    const now = Date.now();
    const isFresh = this.wasm && this.manifest && now - this.lastCheckedAt < this.ttlMs;
    const partialReadyToRetry = this.nextRetryAt > 0 && now >= this.nextRetryAt;
    if (isFresh && !partialReadyToRetry) {
      return;
    }
    if (this.loadPromise) {
      return this.loadPromise;
    }
    const p = this.loadOrRefresh(now);
    this.loadPromise = p;
    if (waitUntil) {
      waitUntil(p.catch(() => undefined));
    }
    try {
      await p;
    } finally {
      if (this.loadPromise === p) {
        this.loadPromise = null;
      }
    }
  }

  private resetAfterTrap(): void {
    this.wasm = null;
    this.oracles = null;
    this.loadedFingerprint = "";
    this.lastCheckedAt = 0;
    this.nextRetryAt = 0;
    this.synergyLoaded = false;
    this.combosLoaded = false;
  }

  private async loadOrRefresh(now: number): Promise<void> {
    let manifest: SiteManifest;
    try {
      manifest = await this.fetcher.fetchJson<SiteManifest>("manifest.json");
    } catch (err) {
      // Keep serving the existing healthy engine if a periodic TTL refresh fails transiently (Opus 1.4)
      if (this.wasm && this.manifest) {
        this.lastCheckedAt = now - this.ttlMs + STALE_REFRESH_BACKOFF_MS;
        return;
      }
      throw err instanceof EngineError ? err : new EngineError(String((err as Error)?.message || err), 503);
    }

    if (!manifest.pack_file) {
      throw new EngineError("manifest.json is missing pack_file", 503);
    }
    const fp = `${manifest.pack_file}|${manifest.models?.synergy?.file ?? ""}|${manifest.combos?.file ?? ""}`;
    const wantSynergy = Boolean(manifest.models?.synergy?.file);
    const wantCombos = Boolean(manifest.combos?.file);
    const allLoaded = (!wantSynergy || this.synergyLoaded) && (!wantCombos || this.combosLoaded);

    if (this.wasm && fp === this.loadedFingerprint && allLoaded) {
      this.manifest = manifest;
      this.lastCheckedAt = now;
      this.nextRetryAt = 0;
      return;
    }

    // If pack itself is unchanged and only an optional asset failed previously, retry just the missing asset(s)!
    const packChanged = !this.wasm || this.manifest?.pack_file !== manifest.pack_file;
    if (packChanged) {
      // Fetch & decompress the new pack BEFORE dropping a healthy warm WASM instance (Opus P2 #6)
      let packRaw: Uint8Array;
      try {
        const packGz = await this.fetcher.fetchBytes(manifest.pack_file);
        packRaw = await gunzipBytes(packGz);
      } catch (err) {
        if (this.wasm && this.manifest) {
          this.lastCheckedAt = now - this.ttlMs + STALE_REFRESH_BACKOFF_MS;
          return;
        }
        throw err instanceof EngineError ? err : new EngineError(String((err as Error)?.message || err), 503);
      }

      // Now drop prior WASM instance BEFORE instantiating a new one so two instances never overlap in 128 MB RAM (Opus 1.5)
      this.wasm = null;
      this.oracles = null;
      this.synergyLoaded = false;
      this.combosLoaded = false;
      this.combosInfo = null;

      const inst = await WebAssembly.instantiate(this.wasmModule, {});
      const exports = inst.exports as unknown as WasmExports;
      this.wasm = exports;

      const pPtr = this.writeBytes(packRaw);
      let rc = 1;
      try {
        rc = exports.load_pack(pPtr, packRaw.length);
      } finally {
        exports.dealloc(pPtr, packRaw.length);
      }
      const packMeta = this.readOutJson();
      if (rc !== 0) {
        this.resetAfterTrap();
        throw new EngineError(String(packMeta.error || "Failed to load SLPK pack"), 503);
      }
      this.nCards = Number(packMeta.n_cards || manifest.n_cards || 0);
    }

    // Load Synergy model if advertised and not yet loaded
    if (wantSynergy && !this.synergyLoaded) {
      try {
        const synGz = await this.fetcher.fetchBytes(manifest.models!.synergy!.file);
        const synRaw = await gunzipBytes(synGz);
        this.callOwned("load_synergy_owned", synRaw);
        this.synergyLoaded = true;
        this.synergyError = null;
      } catch (err) {
        this.synergyLoaded = false;
        this.synergyError = String((err as Error)?.message || err);
      }
    }

    // Load Spellbook combos if advertised and not yet loaded
    if (wantCombos && !this.combosLoaded) {
      try {
        const cGz = await this.fetcher.fetchBytes(manifest.combos!.file);
        const cRaw = await gunzipBytes(cGz);
        this.combosInfo = this.callOwned("load_combos_owned", cRaw);
        this.combosLoaded = true;
        this.combosError = null;
      } catch (err) {
        this.combosLoaded = false;
        this.combosError = String((err as Error)?.message || err);
      }
    }

    this.refreshModelStatus();
    this.manifest = manifest;
    this.lastCheckedAt = now;

    // Only finalize fingerprint when ALL advertised artifacts loaded cleanly; otherwise schedule retry (H9)
    const completeNow = (!wantSynergy || this.synergyLoaded) && (!wantCombos || this.combosLoaded);
    if (completeNow) {
      this.loadedFingerprint = fp;
      this.nextRetryAt = 0;
    } else {
      this.loadedFingerprint = "";
      this.nextRetryAt = now + PARTIAL_RETRY_BACKOFF_MS;
    }
  }

  private refreshModelStatus(): void {
    const w = this.requireWasm();
    w.model_status();
    this.modelStatus = this.readOutJson();
  }

  private writeBytes(bytes: Uint8Array): number {
    const w = this.requireWasm();
    const ptr = w.alloc(bytes.length);
    new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes);
    return ptr;
  }

  private readOutBytes(): Uint8Array {
    const w = this.requireWasm();
    const ptr = w.out_ptr();
    const len = w.out_len();
    return new Uint8Array(w.memory.buffer, ptr, len).slice();
  }

  private readOutJson(): Record<string, unknown> {
    return JSON.parse(decoder.decode(this.readOutBytes())) as Record<string, unknown>;
  }

  private requireWasm(): WasmExports {
    if (!this.wasm) throw new EngineError("WASM engine is not initialized", 503);
    return this.wasm;
  }

  private callOwned(fnName: "load_synergy_owned" | "load_combos_owned", bytes: Uint8Array): Record<string, unknown> {
    const w = this.requireWasm();
    try {
      const ptr = this.writeBytes(bytes);
      const rc = w[fnName](ptr, bytes.length);
      const out = this.readOutJson();
      if (rc !== 0) {
        throw new EngineError(String(out.error || `WASM ${fnName} failed`), 503);
      }
      return out;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this.resetAfterTrap();
        throw new EngineError(`WASM runtime trap during ${fnName}: ${err.message}`, 503);
      }
      throw err;
    }
  }

  private callJson<T = Record<string, unknown>>(
    fnName:
      | "find"
      | "discover"
      | "similar"
      | "gaps"
      | "check_combos"
      | "deck_cuts"
      | "build_skeleton"
      | "discover_commanders"
      | "tags"
      | "card_detail",
    payload: Record<string, unknown>
  ): T {
    const w = this.requireWasm();
    const input = encoder.encode(JSON.stringify(payload));
    let ptr = 0;
    try {
      ptr = this.writeBytes(input);
      const rc = w[fnName](ptr, input.length);
      w.dealloc(ptr, input.length);
      ptr = 0;
      const out = this.readOutJson();
      if (rc !== 0) {
        const msg = String(out.error || `WASM ${fnName} failed`);
        const isNotFound = fnName === "card_detail" && /not found/i.test(msg);
        throw new EngineError(msg, isNotFound ? 404 : 400);
      }
      if (fnName === "discover" || fnName === "similar") {
        this.refreshModelStatus();
      }
      return out as T;
    } catch (err) {
      if (ptr !== 0 && this.wasm) {
        try {
          this.wasm.dealloc(ptr, input.length);
        } catch {
          // ignore if memory trapped
        }
      }
      if (err instanceof WebAssembly.RuntimeError) {
        this.resetAfterTrap();
        throw new EngineError(`WASM runtime trap during ${fnName}; isolate reset.`, 503);
      }
      throw err;
    }
  }

  private applyOracleRegexMask(pattern?: string): boolean {
    const w = this.requireWasm();
    const clean = (pattern || "").trim();
    if (!clean) {
      const ptr = w.alloc(1);
      try {
        w.set_mask(ptr, 0);
      } finally {
        w.dealloc(ptr, 1);
      }
      return false;
    }
    validateSafeRegex(clean);
    if (!this.oracles) {
      if (w.get_oracles() !== 0) {
        throw new EngineError("Failed to read card oracle texts for regex filter", 500);
      }
      this.oracles = decoder.decode(this.readOutBytes()).split("\x1e");
    }
    let rx: RegExp;
    try {
      rx = new RegExp(clean, "i");
    } catch (err) {
      throw new EngineError(`Invalid oracle_regex: ${String((err as Error).message || err)}`, 400);
    }
    const byteLen = Math.ceil(this.nCards / 8);
    const bits = new Uint8Array(byteLen);
    const limit = Math.min(this.nCards, this.oracles.length);
    for (let i = 0; i < limit; i++) {
      if (rx.test(this.oracles[i])) {
        bits[i >> 3] |= 1 << (i & 7);
      }
    }
    const ptr = this.writeBytes(bits);
    try {
      w.set_mask(ptr, bits.length);
    } finally {
      w.dealloc(ptr, bits.length);
    }
    return true;
  }

  public async discover(
    req: Record<string, unknown>,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    const payload = { ...req };
    // Always enforce requested structured filters (`tags`, `ci`, `mv_max`, etc.) by default (H8)
    if (payload.strict_structured === undefined) {
      payload.strict_structured = true;
    }
    const hasRx = this.applyOracleRegexMask(typeof payload.oracle_regex === "string" ? payload.oracle_regex : undefined);
    delete payload.oracle_regex;
    if (hasRx) payload.use_js_mask = true;
    const betaK = this.manifest?.models?.synergy?.beta_k;
    if (typeof betaK === "number" && payload.synergy_beta_k === undefined) {
      payload.synergy_beta_k = betaK;
    }
    const hasRankChannel = Boolean(
      (typeof payload.concept === "string" && payload.concept.trim()) ||
        (Array.isArray(payload.tags) && payload.tags.length > 0) ||
        (Array.isArray(payload.any_tags) && payload.any_tags.length > 0) ||
        (Array.isArray(payload.like) && payload.like.length > 0) ||
        (typeof payload.for_deck_text === "string" && payload.for_deck_text.trim()) ||
        (Array.isArray(payload.edhrec) && payload.edhrec.length > 0)
    );
    return this.callJson(hasRankChannel ? "discover" : "find", payload);
  }

  public async find(
    req: Record<string, unknown>,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    const payload = { ...req };
    const hasRx = this.applyOracleRegexMask(typeof payload.oracle_regex === "string" ? payload.oracle_regex : undefined);
    delete payload.oracle_regex;
    if (hasRx) payload.use_js_mask = true;
    return this.callJson("find", payload);
  }

  public async similar(
    req: Record<string, unknown>,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    const payload = { ...req };
    this.applyOracleRegexMask(undefined);
    return this.callJson("similar", payload);
  }

  public async gaps(deckText: string, waitUntil?: (p: Promise<unknown>) => void): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    // Rust WASM gaps() directly runs the unified untruncated December 14, 2026 Bracket + Spellbook combo check (H4/H5)!
    return this.callJson("gaps", { deck: deckText });
  }

  public async checkCombos(
    deckText: string,
    limit = 30,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    if (!this.combosLoaded) {
      throw new EngineError("Commander Spellbook combo pack is currently unavailable.", 503);
    }
    return this.callJson("check_combos", { deck: deckText, limit });
  }

  public async deckCuts(
    deckText: string,
    limit = 12,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    const payload: Record<string, unknown> = { deck: deckText, limit };
    const betaK = this.manifest?.models?.synergy?.beta_k;
    if (typeof betaK === "number") {
      payload.synergy_beta_k = betaK;
    }
    return this.callJson("deck_cuts", payload);
  }

  public async buildSkeleton(
    req: {
      commanders: string[];
      budget_eur?: number;
      budget_usd?: number;
      no_gc?: boolean;
      theme?: string;
      beta_k?: number;
    },
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    const payload: Record<string, unknown> = { ...req };
    const betaK = this.manifest?.models?.synergy?.beta_k;
    if (typeof betaK === "number" && payload.beta_k === undefined) {
      payload.beta_k = betaK;
    }
    return this.callJson("build_skeleton", payload);
  }

  public async discoverCommanders(
    req: {
      decks?: string[];
      favorite_commanders?: string[];
      vibe_tags?: string[];
      exclude_commanders?: string[];
      lane?: string;
      seed?: number;
      limit?: number;
    },
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    return this.callJson("discover_commanders", req as Record<string, unknown>);
  }

  public async tags(
    query = "",
    limit = 25,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<unknown[]> {
    await this.ensureReady(waitUntil);
    return this.callJson<unknown[]>("tags", { query, limit });
  }

  public async cardDetail(
    card: string,
    waitUntil?: (p: Promise<unknown>) => void
  ): Promise<Record<string, unknown>> {
    await this.ensureReady(waitUntil);
    return this.callJson("card_detail", { card });
  }
}
