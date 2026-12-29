import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PackMeta, SiteManifest, TagItem } from "@/lib/types";

const WORKER_TIMEOUT_MS = 12000;
const MAX_WORKER_RESTARTS = 3;

export type EngineStatus = "loading" | "indexing" | "ready" | "error";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function useScrylensWorker(options: { onSynergyReady?: () => void } = {}) {
  const [status, setStatus] = useState<EngineStatus>("loading");
  const [statusText, setStatusText] = useState("Loading pack…");
  const [statusDetail, setStatusDetail] = useState("");
  const [meta, setMeta] = useState<PackMeta | null>(null);
  const [manifest, setManifest] = useState<SiteManifest | null>(null);
  const [engineError, setEngineError] = useState<string>("");
  const [allTags, setAllTags] = useState<TagItem[]>([]);
  const [readyCount, setReadyCount] = useState(0);
  const [synergyReady, setSynergyReady] = useState(false);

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
  const onSynergyReadyRef = useRef(options.onSynergyReady);
  onSynergyReadyRef.current = options.onSynergyReady;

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
    if (!w || !packReadyRef.current) {
      return Promise.reject(new Error("Card pack is still loading — please wait a second."));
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

  /** Silently load our built-in Synergy model in the background (cached permanently in browser Cache API). */
  const loadSynergyBackground = useCallback(() => {
    if (!packReadyRef.current || !workerRef.current) return;
    if (!manifestRef.current?.models?.synergy) return;
    workerRef.current.postMessage({ type: "load_synergy" });
  }, []);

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
    setSynergyReady(false);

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
        setStatusDetail("warming full index…");
        if (restartCountRef.current === 0) {
          setEngineError("");
        } else {
          stableTimerRef.current = setTimeout(() => {
            restartCountRef.current = 0;
            stableTimerRef.current = null;
          }, 15000);
        }
        // Unlock the app immediately on pack_ready (~250ms) using zero-build WASM fast path!
        setReadyCount((c) => c + 1);
      } else if (msg.type === "ready") {
        indexReadyRef.current = true;
        const dt = (msg.meta.oracle_updated_at || msg.meta.built_at || "").slice(0, 10);
        setStatus("ready");
        setMeta(msg.meta);
        setManifest(msg.manifest);
        manifestRef.current = msg.manifest;
        setStatusText(`${msg.meta.n_cards.toLocaleString()} cards`);
        setStatusDetail(`updated ${dt}`);
        if (!packReadyRef.current) {
          packReadyRef.current = true;
          setReadyCount((c) => c + 1);
        }
      } else if (msg.type === "synergy_ready") {
        setSynergyReady(true);
        onSynergyReadyRef.current?.();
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
  }, [clearStableTimer, restartBounded]);

  startWorkerRef.current = startWorker;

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

  return useMemo(
    () => ({
      status,
      statusText,
      statusDetail,
      meta,
      manifest,
      engineError,
      setEngineError,
      allTags,
      isReady: status === "ready" || status === "indexing",
      isFullyIndexed: status === "ready",
      readyCount,
      synergyReady,
      call,
      ensureCombos,
      loadSynergyBackground,
    }),
    [
      status,
      statusText,
      statusDetail,
      meta,
      manifest,
      engineError,
      allTags,
      readyCount,
      synergyReady,
      call,
      ensureCombos,
      loadSynergyBackground,
    ]
  );
}
