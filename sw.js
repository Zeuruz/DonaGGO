const APP_CACHE = "rutago-shell-v3-fix";
const MAP_CACHE = "rutago-map-tiles-v1";

const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.json",
  "./icon.svg",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css",
  "https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js",
  "https://unpkg.com/dexie@4.0.10/dist/dexie.min.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(SHELL_ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== APP_CACHE && k !== MAP_CACHE)
          .map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = event.request.url;

  // No cachear peticiones dinámicas de cálculo OSRM en SW (se guardan en IndexedDB)
  if (url.includes("router.project-osrm.org")) return;

  const isMapResource =
    url.includes("openfreemap.org") ||
    url.endsWith(".pbf") ||
    url.endsWith(".mvt") ||
    url.includes("/sprites/") ||
    url.includes("/fonts/");

  if (isMapResource) {
    event.respondWith(
      caches.open(MAP_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request);
        if (cached) return cached;
        try {
          const networkResp = await fetch(event.request);
          if (networkResp && networkResp.ok) {
            cache.put(event.request, networkResp.clone());
          }
          return networkResp;
        } catch (err) {
          return new Response("", { status: 408, statusText: "Offline tile missing" });
        }
      })
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      return (
        cached ||
        fetch(event.request).then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(APP_CACHE).then((cache) => cache.put(event.request, copy));
          }
          return resp;
        })
      );
    })
  );
});
