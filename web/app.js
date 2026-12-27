// Static GitHub Pages UI controller for scrylens (zero innerHTML, Web Worker WASM, unified state & lossless triage).
import {
  attachCombobox,
  copyText,
  decodeDeckFragment,
  encodeDeckFragment,
  manaInto,
  mk,
  renderOracleInto,
  renderTagDescInto,
  showToast,
  smallImageUrl,
} from "./ui_helpers.js";

const TRIAGE_KEY = "scrylens-triage-v1";
const VIEW_KEY = "scrylens-view-v1";
const WORKER_TIMEOUT_MS = 12000;
const MAX_WORKER_RESTARTS = 3;
const DISCOVER_PAGE_SIZE = 48;
const SIMILAR_PAGE_SIZE = 36;
const VALID_DECISIONS = new Set(["keep", "spare", "reject", "pending"]);

const ROLE_TARGETS = [
  { key: "ramp", label: "Ramp", target: 8 },
  { key: "spot_removal", label: "Spot Removal", target: 6 },
  { key: "board_wipe", label: "Board Wipes", target: 3 },
  { key: "stack_counters", label: "Counterspells", target: 3, blueOnly: true },
  { key: "graveyard_hate", label: "Graveyard Hate", target: 2 },
];

const ROLE_LABELS = {
  draw_engine: "Draw Engines",
  draw_matters: "Draw Matters",
  second_draw_matters: "2nd-Draw Matters",
  own_draw_damage: "Own-Draw Damage",
  own_draw_board: "Own-Draw Board",
  opponent_draw_trigger: "Opp-Draw Triggers",
  token_producer: "Token Producers",
  token_payoff: "Token Payoffs",
  phasing_protection: "Phasing / Protection",
  lifegain: "Lifegain / Drain",
  self_life_loss: "Self Life Loss",
  ramp: "Ramp",
  spot_removal: "Spot Removal",
  board_wipe: "Board Wipes",
  stack_counters: "Counterspells",
  graveyard_hate: "Graveyard Hate",
};

const CI_ALIAS_MAP = {
  C: "C", COLORLESS: "C", COLOURLESS: "C",
  W: "W", WHITE: "W", "MONO-WHITE": "W",
  U: "U", BLUE: "U", "MONO-BLUE": "U",
  B: "B", BLACK: "B", "MONO-BLACK": "B",
  R: "R", RED: "R", "MONO-RED": "R",
  G: "G", GREEN: "G", "MONO-GREEN": "G",
  AZORIUS: "WU", DIMIR: "UB", RAKDOS: "BR", GRUUL: "RG", SELESNYA: "WG",
  ORZHOV: "WB", SILVERQUILL: "WB", IZZET: "UR", PRISMARI: "UR",
  GOLGARI: "BG", WITHERBLOOM: "BG", BOROS: "WR", LOREHOLD: "WR", SIMIC: "UG", QUANDRIX: "UG",
  BANT: "WUG", BROKERS: "WUG", ESPER: "WUB", OBSCURA: "WUB", GRIXIS: "UBR", MAESTROS: "UBR",
  JUND: "BRG", RIVETEERS: "BRG", NAYA: "WRG", CABARETTI: "WRG",
  ABZAN: "WBG", JESKAI: "WUR", SULTAI: "UBG", MARDU: "WBR", TEMUR: "URG",
  GLINT: "UBRG", "GLINT-EYE": "UBRG", "SANS-WHITE": "UBRG", "NON-WHITE": "UBRG",
  DUNE: "WBRG", "DUNE-BROOD": "WBRG", "SANS-BLUE": "WBRG", "NON-BLUE": "WBRG",
  INK: "WURG", "INK-TREADER": "WURG", "SANS-BLACK": "WURG", "NON-BLACK": "WURG",
  WITCH: "WUBG", "WITCH-MAW": "WUBG", "SANS-RED": "WUBG", "NON-RED": "WUBG",
  YORE: "WUBR", "YORE-TILLER": "WUBR", "SANS-GREEN": "WUBR", "NON-GREEN": "WUBR",
  WUBRG: "WUBRG", "FIVE-COLOR": "WUBRG", "FIVE-COLOUR": "WUBRG", "5-COLOR": "WUBRG", "5C": "WUBRG", RAINBOW: "WUBRG", ALL: "WUBRG",
};

const SEARCH_DEFAULTS = {
  q: "",
  tags: [],
  any: [], // array of arrays
  like: [],
  rx: "",
  name: "",
  ci: "",
  mv: "",
  type: "",
  trig: "",
  sort: "rrf",
  noGc: false,
  noLands: false,
  newOnly: false,
  useDeck: false,
  boost: false,
};

const $ = (id) => document.getElementById(id);

let worker = null;
let reqSeq = 0;
const pending = new Map();
let packReady = false;
let indexReady = false;
let initialBootDone = false;
let restartCount = 0;
let stableResetTimer = null;

let activeTab = "discover";
let viewMode = loadViewMode();
let search = { ...SEARCH_DEFAULTS };
let queuedSearchAfterReady = false;
let discoverLimit = DISCOVER_PAGE_SIZE;
let discoverItems = [];
let discoverLoading = false;

let similarLimit = SIMILAR_PAGE_SIZE;
let similarItems = [];
let similarSeeds = [];
let similarLoading = false;

let committedDeck = null; // { text, report }
let lastHashDeckText = null;
let allTagsCatalog = [];
let expandedRoleKey = null;

let modalList = [];
let modalIndex = 0;
let modalTriggerEl = null;

let triageState = loadTriageState(); // { gaps: {}, cards: Map<key, rec> }
let triageFilter = "all";

function cardKey(name) {
  return String(name || "").split(" // ")[0].trim().toLowerCase();
}

function loadViewMode() {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function saveViewMode(mode) {
  viewMode = mode === "list" ? "list" : "grid";
  try {
    localStorage.setItem(VIEW_KEY, viewMode);
  } catch {
    // ignore
  }
  document.querySelectorAll(".view-btn").forEach((btn) => {
    const on = btn.dataset.view === viewMode;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", String(on));
  });
  $("discover-grid").classList.toggle("view-list", viewMode === "list");
  $("similar-grid").classList.toggle("view-list", viewMode === "list");
  if (discoverItems.length) renderCards($("discover-grid"), () => discoverItems);
  if (similarItems.length) renderCards($("similar-grid"), () => similarItems);
}

// ------------------------------------------------------------------ Lossless Triage Persistence
function loadTriageState() {
  const empty = { gaps: {}, cards: new Map() };
  try {
    const raw = localStorage.getItem(TRIAGE_KEY);
    if (!raw) return empty;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;

    // Support both v2 lossless ledger `{ gaps, cards }` and legacy v1 flat map `{ cardName: rec }`
    const gapsObj = parsed.gaps && typeof parsed.gaps === "object" && !Array.isArray(parsed.gaps) ? parsed.gaps : {};
    const srcCards = parsed.cards && typeof parsed.cards === "object" && !Array.isArray(parsed.cards)
      ? parsed.cards
      : parsed;
    const map = new Map();
    for (const [k, v] of Object.entries(srcCards)) {
      if (!v || typeof v !== "object" || Array.isArray(v)) continue;
      const nm = typeof v.name === "string" && v.name.trim() ? v.name.trim() : k;
      const dec = VALID_DECISIONS.has(v.decision) ? v.decision : "pending";
      map.set(cardKey(nm), {
        ...v,
        name: nm,
        decision: dec,
        mana_cost: typeof v.mana_cost === "string" ? v.mana_cost : "",
        edhrec_rank: typeof v.edhrec_rank === "number" ? v.edhrec_rank : null,
        reason: typeof v.reason === "string" ? v.reason : "",
      });
    }
    return { gaps: gapsObj, cards: map };
  } catch {
    return empty;
  }
}

function persistTriageOnly() {
  const payload = {
    updated_at: new Date().toISOString(),
    gaps: triageState.gaps,
    cards: Object.fromEntries(Array.from(triageState.cards.values()).map((r) => [r.name, r])),
  };
  try {
    localStorage.setItem(TRIAGE_KEY, JSON.stringify(payload));
  } catch {
    showToast("Could not save triage to localStorage (storage quota full).", { tone: "warn" });
  }
}

function saveTriageState() {
  persistTriageOnly();
  renderTriageDrawer();
}

function getDecisionRecord(name) {
  return triageState.cards.get(cardKey(name)) || null;
}

function setDecision(cardObj, decision, { reason = undefined, toggleOff = true, silentDrawer = false } = {}) {
  const key = cardKey(cardObj.name);
  const existing = triageState.cards.get(key);
  if (decision === null || (toggleOff && existing && existing.decision === decision && reason === undefined)) {
    if (existing) {
      triageState.cards.delete(key);
      if (existing.reason) {
        const snapshot = { ...existing };
        showToast(`Removed "${snapshot.name}" from triage.`, {
          actionLabel: "Undo",
          tone: "warn",
          durationMs: 6000,
          onAction: () => {
            triageState.cards.set(key, snapshot);
            saveTriageState();
            syncCardDecisionButtons(snapshot.name);
          },
        });
      }
    }
  } else {
    const nextDec = VALID_DECISIONS.has(decision) ? decision : "pending";
    triageState.cards.set(key, {
      ...(existing || {}),
      name: existing?.name || cardObj.name,
      decision: nextDec,
      mana_cost: cardObj.mana_cost || existing?.mana_cost || "",
      edhrec_rank: cardObj.edhrec_rank ?? existing?.edhrec_rank ?? null,
      reason: reason !== undefined ? reason : (existing?.reason || ""),
      gaps: Array.isArray(existing?.gaps) && existing.gaps.length ? existing.gaps : ["web"],
      sources: Array.isArray(existing?.sources) && existing.sources.length ? existing.sources : ["web"],
    });
  }
  if (silentDrawer) {
    persistTriageOnly();
  } else {
    saveTriageState();
  }
  syncCardDecisionButtons(cardObj.name);
}

function syncCardDecisionButtons(name) {
  const key = cardKey(name);
  const dec = triageState.cards.get(key)?.decision || "";
  document.querySelectorAll(`[data-card-key="${CSS.escape(key)}"] [data-dec]`).forEach((btn) => {
    const isOn = btn.dataset.dec === dec;
    btn.classList.toggle("on", isOn);
    btn.setAttribute("aria-pressed", String(isOn));
  });
}

// ------------------------------------------------------------------ Status & Error UI
function setStatus(text, state = "loading", detail = "") {
  const el = $("status-text");
  el.replaceChildren(document.createTextNode(text));
  if (detail) {
    el.appendChild(mk("span", "status-detail", ` · ${detail}`));
  }
  const dot = $("status-dot");
  dot.className = `status-dot ${state}`;
}

function showError(msg) {
  const el = $("banner-error");
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
  } else {
    el.textContent = msg;
    el.classList.remove("hidden");
  }
}

// ------------------------------------------------------------------ Worker lifecycle
function restartWorkerBounded(reason) {
  if (stableResetTimer) {
    clearTimeout(stableResetTimer);
    stableResetTimer = null;
  }
  if (restartCount >= MAX_WORKER_RESTARTS) {
    showError(`${reason} — engine failed repeatedly. Reload the page to retry.`);
    setStatus("Error", "error");
    return false;
  }
  restartCount += 1;
  showError(`${reason} — restarting engine (${restartCount}/${MAX_WORKER_RESTARTS})…`);
  startWorker();
  return true;
}

function startWorker() {
  if (stableResetTimer) {
    clearTimeout(stableResetTimer);
    stableResetTimer = null;
  }
  if (worker) worker.terminate();
  pending.forEach((p) => {
    clearTimeout(p.timer);
    p.reject(new Error("Worker restarted"));
  });
  pending.clear();
  packReady = false;
  indexReady = false;

  worker = new Worker("./worker.js");
  worker.onmessage = (ev) => {
    const msg = ev.data;
    if (msg.type === "status") {
      setStatus(msg.text, "loading");
    } else if (msg.type === "pack_ready") {
      packReady = true;
      const dt = (msg.meta.oracle_updated_at || msg.meta.built_at || "").slice(0, 10);
      setStatus(`${msg.meta.n_cards.toLocaleString()} cards · indexing…`, "loading");
      $("footer-meta").textContent = `Scryfall: ${dt} · Pack ${(msg.manifest.pack_gzip_bytes / 1e6).toFixed(2)} MB gz`;
    } else if (msg.type === "ready") {
      indexReady = true;
      const dt = (msg.meta.oracle_updated_at || msg.meta.built_at || "").slice(0, 10);
      setStatus(
        `${msg.meta.n_cards.toLocaleString()} cards`,
        "ready",
        `ready (${msg.stats.build_ms}ms) · ${dt}`
      );
      if (restartCount === 0) {
        showError("");
      } else {
        stableResetTimer = setTimeout(() => {
          restartCount = 0;
          stableResetTimer = null;
        }, 15000);
      }
      if (!allTagsCatalog.length) {
        loadAllTagsCatalog();
      }
      if (!initialBootDone) {
        initialBootDone = true;
        handleInitialBoot();
      } else if (queuedSearchAfterReady) {
        queuedSearchAfterReady = false;
        runDiscover();
      }
    } else if (msg.type === "result") {
      const p = pending.get(msg.id);
      if (p) {
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.resolve(msg.result);
      }
    } else if (msg.type === "fatal") {
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.reject(new Error(msg.error || "WASM runtime trap"));
      }
      restartWorkerBounded(`Engine trap: ${msg.error || "WASM panic"}`);
    } else if (msg.type === "error") {
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        clearTimeout(p.timer);
        pending.delete(msg.id);
        p.reject(new Error(msg.error));
      } else {
        showError(msg.error);
        setStatus("Error", "error");
      }
    }
  };
  worker.onerror = (err) => {
    restartWorkerBounded(`Engine error: ${err.message || "Worker crashed"}`);
  };
  worker.postMessage({ type: "init" });
}

function callWorker(op, payload) {
  if (!worker || !packReady) {
    return Promise.reject(new Error("Card pack is still loading — please wait a second."));
  }
  if (!indexReady) {
    return Promise.reject(new Error("Search index is still building (~1–2s) — please wait."));
  }
  const id = ++reqSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      restartWorkerBounded("Query timed out (possible slow regex)");
      reject(new Error("Query timed out"));
    }, WORKER_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    worker.postMessage({ type: "call", id, op, payload });
  });
}

// ------------------------------------------------------------------ Unified Search State + URL Sync
function splitList(val, sep = ",") {
  return String(val || "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveCiAlias(raw) {
  const clean = String(raw || "").trim().toUpperCase().replace(/\s+/g, "-");
  if (!clean) return "";
  if (clean in CI_ALIAS_MAP) return CI_ALIAS_MAP[clean];
  if (/^[WUBRG]+$/.test(clean)) {
    return ["W", "U", "B", "R", "G"].filter((c) => clean.includes(c)).join("");
  }
  return raw.trim();
}

function readStateFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const next = { ...SEARCH_DEFAULTS };
  if (params.get("q")) next.q = params.get("q");
  if (params.get("tags")) next.tags = splitList(params.get("tags"), ",");
  if (params.get("any")) {
    next.any = splitList(params.get("any"), ";")
      .map((g) => splitList(g, ","))
      .filter((g) => g.length > 0);
  }
  if (params.get("like")) next.like = splitList(params.get("like"), ";");
  if (params.get("rx")) next.rx = params.get("rx");
  if (params.get("name")) next.name = params.get("name");
  if (params.get("ci")) next.ci = params.get("ci");
  if (params.get("mv")) next.mv = params.get("mv");
  if (params.get("type")) next.type = params.get("type");
  if (params.get("trig")) next.trig = params.get("trig");
  if (params.get("sort")) next.sort = params.get("sort");
  if (params.get("nogc") === "1") next.noGc = true;
  if (params.get("nolands") === "1") next.noLands = true;
  if (params.get("new") === "1") next.newOnly = true;
  if (params.get("deck") === "1") next.useDeck = true;
  if (params.get("boost") === "1") next.boost = true;
  if (params.get("view") === "list" || params.get("view") === "grid") {
    viewMode = params.get("view");
  }
  const explicitTab = params.get("tab");
  const simParam = params.get("sim");
  return { next, explicitTab, simParam };
}

function writeUrl(push = false) {
  const params = new URLSearchParams();
  if (activeTab !== "discover") params.set("tab", activeTab);
  if (search.q) params.set("q", search.q);
  if (search.tags.length) params.set("tags", search.tags.join(","));
  if (search.any.length) params.set("any", search.any.map((g) => g.join(",")).join(";"));
  if (search.like.length) params.set("like", search.like.join(";"));
  if (search.rx) params.set("rx", search.rx);
  if (search.name) params.set("name", search.name);
  if (search.ci) params.set("ci", search.ci);
  if (search.mv) params.set("mv", String(search.mv));
  if (search.type) params.set("type", search.type);
  if (search.trig) params.set("trig", search.trig);
  if (search.sort && search.sort !== "rrf") params.set("sort", search.sort);
  if (search.noGc) params.set("nogc", "1");
  if (search.noLands) params.set("nolands", "1");
  if (search.newOnly) params.set("new", "1");
  if (search.useDeck) params.set("deck", "1");
  if (search.boost) params.set("boost", "1");
  if (viewMode === "list") params.set("view", "list");
  if (activeTab === "similar" && similarSeeds.length) params.set("sim", similarSeeds.join(";"));

  const qs = params.toString();
  const nextUrl = `${window.location.pathname}${qs ? `?${qs}` : ""}${window.location.hash}`;
  if (nextUrl === `${window.location.pathname}${window.location.search}${window.location.hash}`) return;
  try {
    if (push) window.history.pushState(null, "", nextUrl);
    else window.history.replaceState(null, "", nextUrl);
  } catch {
    // ignore restricted history environments
  }
}

function syncPipsFromCi(ciRaw) {
  const letters = resolveCiAlias(ciRaw);
  const isC = letters === "C";
  document.querySelectorAll("#ci-picker .pip").forEach((btn) => {
    const col = btn.dataset.color;
    const on = col === "C" ? isC : (!isC && /^[WUBRG]+$/.test(letters) && letters.includes(col));
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(on));
  });
}

function syncFormFromSearch() {
  $("q-concept").value = search.q;
  $("q-tags").value = search.tags.join(", ");
  $("q-any-tags").value = search.any.map((g) => g.join(", ")).join("; ");
  $("q-like").value = search.like.join("; ");
  $("q-regex").value = search.rx;
  $("q-name").value = search.name;
  $("q-ci").value = search.ci;
  syncPipsFromCi(search.ci);
  $("q-mv-max").value = search.mv ? String(search.mv) : "";
  $("q-type").value = search.type;
  $("q-trig").value = search.trig;
  $("q-sort").value = search.sort;
  $("q-no-gc").checked = search.noGc;
  $("q-no-lands").checked = search.noLands;
  $("q-new-only").checked = search.newOnly;
  $("q-use-deck").checked = search.useDeck;
  $("q-tag-mode").value = search.boost ? "boost" : "require";
  validateRegexInput(false);
}

function readFormIntoSearch() {
  return {
    q: $("q-concept").value.trim(),
    tags: splitList($("q-tags").value, ","),
    any: splitList($("q-any-tags").value, ";")
      .map((g) => splitList(g, ","))
      .filter((g) => g.length > 0),
    like: splitList($("q-like").value, ";"),
    rx: $("q-regex").value.trim(),
    name: $("q-name").value.trim(),
    ci: $("q-ci").value.trim(),
    mv: $("q-mv-max").value,
    type: $("q-type").value,
    trig: $("q-trig").value,
    sort: $("q-sort").value,
    noGc: $("q-no-gc").checked,
    noLands: $("q-no-lands").checked,
    newOnly: $("q-new-only").checked,
    useDeck: $("q-use-deck").checked,
    boost: $("q-tag-mode").value === "boost",
  };
}

function countAdvancedFilters() {
  let n = 0;
  if (search.tags.length) n += search.tags.length;
  if (search.any.length) n += search.any.length;
  if (search.like.length) n += search.like.length;
  if (search.rx) n += 1;
  if (search.name) n += 1;
  if (search.trig) n += 1;
  if (search.noGc) n += 1;
  if (search.noLands) n += 1;
  if (search.newOnly) n += 1;
  if (search.useDeck && committedDeck) n += 1;
  if (search.boost) n += 1;
  return n;
}

function renderActivePills() {
  const advCnt = countAdvancedFilters();
  const badge = $("filters-badge");
  badge.textContent = String(advCnt);
  badge.classList.toggle("hidden", advCnt === 0);

  const root = $("active-pills");
  root.replaceChildren();
  const pills = [];

  if (search.ci) {
    pills.push({ label: `CI: ${search.ci}`, clear: () => setSearch({ ci: "" }, { push: false }) });
  }
  for (const t of search.tags) {
    pills.push({
      label: `tag: ${t}`,
      clear: () => setSearch({ tags: search.tags.filter((x) => x !== t) }, { push: false }),
    });
  }
  search.any.forEach((grp, idx) => {
    pills.push({
      label: `any: ${grp.join(" | ")}`,
      clear: () => setSearch({ any: search.any.filter((_, i) => i !== idx) }, { push: false }),
    });
  });
  for (const l of search.like) {
    pills.push({
      label: `like: ${l}`,
      clear: () => setSearch({ like: search.like.filter((x) => x !== l) }, { push: false }),
    });
  }
  if (search.name) {
    pills.push({ label: `name: ${search.name}`, clear: () => setSearch({ name: "" }, { push: false }) });
  }
  if (search.rx) {
    pills.push({ label: `/${search.rx}/i`, clear: () => setSearch({ rx: "" }, { push: false }) });
  }
  if (search.mv) {
    pills.push({ label: `MV ≤ ${search.mv}`, clear: () => setSearch({ mv: "" }, { push: false }) });
  }
  if (search.type) {
    pills.push({ label: `type: ${search.type}`, clear: () => setSearch({ type: "" }, { push: false }) });
  }
  if (search.trig) {
    pills.push({ label: `trigger: ${search.trig}`, clear: () => setSearch({ trig: "" }, { push: false }) });
  }
  if (search.noGc) {
    pills.push({ label: "No Game Changers", clear: () => setSearch({ noGc: false }, { push: false }) });
  }
  if (search.noLands) {
    pills.push({ label: "No Lands", clear: () => setSearch({ noLands: false }, { push: false }) });
  }
  if (search.newOnly) {
    pills.push({ label: "First printings", clear: () => setSearch({ newOnly: false }, { push: false }) });
  }
  if (search.useDeck && committedDeck) {
    pills.push({ label: "Seeded from deck", clear: () => setSearch({ useDeck: false }, { push: false }) });
  }
  if (search.boost) {
    pills.push({ label: "Tags: Boost", clear: () => setSearch({ boost: false }, { push: false }) });
  }

  if (!pills.length) {
    root.classList.add("hidden");
    return;
  }
  root.classList.remove("hidden");
  for (const p of pills) {
    const chip = mk("span", "filter-pill");
    chip.append(document.createTextNode(p.label));
    const rm = mk("button", "", "×");
    rm.type = "button";
    rm.setAttribute("aria-label", `Remove filter ${p.label}`);
    rm.addEventListener("click", p.clear);
    chip.appendChild(rm);
    root.appendChild(chip);
  }
  const clearAll = mk("button", "btn btn-xs btn-ghost", "Clear all");
  clearAll.type = "button";
  clearAll.addEventListener("click", () => setSearch({}, { reset: true, push: false }));
  root.appendChild(clearAll);
}

function validateRegexInput(show = true) {
  const errEl = $("q-regex-err");
  const pat = $("q-regex").value.trim();
  if (!pat) {
    errEl.classList.add("hidden");
    errEl.textContent = "";
    return true;
  }
  try {
    new RegExp(pat, "i");
    errEl.classList.add("hidden");
    errEl.textContent = "";
    return true;
  } catch (e) {
    if (show) {
      errEl.textContent = `Invalid regex: ${e.message}`;
      errEl.classList.remove("hidden");
    }
    return false;
  }
}

function setSearch(patch, { reset = false, push = true, run = true } = {}) {
  const base = reset ? SEARCH_DEFAULTS : readFormIntoSearch();
  search = { ...base, ...patch };
  discoverLimit = DISCOVER_PAGE_SIZE;
  syncFormFromSearch();
  renderActivePills();
  renderActiveDeckBar();
  writeUrl(push);
  if (run) {
    if (!indexReady) {
      queuedSearchAfterReady = true;
    } else {
      runDiscover();
    }
  }
}

// ------------------------------------------------------------------ Skeletons & Card Rendering
function renderSkeletons(container, count = 10) {
  container.replaceChildren();
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const tile = mk("div", "skeleton-tile");
    tile.appendChild(mk("div", "skeleton-art"));
    const lines = mk("div", "skeleton-lines");
    lines.append(mk("div", "skeleton-bar"), mk("div", "skeleton-bar short"));
    tile.appendChild(lines);
    frag.appendChild(tile);
  }
  container.appendChild(frag);
}

function formatChannelSummary(groups) {
  if (!Array.isArray(groups) || !groups.length) return "";
  const map = { structured: "tags", concept: "concept", like: "similar", for_deck: "deck" };
  return `Matched: ${groups.map((g) => map[g] || g).join(" + ")}`;
}

function buildDecisionButtons(card, { compact = false } = {}) {
  const curDec = getDecisionRecord(card.name)?.decision || "";
  const defs = [
    { id: "keep", label: compact ? "K" : "Keep", title: "Keep" },
    { id: "spare", label: compact ? "S" : "Spare", title: "Spare / Maybe" },
    { id: "reject", label: compact ? "R" : "Reject", title: "Reject" },
  ];
  return defs.map(({ id, label, title }) => {
    const b = mk("button", `btn btn-xs btn-ghost btn-dec-${id}${curDec === id ? " on" : ""}`, label);
    b.type = "button";
    b.dataset.dec = id;
    b.title = title;
    b.setAttribute("aria-pressed", String(curDec === id));
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      setDecision(card, id);
    });
    return b;
  });
}

function createCardElement(card, idx, getList) {
  const key = cardKey(card.name);
  if (viewMode === "list") {
    const row = mk("article", "card-row");
    row.dataset.cardKey = key;

    const thumbBtn = mk("button", "row-thumb-btn");
    thumbBtn.type = "button";
    thumbBtn.setAttribute("aria-label", `Inspect ${card.name}`);
    const img = document.createElement("img");
    if (idx >= 12) img.loading = "lazy";
    img.decoding = "async";
    img.alt = card.name;
    img.src = smallImageUrl(card.image_url) || card.image_url || "";
    thumbBtn.appendChild(img);
    thumbBtn.addEventListener("click", () => openCardModal(getList(), idx, thumbBtn));
    row.appendChild(thumbBtn);

    const mid = mk("div", "row-main-col");
    const head = mk("div", "row-head");
    const nameBtn = mk("button", "card-name-btn", card.name);
    nameBtn.type = "button";
    nameBtn.addEventListener("click", () => openCardModal(getList(), idx, nameBtn));
    head.appendChild(nameBtn);

    const manaWrap = mk("span", "card-mana");
    manaInto(manaWrap, card.mana_cost || "");
    head.appendChild(manaWrap);

    const metaBits = [card.type_line];
    if (card.stats) metaBits.push(card.stats);
    if (card.edhrec_rank) metaBits.push(`#${card.edhrec_rank.toLocaleString()}`);
    head.appendChild(mk("span", "hint", metaBits.join(" · ")));

    if (card.game_changer) head.appendChild(mk("span", "badge badge-gc", "GC"));
    if (card.is_new_release) head.appendChild(mk("span", "badge badge-new", `NEW ${card.released_at.slice(0, 4)}`));
    if (card.is_sleeper) head.appendChild(mk("span", "badge badge-sleeper", "SLEEPER"));
    const chLbl = formatChannelSummary(card.channel_groups);
    if (chLbl) head.appendChild(mk("span", "badge badge-match", chLbl));
    mid.appendChild(head);

    const oracleBox = mk("div", "row-oracle");
    renderOracleInto(oracleBox, card.oracle);
    mid.appendChild(oracleBox);

    if (card.functional_tags && card.functional_tags.length) {
      const tg = mk("div", "row-tags");
      for (const slug of card.functional_tags.slice(0, 5)) {
        const tb = mk("button", "inline-tag-link", slug);
        tb.type = "button";
        tb.title = `Add tag filter: ${slug}`;
        tb.addEventListener("click", () => addTagToSearch(slug));
        tg.appendChild(tb);
      }
      mid.appendChild(tg);
    }
    row.appendChild(mid);

    const acts = mk("div", "row-actions");
    const bSim = mk("button", "btn btn-xs btn-ghost", "Similar");
    bSim.type = "button";
    bSim.addEventListener("click", () => jumpToSimilar(card.name));
    acts.appendChild(bSim);
    const decGrp = mk("div", "row-dec-group");
    decGrp.append(...buildDecisionButtons(card, { compact: true }));
    acts.appendChild(decGrp);
    row.appendChild(acts);
    return row;
  }

  // Grid tile
  const tile = mk("article", "card-tile");
  tile.dataset.cardKey = key;

  const artBtn = mk("button", "art-btn");
  artBtn.type = "button";
  artBtn.setAttribute("aria-label", `Inspect ${card.name}`);
  let showingBack = false;
  const img = document.createElement("img");
  if (idx >= 10) img.loading = "lazy";
  img.decoding = "async";
  img.alt = card.name;
  if (card.image_url) {
    img.src = card.image_url;
    img.addEventListener("error", () => {
      img.classList.add("hidden");
      if (!artBtn.querySelector(".art-fallback")) {
        artBtn.appendChild(mk("span", "art-fallback", card.name));
      }
    });
  } else {
    artBtn.appendChild(mk("span", "art-fallback", card.name));
  }
  artBtn.appendChild(img);
  artBtn.addEventListener("click", () => openCardModal(getList(), idx, artBtn));
  tile.appendChild(artBtn);

  const info = mk("div", "card-info");
  const titleRow = mk("div", "card-title-row");
  const nameBtn = mk("button", "card-name-btn", card.name);
  nameBtn.type = "button";
  nameBtn.addEventListener("click", () => openCardModal(getList(), idx, nameBtn));
  const manaWrap = mk("span", "card-mana");
  manaInto(manaWrap, card.mana_cost || "");
  titleRow.append(nameBtn, manaWrap);
  info.appendChild(titleRow);

  const subRow = mk("div", "card-sub");
  const subBits = [card.type_line.split(" — ")[0]];
  if (card.stats) subBits.push(card.stats);
  if (card.edhrec_rank) subBits.push(`#${card.edhrec_rank.toLocaleString()}`);
  subRow.appendChild(mk("span", "", subBits.join(" · ")));
  if (card.back_image_url) {
    const flip = mk("button", "btn btn-xs btn-ghost", "Flip");
    flip.type = "button";
    flip.title = "Flip double-faced card";
    flip.addEventListener("click", (e) => {
      e.stopPropagation();
      showingBack = !showingBack;
      img.classList.remove("hidden");
      img.src = showingBack ? card.back_image_url : card.image_url;
    });
    subRow.appendChild(flip);
  }
  info.appendChild(subRow);

  const badges = mk("div", "card-badges");
  const chLbl = formatChannelSummary(card.channel_groups);
  if (chLbl) badges.appendChild(mk("span", "badge badge-match", chLbl));
  if (card.sim !== undefined && card.sim !== null) {
    badges.appendChild(mk("span", "badge badge-match", `Sim ${Math.round(card.sim * 100)}%`));
  }
  if (card.game_changer) badges.appendChild(mk("span", "badge badge-gc", "GC"));
  if (card.is_new_release) badges.appendChild(mk("span", "badge badge-new", `NEW ${card.released_at.slice(0, 4)}`));
  if (card.is_sleeper) badges.appendChild(mk("span", "badge badge-sleeper", "SLEEPER"));
  if (badges.childElementCount) info.appendChild(badges);

  const acts = mk("div", "card-actions");
  const bSim = mk("button", "btn btn-xs btn-ghost", "Sim");
  bSim.type = "button";
  bSim.title = "Find similar cards";
  bSim.addEventListener("click", () => jumpToSimilar(card.name));
  acts.appendChild(bSim);
  acts.append(...buildDecisionButtons(card));
  info.appendChild(acts);

  tile.appendChild(info);
  return tile;
}

function renderCards(container, getList, { appendFrom = 0, zeroStateBuilder = null } = {}) {
  const cards = typeof getList === "function" ? getList() : getList;
  const listGetter = typeof getList === "function" ? getList : () => cards;
  container.classList.toggle("view-list", viewMode === "list");
  if (appendFrom === 0) {
    container.replaceChildren();
  }
  if (!cards || !cards.length) {
    if (zeroStateBuilder) {
      container.appendChild(zeroStateBuilder());
    } else {
      const box = mk("div", "empty-state-box");
      box.appendChild(mk("p", "hint", "No matching cards found."));
      container.appendChild(box);
    }
    return;
  }
  const frag = document.createDocumentFragment();
  for (let i = appendFrom; i < cards.length; i++) {
    frag.appendChild(createCardElement(cards[i], i, listGetter));
  }
  container.appendChild(frag);
}

function buildDiscoverZeroState() {
  const box = mk("div", "empty-state-box");
  box.appendChild(mk("h3", "", "No cards matched all active filters"));
  box.appendChild(mk("p", "hint", "Try relaxing one constraint or switching tag mode from Require to Boost."));
  const acts = mk("div", "recovery-actions");
  if (search.mv) {
    const b = mk("button", "btn btn-xs btn-secondary", `Remove MV ≤ ${search.mv}`);
    b.type = "button";
    b.addEventListener("click", () => setSearch({ mv: "" }, { push: false }));
    acts.appendChild(b);
  }
  if (!search.boost && (search.tags.length || search.any.length || search.rx) && (search.q || search.like.length || search.useDeck)) {
    const b = mk("button", "btn btn-xs btn-secondary", "Switch tags to Boost");
    b.type = "button";
    b.addEventListener("click", () => setSearch({ boost: true }, { push: false }));
    acts.appendChild(b);
  }
  if (search.ci) {
    const b = mk("button", "btn btn-xs btn-ghost", `Remove color filter (${search.ci})`);
    b.type = "button";
    b.addEventListener("click", () => setSearch({ ci: "" }, { push: false }));
    acts.appendChild(b);
  }
  const bReset = mk("button", "btn btn-xs btn-ghost", "Clear all filters");
  bReset.type = "button";
  bReset.addEventListener("click", () => setSearch({}, { reset: true, push: false }));
  acts.appendChild(bReset);
  box.appendChild(acts);
  return box;
}

// ------------------------------------------------------------------ Card Detail Modal (Prev/Next + Inline Triage)
function preloadCardImage(card) {
  if (card && card.image_url) {
    const pre = new Image();
    pre.src = card.image_url;
  }
}

function openCardModal(list, index, triggerEl = null) {
  if (!Array.isArray(list) || !list.length) return;
  modalList = list;
  modalIndex = Math.max(0, Math.min(index, list.length - 1));
  if (triggerEl) modalTriggerEl = triggerEl;
  renderModalCurrent();
  const modal = $("card-modal");
  if (!modal.open) modal.showModal();
}

function renderModalCurrent() {
  const c = modalList[modalIndex];
  if (!c) return;
  preloadCardImage(modalList[modalIndex - 1]);
  preloadCardImage(modalList[modalIndex + 1]);

  const modal = $("card-modal");
  const body = $("card-modal-content");
  body.replaceChildren();
  body.dataset.cardKey = cardKey(c.name);

  // Left column: art + flip + prev/next navigation
  const artCol = mk("div", "modal-art");
  if (c.image_url) {
    const img = document.createElement("img");
    img.src = c.image_url;
    img.alt = c.name;
    artCol.appendChild(img);
    if (c.back_image_url) {
      let back = false;
      const flipBtn = mk("button", "btn btn-xs btn-ghost", "Flip Card Face");
      flipBtn.type = "button";
      flipBtn.addEventListener("click", () => {
        back = !back;
        img.src = back ? c.back_image_url : c.image_url;
      });
      artCol.appendChild(flipBtn);
    }
  }
  if (modalList.length > 1) {
    const nav = mk("div", "modal-nav-row");
    const prevBtn = mk("button", "btn btn-xs btn-ghost", "← Prev");
    prevBtn.type = "button";
    prevBtn.disabled = modalIndex === 0;
    prevBtn.addEventListener("click", () => stepModal(-1));

    const pos = mk("span", "hint", `${modalIndex + 1} / ${modalList.length}`);

    const nextBtn = mk("button", "btn btn-xs btn-ghost", "Next →");
    nextBtn.type = "button";
    nextBtn.disabled = modalIndex >= modalList.length - 1;
    nextBtn.addEventListener("click", () => stepModal(1));

    nav.append(prevBtn, pos, nextBtn);
    artCol.appendChild(nav);
  }

  // Right column: title, mana, inline triage, oracle, tags, actions
  const txtCol = mk("div");
  const head = mk("div", "modal-head");
  const titleWrap = mk("div", "modal-title-wrap");
  titleWrap.appendChild(mk("h2", "", c.name));
  const manaSpan = mk("span", "card-mana");
  manaInto(manaSpan, c.mana_cost || "");
  titleWrap.appendChild(manaSpan);

  const closeBtn = mk("button", "btn btn-xs btn-ghost", "✕ Close");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => closeCardModal());
  head.append(titleWrap, closeBtn);
  txtCol.appendChild(head);

  const metaBits = [
    c.type_line,
    c.stats,
    c.color_identity ? `CI: ${c.color_identity}` : "",
    c.edhrec_rank ? `EDHREC #${c.edhrec_rank.toLocaleString()}` : "unranked",
    c.released_at,
  ].filter(Boolean);
  txtCol.appendChild(mk("p", "modal-meta", metaBits.join(" · ")));

  // Inline Triage controls + 1-line reason
  const triBox = mk("div", "modal-triage-box");
  const triBtns = mk("div", "modal-triage-btns");
  triBtns.appendChild(mk("span", "hint", "Triage (K / S / R):"));
  const reasonInput = document.createElement("input");
  reasonInput.type = "text";
  reasonInput.placeholder = "Add a 1-line triage note…";
  reasonInput.value = getDecisionRecord(c.name)?.reason || "";
  for (const btn of buildDecisionButtons(c)) {
    btn.addEventListener("click", () => {
      reasonInput.value = getDecisionRecord(c.name)?.reason || "";
    });
    triBtns.appendChild(btn);
  }
  reasonInput.addEventListener("change", () => {
    const existingDec = getDecisionRecord(c.name)?.decision || "pending";
    setDecision(c, existingDec, { reason: reasonInput.value, toggleOff: false });
  });
  triBox.append(triBtns, reasonInput);
  txtCol.appendChild(triBox);

  // Parsed oracle text with mana symbols & reminder italics
  const oracleEl = mk("div", "modal-oracle");
  renderOracleInto(oracleEl, c.oracle);
  txtCol.appendChild(oracleEl);

  if (c.functional_tags && c.functional_tags.length) {
    const tgWrap = mk("div", "modal-tags");
    for (const slug of c.functional_tags) {
      const pill = mk("button", "inline-tag-link", `+ ${slug}`);
      pill.type = "button";
      pill.title = `Add tag ${slug} to Discover filters`;
      pill.addEventListener("click", () => {
        closeCardModal(false);
        addTagToSearch(slug);
      });
      tgWrap.appendChild(pill);
    }
    txtCol.appendChild(tgWrap);
  }

  const scoreBits = [];
  if (c.rrf_score !== undefined && c.rrf_score !== null) scoreBits.push(`RRF: ${c.rrf_score.toFixed(4)}`);
  if (c.sim !== undefined && c.sim !== null) scoreBits.push(`Similarity: ${(c.sim * 100).toFixed(1)}%`);
  if (c.channel_groups && c.channel_groups.length) scoreBits.push(`Channels: ${c.channel_groups.join(", ")}`);
  if (scoreBits.length) {
    txtCol.appendChild(mk("div", "modal-scores", scoreBits.join(" · ")));
  }

  const sfUrl = c.id ? `https://scryfall.com/card/${c.id}` : `https://scryfall.com/search?q=${encodeURIComponent(`!"${c.name}"`)}`;
  const foot = mk("div", "modal-foot");

  const bSim = mk("button", "btn btn-xs btn-secondary", "Find Similar");
  bSim.type = "button";
  bSim.addEventListener("click", () => {
    closeCardModal(false);
    jumpToSimilar(c.name);
  });

  const bCopyName = mk("button", "btn btn-xs btn-ghost", "Copy Name");
  bCopyName.type = "button";
  bCopyName.addEventListener("click", () => copyText(c.name, `Copied "${c.name}"`));

  const bCopyLink = mk("button", "btn btn-xs btn-ghost", "Copy Scryfall URL");
  bCopyLink.type = "button";
  bCopyLink.addEventListener("click", () => copyText(sfUrl, "Copied Scryfall link"));

  const sfLink = mk("a", "btn btn-xs btn-ghost", "Scryfall ↗");
  sfLink.href = sfUrl;
  sfLink.target = "_blank";
  sfLink.rel = "noopener noreferrer";

  foot.append(bSim, bCopyName, bCopyLink, sfLink);
  txtCol.appendChild(foot);

  body.append(artCol, txtCol);
}

function stepModal(delta) {
  const next = modalIndex + delta;
  if (next < 0 || next >= modalList.length) return;
  modalIndex = next;
  renderModalCurrent();
}

function closeCardModal(restoreFocus = true) {
  const modal = $("card-modal");
  if (modal.open) modal.close();
  if (restoreFocus && modalList[modalIndex]) {
    const key = cardKey(modalList[modalIndex].name);
    const tileBtn = document.querySelector(`[data-card-key="${CSS.escape(key)}"] .card-name-btn`);
    if (tileBtn) {
      tileBtn.scrollIntoView({ block: "nearest" });
      tileBtn.focus();
    } else if (modalTriggerEl && document.contains(modalTriggerEl)) {
      modalTriggerEl.focus();
    }
  }
}

// ------------------------------------------------------------------ Tab Switching
function activateTab(tabName, { syncUrl = true } = {}) {
  activeTab = tabName;
  document.querySelectorAll(".tab").forEach((b) => {
    const on = b.dataset.tab === tabName;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("hidden", p.id !== `tab-${tabName}`);
  });
  if (syncUrl) writeUrl(false);
}

// ------------------------------------------------------------------ Discover Execution
async function runDiscover({ append = false, clearError = true } = {}) {
  if (discoverLoading) return;
  if (clearError) showError("");
  if (!validateRegexInput(true)) {
    // Ensure advanced filters panel is visible so the user sees the inline regex error
    $("advanced-filters").classList.remove("hidden");
    $("filters-toggle").setAttribute("aria-expanded", "true");
    if ($("discover-grid").querySelector(".skeleton-tile")) {
      $("discover-grid").replaceChildren();
    }
    return;
  }

  const useDeck = Boolean(search.useDeck && committedDeck && committedDeck.text);
  const hasRankChannel = Boolean(search.q || search.like.length || useDeck);
  const payload = {
    concept: search.q || null,
    tags: search.tags.length ? search.tags : null,
    any_tags: search.any.length ? search.any : null,
    like: search.like.length ? search.like : null,
    for_deck_text: useDeck ? committedDeck.text : null,
    oracle_regex: search.rx || null,
    name_contains: search.name || null,
    ci: search.ci || null,
    mv_max: search.mv ? Number(search.mv) : null,
    card_types: search.type ? [search.type] : null,
    trigger_subject: search.trig || null,
    no_gc: search.noGc,
    // Send null when unchecked so WASM auto-excludes lands for deck synergy unless user explicitly overrides
    exclude_lands: search.noLands ? true : null,
    new_only: search.newOnly,
    strict_structured: !search.boost,
    sort: hasRankChannel ? search.sort : (search.sort === "rrf" ? "edhrec" : search.sort),
    top: discoverLimit,
  };

  const op = hasRankChannel ? "discover" : "find";
  const prevLen = append ? discoverItems.length : 0;
  const moreBtn = $("btn-discover-more");
  discoverLoading = true;
  moreBtn.disabled = true;
  const t0 = performance.now();
  try {
    const res = await callWorker(op, payload);
    const ms = Math.round(performance.now() - t0);
    discoverItems = res.top || [];

    const meta = $("discover-meta");
    meta.replaceChildren();
    const countLabel = (op === "discover" && search.boost)
      ? `Top ${res.shown.toLocaleString()} ranked · ${ms} ms`
      : `${res.total_matches.toLocaleString()} matches (showing ${res.shown.toLocaleString()}) · ${ms} ms`;
    meta.appendChild(mk("span", "", countLabel));
    if (res.inferred_tags && res.inferred_tags.length) {
      meta.appendChild(mk("span", "hint", `Inferred tags: ${res.inferred_tags.slice(0, 6).join(", ")}`));
    }

    renderCards($("discover-grid"), () => discoverItems, {
      appendFrom: append ? prevLen : 0,
      zeroStateBuilder: buildDiscoverZeroState,
    });

    const hasMore = discoverItems.length >= discoverLimit && discoverItems.length < res.total_matches;
    $("discover-more-wrap").classList.toggle("hidden", !hasMore);
  } catch (err) {
    showError(err.message);
    if ($("discover-grid").querySelector(".skeleton-tile")) {
      $("discover-grid").replaceChildren();
    }
  } finally {
    discoverLoading = false;
    moreBtn.disabled = false;
  }
}

// ------------------------------------------------------------------ Similar Execution
async function runSimilar({ append = false, push = false } = {}) {
  if (similarLoading) return;
  showError("");
  const seeds = splitList($("sim-cards").value, ";");
  if (!seeds.length) {
    showError("Enter at least one card name to search similar cards.");
    return;
  }
  similarSeeds = seeds;
  writeUrl(push);

  const mvMaxRaw = $("sim-mv-max").value;
  const ctype = $("sim-type").value;
  const prevLen = append ? similarItems.length : 0;
  const moreBtn = $("btn-similar-more");
  similarLoading = true;
  moreBtn.disabled = true;
  const t0 = performance.now();
  try {
    const res = await callWorker("similar", {
      like: seeds,
      ci: $("sim-ci").value.trim() || null,
      mv_max: mvMaxRaw ? Number(mvMaxRaw) : null,
      card_types: ctype ? [ctype] : null,
      no_gc: $("sim-no-gc").checked,
      exclude_lands: $("sim-no-lands").checked ? true : null,
      top: similarLimit,
    });
    const ms = Math.round(performance.now() - t0);
    similarItems = res.top || [];
    $("similar-meta").textContent = `Top ${res.shown} cards similar to ${seeds.join(", ")} · ${ms} ms`;
    renderCards($("similar-grid"), () => similarItems, { appendFrom: append ? prevLen : 0 });
    $("similar-more-wrap").classList.toggle("hidden", similarItems.length < similarLimit);
  } catch (err) {
    showError(err.message);
  } finally {
    similarLoading = false;
    moreBtn.disabled = false;
  }
}

function jumpToSimilar(cardName) {
  activateTab("similar", { syncUrl: false });
  $("sim-cards").value = cardName;
  similarLimit = SIMILAR_PAGE_SIZE;
  runSimilar({ push: true });
}

function addTagToSearch(slug) {
  activateTab("discover", { syncUrl: false });
  const nextTags = search.tags.includes(slug) ? search.tags : [...search.tags, slug];
  setSearch({ tags: nextTags }, { push: true });
}

function searchOnlyTag(slug) {
  activateTab("discover", { syncUrl: false });
  setSearch({ tags: [slug] }, { reset: true, push: true });
}

// ------------------------------------------------------------------ Active Deck Context & Deck Gaps
function renderActiveDeckBar() {
  const bar = $("active-deck-bar");
  bar.replaceChildren();
  if (!committedDeck) {
    bar.classList.add("hidden");
    return;
  }
  bar.classList.remove("hidden");
  const rep = committedDeck.report;

  const info = mk("div", "deck-context-info");
  info.appendChild(mk("strong", "", rep.commanders.join(" // ") || "Loaded Deck"));
  const ciWrap = mk("span", "card-mana");
  manaInto(ciWrap, rep.color_identity.split("").map((c) => `{${c}}`).join(""));
  info.appendChild(ciWrap);
  info.appendChild(mk("span", "hint", `· ${rep.composition.total} cards · ${rep.gaps.length} gap(s)`));

  const acts = mk("div", "deck-context-actions");
  const toggleUse = mk("button", `btn btn-xs ${search.useDeck ? "btn-secondary" : "btn-ghost"}`, search.useDeck ? "Using in Search ✓" : "Use in Search");
  toggleUse.type = "button";
  toggleUse.setAttribute("aria-pressed", String(search.useDeck));
  toggleUse.addEventListener("click", () => {
    setSearch({ useDeck: !search.useDeck }, { push: false });
  });

  const viewBtn = mk("button", "btn btn-xs btn-ghost", "View Gaps");
  viewBtn.type = "button";
  viewBtn.addEventListener("click", () => activateTab("deck"));

  const clearBtn = mk("button", "btn btn-xs btn-ghost", "Clear Deck");
  clearBtn.type = "button";
  clearBtn.addEventListener("click", clearActiveDeck);

  acts.append(toggleUse, viewBtn, clearBtn);
  bar.append(info, acts);
}

function clearDeckHashFromUrl() {
  if (window.location.hash.startsWith("#deck=")) {
    try {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    } catch {
      // ignore
    }
  }
}

function clearActiveDeck() {
  committedDeck = null;
  expandedRoleKey = null;
  $("deck-text").value = "";
  $("deck-dirty-banner").classList.add("hidden");
  $("share-url-fallback").classList.add("hidden");
  $("deck-report").replaceChildren();
  $("deck-report").classList.add("hidden");
  $("deck-empty-hint").classList.remove("hidden");
  clearDeckHashFromUrl();
  if (search.useDeck) {
    setSearch({ useDeck: false }, { push: false });
  } else {
    renderActiveDeckBar();
  }
}

function highlightErrorLineInTextarea(errMessage) {
  const m = /Unparseable decklist line:\s*'(.+)'/.exec(errMessage || "");
  if (!m) return;
  const badLine = m[1];
  const ta = $("deck-text");
  const idx = ta.value.indexOf(badLine);
  if (idx >= 0) {
    ta.focus();
    ta.setSelectionRange(idx, idx + badLine.length);
  }
}

async function runDeckAnalysis({ fromHash = false } = {}) {
  showError("");
  const deckText = $("deck-text").value.trim();
  if (!deckText) {
    showError("Paste a decklist, try the sample deck, or load a file first.");
    return false;
  }
  try {
    const rep = await callWorker("gaps", { deck: deckText });
    committedDeck = { text: deckText, report: rep };
    if (!fromHash && lastHashDeckText !== null && deckText !== lastHashDeckText) {
      clearDeckHashFromUrl();
      lastHashDeckText = null;
    }
    expandedRoleKey = null;
    $("deck-dirty-banner").classList.add("hidden");
    $("deck-empty-hint").classList.add("hidden");
    renderDeckReport(rep);
    renderActiveDeckBar();
    renderActivePills();
    if (!fromHash && search.useDeck) {
      runDiscover();
    }
    return true;
  } catch (err) {
    showError(err.message);
    highlightErrorLineInTextarea(err.message);
    return false;
  }
}

async function openRoleCardInModal(roleCards, clickedIndex) {
  try {
    const details = await Promise.all(
      roleCards.map((nm) => callWorker("card_detail", { card: nm }).catch(() => null))
    );
    const valid = details.filter(Boolean);
    if (!valid.length) return;
    const targetName = roleCards[clickedIndex];
    const startIdx = Math.max(0, valid.findIndex((c) => cardKey(c.name) === cardKey(targetName)));
    openCardModal(valid, startIdx);
  } catch (err) {
    showError(err.message);
  }
}

function renderDeckReport(rep) {
  const root = $("deck-report");
  root.replaceChildren();
  root.classList.remove("hidden");

  const comp = rep.composition;
  const sumBox = mk("div", "report-box");
  const h3 = mk("h3");
  h3.append(document.createTextNode(rep.commanders.join(" // ") || "No commander detected"));
  const ciWrap = mk("span", "card-mana");
  manaInto(ciWrap, rep.color_identity.split("").map((c) => `{${c}}`).join(""));
  h3.appendChild(ciWrap);
  sumBox.appendChild(h3);

  const strip = mk("div", "stat-strip");
  strip.append(
    mk("span", "", `Total: ${comp.total} cards`),
    mk("span", "", `Lands: ${comp.lands}${comp.mdfc_lands ? ` (+${comp.mdfc_lands} MDFC)` : ""}`),
    mk("span", "", `Creatures: ${comp.creatures}`),
    mk("span", "", `Noncreatures: ${comp.noncreatures}`),
    mk("span", "", `Avg MV: ${comp.avg_mv_nonland}`),
    mk("span", "", `Effective 4-drops: ${comp.effective_four_drops}`),
    mk("span", "", `Game Changers: ${comp.game_changers_count}${comp.game_changers.length ? ` (${comp.game_changers.join(", ")})` : ""}`),
  );
  sumBox.appendChild(strip);

  // Split Charts: Mana Curve + Nonland cards by color
  const charts = mk("div", "charts-split");

  const curveBox = mk("div");
  curveBox.appendChild(mk("div", "chart-title", "Mana Curve (Nonlands)"));
  const bars = mk("div", "curve-bars");
  const order = ["0-1", "2", "3", "4", "5", "6+"];
  const maxC = Math.max(1, ...order.map((k) => comp.curve[k] || 0));
  for (const k of order) {
    const cnt = comp.curve[k] || 0;
    const col = mk("div", "curve-col");
    col.appendChild(mk("span", "", String(cnt)));
    const bar = mk("div", "curve-bar");
    bar.style.height = `${Math.max(3, Math.round((cnt / maxC) * 64))}px`;
    col.appendChild(bar);
    col.appendChild(mk("span", "", k));
    bars.appendChild(col);
  }
  curveBox.appendChild(bars);

  const colorBox = mk("div");
  colorBox.appendChild(mk("div", "chart-title", "Nonland cards by color"));
  const colorBars = mk("div", "color-bars");
  const cOrder = ["W", "U", "B", "R", "G"];
  const maxCol = Math.max(1, ...cOrder.map((k) => comp.color_counts[k] || 0));
  for (const colKey of cOrder) {
    const cnt = comp.color_counts[colKey] || 0;
    if (cnt === 0 && !rep.color_identity.includes(colKey)) continue;
    const r = mk("div", "color-bar-row");
    const sym = mk("span");
    manaInto(sym, `{${colKey}}`);
    const track = mk("div", "color-bar-track");
    const fill = mk("div", `color-bar-fill cb-${colKey}`);
    fill.style.width = `${Math.round((cnt / maxCol) * 100)}%`;
    track.appendChild(fill);
    r.append(sym, track, mk("span", "hint", String(cnt)));
    colorBars.appendChild(r);
  }
  if (!colorBars.childElementCount) {
    colorBars.appendChild(mk("p", "hint", "Colorless spells only."));
  }
  colorBox.appendChild(colorBars);

  charts.append(curveBox, colorBox);
  sumBox.appendChild(charts);

  if (rep.legality_issues.length || rep.missing_from_oracle.length) {
    for (const iss of rep.legality_issues) sumBox.appendChild(mk("div", "issue-item", `! ${iss}`));
    if (rep.missing_from_oracle.length) {
      sumBox.appendChild(mk("div", "issue-item", `! Unrecognized cards: ${rep.missing_from_oracle.join(", ")}`));
    }
  } else {
    sumBox.appendChild(mk("p", "ok-banner", "✓ Legality checks passed (100 cards, valid commander pairing, singleton, color identity)."));
  }
  root.appendChild(sumBox);

  // Detected Gaps
  const gapBox = mk("div", "report-box");
  gapBox.appendChild(mk("h3", "", `Detected Gaps (${rep.gaps.length})`));
  if (!rep.gaps.length) {
    gapBox.appendChild(mk("p", "hint", "No major baseline gaps detected."));
  } else {
    for (const g of rep.gaps) {
      const row = mk("div", "gap-row");
      const txt = mk("div");
      const sev = g.severity.toLowerCase();
      txt.append(
        mk("span", `gap-sev sev-${sev}`, g.severity.toUpperCase()),
        mk("strong", "", `${g.id}: `),
        document.createTextNode(g.summary),
      );
      row.appendChild(txt);
      if (g.query) {
        const btn = mk("button", "btn btn-xs btn-secondary", "Search Upgrades");
        btn.type = "button";
        btn.addEventListener("click", () => applyGapQuery(g.query));
        row.appendChild(btn);
      }
      gapBox.appendChild(row);
    }
  }
  root.appendChild(gapBox);

  // Role Coverage: 5 engine-backed targets + other roles, all clickable to inspect cards
  const roleBox = mk("div", "report-box");
  roleBox.appendChild(mk("h3", "", "Role Coverage (click any role to inspect cards)"));

  const drawerHost = mk("div", "role-cards-drawer hidden");
  function showRoleDrawer(roleKey) {
    if (expandedRoleKey === roleKey) {
      expandedRoleKey = null;
      drawerHost.classList.add("hidden");
      roleBox.querySelectorAll(".active").forEach((el) => el.classList.remove("active"));
      return;
    }
    expandedRoleKey = roleKey;
    roleBox.querySelectorAll("[data-role-key]").forEach((el) => {
      el.classList.toggle("active", el.dataset.roleKey === roleKey);
    });
    const cards = rep.roles[roleKey] || [];
    drawerHost.replaceChildren();
    const head = mk("div", "role-cards-head");
    head.append(
      mk("strong", "", `${ROLE_LABELS[roleKey] || roleKey} (${cards.length})`),
      mk("span", "hint", "Click any card to inspect"),
    );
    drawerHost.appendChild(head);
    if (!cards.length) {
      drawerHost.appendChild(mk("p", "hint", "No cards in this deck match this role."));
    } else {
      const list = mk("div", "role-cards-list");
      cards.forEach((nm, i) => {
        const pill = mk("button", "role-card-pill", nm);
        pill.type = "button";
        pill.addEventListener("click", () => openRoleCardInModal(cards, i));
        list.appendChild(pill);
      });
      drawerHost.appendChild(list);
    }
    drawerHost.classList.remove("hidden");
  }

  const isBlue = rep.color_identity.includes("U");
  const targetsGrid = mk("div", "role-targets-grid");
  const targetKeys = new Set();
  for (const t of ROLE_TARGETS) {
    if (t.blueOnly && !isBlue) continue;
    targetKeys.add(t.key);
    const cnt = rep.role_counts[t.key] || 0;
    const pct = Math.min(100, Math.round((cnt / t.target) * 100));
    const card = mk("button", "role-target-card");
    card.type = "button";
    card.dataset.roleKey = t.key;
    const top = mk("div", "role-target-top");
    top.append(mk("span", "", t.label), mk("strong", "", `${cnt} / ${t.target}`));
    const track = mk("div", "role-progress-track");
    const fill = mk("div", `role-progress-fill ${cnt >= t.target ? "met" : "low"}`);
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    card.append(top, track);
    card.addEventListener("click", () => showRoleDrawer(t.key));
    targetsGrid.appendChild(card);
  }
  roleBox.appendChild(targetsGrid);

  const otherGrid = mk("div", "role-grid");
  for (const [roleKey, cnt] of Object.entries(rep.role_counts)) {
    if (targetKeys.has(roleKey)) continue;
    const chip = mk("button", "role-chip");
    chip.type = "button";
    chip.dataset.roleKey = roleKey;
    chip.append(mk("span", "", ROLE_LABELS[roleKey] || roleKey), mk("strong", "", String(cnt)));
    chip.addEventListener("click", () => showRoleDrawer(roleKey));
    otherGrid.appendChild(chip);
  }
  roleBox.append(otherGrid, drawerHost);
  root.appendChild(roleBox);
}

function applyGapQuery(q) {
  activateTab("discover", { syncUrl: false });
  const hasCmdr = Boolean(committedDeck && committedDeck.report.commanders.length > 0);
  setSearch(
    {
      tags: q.tags_all || [],
      any: q.any_tag_groups || [],
      ci: hasCmdr ? (q.ci || "") : "",
      mv: q.mv_max != null ? String(q.mv_max) : "",
      type: q.card_types && q.card_types[0] ? q.card_types[0] : "",
      noGc: Boolean(q.no_gc),
      noLands: Boolean(q.exclude_lands),
      useDeck: Boolean(committedDeck),
      boost: false,
      sort: "rrf",
    },
    { reset: true, push: true }
  );
}

function runDeckDiscoveryShortcut(sortMode, newOnly = false) {
  if (!committedDeck) {
    if ($("deck-text").value.trim()) {
      runDeckAnalysis().then(() => {
        if (committedDeck) runDeckDiscoveryShortcut(sortMode, newOnly);
      });
    } else {
      showError("Analyze a decklist first.");
    }
    return;
  }
  activateTab("discover", { syncUrl: false });
  setSearch(
    {
      noGc: true,
      noLands: true,
      newOnly,
      useDeck: true,
      sort: sortMode,
    },
    { reset: true, push: true }
  );
}

async function shareCurrentDeck() {
  const txt = $("deck-text").value.trim() || (committedDeck && committedDeck.text) || "";
  if (!txt) {
    showError("Paste or load a decklist first to share.");
    return;
  }
  try {
    const frag = await encodeDeckFragment(txt);
    const shareUrl = `${window.location.origin}${window.location.pathname}#deck=${frag}`;
    const copied = await copyText(shareUrl, "Copied shareable #deck= link!");
    const fallback = $("share-url-fallback");
    if (!copied) {
      $("share-url-input").value = shareUrl;
      fallback.classList.remove("hidden");
    } else {
      fallback.classList.add("hidden");
    }
  } catch (err) {
    showError(err.message);
  }
}

async function loadSampleDeck() {
  try {
    const resp = await fetch("./sample-deck.txt");
    if (!resp.ok) throw new Error(`HTTP ${resp.status} loading sample deck`);
    const text = await resp.text();
    $("deck-text").value = text;
    clearDeckHashFromUrl();
    await runDeckAnalysis();
  } catch (err) {
    showError(err.message);
  }
}

// ------------------------------------------------------------------ Tags Catalog & Tab
async function loadAllTagsCatalog() {
  try {
    allTagsCatalog = await callWorker("tags", { query: "", limit: 0 });
    renderTagsTab($("tags-query").value);
  } catch {
    // ignore background error
  }
}

function renderTagsTab(query) {
  const q = String(query || "").trim().toLowerCase();
  const filtered = q
    ? allTagsCatalog.filter((t) => t.slug.includes(q) || (t.description || "").toLowerCase().includes(q))
    : allTagsCatalog;
  const shown = filtered.slice(0, 120);
  $("tags-meta").textContent = `${filtered.length.toLocaleString()} tags matching${filtered.length > shown.length ? ` (showing top ${shown.length})` : ""}`;

  const root = $("tags-list");
  root.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const t of shown) {
    const row = mk("article", "tag-row");
    const top = mk("div", "tag-row-top");
    top.append(mk("span", "tag-slug", t.slug), mk("span", "badge badge-muted", `${t.cards.toLocaleString()} cards`));
    const desc = mk("div", "tag-desc");
    renderTagDescInto(desc, t.description || "", (linkedSlug) => {
      $("tags-query").value = linkedSlug;
      renderTagsTab(linkedSlug);
    });

    const acts = mk("div", "tag-row-actions");
    const bAdd = mk("button", "btn btn-xs btn-secondary", "+ Add to filters");
    bAdd.type = "button";
    bAdd.addEventListener("click", () => addTagToSearch(t.slug));

    const bOnly = mk("button", "btn btn-xs btn-ghost", "Search only");
    bOnly.type = "button";
    bOnly.addEventListener("click", () => searchOnlyTag(t.slug));

    acts.append(bAdd, bOnly);
    row.append(top, desc, acts);
    frag.appendChild(row);
  }
  root.appendChild(frag);
}

// ------------------------------------------------------------------ Autocomplete Providers
function searchTagsSync(tok) {
  const q = tok.toLowerCase();
  const prefix = [];
  const sub = [];
  for (const t of allTagsCatalog) {
    if (t.slug.startsWith(q)) prefix.push(t);
    else if (t.slug.includes(q)) sub.push(t);
  }
  return [...prefix, ...sub].slice(0, 12).map((t) => ({
    value: t.slug,
    label: t.slug,
    meta: `${t.cards.toLocaleString()} cards`,
  }));
}

async function searchCardNamesAsync(tok) {
  if (!indexReady || tok.length < 2) return [];
  const res = await callWorker("find", { name_contains: tok, top: 40, sort: "edhrec" });
  const q = tok.toLowerCase();
  const ranked = (res.top || []).slice().sort((a, b) => {
    const al = a.name.toLowerCase();
    const bl = b.name.toLowerCase();
    const score = (s) => (s === q ? 0 : s.startsWith(q) ? 1 : s.includes(` ${q}`) ? 2 : 3);
    const d = score(al) - score(bl);
    if (d !== 0) return d;
    return (a.edhrec_rank || 999999) - (b.edhrec_rank || 999999);
  });
  return ranked.slice(0, 10).map((c) => ({
    value: c.name,
    label: c.name,
    meta: c.mana_cost || c.type_line.split(" — ")[0],
  }));
}

// ------------------------------------------------------------------ #deck=... URL Fragment Boot
async function loadDeckFromHash({ switchTab = true } = {}) {
  const hash = window.location.hash || "";
  if (!hash.startsWith("#deck=")) return { attempted: false, ok: false };
  try {
    const deckText = await decodeDeckFragment(hash.slice("#deck=".length));
    lastHashDeckText = deckText.trim();
    $("deck-text").value = deckText;
    if (switchTab) activateTab("deck", { syncUrl: false });
    const ok = await runDeckAnalysis({ fromHash: true });
    return { attempted: true, ok };
  } catch (err) {
    showError(`Could not decode #deck= URL fragment: ${err.message}`);
    return { attempted: true, ok: false };
  }
}

async function handleInitialBoot() {
  const draftConcept = $("q-concept").value.trim();
  const draftName = $("q-name").value.trim();
  const { next, explicitTab, simParam } = readStateFromUrl();
  if (draftConcept && !next.q) next.q = draftConcept;
  if (draftName && !next.name) next.name = draftName;
  search = next;
  saveViewMode(viewMode);
  syncFormFromSearch();

  const hashRes = await loadDeckFromHash({ switchTab: !explicitTab });
  renderActivePills();

  if (explicitTab && ["discover", "similar", "deck", "tags"].includes(explicitTab)) {
    activateTab(explicitTab, { syncUrl: false });
  }
  if (simParam) {
    $("sim-cards").value = simParam;
    if (activeTab === "similar") runSimilar();
  }
  queuedSearchAfterReady = false;
  runDiscover({ clearError: !(hashRes.attempted && !hashRes.ok) });
}

// ------------------------------------------------------------------ Lossless Triage Drawer UI
function renderTriageDrawer() {
  const allItems = Array.from(triageState.cards.values());
  $("triage-count").textContent = String(allItems.length);

  const counts = { all: allItems.length, pending: 0, keep: 0, spare: 0, reject: 0 };
  for (const it of allItems) {
    if (it.decision in counts) counts[it.decision] += 1;
  }
  document.querySelectorAll("#triage-filters .triage-tab").forEach((btn) => {
    const k = btn.dataset.tfilter;
    btn.classList.toggle("active", k === triageFilter);
    const span = btn.querySelector(".tf-cnt");
    if (span) span.textContent = String(counts[k] ?? 0);
  });

  const filtered = triageFilter === "all" ? allItems : allItems.filter((it) => it.decision === triageFilter);
  const root = $("triage-list");
  root.replaceChildren();
  if (!filtered.length) {
    root.appendChild(
      mk(
        "p",
        "hint",
        allItems.length
          ? `No cards marked "${triageFilter}".`
          : "Mark cards Keep / Spare / Reject from any grid or modal, or import a CLI triage.json ledger."
      )
    );
    return;
  }

  const order = { keep: 0, spare: 1, pending: 2, reject: 3 };
  filtered.sort((a, b) => (order[a.decision] ?? 9) - (order[b.decision] ?? 9) || a.name.localeCompare(b.name));

  for (const it of filtered) {
    const el = mk("div", "triage-item");
    const hd = mk("div", "triage-item-head");
    const title = mk("div", "triage-item-title");
    const nmBtn = mk("button", "card-name-btn", it.name);
    nmBtn.type = "button";
    nmBtn.addEventListener("click", async () => {
      try {
        const det = await callWorker("card_detail", { card: it.name });
        openCardModal([det], 0, nmBtn);
      } catch (err) {
        showError(err.message);
      }
    });
    title.appendChild(nmBtn);
    if (it.mana_cost) {
      const ms = mk("span", "card-mana");
      manaInto(ms, it.mana_cost);
      title.appendChild(ms);
    }
    const badgeCls = it.decision === "pending" ? "badge-muted" : `badge-${it.decision}`;
    title.appendChild(mk("span", `badge ${badgeCls}`, it.decision.toUpperCase()));

    const rm = mk("button", "btn btn-xs btn-ghost", "✕");
    rm.type = "button";
    rm.title = `Remove ${it.name}`;
    rm.setAttribute("aria-label", `Remove ${it.name} from triage`);
    rm.addEventListener("click", () => setDecision(it, null));

    hd.append(title, rm);

    const decRow = mk("div", "row");
    decRow.style.gap = "4px";
    for (const dec of ["keep", "spare", "reject"]) {
      const b = mk("button", `btn btn-xs btn-ghost btn-dec-${dec}${it.decision === dec ? " on" : ""}`, dec[0].toUpperCase() + dec.slice(1));
      b.type = "button";
      b.addEventListener("click", () => setDecision(it, dec, { toggleOff: false }));
      decRow.appendChild(b);
    }

    const inp = document.createElement("input");
    inp.type = "text";
    inp.placeholder = "1-line reason…";
    inp.value = it.reason || "";
    inp.addEventListener("change", () => {
      // Update record & persist without re-rendering drawer DOM (avoids swallowing sibling button clicks on blur)
      setDecision(it, it.decision, { reason: inp.value, toggleOff: false, silentDrawer: true });
    });

    el.append(hd, decRow, inp);
    root.appendChild(el);
  }
}

function importTriageJsonText(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    showToast("Invalid JSON file.", { tone: "err" });
    return;
  }
  const rawCards = parsed && typeof parsed === "object" && parsed.cards && typeof parsed.cards === "object"
    ? parsed.cards
    : parsed;
  if (!rawCards || typeof rawCards !== "object" || Array.isArray(rawCards)) {
    showToast("Unrecognized triage ledger JSON structure.", { tone: "err" });
    return;
  }

  if (parsed.gaps && typeof parsed.gaps === "object" && !Array.isArray(parsed.gaps)) {
    triageState.gaps = { ...triageState.gaps, ...parsed.gaps };
  }

  let imported = 0;
  let keptBrowser = 0;
  for (const [k, rec] of Object.entries(rawCards)) {
    if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
    const nm = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : k;
    const key = cardKey(nm);
    const incDec = VALID_DECISIONS.has(rec.decision) ? rec.decision : "pending";
    const existing = triageState.cards.get(key);
    if (existing) {
      // Preserve CLI metadata fields losslessly; union gaps/sources; keep non-empty browser decision/reason on conflict
      const useBrowser = existing.decision !== "pending" && existing.decision !== incDec;
      if (useBrowser) keptBrowser += 1;
      const mergedGaps = Array.from(
        new Set([...(Array.isArray(rec.gaps) ? rec.gaps : []), ...(Array.isArray(existing.gaps) ? existing.gaps : [])])
      );
      const mergedSources = Array.from(
        new Set([...(Array.isArray(rec.sources) ? rec.sources : []), ...(Array.isArray(existing.sources) ? existing.sources : [])])
      );
      triageState.cards.set(key, {
        ...rec,
        ...existing,
        name: existing.name || nm,
        mana_cost: existing.mana_cost || (typeof rec.mana_cost === "string" ? rec.mana_cost : ""),
        edhrec_rank: existing.edhrec_rank ?? (typeof rec.edhrec_rank === "number" ? rec.edhrec_rank : null),
        gaps: mergedGaps.length ? mergedGaps : ["web"],
        sources: mergedSources.length ? mergedSources : ["web"],
        decision: useBrowser ? existing.decision : incDec,
        reason: useBrowser ? (existing.reason || rec.reason || "") : (rec.reason || existing.reason || ""),
      });
    } else {
      triageState.cards.set(key, {
        ...rec,
        name: nm,
        decision: incDec,
        mana_cost: typeof rec.mana_cost === "string" ? rec.mana_cost : "",
        edhrec_rank: typeof rec.edhrec_rank === "number" ? rec.edhrec_rank : null,
        reason: typeof rec.reason === "string" ? rec.reason : "",
      });
      imported += 1;
    }
    syncCardDecisionButtons(nm);
  }
  saveTriageState();
  const msg = keptBrowser
    ? `Imported ${imported} card(s); kept ${keptBrowser} local browser decision(s) on conflict.`
    : `Imported ${imported} card(s) losslessly from triage.json.`;
  showToast(msg, { tone: "ok" });
}

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function setDrawerOpen(open) {
  $("triage-drawer").classList.toggle("hidden", !open);
  $("triage-toggle").setAttribute("aria-expanded", String(open));
}

// ------------------------------------------------------------------ Event Wiring
$("logo-home").addEventListener("click", () => {
  activateTab("discover", { syncUrl: false });
  setSearch({}, { reset: true, push: true });
});

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

document.querySelectorAll(".view-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    saveViewMode(btn.dataset.view);
    writeUrl(false);
  });
});

// Starter example chips
document.querySelectorAll("#example-chips .chip-example").forEach((btn) => {
  btn.addEventListener("click", () => {
    setSearch(
      {
        q: btn.dataset.concept || "",
        tags: btn.dataset.tags ? splitList(btn.dataset.tags, ",") : [],
        ci: btn.dataset.ci || "",
        mv: btn.dataset.mv || "",
        sort: btn.dataset.sort || "rrf",
        noGc: btn.dataset.nogc === "1",
        noLands: btn.dataset.nolands === "1",
      },
      { reset: true, push: true }
    );
  });
});

// Color identity pips (C mutually exclusive with WUBRG)
document.querySelectorAll("#ci-picker .pip").forEach((btn) => {
  btn.addEventListener("click", () => {
    const col = btn.dataset.color;
    const curResolved = resolveCiAlias(search.ci);
    let nextCi = "";
    if (col === "C") {
      nextCi = curResolved === "C" ? "" : "C";
    } else {
      const set = new Set(curResolved === "C" ? [] : curResolved.split("").filter((c) => "WUBRG".includes(c)));
      if (set.has(col)) set.delete(col);
      else set.add(col);
      nextCi = ["W", "U", "B", "R", "G"].filter((c) => set.has(c)).join("");
    }
    setSearch({ ci: nextCi }, { push: false });
  });
});

// Immediate selects & checkboxes
$("q-type").addEventListener("change", () => setSearch({ type: $("q-type").value }, { push: false }));
$("q-mv-max").addEventListener("change", () => setSearch({ mv: $("q-mv-max").value }, { push: false }));
$("q-sort").addEventListener("change", () => setSearch({ sort: $("q-sort").value }, { push: false }));
$("q-trig").addEventListener("change", () => setSearch({ trig: $("q-trig").value }, { push: false }));
$("q-no-gc").addEventListener("change", () => setSearch({ noGc: $("q-no-gc").checked }, { push: false }));
$("q-no-lands").addEventListener("change", () => setSearch({ noLands: $("q-no-lands").checked }, { push: false }));
$("q-new-only").addEventListener("change", () => setSearch({ newOnly: $("q-new-only").checked }, { push: false }));
$("q-use-deck").addEventListener("change", () => setSearch({ useDeck: $("q-use-deck").checked }, { push: false }));
$("q-tag-mode").addEventListener("change", () => setSearch({ boost: $("q-tag-mode").value === "boost" }, { push: false }));
$("q-ci").addEventListener("input", () => syncPipsFromCi($("q-ci").value));
$("q-regex").addEventListener("input", () => validateRegexInput(true));

// Collapsible Filters toggle
$("filters-toggle").addEventListener("click", () => {
  const panel = $("advanced-filters");
  const isOpen = panel.classList.toggle("hidden") === false;
  $("filters-toggle").setAttribute("aria-expanded", String(isOpen));
});

$("btn-reset-filters").addEventListener("click", () => {
  setSearch({}, { reset: true, push: false });
});

$("discover-form").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!validateRegexInput(true)) return;
  setSearch(readFormIntoSearch(), { push: true });
});

$("btn-discover-more").addEventListener("click", () => {
  discoverLimit += DISCOVER_PAGE_SIZE;
  runDiscover({ append: true });
});

$("similar-form").addEventListener("submit", (e) => {
  e.preventDefault();
  similarLimit = SIMILAR_PAGE_SIZE;
  runSimilar();
});

$("btn-similar-more").addEventListener("click", () => {
  similarLimit += SIMILAR_PAGE_SIZE;
  runSimilar({ append: true });
});

// Deck Gaps controls
$("btn-load-sample").addEventListener("click", loadSampleDeck);
$("btn-analyze-deck").addEventListener("click", runDeckAnalysis);
$("btn-deck-synergy").addEventListener("click", () => runDeckDiscoveryShortcut("rrf", false));
$("btn-deck-sleepers").addEventListener("click", () => runDeckDiscoveryShortcut("sleeper", false));
$("btn-deck-newest").addEventListener("click", () => runDeckDiscoveryShortcut("newest", true));
$("btn-share-deck").addEventListener("click", shareCurrentDeck);
$("btn-clear-deck").addEventListener("click", clearActiveDeck);
$("btn-copy-share-fallback").addEventListener("click", () => copyText($("share-url-input").value, "Copied deck URL"));

$("deck-text").addEventListener("input", () => {
  if (committedDeck && $("deck-text").value.trim() !== committedDeck.text) {
    $("deck-dirty-banner").classList.remove("hidden");
  } else {
    $("deck-dirty-banner").classList.add("hidden");
  }
});

$("deck-file").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $("deck-text").value = await file.text();
  e.target.value = "";
  clearDeckHashFromUrl();
  runDeckAnalysis();
});

// Tags search (instant client-side filter over full catalog)
$("tags-query").addEventListener("input", (e) => {
  renderTagsTab(e.target.value);
});

// Triage drawer controls
$("triage-toggle").addEventListener("click", () => {
  setDrawerOpen($("triage-drawer").classList.contains("hidden"));
});
$("triage-close").addEventListener("click", () => setDrawerOpen(false));

document.querySelectorAll("#triage-filters .triage-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    triageFilter = btn.dataset.tfilter;
    renderTriageDrawer();
  });
});

$("triage-import-file").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  importTriageJsonText(await file.text());
  e.target.value = "";
});

$("triage-clear").addEventListener("click", () => {
  if (!triageState.cards.size) return;
  const backup = {
    gaps: { ...triageState.gaps },
    cards: new Map(triageState.cards),
  };
  const clearedNames = Array.from(backup.cards.values()).map((r) => r.name);
  triageState = { gaps: {}, cards: new Map() };
  saveTriageState();
  clearedNames.forEach(syncCardDecisionButtons);
  showToast(`Cleared ${clearedNames.length} triaged card(s).`, {
    actionLabel: "Undo",
    tone: "warn",
    durationMs: 7000,
    onAction: () => {
      // Merge restored backup with any newer decisions made since clearing
      const mergedCards = new Map(backup.cards);
      for (const [k, v] of triageState.cards.entries()) {
        mergedCards.set(k, v);
      }
      triageState = {
        gaps: { ...backup.gaps, ...triageState.gaps },
        cards: mergedCards,
      };
      saveTriageState();
      clearedNames.forEach(syncCardDecisionButtons);
      showToast("Restored triage ledger.", { tone: "ok", durationMs: 2500 });
    },
  });
});

$("triage-export-json").addEventListener("click", () => {
  const ledger = {
    updated_at: new Date().toISOString(),
    gaps: triageState.gaps,
    cards: Object.fromEntries(Array.from(triageState.cards.values()).map((r) => [r.name, r])),
  };
  downloadText("triage.json", JSON.stringify(ledger, null, 2) + "\n", "application/json");
});

$("triage-export-md").addEventListener("click", () => {
  const lines = ["# Candidate Triage Ledger", "", "| Card | Decision | Reason |", "|---|---|---|"];
  for (const it of triageState.cards.values()) {
    const r = (it.reason || "").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
    lines.push(`| **${it.name.replace(/\|/g, "\\|")}** | \`${it.decision}\` | ${r} |`);
  }
  downloadText("triage.md", lines.join("\n") + "\n", "text/markdown");
});

// Modal backdrop & Esc handling
$("card-modal").addEventListener("click", (e) => {
  if (e.target === $("card-modal")) closeCardModal();
});
$("card-modal").addEventListener("cancel", (e) => {
  e.preventDefault();
  closeCardModal();
});

// Global keyboard shortcuts (`/`, `Esc`, modal `←`/`→`/`K`/`S`/`R`)
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
  const tag = (document.activeElement?.tagName || "").toUpperCase();
  const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  const modal = $("card-modal");
  const drawerOpen = !$("triage-drawer").classList.contains("hidden");

  if (e.key === "Escape") {
    if (modal.open) {
      e.preventDefault();
      closeCardModal();
    } else if (drawerOpen) {
      e.preventDefault();
      setDrawerOpen(false);
    }
    return;
  }

  if (modal.open && !inInput) {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepModal(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      stepModal(1);
    } else if (e.key.toLowerCase() === "k" && modalList[modalIndex]) {
      e.preventDefault();
      setDecision(modalList[modalIndex], "keep", { toggleOff: false });
      renderModalCurrent();
    } else if (e.key.toLowerCase() === "s" && modalList[modalIndex]) {
      e.preventDefault();
      setDecision(modalList[modalIndex], "spare", { toggleOff: false });
      renderModalCurrent();
    } else if (e.key.toLowerCase() === "r" && modalList[modalIndex]) {
      e.preventDefault();
      setDecision(modalList[modalIndex], "reject", { toggleOff: false });
      renderModalCurrent();
    }
    return;
  }

  if (e.key === "/" && !inInput && !modal.open) {
    e.preventDefault();
    const targetId = activeTab === "similar" ? "sim-cards" : activeTab === "tags" ? "tags-query" : "q-concept";
    const el = $(targetId);
    if (el) el.focus();
  }
});

// Browser back/forward & hashchange sync
window.addEventListener("popstate", () => {
  const { next, explicitTab, simParam } = readStateFromUrl();
  search = next;
  if (explicitTab && ["discover", "similar", "deck", "tags"].includes(explicitTab)) {
    activateTab(explicitTab, { syncUrl: false });
  } else {
    activateTab("discover", { syncUrl: false });
  }
  syncFormFromSearch();
  renderActivePills();
  if (simParam !== null) {
    $("sim-cards").value = simParam;
  }
  if (!indexReady) return;
  if (activeTab === "similar" && $("sim-cards").value.trim()) {
    similarLimit = SIMILAR_PAGE_SIZE;
    runSimilar({ push: false });
  } else if (activeTab === "discover") {
    runDiscover();
  }
});

window.addEventListener("hashchange", () => {
  if (indexReady) loadDeckFromHash({ switchTab: true });
});

// Wire accessible combobox autocompletes
attachCombobox($("q-tags"), {
  fetchItems: searchTagsSync,
  separator: ",",
  debounceMs: 30,
  onSelect: () => setSearch({ tags: splitList($("q-tags").value, ",") }, { push: false }),
});
attachCombobox($("q-any-tags"), {
  fetchItems: searchTagsSync,
  separator: ",",
  tokenSplitRe: /[,;]/,
  debounceMs: 30,
  onSelect: () => {
    const groups = splitList($("q-any-tags").value, ";")
      .map((g) => splitList(g, ","))
      .filter((g) => g.length > 0);
    setSearch({ any: groups }, { push: false });
  },
});
attachCombobox($("q-like"), {
  fetchItems: searchCardNamesAsync,
  separator: ";",
  debounceMs: 80,
  minChars: 2,
  onSelect: () => setSearch({ like: splitList($("q-like").value, ";") }, { push: false }),
});
attachCombobox($("sim-cards"), {
  fetchItems: searchCardNamesAsync,
  separator: ";",
  debounceMs: 80,
  minChars: 2,
  onSelect: () => {
    similarLimit = SIMILAR_PAGE_SIZE;
    runSimilar();
  },
});

// Initial boot
saveViewMode(viewMode);
renderTriageDrawer();
renderSkeletons($("discover-grid"), 10);
startWorker();
