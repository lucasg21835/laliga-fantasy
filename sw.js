// Service Worker ligero (Network-First) para hacer la web instalable como App (PWA)
// Siempre prioriza datos frescos de red para que datos.json y las apuestas estén al día.

const CACHE_NAME = "laliga-fantasy-pwa-v14";
const STATIC_ASSETS = [
  "./",
  "./index.html",
  "./assets/styles.css",
  "./assets/app.js",
  "./manifest.json",
  "./assets/icon-192.png",
  "./assets/icon-512.png"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(STATIC_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Nunca cachear llamadas a Supabase ni los JSON dinámicos de datos
  if (url.hostname.includes("supabase.co")) return;
  if (url.pathname.endsWith("/datos.json") || url.pathname.endsWith("/historial_mercado.json")) {
    return;
  }

  // Network-first para mantener siempre los datos y el código actualizados
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && url.origin === self.location.origin) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
