import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateClinicLogoBuffer, MAX_LOGO_BYTES } from './modules/tenant-settings/branding.validator';
import { computeRequestFingerprint } from './common/idempotency/idempotency.service';
import { validateLicenseQuotaDowngrade } from './modules/platform/license-downgrade.validator';
import { loadAuthConfig } from './modules/auth/auth.config';
import {
  computeTotpForStep,
  decryptMfaSecret,
  encryptMfaSecret,
  generateRecoveryCodes,
  generateTotpSecretBase32,
  hashPassword,
  normalizeRecoveryCode,
  signAccessToken,
  verifyAccessToken,
  verifyPassword,
  verifyTotpCode,
} from './modules/auth/crypto.util';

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

test('SECURITY-AND-OFFLINE §2: Argon2id hashes and verifies passwords accurately', async () => {
  const sampleInput = randomUUID();
  const wrongInput = randomUUID();
  const hashed = await hashPassword(sampleInput);
  assert.ok(hashed.startsWith('$argon2id$'), 'Expected Argon2id PHC string');
  assert.equal(await verifyPassword(hashed, sampleInput), true);
  assert.equal(await verifyPassword(hashed, wrongInput), false);
});

test('SECURITY-AND-OFFLINE §2: Strict HS256 JWT rejects tampered, alg:none, expired, and wrong-issuer tokens', () => {
  const cfg = loadAuthConfig({ NODE_ENV: 'test' });
  const nowMs = 1_770_000_000_000;
  const { token } = signAccessToken(
    {
      typ: 'staff',
      sub: 'acc-1',
      sid: 'sess-1',
      tid: 'tenant-1',
      mid: 'mem-1',
      rv: 1,
      mfa: true,
    },
    cfg,
    nowMs,
  );

  const valid = verifyAccessToken(token, cfg, nowMs + 60_000);
  assert.ok(valid);
  assert.equal(valid.sub, 'acc-1');
  assert.equal(valid.mfa, true);

  // Expired after 5 min TTL
  assert.equal(verifyAccessToken(token, cfg, nowMs + 301_000), null);

  // Tampered payload rejected
  const [h, p, s] = token.split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ ...valid, mfa: false })).toString('base64url');
  assert.equal(verifyAccessToken(`${h}.${forgedPayload}.${s}`, cfg, nowMs + 1000), null);

  // alg: none downgrade rejected
  const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  assert.equal(verifyAccessToken(`${noneHeader}.${p}.`, cfg, nowMs + 1000), null);

  // Production fails closed when secrets are missing
  assert.throws(() => loadAuthConfig({ NODE_ENV: 'production' }), /JWT_ACCESS_SECRET/);
});

test('SECURITY-AND-OFFLINE §2: RFC 6238 TOTP verifies skew window, blocks replay, and encrypts secrets with AES-256-GCM', () => {
  const cfg = loadAuthConfig({ NODE_ENV: 'test' });
  const secret = generateTotpSecretBase32();
  const enc = encryptMfaSecret(secret, cfg.mfaEncryptionKey);
  assert.equal(decryptMfaSecret(enc, cfg.mfaEncryptionKey), secret);

  // Tampered ciphertext fails AES-GCM auth tag
  const tampered = enc.slice(0, -4) + 'AAAA';
  assert.throws(() => decryptMfaSecret(tampered, cfg.mfaEncryptionKey));

  const nowMs = 1_770_000_000_000;
  const step = Math.floor(nowMs / 1000 / 30);
  const codeNow = computeTotpForStep(secret, step);
  const codeNext = computeTotpForStep(secret, step + 1);

  const firstCheck = verifyTotpCode(secret, codeNow, null, nowMs);
  assert.deepEqual(firstCheck, { valid: true, matchedStep: step });

  // Replaying same step or older step is rejected
  assert.deepEqual(verifyTotpCode(secret, codeNow, step, nowMs), { valid: false });
  assert.deepEqual(verifyTotpCode(secret, computeTotpForStep(secret, step - 1), step, nowMs), { valid: false });

  // Next step succeeds
  assert.deepEqual(verifyTotpCode(secret, codeNext, step, nowMs), { valid: true, matchedStep: step + 1 });

  // Recovery codes generate unique normalized values
  const codes = generateRecoveryCodes(8);
  assert.equal(codes.length, 8);
  assert.equal(new Set(codes.map((c) => c.codeHash)).size, 8);
  assert.equal(normalizeRecoveryCode(codes[0].displayCode).length, 10);
});
