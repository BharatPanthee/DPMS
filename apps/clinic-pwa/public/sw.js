/**
 * DPMS V4.1 Clinic PWA Service Worker (SECURITY-AND-OFFLINE.md §6).
 *
 * STRICT POLICY:
 * - Caches ONLY allowlisted static shell assets.
 * - NEVER caches `/api/` or authenticated responses (private clinical/financial data
 *   is persisted exclusively through the scoped IndexedDB offline store under lease control).
 */
const STATIC_CACHE = 'dpms-static-r0-v1';
const STATIC_ALLOWLIST = ['/', '/index.html', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => cache.addAll(STATIC_ALLOWLIST)),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== STATIC_CACHE).map((k) => caches.delete(k))),
    ),
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.pathname.startsWith('/api/')) {
    return; // Never intercept mutations or private API payloads
  }
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request)),
  );
});
