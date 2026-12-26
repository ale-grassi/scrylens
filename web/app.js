// Static GitHub Pages UI controller for scrylens (100% textContent DOM, Web Worker WASM, localStorage triage).
const TRIAGE_KEY = "scrylens-triage-v1";
const WORKER_TIMEOUT_MS = 12000;
const MAX_WORKER_RESTARTS = 3;
const MAX_DECK_FRAGMENT_BYTES = 256 * 1024;

let worker = null;
let reqSeq = 0;
const pending = new Map();
let packReady = false;
let indexReady = false;
let initialHashLoaded = false;
let restartCount = 0;
let stableResetTimer = null;
let triageMap = loadTriage();

const $ = (id) => document.getElementById(id);

function loadTriage() {
  try {
    const raw = localStorage.getItem(TRIAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v === "object" && typeof v.name === "string" && typeof v.decision === "string") {
        valid[k] = {
          name: v.name,
          decision: v.decision,
          mana_cost: typeof v.mana_cost === "string" ? v.mana_cost : "",
          edhrec_rank: typeof v.edhrec_rank === "number" ? v.edhrec_rank : null,
          reason: typeof v.reason === "string" ? v.reason : "",
        };
      }
    }
    return valid;
  } catch {
    return {};
  }
}

function saveTriage() {
  try {
    localStorage.setItem(TRIAGE_KEY, JSON.stringify(triageMap));
  } catch {
    // Ignore storage quota errors
  }
  renderTriageDrawer();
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

function restartWorkerBounded(reason) {
  if (stableResetTimer) {
    clearTimeout(stableResetTimer);
    stableResetTimer = null;
  }
  if (restartCount >= MAX_WORKER_RESTARTS) {
    showError(`${reason} — engine failed repeatedly. Reload the page to retry.`);
    $("status-pill").textContent = "Error";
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
      $("status-pill").textContent = msg.text;
    } else if (msg.type === "pack_ready") {
      packReady = true;
      const dt = (msg.meta.oracle_updated_at || msg.meta.built_at || "").slice(0, 10);
      $("status-pill").textContent = `${msg.meta.n_cards.toLocaleString()} cards · building index…`;
      $("footer-meta").textContent = `Scryfall snapshot: ${dt} · Pack ${(msg.manifest.pack_gzip_bytes / 1e6).toFixed(2)} MB gz`;
    } else if (msg.type === "ready") {
      indexReady = true;
      const dt = (msg.meta.oracle_updated_at || msg.meta.built_at || "").slice(0, 10);
      $("status-pill").textContent = `${msg.meta.n_cards.toLocaleString()} cards · ready (${msg.stats.build_ms}ms) · ${dt}`;
      if (restartCount === 0) {
        showError("");
      } else {
        // Only reset restart budget after 15s of stable operation
        stableResetTimer = setTimeout(() => {
          restartCount = 0;
          stableResetTimer = null;
        }, 15000);
      }
      if (!initialHashLoaded) {
        initialHashLoaded = true;
        loadInitialDeckFromHash();
      }
      if (!$("tags-list").childElementCount) {
        refreshTagsList("");
      }
      // Run an initial popular search if grid is still empty
      if (!$("discover-grid").childElementCount) {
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
        $("status-pill").textContent = "Error";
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
    return Promise.reject(new Error("Search index is still building (~1–2s) — please try again in a moment."));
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

// ------------------------------------------------------------------ DOM helpers
function mk(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

function renderCardGrid(container, cards) {
  container.replaceChildren();
  if (!cards || !cards.length) {
    container.appendChild(mk("p", "hint", "No matching cards found."));
    return;
  }
  const frag = document.createDocumentFragment();
  let tileIdx = 0;
  for (const c of cards) {
    const tile = mk("article", "card-tile");
    const artWrap = mk("div", "art-wrap");
    let showingBack = false;
    const img = document.createElement("img");
    if (tileIdx >= 8) img.loading = "lazy";
    img.decoding = "async";
    tileIdx += 1;
    img.alt = c.name;
    if (c.image_url) img.src = c.image_url;
    artWrap.appendChild(img);
    artWrap.addEventListener("click", () => openCardModal(c));

    if (c.back_image_url) {
      const flip = mk("button", "flip-btn", "Flip");
      flip.type = "button";
      flip.addEventListener("click", (e) => {
        e.stopPropagation();
        showingBack = !showingBack;
        img.src = showingBack ? c.back_image_url : c.image_url;
      });
      artWrap.appendChild(flip);
    }
    tile.appendChild(artWrap);

    const info = mk("div", "card-info");
    const titleRow = mk("div", "card-title-row");
    const nm = mk("span", "card-name", c.name);
    nm.addEventListener("click", () => openCardModal(c));
    titleRow.append(nm, mk("span", "card-mana", c.mana_cost || ""));
    info.appendChild(titleRow);

    const subBits = [c.type_line.split(" — ")[0]];
    if (c.stats) subBits.push(c.stats);
    if (c.edhrec_rank) subBits.push(`#${c.edhrec_rank.toLocaleString()}`);
    info.appendChild(mk("div", "card-sub", subBits.join(" · ")));

    const badges = mk("div", "card-badges");
    if (c.rrf_score !== undefined && c.rrf_score !== null) {
      badges.appendChild(mk("span", "badge badge-score", `RRF ${c.rrf_score.toFixed(4)}`));
    }
    if (c.sim !== undefined && c.sim !== null) {
      badges.appendChild(mk("span", "badge badge-score", `Sim ${c.sim.toFixed(3)}`));
    }
    if (c.game_changer) badges.appendChild(mk("span", "badge badge-gc", "GC"));
    if (c.is_new_release) badges.appendChild(mk("span", "badge badge-new", `NEW ${c.released_at.slice(0, 4)}`));
    if (c.is_sleeper) badges.appendChild(mk("span", "badge badge-sleeper", "SLEEPER"));
    if (badges.childElementCount) info.appendChild(badges);

    const acts = mk("div", "card-actions");
    const bSim = mk("button", "btn btn-xs btn-ghost", "Similar");
    bSim.type = "button";
    bSim.addEventListener("click", () => jumpToSimilar(c.name));
    acts.appendChild(bSim);

    const curDec = triageMap[c.name]?.decision || "";
    for (const dec of ["keep", "spare", "reject"]) {
      const b = mk("button", `btn btn-xs ${curDec === dec ? "btn-primary" : "btn-ghost"}`, dec[0].toUpperCase() + dec.slice(1));
      b.type = "button";
      b.addEventListener("click", () => {
        if (triageMap[c.name]?.decision === dec) {
          delete triageMap[c.name];
        } else {
          triageMap[c.name] = {
            name: c.name,
            decision: dec,
            mana_cost: c.mana_cost || "",
            edhrec_rank: c.edhrec_rank ?? null,
            reason: triageMap[c.name]?.reason || "",
          };
        }
        saveTriage();
        // Refresh active highlight on this tile
        for (const btn of acts.querySelectorAll("[data-dec]")) {
          const isOn = triageMap[c.name]?.decision === btn.dataset.dec;
          btn.className = `btn btn-xs ${isOn ? "btn-primary" : "btn-ghost"}`;
        }
      });
      b.dataset.dec = dec;
      acts.appendChild(b);
    }

    info.appendChild(acts);
    tile.appendChild(info);
    frag.appendChild(tile);
  }
  container.appendChild(frag);
}

function openCardModal(c) {
  const modal = $("card-modal");
  const body = $("card-modal-content");
  body.replaceChildren();

  const artCol = mk("div", "modal-art");
  if (c.image_url) {
    const img = document.createElement("img");
    img.src = c.image_url;
    img.alt = c.name;
    artCol.appendChild(img);
    if (c.back_image_url) {
      let back = false;
      const flipBtn = mk("button", "btn btn-ghost", "Flip Card Face");
      flipBtn.type = "button";
      flipBtn.style.marginTop = "8px";
      flipBtn.addEventListener("click", () => {
        back = !back;
        img.src = back ? c.back_image_url : c.image_url;
      });
      artCol.appendChild(flipBtn);
    }
  }

  const txtCol = mk("div");
  const hdr = mk("div", "row");
  hdr.style.justifyContent = "space-between";
  const h = mk("h2", "", c.name);
  h.style.margin = "0";
  const closeBtn = mk("button", "btn btn-ghost", "Close");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => modal.close());
  hdr.append(h, closeBtn);
  txtCol.appendChild(hdr);

  const metaBits = [c.mana_cost, c.type_line, c.stats, c.color_identity, c.edhrec_rank ? `EDHREC #${c.edhrec_rank.toLocaleString()}` : "unranked", c.released_at]
    .filter(Boolean)
    .join(" · ");
  txtCol.appendChild(mk("p", "hint", metaBits));
  txtCol.appendChild(mk("div", "modal-oracle", c.oracle || "(no oracle text)"));

  if (c.functional_tags && c.functional_tags.length) {
    const tgWrap = mk("div", "modal-tags");
    for (const slug of c.functional_tags) {
      const pill = mk("button", "btn btn-xs btn-ghost", slug);
      pill.type = "button";
      pill.addEventListener("click", () => {
        modal.close();
        jumpToTag(slug);
      });
      tgWrap.appendChild(pill);
    }
    txtCol.appendChild(tgWrap);
  }

  const foot = mk("div", "row");
  foot.style.marginTop = "12px";
  const bSim = mk("button", "btn btn-secondary", "Find Similar Cards");
  bSim.type = "button";
  bSim.addEventListener("click", () => {
    modal.close();
    jumpToSimilar(c.name);
  });
  const sfLink = mk("a", "btn btn-ghost", "Open on Scryfall");
  sfLink.href = c.id ? `https://scryfall.com/card/${c.id}` : `https://scryfall.com/search?q=${encodeURIComponent(`!"${c.name}"`)}`;
  sfLink.target = "_blank";
  sfLink.rel = "noopener noreferrer";
  foot.append(bSim, sfLink);
  txtCol.appendChild(foot);

  body.append(artCol, txtCol);
  modal.showModal();
}

// ------------------------------------------------------------------ Tab switching & actions
function activateTab(tabName) {
  document.querySelectorAll(".tab").forEach((b) => {
    const on = b.dataset.tab === tabName;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("hidden", p.id !== `tab-${tabName}`);
  });
}

function splitList(val, sep = ",") {
  return (val || "")
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function runDiscover() {
  showError("");
  const concept = $("q-concept").value.trim();
  const tags = splitList($("q-tags").value, ",");
  const anyTagGroups = splitList($("q-any-tags").value, ";")
    .map((grp) => splitList(grp, ","))
    .filter((grp) => grp.length > 0);
  const like = splitList($("q-like").value, ";");
  const regex = $("q-regex").value.trim();
  const nameContains = $("q-name").value.trim();
  const useDeck = $("q-use-deck").checked && $("deck-text").value.trim().length > 0;
  const ci = $("q-ci").value.trim();
  const mvMaxRaw = $("q-mv-max").value.trim();
  const ctype = $("q-type").value;
  const trig = $("q-trig").value;
  const sort = $("q-sort").value;

  const hasRankChannel = Boolean(concept || like.length || useDeck);
  const payload = {
    concept: concept || null,
    tags: tags.length ? tags : null,
    any_tags: anyTagGroups.length ? anyTagGroups : null,
    like: like.length ? like : null,
    for_deck_text: useDeck ? $("deck-text").value : null,
    oracle_regex: regex || null,
    name_contains: nameContains || null,
    ci: ci || null,
    mv_max: mvMaxRaw ? Number(mvMaxRaw) : null,
    card_types: ctype ? [ctype] : null,
    trigger_subject: trig || null,
    no_gc: $("q-no-gc").checked,
    exclude_lands: $("q-no-lands").checked,
    new_only: $("q-new-only").checked,
    strict_structured: $("q-strict-structured").checked,
    sort: hasRankChannel ? sort : (sort === "rrf" ? "edhrec" : sort),
    top: 48,
  };

  const op = hasRankChannel ? "discover" : "find";
  const t0 = performance.now();
  try {
    const res = await callWorker(op, payload);
    const ms = Math.round(performance.now() - t0);
    const meta = $("discover-meta");
    meta.replaceChildren();
    const left = mk("span", "", `${res.total_matches.toLocaleString()} matches (showing ${res.shown}) · ${ms} ms`);
    meta.appendChild(left);
    if (res.inferred_tags && res.inferred_tags.length) {
      meta.appendChild(mk("span", "", `Inferred tags: ${res.inferred_tags.join(", ")}`));
    }
    renderCardGrid($("discover-grid"), res.top);
  } catch (err) {
    showError(err.message);
  }
}

async function runSimilar() {
  showError("");
  const seeds = splitList($("sim-cards").value, ";");
  if (!seeds.length) {
    showError("Enter at least one card name to search similar cards.");
    return;
  }
  const mvMaxRaw = $("sim-mv-max").value.trim();
  const ctype = $("sim-type").value;
  const t0 = performance.now();
  try {
    const res = await callWorker("similar", {
      like: seeds,
      ci: $("sim-ci").value.trim() || null,
      mv_max: mvMaxRaw ? Number(mvMaxRaw) : null,
      card_types: ctype ? [ctype] : null,
      no_gc: $("sim-no-gc").checked,
      exclude_lands: $("sim-no-lands").checked,
      top: 36,
    });
    const ms = Math.round(performance.now() - t0);
    $("similar-meta").textContent = `Top ${res.shown} cards similar to ${seeds.join(", ")} · ${ms} ms`;
    renderCardGrid($("similar-grid"), res.top);
  } catch (err) {
    showError(err.message);
  }
}

function jumpToSimilar(cardName) {
  activateTab("similar");
  $("sim-cards").value = cardName;
  runSimilar();
}

function jumpToTag(slug) {
  activateTab("discover");
  $("q-concept").value = "";
  $("q-tags").value = slug;
  $("q-any-tags").value = "";
  $("q-like").value = "";
  $("q-regex").value = "";
  $("q-name").value = "";
  $("q-strict-structured").checked = false;
  runDiscover();
}

async function runDeckAnalysis() {
  showError("");
  const deckText = $("deck-text").value.trim();
  if (!deckText) {
    showError("Paste a decklist or load a file first.");
    return;
  }
  try {
    const rep = await callWorker("gaps", { deck: deckText });
    renderDeckReport(rep);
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
  sumBox.appendChild(mk("h3", "", `${rep.commanders.join(" // ") || "No commander"} (${rep.color_identity})`));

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

  // Visual mana curve bars
  const bars = mk("div", "curve-bars");
  const order = ["0-1", "2", "3", "4", "5", "6+"];
  const maxC = Math.max(1, ...order.map((k) => comp.curve[k] || 0));
  for (const k of order) {
    const cnt = comp.curve[k] || 0;
    const col = mk("div", "curve-col");
    col.appendChild(mk("span", "", String(cnt)));
    const bar = mk("div", "curve-bar");
    bar.style.height = `${Math.max(3, Math.round((cnt / maxC) * 62))}px`;
    col.appendChild(bar);
    col.appendChild(mk("span", "", k));
    bars.appendChild(col);
  }
  sumBox.appendChild(bars);

  if (rep.legality_issues.length || rep.missing_from_oracle.length) {
    for (const iss of rep.legality_issues) sumBox.appendChild(mk("div", "issue-item", `! ${iss}`));
    if (rep.missing_from_oracle.length) {
      sumBox.appendChild(mk("div", "issue-item", `! Unrecognized cards: ${rep.missing_from_oracle.join(", ")}`));
    }
  } else {
    const ok = mk("p", "hint", "Legality checks passed (100 cards, valid commander pairing, singleton, color identity).");
    ok.style.color = "var(--green)";
    ok.style.marginTop = "10px";
    sumBox.appendChild(ok);
  }
  root.appendChild(sumBox);

  // Detected gaps
  const gapBox = mk("div", "report-box");
  gapBox.appendChild(mk("h3", "", `Detected Gaps (${rep.gaps.length})`));
  if (!rep.gaps.length) {
    gapBox.appendChild(mk("p", "hint", "No major baseline gaps detected."));
  } else {
    for (const g of rep.gaps) {
      const row = mk("div", "gap-row");
      const txt = mk("div");
      txt.append(mk("strong", "", `[${g.severity.toUpperCase()}] ${g.id}: `), document.createTextNode(g.summary));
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

  // Roles
  const roleBox = mk("div", "report-box");
  roleBox.appendChild(mk("h3", "", "Role Coverage"));
  const rg = mk("div", "role-grid");
  for (const [role, cnt] of Object.entries(rep.role_counts)) {
    const chip = mk("div", "role-chip");
    chip.title = (rep.roles[role] || []).join(", ");
    chip.append(mk("span", "", role), mk("strong", "", String(cnt)));
    rg.appendChild(chip);
  }
  roleBox.appendChild(rg);
  root.appendChild(roleBox);
}

function applyGapQuery(q) {
  activateTab("discover");
  $("q-concept").value = "";
  $("q-tags").value = (q.tags_all || []).join(", ");
  $("q-any-tags").value = (q.any_tag_groups || []).map((grp) => grp.join(", ")).join("; ");
  $("q-like").value = "";
  $("q-regex").value = "";
  $("q-name").value = "";
  $("q-ci").value = q.ci || "";
  syncPipsFromInput();
  $("q-mv-max").value = q.mv_max != null ? String(q.mv_max) : "";
  $("q-type").value = q.card_types && q.card_types[0] ? q.card_types[0] : "";
  $("q-trig").value = "";
  $("q-no-gc").checked = Boolean(q.no_gc);
  $("q-no-lands").checked = Boolean(q.exclude_lands);
  $("q-new-only").checked = false;
  $("q-use-deck").checked = true;
  $("q-strict-structured").checked = Boolean((q.tags_all && q.tags_all.length) || (q.any_tag_groups && q.any_tag_groups.length));
  $("q-sort").value = "rrf";
  runDiscover();
}

function runDeckDiscoveryShortcut(sortMode, newOnly = false) {
  if (!$("deck-text").value.trim()) {
    showError("Paste a decklist first.");
    return;
  }
  activateTab("discover");
  $("q-concept").value = "";
  $("q-tags").value = "";
  $("q-any-tags").value = "";
  $("q-like").value = "";
  $("q-regex").value = "";
  $("q-name").value = "";
  $("q-ci").value = "";
  syncPipsFromInput();
  $("q-mv-max").value = "";
  $("q-type").value = "";
  $("q-trig").value = "";
  $("q-no-gc").checked = true;
  $("q-no-lands").checked = true;
  $("q-new-only").checked = newOnly;
  $("q-use-deck").checked = true;
  $("q-strict-structured").checked = false;
  $("q-sort").value = sortMode;
  runDiscover();
}

async function refreshTagsList(q) {
  try {
    const list = await callWorker("tags", { query: q, limit: 120 });
    const root = $("tags-list");
    root.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const t of list) {
      const row = mk("div", "tag-row");
      const top = mk("div", "tag-row-top");
      top.append(mk("span", "tag-slug", t.slug), mk("span", "badge badge-muted", `${t.cards.toLocaleString()} cards`));
      row.append(top, mk("span", "tag-desc", t.description || ""));
      row.addEventListener("click", () => jumpToTag(t.slug));
      frag.appendChild(row);
    }
    root.appendChild(frag);
  } catch (err) {
    showError(err.message);
  }
}

// ------------------------------------------------------------------ #deck=... URL fragment loader
async function loadInitialDeckFromHash() {
  const hash = window.location.hash || "";
  if (!hash.startsWith("#deck=")) return;
  try {
    const b64url = hash.slice("#deck=".length);
    const pad = "=".repeat((4 - (b64url.length % 4)) % 4);
    const binStr = atob(b64url.replace(/-/g, "+").replace(/_/g, "/") + pad);
    const bytes = new Uint8Array(binStr.length);
    for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
    const ds = new DecompressionStream("deflate");
    const reader = new Blob([bytes]).stream().pipeThrough(ds).getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_DECK_FRAGMENT_BYTES) {
        await reader.cancel();
        throw new Error("Deck URL fragment exceeds 256 KB safety limit.");
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(totalBytes);
    let pos = 0;
    for (const c of chunks) {
      merged.set(c, pos);
      pos += c.byteLength;
    }
    const deckText = new TextDecoder().decode(merged);
    $("deck-text").value = deckText;
    activateTab("deck");
    await runDeckAnalysis();
  } catch (err) {
    showError(`Could not decode #deck= URL fragment: ${err.message}`);
  }
}

// ------------------------------------------------------------------ Triage drawer
function renderTriageDrawer() {
  const items = Object.values(triageMap);
  $("triage-count").textContent = String(items.length);
  const root = $("triage-list");
  root.replaceChildren();
  if (!items.length) {
    root.appendChild(mk("p", "hint", "Mark cards Keep / Spare / Reject from any result grid."));
    return;
  }
  const order = { keep: 0, spare: 1, reject: 2, pending: 3 };
  items.sort((a, b) => (order[a.decision] ?? 9) - (order[b.decision] ?? 9) || a.name.localeCompare(b.name));
  for (const it of items) {
    const el = mk("div", "triage-item");
    const hd = mk("div", "triage-item-head");
    hd.append(mk("strong", "", it.name), mk("span", "badge badge-muted", it.decision.toUpperCase()));
    const inp = document.createElement("input");
    inp.type = "text";
    inp.placeholder = "1-line reason…";
    inp.value = it.reason || "";
    inp.addEventListener("change", () => {
      triageMap[it.name].reason = inp.value;
      saveTriage();
    });
    const rm = mk("button", "btn btn-xs btn-ghost", "Remove");
    rm.type = "button";
    rm.addEventListener("click", () => {
      delete triageMap[it.name];
      saveTriage();
    });
    hd.appendChild(rm);
    el.append(hd, inp);
    root.appendChild(el);
  }
}

function downloadText(filename, text, mime) {
  const blob = new Blob([text], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ CI pip sync & event wiring
function syncPipsFromInput() {
  const raw = $("q-ci").value.trim().toUpperCase();
  const map = {
    C: "", COLORLESS: "", COLOURLESS: "",
    WHITE: "W", BLUE: "U", BLACK: "B", RED: "R", GREEN: "G",
    ESPER: "WUB", DIMIR: "UB", AZORIUS: "WU", ORZHOV: "WB", SULTAI: "UBG",
    GRIXIS: "UBR", BANT: "WUG", JUND: "BRG", NAYA: "WRG", ABZAN: "WBG",
    JESKAI: "WUR", MARDU: "WBR", TEMUR: "URG", IZZET: "UR", GOLGARI: "BG",
    BOROS: "WR", SIMIC: "UG", RAKDOS: "BR", GRUUL: "RG", SELESNYA: "WG",
    WUBRG: "WUBRG", "FIVE-COLOR": "WUBRG", "5C": "WUBRG", ALL: "WUBRG",
  };
  const letters = raw in map ? map[raw] : (/^[WUBRG]+$/.test(raw) ? raw : "");
  document.querySelectorAll("#ci-picker .pip").forEach((btn) => {
    btn.classList.toggle("on", letters.includes(btn.dataset.color));
  });
}

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => activateTab(btn.dataset.tab));
});

document.querySelectorAll("#ci-picker .pip").forEach((btn) => {
  btn.addEventListener("click", () => {
    btn.classList.toggle("on");
    const chosen = Array.from(document.querySelectorAll("#ci-picker .pip.on")).map((b) => b.dataset.color).join("");
    $("q-ci").value = chosen;
  });
});
$("q-ci").addEventListener("input", syncPipsFromInput);

$("discover-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runDiscover();
});
$("similar-form").addEventListener("submit", (e) => {
  e.preventDefault();
  runSimilar();
});
$("btn-analyze-deck").addEventListener("click", runDeckAnalysis);
$("btn-deck-synergy").addEventListener("click", () => runDeckDiscoveryShortcut("rrf", false));
$("btn-deck-sleepers").addEventListener("click", () => runDeckDiscoveryShortcut("sleeper", false));
$("btn-deck-newest").addEventListener("click", () => runDeckDiscoveryShortcut("newest", true));

$("deck-file").addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  $("deck-text").value = await file.text();
  runDeckAnalysis();
});

let tagTimer = null;
$("tags-query").addEventListener("input", (e) => {
  clearTimeout(tagTimer);
  tagTimer = setTimeout(() => refreshTagsList(e.target.value), 120);
});

$("triage-toggle").addEventListener("click", () => $("triage-drawer").classList.toggle("hidden"));
$("triage-close").addEventListener("click", () => $("triage-drawer").classList.add("hidden"));
$("triage-clear").addEventListener("click", () => {
  triageMap = {};
  saveTriage();
});
$("triage-export-json").addEventListener("click", () => {
  const ledger = {
    updated_at: new Date().toISOString(),
    gaps: {},
    cards: Object.fromEntries(
      Object.values(triageMap).map((it) => [
        it.name,
        { name: it.name, gaps: ["web"], sources: ["web"], decision: it.decision, reason: it.reason || "", mana_cost: it.mana_cost, edhrec_rank: it.edhrec_rank },
      ])
    ),
  };
  downloadText("triage.json", JSON.stringify(ledger, null, 2) + "\n", "application/json");
});
$("triage-export-md").addEventListener("click", () => {
  const lines = ["# Candidate Triage Ledger", "", "| Card | Decision | Reason |", "|---|---|---|"];
  for (const it of Object.values(triageMap)) {
    const r = (it.reason || "").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
    lines.push(`| **${it.name.replace(/\|/g, "\\|")}** | \`${it.decision}\` | ${r} |`);
  }
  downloadText("triage.md", lines.join("\n") + "\n", "text/markdown");
});

$("card-modal").addEventListener("click", (e) => {
  if (e.target === $("card-modal")) $("card-modal").close();
});

window.addEventListener("hashchange", () => {
  if (indexReady) loadInitialDeckFromHash();
});

renderTriageDrawer();
startWorker();
