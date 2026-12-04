/**
 * Development placeholder Service Worker.
 * Production builds overwrite `dist/sw.js` via `dpmsPrecacheManifestPlugin` in `vite.config.ts`
 * with a content-hashed cache name and the complete allowlist of built JS/CSS/HTML assets.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
