import test from 'node:test';
import assert from 'node:assert/strict';
import { validateClinicLogoBuffer, MAX_LOGO_BYTES } from './modules/tenant-settings/branding.validator';
import { computeRequestFingerprint } from './common/idempotency/idempotency.service';

test('AT-PLAT-04: Branding logo validator accepts PNG/JPEG/WebP magic bytes and rejects SVG/oversized', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  assert.deepEqual(validateClinicLogoBuffer(png), { valid: true, detectedMime: 'image/png' });

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  assert.deepEqual(validateClinicLogoBuffer(jpeg), { valid: true, detectedMime: 'image/jpeg' });

  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(4)]);
  assert.deepEqual(validateClinicLogoBuffer(webp), { valid: true, detectedMime: 'image/webp' });

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const svgRes = validateClinicLogoBuffer(svg);
  assert.equal(svgRes.valid, false);
  assert.equal(svgRes.errorCode, 'SVG_DEFERRED_FOR_SECURITY');

  const oversized = Buffer.alloc(MAX_LOGO_BYTES + 1, 0x89);
  const sizeRes = validateClinicLogoBuffer(oversized);
  assert.equal(sizeRes.valid, false);
  assert.equal(sizeRes.errorCode, 'LOGO_TOO_LARGE');
});

test('Idempotency request fingerprint is canonical regardless of JSON key ordering', () => {
  const fp1 = computeRequestFingerprint({ a: 1, nested: { y: 2, x: 3 }, b: 'ok' });
  const fp2 = computeRequestFingerprint({ b: 'ok', a: 1, nested: { x: 3, y: 2 } });
  const fp3 = computeRequestFingerprint({ b: 'changed', a: 1, nested: { x: 3, y: 2 } });
  assert.equal(fp1, fp2);
  assert.notEqual(fp1, fp3);
});
