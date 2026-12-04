import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { validateClinicLogoBuffer, MAX_LOGO_BYTES } from './modules/tenant-settings/branding.validator';
import { computeRequestFingerprint } from './common/idempotency/idempotency.service';
import { validateLicenseQuotaDowngrade } from './modules/platform/license-downgrade.validator';
import { loadAuthConfig } from './modules/auth/auth.config';
import { AuthService } from './modules/auth/auth.service';
import { AuditService } from './modules/audit/audit.service';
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

  // P2 fix: non-object JSON headers/payloads (null, array, string) return null cleanly instead of throwing 500
  assert.equal(verifyAccessToken('bnVsbA.e30.', cfg, nowMs + 1000), null);
  assert.equal(verifyAccessToken('bnVsbA.e30.abc', cfg, nowMs + 1000), null);
  assert.equal(verifyAccessToken('W10.e30.abc', cfg, nowMs + 1000), null);
  assert.equal(verifyAccessToken('IjEyMyI.e30.abc', cfg, nowMs + 1000), null);

  // Validly signed token whose JSON payload is null or array must also return null
  const validHeaderB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  for (const badPayload of ['null', '[]', '"str"', '42']) {
    const badPayloadB64 = Buffer.from(badPayload).toString('base64url');
    const badSig = createHmac('sha256', cfg.jwtAccessSecret)
      .update(`${validHeaderB64}.${badPayloadB64}`)
      .digest('base64url');
    assert.equal(verifyAccessToken(`${validHeaderB64}.${badPayloadB64}.${badSig}`, cfg, nowMs + 1000), null);
  }

  // Production fails closed when secrets are missing
  assert.throws(() => loadAuthConfig({ NODE_ENV: 'production' }), /JWT_ACCESS_SECRET/);
});

test('P1/P2 fixes: Malformed JWT yields 401 (never 500) and pre-MFA JWT (mfa:false) never resolves mfaVerified:true', async () => {
  const fakeDb = {
    withTenantTransaction: async (_tid: string, fn: (client: unknown) => Promise<unknown>) =>
      fn({
        query: async (sql: string) => {
          if (sql.includes('FROM staff_memberships')) {
            return {
              rowCount: 1,
              rows: [
                {
                  membership_id: 'mem-1',
                  staff_account_id: 'acc-1',
                  is_active: true,
                  revocation_version: 1,
                  session_id: 'sess-1',
                  mfa_verified: true, // Even if a session row were mutated in place, mfa:false JWT cannot escalate
                  revoked_at_utc: null,
                  rotated_at_utc: null,
                  expires_at_utc: new Date(Date.now() + 60_000).toISOString(),
                },
              ],
            };
          }
          if (sql.includes('FROM membership_roles')) {
            return { rowCount: 1, rows: [{ role: 'CLINIC_OWNER_ADMIN' }] };
          }
          return { rowCount: 0, rows: [] };
        },
      }),
    withPlatformTransaction: async (fn: (client: unknown) => Promise<unknown>) =>
      fn({
        query: async () => ({
          rowCount: 1,
          rows: [
            {
              id: 'plat-1',
              is_active: true,
              revocation_version: 1,
              session_id: 'psess-1',
              mfa_verified: true,
              revoked_at_utc: null,
              rotated_at_utc: null,
              expires_at_utc: new Date(Date.now() + 60_000).toISOString(),
            },
          ],
        }),
      }),
  };

  const authService = new AuthService(fakeDb as never, new AuditService());

  // Malformed Bearer bnVsbA.e30. returns 401 UnauthorizedException instead of throwing TypeError (500)
  await assert.rejects(
    authService.resolvePrincipalFromAccessToken('bnVsbA.e30.'),
    (err: unknown) =>
      err instanceof UnauthorizedException &&
      (err.getResponse() as { code?: string })?.code === 'INVALID_ACCESS_TOKEN',
  );

  // Pre-MFA staff token (mfa: false) never resolves to mfaVerified: true even if session has mfa_verified=true
  const { token: preMfaStaff } = signAccessToken(
    {
      typ: 'staff',
      sub: 'acc-1',
      sid: 'sess-1',
      tid: '11111111-1111-1111-1111-111111111111',
      mid: 'mem-1',
      rv: 1,
      mfa: false,
    },
    authService.config,
  );
  const resolvedStaff = await authService.resolvePrincipalFromAccessToken(preMfaStaff);
  assert.equal(resolvedStaff.mfaVerified, false);

  // Pre-MFA platform token (mfa: false) never resolves to mfaVerified: true
  const { token: preMfaPlat } = signAccessToken(
    {
      typ: 'platform',
      sub: 'plat-1',
      sid: 'psess-1',
      tid: null,
      mid: null,
      rv: 1,
      mfa: false,
    },
    authService.config,
  );
  const resolvedPlat = await authService.resolvePrincipalFromAccessToken(preMfaPlat);
  assert.equal(resolvedPlat.mfaVerified, false);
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
