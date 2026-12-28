import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelId, PackMeta, SiteManifest, TagItem } from "@/lib/types";

const WORKER_TIMEOUT_MS = 12000;
const MAX_WORKER_RESTARTS = 3;
const ENABLED_MODELS_KEY = "scrylens-enabled-models-v1";

export type EngineStatus = "loading" | "indexing" | "ready" | "error";
export type ModelLoadState = "idle" | "downloading" | "loading" | "ready" | "error" | "unavailable";

export interface ModelRuntime {
  state: ModelLoadState;
  loadedBytes: number;
  totalBytes: number;
  fromCache: boolean;
  cachedOnDisk: boolean;
  error: string;
  staleManifest: boolean;
  loadMs?: number;
}

export interface ModelReadyEvent {
  model: ModelId;
  fromCache: boolean;
  autoRestored: boolean;
  loadMs: number;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function makeDefaultModelRuntime(): ModelRuntime {
  return {
    state: "idle",
    loadedBytes: 0,
    totalBytes: 0,
    fromCache: false,
    cachedOnDisk: false,
    error: "",
    staleManifest: false,
  };
}

const ALL_MODEL_IDS: readonly ModelId[] = ["synergy", "svd", "potion"];

function loadEnabledModelPrefs(): ModelId[] {
  try {
    const raw = localStorage.getItem(ENABLED_MODELS_KEY);
    // Default Deck Synergy AI (3 MB, cached permanently) ON for new users so deck recommendations are smart out of the box
    if (raw === null) return ["synergy"];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return ["synergy"];
    return parsed.filter((x): x is ModelId => x === "synergy" || x === "svd" || x === "potion");
  } catch {
    return ["synergy"];
  }
}

function saveEnabledModelPrefs(ids: ModelId[]) {
  try {
    const uniq = Array.from(new Set(ids));
    // Always persist explicit array (including "[]") so opting out of default Synergy AI stays off
    localStorage.setItem(ENABLED_MODELS_KEY, JSON.stringify(uniq));
  } catch {
    // ignore storage restrictions
  }
}

export function useScrylensWorker(options: { onModelReady?: (ev: ModelReadyEvent) => void } = {}) {
  const [status, setStatus] = useState<EngineStatus>("loading");
  const [statusText, setStatusText] = useState("Loading pack…");
  const [statusDetail, setStatusDetail] = useState("");
  const [meta, setMeta] = useState<PackMeta | null>(null);
  const [manifest, setManifest] = useState<SiteManifest | null>(null);
  const [engineError, setEngineError] = useState<string>("");
  const [allTags, setAllTags] = useState<TagItem[]>([]);
  const [readyCount, setReadyCount] = useState(0);
  const [enabledModels, setEnabledModels] = useState<ModelId[]>(loadEnabledModelPrefs);
  const [models, setModels] = useState<Record<ModelId, ModelRuntime>>({
    synergy: makeDefaultModelRuntime(),
    svd: makeDefaultModelRuntime(),
    potion: makeDefaultModelRuntime(),
  });
  const [cachedModelBytes, setCachedModelBytes] = useState(0);

  const workerRef = useRef<Worker | null>(null);
  const pendingRef = useRef<Map<number, PendingCall>>(new Map());
  const pendingCombosRef = useRef<Map<number, PendingCall>>(new Map());
  const seqRef = useRef(0);
  const packReadyRef = useRef(false);
  const indexReadyRef = useRef(false);
  const restartCountRef = useRef(0);
  const stableTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manifestRef = useRef<SiteManifest | null>(null);
  manifestRef.current = manifest;
  const enabledModelsRef = useRef<ModelId[]>(enabledModels);
  enabledModelsRef.current = enabledModels;
  const onModelReadyRef = useRef(options.onModelReady);
  onModelReadyRef.current = options.onModelReady;
  const cachedModelsRef = useRef<Record<ModelId, boolean>>({ synergy: false, svd: false, potion: false });
  const initialModelsRestoredRef = useRef(false);

  const clearStableTimer = useCallback(() => {
    if (stableTimerRef.current) {
      clearTimeout(stableTimerRef.current);
      stableTimerRef.current = null;
    }
  }, []);

  const startWorkerRef = useRef<() => void>(() => {});

  const restartBounded = useCallback(
    (reason: string) => {
      clearStableTimer();
      if (restartCountRef.current >= MAX_WORKER_RESTARTS) {
        setEngineError(`${reason} — engine failed repeatedly. Reload the page to retry.`);
        setStatus("error");
        setStatusText("Error");
        setStatusDetail("");
        return false;
      }
      restartCountRef.current += 1;
      setEngineError(`${reason} — restarting engine (${restartCountRef.current}/${MAX_WORKER_RESTARTS})…`);
      startWorkerRef.current();
      return true;
    },
    [clearStableTimer]
  );

  const call = useCallback(
    <T,>(op: string, payload: Record<string, unknown> = {}): Promise<T> => {
      const w = workerRef.current;
      if (!w || !packReadyRef.current) {
        return Promise.reject(new Error("Card pack is still loading — please wait a second."));
      }
      if (!indexReadyRef.current) {
        return Promise.reject(new Error("Search index is still building (~1–2s) — please wait."));
      }
      const id = ++seqRef.current;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingRef.current.delete(id);
          restartBounded("Query timed out (possible slow regex)");
          reject(new Error("Query timed out"));
        }, WORKER_TIMEOUT_MS);
        pendingRef.current.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
          timer,
        });
        w.postMessage({ type: "call", id, op, payload });
      });
    },
    [restartBounded]
  );

  /** Download & mount the local Spellbook combo pack with its own network timeout (never restarts WASM on slow network). */
  const ensureCombos = useCallback((): Promise<void> => {
    const w = workerRef.current;
    if (!w || !indexReadyRef.current) {
      return Promise.reject(new Error("Search index is still building — please wait."));
    }
    const id = ++seqRef.current;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingCombosRef.current.delete(id);
        reject(new Error("Combo pack download timed out — check your network connection and retry."));
      }, 25000);
      pendingCombosRef.current.set(id, {
        resolve: () => resolve(),
        reject,
        timer,
      });
      w.postMessage({ type: "ensure_combos", id });
    });
  }, []);

  const requestModelLoad = useCallback((model: ModelId, autoRestored = false) => {
    const w = workerRef.current;
    const m = manifestRef.current;
    if (!w || !indexReadyRef.current) return;
    const spec = m?.models?.[model];
    if (!spec) {
      setModels((prev) => ({
        ...prev,
        [model]: { ...prev[model], state: "unavailable", error: "Not included in this pack." },
      }));
      return;
    }
    const totalBytes =
      model === "synergy"
        ? m?.models?.synergy?.gzip_bytes || 0
        : model === "svd"
        ? m?.models?.svd?.gzip_bytes || 0
        : m?.models?.potion?.total_gzip_bytes || 0;
    setModels((prev) => ({
      ...prev,
      [model]: {
        ...prev[model],
        state: "downloading",
        loadedBytes: 0,
        totalBytes,
        error: "",
        staleManifest: false,
      },
    }));
    w.postMessage({ type: "load_model", model, autoRestored });
  }, []);

  const enableModel = useCallback(
    (model: ModelId) => {
      const next = Array.from(new Set([...enabledModelsRef.current, model]));
      enabledModelsRef.current = next;
      setEnabledModels(next);
      saveEnabledModelPrefs(next);
      requestModelLoad(model, false);
    },
    [requestModelLoad]
  );

  const disableModel = useCallback((model: ModelId) => {
    const next = enabledModelsRef.current.filter((x) => x !== model);
    enabledModelsRef.current = next;
    setEnabledModels(next);
    saveEnabledModelPrefs(next);
    setModels((prev) => ({
      ...prev,
      [model]: {
        ...prev[model],
        state: manifestRef.current?.models?.[model] ? "idle" : "unavailable",
        loadedBytes: 0,
        error: "",
        staleManifest: false,
      },
    }));
    if (workerRef.current) {
      workerRef.current.postMessage({ type: "unload_model", model });
    }
  }, []);

  /**
   * Restore previously-enabled models after initial search results render so cold boot stays instant.
   * Deck Synergy AI (`synergy`, ~3 MB gz) auto-loads in the background when enabled; heavier models
   * (`svd`, `potion`) only auto-restore when already cached on disk.
   */
  const restoreSavedModels = useCallback(() => {
    initialModelsRestoredRef.current = true;
    if (!indexReadyRef.current || !workerRef.current) return;
    const saved = enabledModelsRef.current;
    const avail = manifestRef.current?.models;
    for (const id of saved) {
      if (!avail?.[id]) continue;
      if (id === "synergy" || cachedModelsRef.current[id]) {
        requestModelLoad(id, true);
      }
    }
  }, [requestModelLoad]);

  const startWorker = useCallback(() => {
    clearStableTimer();
    if (workerRef.current) {
      workerRef.current.terminate();
    }
    pendingRef.current.forEach((p) => {
      clearTimeout(p.timer);
      p.reject(new Error("Worker restarted"));
    });
    pendingRef.current.clear();
    pendingCombosRef.current.forEach((p) => {
      clearTimeout(p.timer);
      p.reject(new Error("Worker restarted"));
    });
    pendingCombosRef.current.clear();
    packReadyRef.current = false;
    indexReadyRef.current = false;
    setModels({
      synergy: makeDefaultModelRuntime(),
      svd: makeDefaultModelRuntime(),
      potion: makeDefaultModelRuntime(),
    });

    const workerUrl = new URL(`./worker.js?v=${__WORKER_HASH__}`, window.location.href);
    const w = new Worker(workerUrl);
    workerRef.current = w;

    w.onmessage = (ev: MessageEvent) => {
      const msg = ev.data;
      if (msg.type === "status") {
        setStatus("loading");
        setStatusText(msg.text || "Loading…");
        setStatusDetail("");
      } else if (msg.type === "pack_ready") {
        packReadyRef.current = true;
        setStatus("indexing");
        setMeta(msg.meta);
        setManifest(msg.manifest);
        manifestRef.current = msg.manifest;
        setStatusText(`${msg.meta.n_cards.toLocaleString()} cards`);
        setStatusDetail("indexing…");
      } else if (msg.type === "ready") {
        indexReadyRef.current = true;
        const dt = (msg.meta.oracle_updated_at || msg.meta.built_at || "").slice(0, 10);
        setStatus("ready");
        setMeta(msg.meta);
        setManifest(msg.manifest);
        manifestRef.current = msg.manifest;
        setStatusText(`${msg.meta.n_cards.toLocaleString()} cards`);
        setStatusDetail(`ready (${msg.stats.build_ms}ms) · ${dt}`);

        const mSpec = (msg.manifest as SiteManifest)?.models || {};
        const cached = msg.cachedModels || { synergy: false, svd: false, potion: false, cachedBytes: 0 };
        cachedModelsRef.current = {
          synergy: Boolean(cached.synergy),
          svd: Boolean(cached.svd),
          potion: Boolean(cached.potion),
        };
        setCachedModelBytes(Number(cached.cachedBytes || 0));
        setModels({
          synergy: {
            ...makeDefaultModelRuntime(),
            state: mSpec.synergy ? "idle" : "unavailable",
            totalBytes: mSpec.synergy?.gzip_bytes || 0,
            cachedOnDisk: Boolean(cached.synergy),
          },
          svd: {
            ...makeDefaultModelRuntime(),
            state: mSpec.svd ? "idle" : "unavailable",
            totalBytes: mSpec.svd?.gzip_bytes || 0,
            cachedOnDisk: Boolean(cached.svd),
          },
          potion: {
            ...makeDefaultModelRuntime(),
            state: mSpec.potion ? "idle" : "unavailable",
            totalBytes: mSpec.potion?.total_gzip_bytes || 0,
            cachedOnDisk: Boolean(cached.potion),
          },
        });

        if (restartCountRef.current === 0) {
          setEngineError("");
        } else {
          stableTimerRef.current = setTimeout(() => {
            restartCountRef.current = 0;
            stableTimerRef.current = null;
          }, 15000);
        }
        setReadyCount((c) => c + 1);

        // If this was a worker restart AFTER initial boot, automatically reload cached user-enabled models
        if (initialModelsRestoredRef.current) {
          for (const id of enabledModelsRef.current) {
            if (mSpec[id] && cachedModelsRef.current[id]) {
              requestModelLoad(id, true);
            }
          }
        }
      } else if (msg.type === "model_progress") {
        const mid = msg.model as ModelId;
        setModels((prev) => ({
          ...prev,
          [mid]: {
            ...prev[mid],
            state: msg.phase === "loading" ? "loading" : "downloading",
            loadedBytes: Number(msg.loaded || 0),
            totalBytes: Number(msg.total || prev[mid].totalBytes || 0),
            fromCache: Boolean(msg.fromCache),
            error: "",
            staleManifest: false,
          },
        }));
      } else if (msg.type === "model_ready") {
        const mid = msg.model as ModelId;
        const cached = msg.cachedModels;
        if (cached) {
          cachedModelsRef.current = {
            synergy: Boolean(cached.synergy),
            svd: Boolean(cached.svd),
            potion: Boolean(cached.potion),
          };
          setCachedModelBytes(Number(cached.cachedBytes || 0));
        } else {
          cachedModelsRef.current = { ...cachedModelsRef.current, [mid]: true };
        }
        setModels((prev) => ({
          ...prev,
          [mid]: {
            ...prev[mid],
            state: "ready",
            loadedBytes: prev[mid].totalBytes,
            fromCache: Boolean(msg.fromCache),
            cachedOnDisk: Boolean(cached ? cached[mid] : true),
            error: "",
            staleManifest: false,
            loadMs: Number(msg.load_ms || 0),
          },
        }));
        onModelReadyRef.current?.({
          model: mid,
          fromCache: Boolean(msg.fromCache),
          autoRestored: Boolean(msg.autoRestored),
          loadMs: Number(msg.load_ms || 0),
        });
      } else if (msg.type === "model_error") {
        const mid = msg.model as ModelId;
        setModels((prev) => ({
          ...prev,
          [mid]: {
            ...prev[mid],
            state: "error",
            error: String(msg.error || "Model download failed"),
            staleManifest: Boolean(msg.staleManifest),
          },
        }));
      } else if (msg.type === "combos_ready") {
        const p = msg.id ? pendingCombosRef.current.get(msg.id) : undefined;
        if (p) {
          clearTimeout(p.timer);
          pendingCombosRef.current.delete(msg.id);
          p.resolve(msg.info);
        }
      } else if (msg.type === "combos_error") {
        const p = msg.id ? pendingCombosRef.current.get(msg.id) : undefined;
        if (p) {
          clearTimeout(p.timer);
          pendingCombosRef.current.delete(msg.id);
          p.reject(new Error(msg.error || "Failed to load local combo pack"));
        }
      } else if (msg.type === "model_unloaded") {
        const mid = msg.model as ModelId | "all";
        setModels((prev) => {
          const next = { ...prev };
          const targets: ModelId[] = mid === "all" ? [...ALL_MODEL_IDS] : [mid];
          for (const t of targets) {
            next[t] = {
              ...next[t],
              state: manifestRef.current?.models?.[t] ? "idle" : "unavailable",
              loadedBytes: 0,
              error: "",
              staleManifest: false,
            };
          }
          return next;
        });
      } else if (msg.type === "result") {
        const p = pendingRef.current.get(msg.id);
        if (p) {
          clearTimeout(p.timer);
          pendingRef.current.delete(msg.id);
          p.resolve(msg.result);
        }
      } else if (msg.type === "fatal") {
        const p = msg.id ? pendingRef.current.get(msg.id) : undefined;
        if (p) {
          clearTimeout(p.timer);
          pendingRef.current.delete(msg.id);
          p.reject(new Error(msg.error || "WASM runtime trap"));
        }
        restartBounded(`Engine trap: ${msg.error || "WASM panic"}`);
      } else if (msg.type === "error") {
        const p = msg.id ? pendingRef.current.get(msg.id) : undefined;
        if (p) {
          clearTimeout(p.timer);
          pendingRef.current.delete(msg.id);
          p.reject(new Error(msg.error));
        } else {
          setEngineError(msg.error || "Engine error");
          setStatus("error");
          setStatusText("Error");
          setStatusDetail("");
        }
      }
    };

    w.onerror = (err) => {
      restartBounded(`Engine error: ${err.message || "Worker crashed"}`);
    };

    w.postMessage({ type: "init" });
  }, [clearStableTimer, requestModelLoad, restartBounded]);

  startWorkerRef.current = startWorker;

  /**
   * Delete all cached model binaries from Cache API, clear saved preferences,
   * and cleanly restart the WASM worker so linear memory actually shrinks back down.
   */
  const clearDownloadedModels = useCallback(async () => {
    enabledModelsRef.current = [];
    setEnabledModels([]);
    saveEnabledModelPrefs([]);
    setCachedModelBytes(0);
    if ("caches" in window) {
      try {
        await window.caches.delete("scrylens-models-v1");
      } catch {
        // ignore
      }
    }
    restartCountRef.current = 0;
    startWorkerRef.current();
  }, []);

  useEffect(() => {
    startWorker();
    return () => {
      clearStableTimer();
      pendingRef.current.forEach((p) => clearTimeout(p.timer));
      pendingRef.current.clear();
      pendingCombosRef.current.forEach((p) => clearTimeout(p.timer));
      pendingCombosRef.current.clear();
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
    };
  }, [startWorker, clearStableTimer]);

  // Fetch full tags catalog once upon first ready
  useEffect(() => {
    if (readyCount === 0 || allTags.length > 0) return;
    call<TagItem[]>("tags", { query: "", limit: 0 })
      .then((list) => setAllTags(list))
      .catch(() => {});
  }, [readyCount, allTags.length, call]);

  const activeModels: ModelId[] = ALL_MODEL_IDS.filter((id) => models[id].state === "ready");
  const isDownloadingModel = ALL_MODEL_IDS.some(
    (id) => models[id].state === "downloading" || models[id].state === "loading"
  );

  return {
    status,
    statusText,
    statusDetail,
    meta,
    manifest,
    engineError,
    setEngineError,
    allTags,
    isReady: status === "ready",
    readyCount,
    call,
    models,
    enabledModels,
    activeModels,
    isDownloadingModel,
    cachedModelBytes,
    ensureCombos,
    enableModel,
    disableModel,
    restoreSavedModels,
    clearDownloadedModels,
  };
}
