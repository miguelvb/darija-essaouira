const CACHE_NAME = "darija-essaouira-v1";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./phrases.json",
  "./manifest.webmanifest",
  "./icon.svg"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(CORE_ASSETS);
      // Pre-cache all bundled phrasebook MP3s that exist on the server
      try {
        const res = await fetch("./phrases.json");
        if (res.ok) {
          const data = await res.json();
          const audioUrls = (data.phrases || []).map((p) => `./audio/${p.id}.mp3`);
          await Promise.allSettled(
            audioUrls.map(async (url) => {
              const r = await fetch(url);
              if (r.ok) await cache.put(url, r);
            })
          );
        }
      } catch (_) {
        // Ignore if audio pack is not generated yet
      }
      self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.includes("/api/")) return;

  // Cache-first for static assets & pre-generated MP3s (0 KB mobile data!)
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return resp;
      });
    })
  );
});
