// smol video service worker
// 1) Adds COOP/COEP headers so SharedArrayBuffer is available (needed by ffmpeg.wasm)
// 2) Caches the app shell for offline / installability

const CACHE = 'smol-video-v1';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-maskable.svg',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL).catch(() => {}))
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

// Reload uncontrolled clients once so the new SW takes over and headers apply.
self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.cache === 'only-if-cached' && req.mode !== 'same-origin') return;

  event.respondWith(
    (async () => {
      let response;
      try {
        response = await fetch(req);
      } catch (err) {
        const cached = await caches.match(req);
        if (cached) return withCoopCoep(cached);
        throw err;
      }

      // Opportunistically cache same-origin GETs.
      if (req.method === 'GET' && new URL(req.url).origin === self.location.origin) {
        const copy = response.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }

      return withCoopCoep(response);
    })()
  );
});

function withCoopCoep(response) {
  // Don't touch opaque responses (e.g. no-cors fetches) – the browser will reject header rewrites.
  if (response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Cross-Origin-Embedder-Policy', 'credentialless');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
