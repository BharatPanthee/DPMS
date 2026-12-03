import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Generates a versioned Service Worker (`dist/sw.js`) and `dist/precache-manifest.json`
 * containing every built static JS/CSS/HTML asset so offline reloads boot React reliably
 * without relying on the browser HTTP cache (SECURITY-AND-OFFLINE.md §6).
 * Strictly excludes `/api/` paths from service worker caching.
 */
function dpmsPrecacheManifestPlugin(): Plugin {
  let outDir = path.resolve(__dirname, 'dist');
  const emittedFiles = new Set<string>();

  return {
    name: 'dpms-precache-manifest',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        if (fileName.endsWith('.map')) continue;
        if (fileName.startsWith('api/')) continue;
        emittedFiles.add('/' + fileName.replace(/^\/+/, ''));
      }
    },
    closeBundle() {
      const staticAssets = Array.from(
        new Set(['/', '/index.html', '/manifest.webmanifest', ...emittedFiles]),
      ).sort();

      const hash = crypto.createHash('sha256');
      for (const asset of staticAssets) {
        const diskPath = asset === '/' ? path.join(outDir, 'index.html') : path.join(outDir, asset.slice(1));
        hash.update(asset);
        if (fs.existsSync(diskPath) && fs.statSync(diskPath).isFile()) {
          hash.update(fs.readFileSync(diskPath));
        }
      }
      const cacheVersion = `dpms-static-${hash.digest('hex').slice(0, 12)}`;

      fs.writeFileSync(
        path.join(outDir, 'precache-manifest.json'),
        JSON.stringify({ cacheVersion, assets: staticAssets }, null, 2) + '\n',
        'utf8',
      );

      const swSource = `/**
 * Auto-generated DPMS V4.1 Clinic PWA Service Worker (${cacheVersion}).
 *
 * STRICT POLICY (SECURITY-AND-OFFLINE.md §6):
 * - Precaches allowlisted static shell & built executable JS/CSS bundles ONLY.
 * - NEVER caches /api/ or authenticated responses; clinical/financial offline state
 *   is stored exclusively in the lease-bounded Dexie.js IndexedDB store.
 */
const STATIC_CACHE = ${JSON.stringify(cacheVersion)};
const STATIC_ALLOWLIST = ${JSON.stringify(staticAssets, null, 2)};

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
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
    return; // Never intercept mutations, cross-origin requests, or private API payloads
  }

  if (event.request.mode === 'navigate') {
    event.respondWith(
      caches.match('/index.html').then((cached) => cached || fetch(event.request)),
    );
    return;
  }

  if (STATIC_ALLOWLIST.includes(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => cached || fetch(event.request)),
    );
  }
});
`;
      fs.writeFileSync(path.join(outDir, 'sw.js'), swSource, 'utf8');
    },
  };
}

export default defineConfig({
  plugins: [react(), dpmsPrecacheManifestPlugin()],
  resolve: {
    alias: {
      '@dpms/shared': path.resolve(__dirname, '../../packages/shared/src/index.ts'),
      '@dpms/bs-calendar': path.resolve(__dirname, '../../packages/bs-calendar/src/index.ts'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});
