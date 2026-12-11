/* Octavious offline worker (written into sw.js at build time).
   Keeps a full copy of the app on the device, so it opens and works with no internet.
   Shop records never pass through here: they stay in the device's own storage. */
const VERSION = '__VERSION__';
const FILES = __FILES__;
const CACHE = `octavious-${VERSION}`;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)));
  // No skipWaiting: an open till keeps the version it started with; the update applies on the next open.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('octavious-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === 'navigate') {
    // The app is one page: always answer from the saved copy, fast and offline-proof.
    event.respondWith(caches.match('/index.html', { ignoreVary: true }).then((hit) => hit || fetch(req)));
    return;
  }
  event.respondWith(
    caches.match(req, { ignoreVary: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })),
  );
});
