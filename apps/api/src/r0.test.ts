import test from 'node:test';
import assert from 'node:assert/strict';
import { validateClinicLogoBuffer, MAX_LOGO_BYTES } from './modules/tenant-settings/branding.validator';
import { computeRequestFingerprint } from './common/idempotency/idempotency.service';
import { validateLicenseQuotaDowngrade } from './modules/platform/license-downgrade.validator';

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

test('FR-PLAT-03: License downgrade validator blocks reductions below active staff, role caps, branches, and chairs', () => {
  const usage = {
    activeStaffCount: 5,
    activeBranchesCount: 2,
    activeChairsCount: 4,
    activeRoleCounts: {
      CLINIC_OWNER_ADMIN: 1,
      RECEPTIONIST: 2,
      DENTIST_SPECIALIST: 2,
    },
  };

  // Violating all four quota dimensions at once (including 2 active receptionists vs cap 1 and omitted DENTIST_SPECIALIST)
  const violations = validateLicenseQuotaDowngrade(usage, {
    maxActiveUsers: 4,
    maxBranches: 1,
    maxDentalChairs: 3,
    roleSeatLimits: {
      CLINIC_OWNER_ADMIN: 1,
      RECEPTIONIST: 1,
    },
  });

  const violatedKeys = violations.map((v) => v.quota).sort();
  assert.deepEqual(violatedKeys, [
    'max_active_users',
    'max_branches',
    'max_dental_chairs',
    'role_seat_limits.DENTIST_SPECIALIST',
    'role_seat_limits.RECEPTIONIST',
  ]);

  // Valid exact match or switch to Flexible Pool Mode passes with 0 violations
  assert.deepEqual(
    validateLicenseQuotaDowngrade(usage, {
      maxActiveUsers: 5,
      maxBranches: 2,
      maxDentalChairs: 4,
      roleSeatLimits: {
        CLINIC_OWNER_ADMIN: 1,
        RECEPTIONIST: 2,
        DENTIST_SPECIALIST: 2,
      },
    }),
    [],
  );

  assert.deepEqual(
    validateLicenseQuotaDowngrade(usage, {
      maxActiveUsers: 5,
      maxBranches: 2,
      maxDentalChairs: 4,
      roleSeatLimits: null,
    }),
    [],
  );
});
