// Reusable zero-innerHTML UI primitives for scrylens: mana symbols, oracle text, combobox, toasts, and deck URL codec.

export const MAX_DECK_FRAGMENT_BYTES = 256 * 1024;

export function mk(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined && text !== null) el.textContent = String(text);
  return el;
}

export function smallImageUrl(url) {
  if (!url || typeof url !== "string") return "";
  return url.replace("/normal/", "/small/");
}

/**
 * Append MTG mana & action symbols (e.g. `{2}{U}{B}`, `{W/U}`, `{B/P}`, `{T}`) into `parent` using CSS pips.
 * Strictly zero innerHTML.
 */
export function manaInto(parent, text) {
  if (!text) return;
  const parts = String(text).split(/(\{[^}]+\})/);
  for (const part of parts) {
    if (!part) continue;
    const m = /^\{([^}]+)\}$/.exec(part);
    if (!m) {
      parent.append(part);
      continue;
    }
    const rawSym = m[1];
    const upper = rawSym.toUpperCase();
    const bits = upper.split("/");
    const colorBits = bits.filter((b) => /^[WUBRGC]$/.test(b));
    let label = upper;
    if (upper === "T") label = "↷";
    else if (upper === "Q") label = "↶";
    else if (bits.includes("P")) label = "Φ";
    else if (bits.length === 2) label = `${bits[0]}/${bits[1]}`;

    const pip = mk("span", "mana", label);
    if (upper === "T" || upper === "Q") {
      pip.classList.add("mana-tap");
    } else if (bits.length === 3 && bits[2] === "P" && /^[WUBRGC]$/.test(bits[0]) && /^[WUBRGC]$/.test(bits[1])) {
      pip.classList.add("mana-hybrid", "mana-phyrexian", `ma-${bits[0]}`, `mb-${bits[1]}`);
    } else if (bits.length === 2) {
      pip.classList.add("mana-hybrid");
      const a = bits[0];
      const b = bits[1];
      if (/^[WUBRGC]$/.test(a)) pip.classList.add(`ma-${a}`);
      if (/^[WUBRGC]$/.test(b)) pip.classList.add(`mb-${b}`);
      else if (b === "P" && /^[WUBRGC]$/.test(a)) {
        pip.classList.remove("mana-hybrid");
        pip.classList.add("mana-phyrexian", `ma-${a}`);
      }
    } else if (colorBits.length === 1) {
      pip.classList.add(`ma-${colorBits[0]}`);
    } else if (label.length >= 2) {
      pip.classList.add("mana-wide");
    }
    pip.setAttribute("role", "img");
    pip.setAttribute("aria-label", part);
    pip.title = part;
    parent.append(pip);
  }
}

/**
 * Render oracle text with face dividers (`\n//\n`), paragraphs, inline mana symbols, and italicized reminder text.
 */
export function renderOracleInto(container, oracleText) {
  container.replaceChildren();
  const raw = (oracleText || "").trim();
  if (!raw) {
    container.appendChild(mk("p", "oracle-p oracle-empty", "(No oracle text)"));
    return;
  }
  const faces = raw.split(/\n\/\/\n/);
  faces.forEach((face, fIdx) => {
    if (fIdx > 0) {
      container.appendChild(mk("hr", "oracle-divider"));
    }
    const lines = face.split(/\n+/).filter((l) => l.trim().length > 0);
    for (const line of lines) {
      const p = mk("p", "oracle-p");
      // Split parenthesized reminder text so it renders in italic muted text
      const segs = line.split(/(\([^)]*\))/g);
      for (const seg of segs) {
        if (!seg) continue;
        if (seg.startsWith("(") && seg.endsWith(")")) {
          const em = mk("em", "oracle-reminder");
          manaInto(em, seg);
          p.appendChild(em);
        } else {
          manaInto(p, seg);
        }
      }
      container.appendChild(p);
    }
  });
}

/**
 * Render Scryfall tag description converting Markdown `[label](https://tagger.scryfall.com/tags/card/<slug>)`
 * into clean inline buttons (or readable text for non-tag links) — strictly zero innerHTML.
 */
export function renderTagDescInto(container, desc, onTagClick) {
  container.replaceChildren();
  const text = (desc || "").trim();
  if (!text) return;
  const rx = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  let last = 0;
  let m;
  while ((m = rx.exec(text)) !== null) {
    if (m.index > last) {
      container.append(text.slice(last, m.index));
    }
    const label = m[1];
    const url = m[2];
    const tagMatch = /^https?:\/\/tagger\.scryfall\.com\/tags\/card\/([a-z0-9_-]+)/i.exec(url);
    if (tagMatch && onTagClick) {
      const slug = tagMatch[1].toLowerCase();
      const btn = mk("button", "inline-tag-link", label);
      btn.type = "button";
      btn.title = `Filter by tag: ${slug}`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        onTagClick(slug);
      });
      container.appendChild(btn);
    } else {
      container.append(label);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    container.append(text.slice(last));
  }
}

// ------------------------------------------------------------------ Toast notification with optional Undo action
let toastTimer = null;

export function showToast(message, { actionLabel = null, onAction = null, tone = "info", durationMs = 4500 } = {}) {
  const host = document.getElementById("toast-region");
  if (!host) return;
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  host.replaceChildren();
  const toast = mk("div", `toast toast-${tone}`);
  toast.appendChild(mk("span", "toast-msg", message));
  if (actionLabel && typeof onAction === "function") {
    const btn = mk("button", "btn btn-xs btn-secondary toast-action", actionLabel);
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (toastTimer) clearTimeout(toastTimer);
      host.replaceChildren();
      onAction();
    });
    toast.appendChild(btn);
  }
  host.appendChild(toast);
  toastTimer = setTimeout(() => {
    host.replaceChildren();
    toastTimer = null;
  }, durationMs);
}

export async function copyText(text, successMsg = "Copied to clipboard") {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      showToast(successMsg, { tone: "ok", durationMs: 2600 });
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    if (ok) {
      showToast(successMsg, { tone: "ok", durationMs: 2600 });
      return true;
    }
  } catch {
    // Ignore
  }
  return false;
}

// ------------------------------------------------------------------ #deck=... URL fragment encode / decode
export async function encodeDeckFragment(deckText) {
  const raw = new TextEncoder().encode(deckText);
  if (raw.byteLength > MAX_DECK_FRAGMENT_BYTES) {
    throw new Error("Decklist exceeds 256 KB share limit.");
  }
  if (typeof CompressionStream === "undefined") {
    throw new Error("This browser does not support CompressionStream('deflate').");
  }
  const cs = new CompressionStream("deflate");
  const stream = new Blob([raw]).stream().pipeThrough(cs);
  const comp = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < comp.length; i += chunkSize) {
    bin += String.fromCharCode(...comp.subarray(i, i + chunkSize));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function decodeDeckFragment(b64url) {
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
  return new TextDecoder().decode(merged);
}

// ------------------------------------------------------------------ Accessible token combobox helper
/**
 * Attach an accessible dropdown autocomplete (`role="combobox"`) onto an existing `<input>` inside a `.combo-wrap`.
 * `fetchItems(query)` may be sync or async and returns `{ value, label, meta? }[]`.
 * When `multi` is true, selecting appends to the delimited token string (`separator`); otherwise replaces the input.
 */
export function attachCombobox(
  inputEl,
  { fetchItems, onSelect, separator = ",", tokenSplitRe = null, multi = true, debounceMs = 60, minChars = 1 }
) {
  const wrap = inputEl.parentElement;
  if (!wrap) return;
  wrap.classList.add("combo-wrap");

  const listId = `${inputEl.id || "cb"}-listbox`;
  const listEl = mk("ul", "combo-list hidden");
  listEl.id = listId;
  listEl.setAttribute("role", "listbox");
  wrap.appendChild(listEl);

  inputEl.setAttribute("role", "combobox");
  inputEl.setAttribute("aria-autocomplete", "list");
  inputEl.setAttribute("aria-expanded", "false");
  inputEl.setAttribute("aria-controls", listId);

  let items = [];
  let activeIdx = -1;
  let timer = null;
  let seq = 0;

  function closeList() {
    clearTimeout(timer);
    timer = null;
    seq += 1;
    items = [];
    activeIdx = -1;
    listEl.classList.add("hidden");
    listEl.replaceChildren();
    inputEl.setAttribute("aria-expanded", "false");
    inputEl.removeAttribute("aria-activedescendant");
  }

  function lastSepIndex(val) {
    if (tokenSplitRe) {
      let last = -1;
      for (let i = 0; i < val.length; i++) {
        if (tokenSplitRe.test(val[i])) last = i;
      }
      return last;
    }
    return val.lastIndexOf(separator);
  }

  function currentToken() {
    const val = inputEl.value;
    if (!multi) return val.trim();
    const idx = lastSepIndex(val);
    return (idx >= 0 ? val.slice(idx + 1) : val).trim();
  }

  function commitSelection(item) {
    if (multi) {
      const val = inputEl.value;
      const idx = lastSepIndex(val);
      if (idx >= 0) {
        const prefix = val.slice(0, idx + 1).trimEnd();
        inputEl.value = `${prefix} ${item.value}`;
      } else {
        inputEl.value = item.value;
      }
    } else {
      inputEl.value = item.value;
    }
    closeList();
    if (onSelect) onSelect(item);
  }

  function renderOptions() {
    listEl.replaceChildren();
    if (!items.length) {
      closeList();
      return;
    }
    items.forEach((it, idx) => {
      const li = mk("li", `combo-opt${idx === activeIdx ? " active" : ""}`);
      li.id = `${listId}-opt-${idx}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(idx === activeIdx));
      li.appendChild(mk("span", "combo-opt-label", it.label));
      if (it.meta) {
        li.appendChild(mk("span", "combo-opt-meta", it.meta));
      }
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        commitSelection(it);
      });
      listEl.appendChild(li);
    });
    listEl.classList.remove("hidden");
    inputEl.setAttribute("aria-expanded", "true");
    if (activeIdx >= 0) {
      inputEl.setAttribute("aria-activedescendant", `${listId}-opt-${activeIdx}`);
    } else {
      inputEl.removeAttribute("aria-activedescendant");
    }
  }

  async function refresh() {
    const tok = currentToken();
    if (tok.length < minChars) {
      closeList();
      return;
    }
    const mySeq = ++seq;
    try {
      const res = await fetchItems(tok);
      if (mySeq !== seq) return;
      items = Array.isArray(res) ? res.slice(0, 12) : [];
      activeIdx = items.length ? 0 : -1;
      renderOptions();
    } catch {
      if (mySeq === seq) closeList();
    }
  }

  inputEl.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, debounceMs);
  });

  inputEl.addEventListener("keydown", (e) => {
    if (listEl.classList.contains("hidden") || !items.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      activeIdx = (activeIdx + 1) % items.length;
      renderOptions();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      activeIdx = (activeIdx - 1 + items.length) % items.length;
      renderOptions();
    } else if (e.key === "Enter" && activeIdx >= 0) {
      e.preventDefault();
      commitSelection(items[activeIdx]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeList();
    }
  });

  inputEl.addEventListener("blur", () => {
    setTimeout(closeList, 120);
  });

  return { close: closeList };
}
