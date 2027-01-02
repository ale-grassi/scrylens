#!/usr/bin/env node
/**
 * Offline end-to-end integration + regression test for the ScryLens Cloudflare Worker AI Gateway.
 * Exercises compiled Rust WASM + real static pack in `web/dist` without needing a Cloudflare account.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { ScrylensWasmEngine, validateSafeRegex } from "./src/engine.ts";
import { handleHttpApiRequest } from "./src/httpApi.ts";
import { handleMcpRequest } from "./src/mcp.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const distDir = path.join(repoRoot, "web", "dist");
const releaseWasm = path.join(repoRoot, "wasm", "target", "wasm32-unknown-unknown", "release", "scrylens_wasm.wasm");

const manifest = JSON.parse(fs.readFileSync(path.join(distDir, "manifest.json"), "utf8"));
const wasmPath = fs.existsSync(releaseWasm)
  ? releaseWasm
  : path.join(distDir, String(manifest.wasm_file || ""));
assert.ok(fs.existsSync(wasmPath), `Missing compiled scrylens_wasm.wasm at ${wasmPath}`);

const wasmModule = await WebAssembly.compile(fs.readFileSync(wasmPath));
const localFetcher = {
  async fetchJson(rel) {
    return JSON.parse(fs.readFileSync(path.join(distDir, rel), "utf8"));
  },
  async fetchBytes(rel) {
    return new Uint8Array(fs.readFileSync(path.join(distDir, rel)));
  },
};

const engine = new ScrylensWasmEngine(wasmModule, localFetcher);

async function postMcp(payload, extraHeaders = {}) {
  const req = new Request("https://scrylens-mcp.example.workers.dev/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
  return handleMcpRequest(req, engine);
}

async function callApi(method, pathAndQuery, body) {
  const url = new URL(`https://scrylens-mcp.example.workers.dev${pathAndQuery}`);
  const req = new Request(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const resp = await handleHttpApiRequest(req, url, engine);
  assert.ok(resp, `Expected HTTP API response for ${method} ${pathAndQuery}`);
  return resp;
}

// 1. ReDoS guard catches nested alternation, `?` quantifiers, and multiple unbounded quantifiers (Opus 1.3)
for (const evil of ["((a|a))*$", "(a?){25}a{25}", ".*.*.*.*x", "(?=foo)bar"]) {
  assert.throws(() => validateSafeRegex(evil), `Expected ReDoS guard to reject ${evil}`);
}
validateSafeRegex("whenever you draw .* card");

// 2. MCP Origin validation (H7) & method compliance (M5)
const badOriginResp = await postMcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "https://evil.example" });
assert.equal(badOriginResp.status, 403);
const okOriginResp = await postMcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { Origin: "https://ale-grassi.github.io" });
assert.equal(okOriginResp.status, 200);
assert.equal(okOriginResp.headers.get("Access-Control-Allow-Origin"), "https://ale-grassi.github.io");

const delResp = await handleMcpRequest(new Request("https://scrylens-mcp.example.workers.dev/mcp", { method: "DELETE" }), engine);
assert.equal(delResp.status, 405);

// ID-less ping is a notification -> 202 empty body (M5)
const notifPing = await postMcp({ jsonrpc: "2.0", method: "ping" });
assert.equal(notifPing.status, 202);

// Missing jsonrpc -> -32600 (M5)
const badEnv = await (await postMcp({ id: 2, method: "ping" })).json();
assert.equal(badEnv.error.code, -32600);

// Unknown tool -> JSON-RPC -32602 (M5)
const unkTool = await (
  await postMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool", arguments: {} } })
).json();
assert.equal(unkTool.error.code, -32602);

// 3. Lazy-index memory check BEFORE ranked search (~25.5 MiB!)
const statusRes = await (await callApi("GET", "/api/status")).json();
assert.ok(statusRes.ready && statusRes.n_cards > 25000);
assert.ok(statusRes.wasm_memory_mb < 45, `Pack+combos memory too high: ${statusRes.wasm_memory_mb} MiB`);
console.log(`  [lazy] pack+synergy+combos memory = ${statusRes.wasm_memory_mb} MiB (index_built=${statusRes.models.index_built})`);

// 4. Unified December 2026 Bracket + Spellbook combos via `/api/deck` (private, no-store! H4/H5/M7)
const sampleDeck = [
  "Commander",
  "1 Kaalia of the Vast",
  "",
  "Deck",
  "1 Master of Cruelties",
  "1 Ancient Tomb",
  "1 Sol Ring",
  "1 Plains",
  "1 Swamp",
  "1 Mountain",
].join("\n");
const frag = zlib.deflateSync(Buffer.from(sampleDeck, "utf8")).toString("base64url");
const deckResp = await callApi("GET", `/api/deck?d=${encodeURIComponent(frag)}`);
assert.equal(deckResp.status, 200);
assert.equal(deckResp.headers.get("Cache-Control"), "private, no-store");
const deckJson = await deckResp.json();
assert.equal(deckJson.gaps.bracket.level, 4, `Expected Bracket 4, got ${JSON.stringify(deckJson.gaps.bracket)}`);
assert.ok(deckJson.gaps.bracket.label.includes("High-Power"));
assert.ok(deckJson.gaps.bracket.fast_mana_game_changers.includes("Ancient Tomb"));
assert.ok(deckJson.gaps.bracket.combos_checked === true);
assert.ok(
  (deckJson.gaps.bracket.two_card_combos_count || 0) + (deckJson.gaps.bracket.late_two_card_combos_count || 0) >= 1,
  `Expected Kaalia + Master of Cruelties to be detected as a 2-card combo: ${JSON.stringify(deckJson.gaps.bracket)}`
);
assert.ok(!deckJson.gaps.bracket.reasons.some((r) => r.includes("Battlecruiser")), "Must not include contradictory Battlecruiser line");

// Early-game 2-card infinite/win combo (Thassa's Oracle + Demonic Consultation) must force Bracket 4+
const earlyComboResp = await (
  await callApi("POST", "/api/gaps", {
    deck: "Commander\n1 Tymna the Weaver\n1 Thrasios, Triton Hero\n\nDeck\n1 Thassa's Oracle\n1 Demonic Consultation\n1 Island\n",
  })
).json();
assert.ok(earlyComboResp.bracket.level >= 4, `Early 2-card win combo must force Bracket 4+, got ${JSON.stringify(earlyComboResp.bracket)}`);
assert.ok(earlyComboResp.bracket.two_card_combos_count >= 1, `Expected early two_card_combos_count >= 1, got ${JSON.stringify(earlyComboResp.bracket)}`);

// MLD alone forces Bracket 5 (Unlimited) under December 14, 2026 rules (H4)
const mldResp = await (
  await callApi("POST", "/api/gaps", {
    deck: "Commander\n1 Kaalia of the Vast\n\nDeck\n1 Armageddon\n1 Plains\n",
  })
).json();
assert.equal(mldResp.bracket.level, 5, `MLD must force Bracket 5, got ${JSON.stringify(mldResp.bracket)}`);
assert.ok(mldResp.bracket.label.includes("Unlimited"));

// 5. Ranked Worker search MUST strictly enforce requested `tags` (H8 regression test!)
const strictSearch = await (await callApi("GET", "/api/search?q=draw&tags=counterspell&top=10")).json();
assert.ok(strictSearch.top.length > 0, "Expected counterspell+draw hits");
for (const card of strictSearch.top) {
  const tags = card.functional_tags || [];
  assert.ok(
    tags.some((t) => t.startsWith("counterspell")) || /\bcounter\b/i.test(card.oracle || ""),
    `Card '${card.name}' violated mandatory tags=counterspell filter (tags=${JSON.stringify(tags)})`
  );
}

// 6. `/api/similar` MUST preserve commas inside card names (1.6/M6)
const simComma = await (
  await callApi("GET", "/api/similar?cards=Avacyn,+Angel+of+Hope&top=5")
).json();
assert.deepEqual(simComma.seeds, ["Avacyn, Angel of Hope"]);
assert.ok(simComma.top.length > 0);

// 7. Oversized JSON body (> 64 KiB) returns 413 (H6)
const bigResp = await callApi("POST", "/api/gaps", { deck: "1 Plains\n".repeat(10000) });
assert.equal(bigResp.status, 413);

// 8. Production-size WASM linear memory budget AFTER full search + synergy + combos (< 95 MiB << 128 MB Cloudflare cap! H1)
const postStatus = engine.getStatus();
console.log(
  `  [full] WASM memory = ${postStatus.wasm_memory_mb} MiB | synergy_dim=${postStatus.models.synergy_dim} | synergy_v4=${postStatus.models.synergy_v4} | synergy_b2=${postStatus.models.synergy_b2} | combos=${postStatus.combos?.n_variants}`
);
assert.ok(
  Number(postStatus.wasm_memory_mb) < 95,
  `WASM linear memory ${postStatus.wasm_memory_mb} MiB exceeds 95 MiB safety ceiling (Cloudflare isolate limit is 128 MB)!`
);

// 8b. ScryLens v4 Commander-CFG tactical steering via POST /api/discover
if (postStatus.models.synergy_v4) {
  const steer0 = await (
    await callApi("POST", "/api/discover", { for_deck: sampleDeck, tactical_steer: 0, top: 10 })
  ).json();
  const steer50 = await (
    await callApi("POST", "/api/discover", { for_deck: sampleDeck, tactical_steer: 0.5, top: 10 })
  ).json();
  assert.ok(steer0.active_models.includes("synergy"));
  assert.ok(steer50.active_models.includes("synergy"));
  assert.ok(steer0.top.length > 0 && steer50.top.length > 0);
}

// 9. OpenAPI POST schemas exist (1.6)
const openapi = await (await callApi("GET", "/openapi.json")).json();
assert.ok(openapi.paths["/api/gaps"].post.requestBody, "Missing /api/gaps requestBody schema");
assert.ok(openapi.paths["/api/discover"].post.requestBody, "Missing /api/discover requestBody schema");

// 10. Opus 5.6 audit regressions:
// 10a. Every static file in web/public MUST match STATIC_WEB_PATH_RE (P1 #2)
const indexSrc = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "src/index.ts"), "utf8");
const reMatch = indexSrc.match(/STATIC_WEB_PATH_RE\s*=\s*\n?\s*(\/[^\n;]+\/);/);
assert.ok(reMatch, "Could not locate STATIC_WEB_PATH_RE in worker/src/index.ts");
const staticPathRe = new RegExp(reMatch[1].slice(1, -1));
for (const pubFile of fs.readdirSync(path.resolve("../web/public"))) {
  assert.ok(staticPathRe.test(`/${pubFile}`), `web/public/${pubFile} is NOT matched by STATIC_WEB_PATH_RE!`);
}

// 10b. Repeated `.?` / `{0,12}` variable quantifier ReDoS MUST be rejected with 400 (P1 #3)
const redosResp = await callApi("POST", "/api/discover", {
  oracle_regex: "a?".repeat(20) + "a".repeat(20),
});
assert.equal(redosResp.status, 400, "Repeated `.?` ReDoS pattern must be rejected with 400");
const braceRedosResp = await callApi("POST", "/api/discover", {
  oracle_regex: "a{0,8}b{0,8}c{0,8}d{0,8}",
});
assert.equal(braceRedosResp.status, 400, "Repeated {0,8} ReDoS pattern must be rejected with 400");

// 10c. `+1/+1` and `-1/-1` tokens MUST work in zero-build light search (P1 #5)
const p1Search = await (await callApi("GET", "/api/search?q=%2B1%2F%2B1&top=5")).json();
assert.ok(p1Search.top.length >= 3, `Expected +1/+1 hits in light mode, got ${p1Search.top.length}`);
assert.ok(
  p1Search.top.some((c) => (c.oracle || "").includes("+1/+1")),
  `Top hits for +1/+1 did not contain +1/+1: ${p1Search.top.map((c) => c.name)}`
);

// 10d. Parent-hierarchy & slang queries (`mana rock`, `board wipe`) MUST return actual mana rocks / wipes (P1 #4)
const rockSearch = await (await callApi("GET", "/api/search?q=mana+rock&top=10")).json();
const rockTop5 = rockSearch.top.slice(0, 5);
const rockMatches = rockTop5.filter(
  (c) => (c.functional_tags || []).some((t) => t.includes("mana-rock") || t.includes("mana-producer")) || (c.type_line || "").includes("Artifact")
);
assert.ok(
  rockMatches.length >= 4,
  `Expected >=4/5 top hits for 'mana rock' to be mana rocks/artifacts, got: ${rockTop5.map((c) => c.name)}`
);
for (const bad of ["Boiling Rock Rioter", "Rock Soldiers", "Boiling Rock Prison"]) {
  assert.ok(!rockTop5.some((c) => c.name === bad), `Must not rank ${bad} in top-5 for mana rock`);
}
const wipeSearch = await (await callApi("GET", "/api/search?q=board+wipe&top=5")).json();
assert.ok(
  !wipeSearch.top.some((c) => c.name === "Wipe Clean"),
  `Must not rank single-target 'Wipe Clean' in top-5 for board wipe: ${wipeSearch.top.map((c) => c.name)}`
);

// 10e. `similar` in light mode MUST stay mechanical (no Synergy staple leak like Sol Ring on Swords to Plowshares! P2 #9)
const simSwords = await (await callApi("GET", "/api/similar?cards=Swords+to+Plowshares&top=8")).json();
const simSwordsNames = simSwords.top.map((c) => c.name);
assert.ok(!simSwordsNames.includes("Sol Ring"), `similar(Swords to Plowshares) leaked Sol Ring: ${simSwordsNames}`);
assert.ok(!simSwordsNames.includes("Arcane Signet"), `similar(Swords to Plowshares) leaked Arcane Signet: ${simSwordsNames}`);

// 10f. Card tags in light mode MUST sort by Tag-IDF (Cyclonic Rift keeps sweeper-one-sided, P3)
const cycCard = await (await callApi("GET", "/api/card?name=Cyclonic+Rift")).json();
assert.ok(
  (cycCard.functional_tags || []).includes("sweeper-one-sided"),
  `Cyclonic Rift missing high-IDF tag sweeper-one-sided: ${JSON.stringify(cycCard.functional_tags)}`
);

// 10g. Failed pack fetch after TTL expiry MUST keep healthy warm engine alive (P2 #6)
let failPackFetch = false;
const refreshEngine = new ScrylensWasmEngine(
  wasmModule,
  {
    async fetchJson(rel) {
      const m = JSON.parse(fs.readFileSync(path.join(distDir, rel), "utf8"));
      return failPackFetch && rel === "manifest.json" ? { ...m, pack_file: "pack-missing-gone.bin.gz" } : m;
    },
    async fetchBytes(rel) {
      if (failPackFetch && rel === "pack-missing-gone.bin.gz") {
        throw new Error("Simulated 404 on vanished pack");
      }
      return new Uint8Array(fs.readFileSync(path.join(distDir, rel)));
    },
  },
  1
);
await refreshEngine.ensureReady();
assert.equal(refreshEngine.getStatus().ready, true);
failPackFetch = true;
await new Promise((r) => setTimeout(r, 10));
await refreshEngine.ensureReady();
assert.equal(refreshEngine.getStatus().ready, true, "Healthy warm engine must survive failed pack refresh!");
const keptCard = await refreshEngine.cardDetail("Sol Ring");
assert.equal(keptCard.name, "Sol Ring");

// 10h. /api/import-deck rejects SSRF / non-Archidekt URLs cleanly with 400
const badImport1 = await callApi("GET", "/api/import-deck?url=http%3A%2F%2F169.254.169.254%2Flatest");
assert.equal(badImport1.status, 400, "SSRF URL on /api/import-deck must return 400");
const badImport2 = await callApi("GET", "/api/import-deck?url=https%3A%2F%2Fmoxfield.com%2Fdecks%2Fabc123");
assert.equal(badImport2.status, 400, "Unsupported Moxfield URL on /api/import-deck must return 400");

// 11. MCP Apps (`io.modelcontextprotocol/ui`) interactive card widgets & `scrylens_show_swaps`
const initRes = await (
  await postMcp({ jsonrpc: "2.0", id: 100, method: "initialize", params: { protocolVersion: "2026-01-26" } })
).json();
assert.equal(initRes.result.protocolVersion, "2026-01-26");
assert.ok(initRes.result.capabilities.resources, "Expected resources capability");
assert.deepEqual(
  initRes.result.capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes,
  ["text/html;profile=mcp-app"]
);

const resList = await (await postMcp({ jsonrpc: "2.0", id: 101, method: "resources/list" })).json();
const uris = resList.result.resources.map((r) => r.uri);
for (const expectedUri of [
  "ui://scrylens/cards.html",
  "ui://scrylens/swaps.html",
  "ui://scrylens/card.html",
  "ui://scrylens/deck-audit.html",
]) {
  assert.ok(uris.includes(expectedUri), `Missing MCP App resource ${expectedUri}`);
  const readRes = await (
    await postMcp({ jsonrpc: "2.0", id: 102, method: "resources/read", params: { uri: expectedUri } })
  ).json();
  const content = readRes.result.contents[0];
  assert.equal(content.mimeType, "text/html;profile=mcp-app");
  assert.ok(content.text.includes("<!DOCTYPE html>") && content.text.includes("ui/initialize"));
  assert.deepEqual(content._meta.ui.csp.resourceDomains, ["https://cards.scryfall.io"]);
}
const missingRes = await (
  await postMcp({ jsonrpc: "2.0", id: 103, method: "resources/read", params: { uri: "ui://scrylens/nope.html" } })
).json();
assert.equal(missingRes.error.code, -32002);

const toolsList = await (await postMcp({ jsonrpc: "2.0", id: 104, method: "tools/list" })).json();
const swapsTool = toolsList.result.tools.find((t) => t.name === "scrylens_show_swaps");
assert.ok(swapsTool, "Missing scrylens_show_swaps tool");
assert.equal(swapsTool._meta.ui.resourceUri, "ui://scrylens/swaps.html");
assert.equal(swapsTool._meta["ui/resourceUri"], "ui://scrylens/swaps.html");

const swapsCall = await (
  await postMcp({
    jsonrpc: "2.0",
    id: 105,
    method: "tools/call",
    params: {
      name: "scrylens_show_swaps",
      arguments: {
        title: "Second Doctor Upgrades",
        swaps: [
          {
            cut: "Howling Mine",
            add: "Folio of Fancies",
            category: "Draw Engine",
            reason: "Removes max hand size while letting you hold up instant-speed card draw.",
          },
        ],
      },
    },
  })
).json();
assert.equal(swapsCall.result.isError, false);
const swapsUi = swapsCall.result.structuredContent;
assert.ok(swapsUi, "Expected structuredContent on MCP App tool result");
assert.equal(swapsUi.swaps.length, 1);
assert.equal(swapsUi.swaps[0].cut.name, "Howling Mine");
assert.equal(swapsUi.swaps[0].add.name, "Folio of Fancies");
assert.ok(swapsUi.swaps[0].add.image_url.startsWith("https://cards.scryfall.io/"));
const swapsLlmText = swapsCall.result.content[0].text;
assert.ok(!swapsLlmText.includes("cards.scryfall.io"), "LLM text content must stay lean without image URLs");

const discCall = await (
  await postMcp({
    jsonrpc: "2.0",
    id: 106,
    method: "tools/call",
    params: { name: "scrylens_discover", arguments: { for_deck: sampleDeck, top: 6 } },
  })
).json();
assert.equal(discCall.result.isError, false);
assert.ok(discCall.result.structuredContent.top[0].image_url.startsWith("https://cards.scryfall.io/"));
assert.ok(discCall.result.structuredContent.ui_input?.for_deck, "Expected ui_input on scrylens_discover UI payload");
assert.ok(!discCall.result.content[0].text.includes("cards.scryfall.io"));

// 12. Phase 4 MCP tools (scrylens_cuts, scrylens_upgrade), prompts/list & prompts/get, fault-tolerant swaps, and new REST APIs
const protoResp = await postMcp({ jsonrpc: "2.0", id: 107, method: "initialize", params: { protocolVersion: "2026-01-26" } });
assert.equal(protoResp.headers.get("MCP-Protocol-Version"), "2026-01-26");
assert.equal(protoResp.headers.get("X-Content-Type-Options"), "nosniff");
const protoJson = await protoResp.json();
assert.ok(protoJson.result.capabilities.prompts, "Expected prompts capability");

const promptsList = await (await postMcp({ jsonrpc: "2.0", id: 108, method: "prompts/list" })).json();
assert.ok(promptsList.result.prompts.length >= 5, "Expected at least 5 guided prompts");
const promptGet = await (
  await postMcp({
    jsonrpc: "2.0",
    id: 109,
    method: "prompts/get",
    params: { name: "upgrade-deck", arguments: { deck: sampleDeck, target_bracket: "3" } },
  })
).json();
assert.ok(promptGet.result.messages[0].content.text.includes("scrylens_upgrade"));

const cutsCall = await (
  await postMcp({
    jsonrpc: "2.0",
    id: 110,
    method: "tools/call",
    params: { name: "scrylens_cuts", arguments: { deck: sampleDeck, limit: 6 } },
  })
).json();
assert.equal(cutsCall.result.isError, false);
assert.ok(Array.isArray(cutsCall.result.structuredContent.top_cuts));

const upgradeCall = await (
  await postMcp({
    jsonrpc: "2.0",
    id: 111,
    method: "tools/call",
    params: { name: "scrylens_upgrade", arguments: { deck: sampleDeck, per_gap: 3, top: 6, max_gc: 3 } },
  })
).json();
assert.equal(upgradeCall.result.isError, false);
assert.ok(Array.isArray(upgradeCall.result.structuredContent.synergy_picks));

// Fault-tolerant scrylens_show_swaps must not fail entire widget on 1 misspelled card
const typoSwap = await (
  await postMcp({
    jsonrpc: "2.0",
    id: 112,
    method: "tools/call",
    params: {
      name: "scrylens_show_swaps",
      arguments: {
        swaps: [{ cut: "Definitely Not A Real MTG Card XYZ", add: "Sol Ring", reason: "Resilience check." }],
      },
    },
  })
).json();
assert.equal(typoSwap.result.isError, false);
assert.equal(typoSwap.result.structuredContent.swaps[0].add.name, "Sol Ring");

// New REST endpoints: /api/cuts, /api/upgrade, /api/skeleton, /api/combo-detail validation
const apiCuts = await (await callApi("POST", "/api/cuts", { deck: sampleDeck, limit: 5 })).json();
assert.ok(Array.isArray(apiCuts.top_cuts));
const apiUpgrade = await (await callApi("POST", "/api/upgrade", { deck: sampleDeck, per_gap: 3, top: 5 })).json();
assert.ok(Array.isArray(apiUpgrade.synergy_picks));
const apiSkel = await (
  await callApi("POST", "/api/skeleton", { commanders: ["Kaalia of the Vast"], no_gc: true })
).json();
assert.equal(apiSkel.total_cards, 100);
assert.ok(apiSkel.deck_text.includes("Kaalia of the Vast"));

// /api/combo-detail must reject malformed/SSRF IDs with 400
for (const badId of ["", "../etc/passwd", "123?foo=bar", "abc-123", "1---2"]) {
  const badComboResp = await callApi("GET", `/api/combo-detail?id=${encodeURIComponent(badId)}`);
  assert.equal(badComboResp.status, 400, `Expected 400 for malformed combo id '${badId}'`);
}

// New WASM Scryfall power-user filters: multi-keyword, -kw, any_type_terms, is_mdfc, is_partner
const powerSearch = await (
  await callApi("POST", "/api/discover", {
    any_type_terms: [["angel", "demon"]],
    keywords: ["flying", "vigilance"],
    top: 10,
  })
).json();
assert.ok(powerSearch.top.length > 0, "Expected multi-keyword flying+vigilance angel/demon results");
for (const c of powerSearch.top) {
  assert.ok(
    /angel|demon/i.test(c.type_line || ""),
    `Card '${c.name}' violated any_type_terms angel|demon: ${c.type_line}`
  );
}
const noFlySearch = await (
  await callApi("POST", "/api/discover", {
    any_type_terms: [["angel"]],
    not_keywords: ["flying"],
    top: 20,
  })
).json();
assert.ok(!noFlySearch.top.some((c) => c.name === "Baneslayer Angel"), "-kw:flying must exclude Baneslayer Angel");

const mdfcSearch = await (
  await callApi("POST", "/api/discover", { is_mdfc: true, exclude_lands: false, top: 50 })
).json();
assert.ok(mdfcSearch.total_matches >= 85, `Expected >=85 total MDFCs including spell//spell MDFCs, got ${mdfcSearch.total_matches}`);

const partnerSearch = await (
  await callApi("POST", "/api/discover", { is_partner: true, top: 50 })
).json();
assert.ok(partnerSearch.total_matches >= 200, `Expected >=200 partner/friends-forever/companion cards, got ${partnerSearch.total_matches}`);

// AI Commander Discovery ("For You") engine against real 32k pack + ScryLens v4 Synergy embeddings
const discRes = await engine.discoverCommanders({
  decks: [sampleDeck],
  favorite_commanders: ["Tymna the Weaver", "Kaalia of the Vast"],
  lane: "all",
  limit: 12,
});
assert.ok(Array.isArray(discRes.picks) && discRes.picks.length === 12, `Expected 12 commander discovery picks, got ${discRes.picks?.length}`);
assert.equal(discRes.used_synergy_ai, true, "Expected Commander Discovery to use ScryLens v4 Synergy AI");
assert.ok(
  !discRes.picks.some((p) =>
    ["Kaalia of the Vast", "Kaalia, Zenith Seeker", "Tymna the Weaver"].includes(p.card.name)
  ),
  "Commander Discovery must exclude owned/wishlisted commanders AND same-character variants like Kaalia, Zenith Seeker"
);
assert.ok(
  discRes.picks.some((p) => p.lane === "fresh_colors" && p.is_new_colors),
  "Expected fresh_colors broad-stretch commander picks"
);
assert.ok(
  discRes.picks.some((p) => p.lane === "hidden_gem"),
  "Expected hidden_gem underplayed commander picks"
);
for (const p of discRes.picks.filter((x) => x.lane === "hidden_gem")) {
  assert.ok(
    p.card.edhrec_rank == null || p.card.edhrec_rank >= 6500,
    `Hidden gem '${p.card.name}' has too-popular EDHREC rank #${p.card.edhrec_rank}`
  );
}
// Hidden Gems lane specifically excludes top staples (Atraxa / Ur-Dragon / Edgar Markov / Yuriko)
const gemOnlyRes = await engine.discoverCommanders({
  decks: [sampleDeck],
  lane: "hidden_gem",
  limit: 12,
});
assert.equal(gemOnlyRes.picks.length, 12);
for (const p of gemOnlyRes.picks) {
  assert.ok(
    !["Atraxa, Praetors' Voice", "The Ur-Dragon", "Edgar Markov", "Yuriko, the Tiger's Shadow"].includes(p.card.name),
    `Popular staple ${p.card.name} must never appear in hidden_gem lane`
  );
  assert.ok(p.card.edhrec_rank == null || p.card.edhrec_rank >= 6500);
}
// Vibe steering measurably steers even with an existing deck!
const landfallSteered = await engine.discoverCommanders({
  decks: [sampleDeck],
  vibe_tags: ["landfall", "landfall-other"],
  lane: "taste_match",
  limit: 12,
});
const baseNames = new Set(discRes.picks.map((p) => p.card.name));
const landfallDiff = landfallSteered.picks.filter((p) => !baseNames.has(p.card.name)).length;
assert.ok(landfallDiff >= 6, `Expected landfall vibe steering to change >=6 picks, changed ${landfallDiff}`);

// Cold start omits match_pct and disables fresh_colors
const coldRes = await engine.discoverCommanders({ decks: [], favorite_commanders: [], vibe_tags: [], lane: "all", limit: 8 });
assert.equal(coldRes.picks.length, 8);
assert.ok(coldRes.picks.every((p) => p.match_pct === undefined), "Cold start must omit match_pct");
const coldFresh = await engine.discoverCommanders({ decks: [], favorite_commanders: [], lane: "fresh_colors", limit: 8 });
assert.equal(coldFresh.picks.length, 0, "Cold start without decks/wishlist must not fabricate fresh_colors picks");

// Wishlist-only user gets real fresh_colors excluding wishlisted color identity
const wishFresh = await engine.discoverCommanders({
  decks: [],
  favorite_commanders: ["Kaalia of the Vast"],
  lane: "fresh_colors",
  limit: 8,
});
assert.equal(wishFresh.picks.length, 8);
assert.ok(
  wishFresh.picks.every((p) => p.is_new_colors && p.card.color_identity !== "WBR" && p.card.name !== "Kaalia, Zenith Seeker"),
  "Wishlist-only fresh_colors must exclude wishlisted CI (WBR) and same-character variants"
);

// Shuffle Ideas genuinely produces fresh picks
const shuffledRes = await engine.discoverCommanders({
  decks: [sampleDeck],
  favorite_commanders: ["Tymna the Weaver", "Kaalia of the Vast"],
  exclude_commanders: discRes.picks.map((p) => p.card.name),
  lane: "all",
  seed: 1,
  limit: 12,
});
const shuffleNovel = shuffledRes.picks.filter((p) => !baseNames.has(p.card.name)).length;
assert.ok(shuffleNovel >= 10, `Expected Shuffle Ideas to surface >=10 fresh picks, got ${shuffleNovel}`);

// Verify all Home Vibe Chip tag slugs exist in the real pack (zero dead chips!)
const vibeSlugs = [
  "draw-engine", "repeatable-draw", "draw-matters",
  "repeatable-creature-tokens", "synergy-token", "repeatable-token-generator",
  "sacrifice-outlet-creature", "death-trigger", "repeatable-sacrifice-outlet",
  "magecraft", "prowess-like", "synergy-instant", "synergy-sorcery", "synergy-noncreature",
  "flicker", "flicker-creature", "flicker-slow",
  "reanimate", "reanimate-creature", "repeatable-reanimate",
  "synergy-artifact", "repeatable-artifact-tokens", "sacrifice-outlet-artifact",
  "synergy-enchantment", "enchantmentfall", "enchantment-engine",
  "landfall", "landfall-other",
  "lifegain-matters", "repeatable-lifegain",
  "wheel", "wheel-one-sided", "wheel-symmetrical",
  "repeatable-treasures", "synergy-treasure",
  "group-hug", "selective-group-hug",
  "synergy-equipment", "synergy-aura", "quick-equip",
  "repeatable-p1-p1-counters", "gives-p1-p1-counters", "counters-matter",
];
const allPackTags = new Set((await engine.tags("", 5000)).map((t) => t.slug));
for (const slug of vibeSlugs) {
  assert.ok(allPackTags.has(slug), `Vibe chip slug '${slug}' does not exist in pack!`);
}

// sleeper_only mask works alongside secondary sort (e.g. mv)
const sleeperMv = await (
  await callApi("POST", "/api/discover", {
    for_deck_text: sampleDeck,
    sleeper_only: true,
    sort: "mv",
    top: 12,
  })
).json();
assert.ok(sleeperMv.top.length > 0, "Expected sleeper_only + sort=mv results");
assert.ok(sleeperMv.top.every((c) => c.is_sleeper === true), "sleeper_only must return only sleeper cards");
for (let i = 1; i < sleeperMv.top.length; i++) {
  assert.ok(sleeperMv.top[i].cmc >= sleeperMv.top[i - 1].cmc, "sleeper_only + sort=mv must stay sorted by MV");
}

console.log(
  `  [discovery] sample picks: ${discRes.picks
    .slice(0, 4)
    .map((p) => `${p.card.name} [${p.lane} ${p.match_pct ?? "-"}%]`)
    .join(" | ")}`
);

console.log("ALL WORKER MCP + MCP-APPS + PROMPTS + CUTS + UPGRADE + SKELETON + HTTP + MEMORY + BRACKET + STRICT-FILTER TESTS PASSED!");
