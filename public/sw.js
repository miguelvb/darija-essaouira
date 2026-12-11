const CACHE_NAME = "darija-essaouira-v11";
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
        // Ignore if offline during install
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
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.includes("/api/")) return;

  // Pre-generated MP3s & icons: Cache-First (0 KB roaming data!)
  if (url.pathname.endsWith(".mp3") || url.pathname.endsWith(".svg")) {
    event.respondWith(
      caches.match(req, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return resp;
        });
      })
    );
    return;
  }

  // App shell (HTML/CSS/JS/JSON): Network-First with ignoreSearch offline fallback
  // so ?v=9 query strings ALWAYS match precached ./style.css & ./app.js offline!
  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (resp && resp.ok && resp.type === "basic") {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return resp;
      })
      .catch(async () => {
        const match = await caches.match(req, { ignoreSearch: true });
        if (match) return match;
        if (req.mode === "navigate") {
          return caches.match("./index.html", { ignoreSearch: true });
        }
        return Response.error();
      })
  );
});
