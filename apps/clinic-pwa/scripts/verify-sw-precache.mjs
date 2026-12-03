import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(__dirname, '../dist');

test('Offline PWA precache manifest includes all built JS/CSS executable bundles and excludes /api/', () => {
  const swPath = path.join(distDir, 'sw.js');
  const manifestPath = path.join(distDir, 'precache-manifest.json');
  assert.ok(fs.existsSync(swPath), 'dist/sw.js must be generated on build');
  assert.ok(fs.existsSync(manifestPath), 'dist/precache-manifest.json must be generated on build');

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const swContent = fs.readFileSync(swPath, 'utf8');

  assert.match(manifest.cacheVersion, /^dpms-static-[0-9a-f]{12}$/);
  assert.ok(manifest.assets.includes('/index.html'));
  assert.ok(manifest.assets.includes('/manifest.webmanifest'));

  const assetsDir = path.join(distDir, 'assets');
  const builtFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js') || f.endsWith('.css'));
  assert.ok(builtFiles.some((f) => f.endsWith('.js')), 'Expected at least one built JS bundle');
  assert.ok(builtFiles.some((f) => f.endsWith('.css')), 'Expected at least one built CSS bundle');

  for (const file of builtFiles) {
    const expectedUrl = `/assets/${file}`;
    assert.ok(
      manifest.assets.includes(expectedUrl),
      `Built executable asset ${expectedUrl} missing from precache-manifest.json`,
    );
    assert.ok(swContent.includes(expectedUrl), `Built executable asset ${expectedUrl} missing from dist/sw.js`);
  }

  for (const asset of manifest.assets) {
    assert.ok(!asset.startsWith('/api/'), `Private API path must never be precached: ${asset}`);
  }
  assert.ok(swContent.includes("url.pathname.startsWith('/api/')"), 'SW must explicitly bypass /api/ requests');
});
