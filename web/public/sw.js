/* ScryLens v4 lightweight offline app-shell Service Worker.
 * Strategy:
 *   - Network-first with cache fallback for HTML & manifest.json (keeps daily packs fresh while working offline).
 *   - Cache-first for content-hashed immutable assets (/assets/*, pack-*.bin.gz, synergy-*.bin.gz, combos-*.bin.gz, scrylens-*.wasm).
 *   - Never caches external API calls, /api/*, or /mcp.
 */
const SHELL_CACHE = "scrylens-shell-v4";
const ASSET_CACHE = "scrylens-assets-v4";

const IMMUTABLE_RE =
  /^\/(?:assets\/|(?:pack|synergy|combos|svd|potion)-[a-f0-9]+\.bin\.gz$|scrylens-[a-f0-9]+\.wasm$)/;
const SHELL_URLS = [
  "/",
  "/index.html",
  "/site.webmanifest",
  "/favicon.svg",
  "/worker.js",
  "/sample-deck.txt",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== ASSET_CACHE && k.startsWith("scrylens-"))
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/mcp" || url.pathname === "/health") return;

  if (IMMUTABLE_RE.test(url.pathname)) {
    event.respondWith(
      caches.open(ASSET_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const resp = await fetch(req);
        if (resp.ok) cache.put(req, resp.clone()).catch(() => {});
        return resp;
      })
    );
    return;
  }

  // Network-first for HTML navigation, manifest.json, worker.js, icons
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp.ok && resp.type === "basic") {
          const copy = resp.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(req, copy).catch(() => {}));
        }
        return resp;
      })
      .catch(async () => {
        const cached = await caches.match(req);
        if (cached) return cached;
        if (req.mode === "navigate") {
          const fallback = await caches.match("/") || (await caches.match("/index.html"));
          if (fallback) return fallback;
        }
        return new Response("Offline — reload once connected to fetch ScryLens assets.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      })
  );
});
