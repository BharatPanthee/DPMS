import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { UnauthorizedException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { validateClinicLogoBuffer, MAX_LOGO_BYTES } from './modules/tenant-settings/branding.validator';
import { computeRequestFingerprint } from './common/idempotency/idempotency.service';
import { validateLicenseQuotaDowngrade } from './modules/platform/license-downgrade.validator';
import { loadAuthConfig } from './modules/auth/auth.config';
import { AuthService } from './modules/auth/auth.service';
import { AuditService } from './modules/audit/audit.service';
import {
  MAX_PRESIGNED_TTL_SECONDS,
  ObjectStorageService,
  loadObjectStorageConfig,
  signAwsV4PresignedGet,
} from './common/storage/object-storage.service';
import {
  calculateBillableSmsSegments,
  computeCriticalSmsReserve,
  computeQuotaWarning,
} from './modules/usage/usage-meter.service';
import {
  computeEstimatedBirthYearBs,
  computeNepaliPhoneticKey,
  computePatientAgeSummary,
  normalizeNepalPhone,
  normalizeNepaliRomanizedText,
  parseFiveWaySearchQuery,
} from './modules/patients/patient-search.util';
import {
  buildIcsCalendarFile,
  buildManualShareDeepLink,
  renderLocalizedNotification,
} from './modules/notifications/notification-templates.util';
import {
  NepalSmsGatewayAdapter,
  SesSandboxEmailAdapter,
} from './modules/notifications/notification-providers';
import { computeWebhookSignature } from './modules/notifications/notifications.service';
import { buildPrintableStandeeHtml } from './modules/qr-checkin/qr-checkin.service';
import {
  computeImmediateChairGaps,
  generateRecurringSlots,
  signSchedulingToken,
  verifySchedulingToken,
} from './modules/scheduling/scheduling-tokens.util';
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

function makePngWithDimensions(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function makeJpegWithDimensions(width: number, height: number): Buffer {
  // SOI (FF D8) + SOF0 (FF C0) length 11 + precision 8 + height(2) + width(2) + padding
  const buf = Buffer.alloc(15);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  return buf;
}

function makeWebpVp8xWithDimensions(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write('RIFF', 0, 'ascii');
  buf.write('WEBP', 8, 'ascii');
  buf.write('VP8X', 12, 'ascii');
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  buf[24] = wMinus1 & 0xff;
  buf[25] = (wMinus1 >> 8) & 0xff;
  buf[26] = (wMinus1 >> 16) & 0xff;
  buf[27] = hMinus1 & 0xff;
  buf[28] = (hMinus1 >> 8) & 0xff;
  buf[29] = (hMinus1 >> 16) & 0xff;
  return buf;
}

test('AT-PLAT-04 / US-P0-013: Branding logo validator verifies raster magic bytes, decoded dimensions, 16 MP cap, and rejects SVG/oversized', () => {
  const png = makePngWithDimensions(600, 200);
  const pngRes = validateClinicLogoBuffer(png);
  assert.equal(pngRes.valid, true);
  assert.equal(pngRes.detectedMime, 'image/png');
  assert.equal(pngRes.width, 600);
  assert.equal(pngRes.height, 200);
  assert.equal(pngRes.qualityWarning, null);
  assert.equal(pngRes.sha256Hex?.length, 64);

  // Low-resolution logo accepted with explicit print quality warning (never faked as 300 DPI)
  const lowResPng = validateClinicLogoBuffer(makePngWithDimensions(80, 40));
  assert.equal(lowResPng.valid, true);
  assert.equal(lowResPng.qualityWarning, 'LOW_RESOLUTION_FOR_PRINT');

  // Decompression-bomb dimensions (> 16 MP) rejected
  const bombPng = validateClinicLogoBuffer(makePngWithDimensions(5000, 5000));
  assert.equal(bombPng.valid, false);
  assert.equal(bombPng.errorCode, 'LOGO_DIMENSIONS_EXCEEDED');

  // Corrupt PNG missing IHDR rejected
  const corruptPng = validateClinicLogoBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]));
  assert.equal(corruptPng.valid, false);
  assert.equal(corruptPng.errorCode, 'CORRUPT_IMAGE_HEADER');

  const jpegRes = validateClinicLogoBuffer(makeJpegWithDimensions(320, 120));
  assert.equal(jpegRes.valid, true);
  assert.equal(jpegRes.detectedMime, 'image/jpeg');
  assert.equal(jpegRes.width, 320);
  assert.equal(jpegRes.height, 120);

  const webpRes = validateClinicLogoBuffer(makeWebpVp8xWithDimensions(480, 160));
  assert.equal(webpRes.valid, true);
  assert.equal(webpRes.detectedMime, 'image/webp');
  assert.equal(webpRes.width, 480);
  assert.equal(webpRes.height, 160);

  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  const svgRes = validateClinicLogoBuffer(svg);
  assert.equal(svgRes.valid, false);
  assert.equal(svgRes.errorCode, 'SVG_DEFERRED_FOR_SECURITY');

  const oversized = Buffer.alloc(MAX_LOGO_BYTES + 1, 0x89);
  const sizeRes = validateClinicLogoBuffer(oversized);
  assert.equal(sizeRes.valid, false);
  assert.equal(sizeRes.errorCode, 'LOGO_TOO_LARGE');
});

test('SECURITY-AND-OFFLINE §8 / US-P0-013: ObjectStorageService clamps presigned URLs <= 300s, signs AWS SigV4, and fails closed in production', async () => {
  // Production fails closed without S3 credentials
  assert.throws(() => loadObjectStorageConfig({ NODE_ENV: 'production' }), /S3_BUCKET/);

  // AWS SigV4 presigned GET clamps TTL strictly to <= 300 seconds
  const signedUrl = signAwsV4PresignedGet({
    config: {
      endpoint: 'http://localhost:9000',
      region: 'ap-south-1',
      bucket: 'dpms-private-dev',
      accessKeyId: `minio-test-${randomUUID().slice(0, 8)}`,
      secretAccessKey: randomUUID(),
      forcePathStyle: true,
    },
    key: 'tenants/t1/branding/logo.png',
    expiresInSeconds: 3600, // caller asks for 1h -> must clamp to 300s
    now: new Date('2026-12-03T12:00:00Z'),
  });
  const parsed = new URL(signedUrl);
  assert.equal(parsed.pathname, '/dpms-private-dev/tenants/t1/branding/logo.png');
  assert.equal(parsed.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(parsed.searchParams.get('X-Amz-Expires'), String(MAX_PRESIGNED_TTL_SECONDS));
  assert.equal(parsed.searchParams.get('X-Amz-SignedHeaders'), 'host');
  assert.match(parsed.searchParams.get('X-Amz-Signature') || '', /^[0-9a-f]{64}$/);

  // Local memory dev/test store roundtrip + tenant-bound HMAC signature validation
  const storage = new ObjectStorageService(loadObjectStorageConfig({ NODE_ENV: 'test' }));
  const payload = makePngWithDimensions(400, 120);
  const tid = '11111111-1111-1111-1111-111111111111';
  const objKey = `tenants/${tid}/branding/test.png`;
  await storage.putObject({
    key: objKey,
    body: payload,
    contentType: 'image/png',
  });
  const dl = storage.getPresignedDownloadUrl({ key: objKey, expiresInSeconds: 999 });
  assert.equal(dl.expiresInSeconds, MAX_PRESIGNED_TTL_SECONDS);
  const dlUrl = new URL(`http://localhost${dl.url}`);
  const qTid = dlUrl.searchParams.get('tid')!;
  const key = dlUrl.searchParams.get('key')!;
  const exp = Number(dlUrl.searchParams.get('exp'));
  const sig = dlUrl.searchParams.get('sig')!;
  assert.equal(qTid, tid);
  assert.equal(storage.verifyLocalDownloadSignature(qTid, key, exp, sig), true);
  assert.equal(storage.verifyLocalDownloadSignature('22222222-2222-2222-2222-222222222222', key, exp, sig), false);
  assert.equal(storage.verifyLocalDownloadSignature(qTid, key, exp, `${sig.slice(0, -1)}X`), false);
  assert.equal(storage.verifyLocalDownloadSignature(qTid, key, exp, sig, (exp + 10) * 1000), false);
});

test('P1 fix (Bootstrap): NestJS AppModule resolves all DI providers & controllers and initializes cleanly without startup errors', async () => {
  const app = await NestFactory.create(AppModule, new FastifyAdapter(), { logger: false });
  app.setGlobalPrefix('api/v1');
  try {
    await app.init();
    const storage = app.get(ObjectStorageService);
    assert.ok(storage, 'ObjectStorageService must resolve via Nest DI');

    // P2 fix check: local signed logo route streams validly signed object WITHOUT requiring a Bearer token
    const tid = '11111111-1111-1111-1111-111111111111';
    const key = `tenants/${tid}/branding/boot.png`;
    const png = makePngWithDimensions(400, 120);
    await storage.putObject({ key, body: png, contentType: 'image/png' });
    const signed = storage.getPresignedDownloadUrl({ key });

    const fastify = app.getHttpAdapter().getInstance();
    const okRes = await fastify.inject({ method: 'GET', url: signed.url });
    assert.equal(okRes.statusCode, 200, 'Signed local logo URL must render via <img> without Bearer header');
    assert.equal(okRes.headers['content-type'], 'image/png');
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff');

    const badRes = await fastify.inject({ method: 'GET', url: `${signed.url}tampered` });
    assert.equal(badRes.statusCode, 403, 'Tampered local logo signature must be rejected with 403');
  } finally {
    await app.close();
  }
});

test('US-P0-004 / FR-COM-03: SMS segment calculator counts GSM-7 & Nepali Unicode multipart accurately and leaves email/WhatsApp unmetered', () => {
  // GSM-7 single & multipart
  assert.deepEqual(calculateBillableSmsSegments('Your dental visit is confirmed for tomorrow at 10 AM.', 'SMS'), {
    encoding: 'GSM_7',
    billableSegments: 1,
    charUnits: 53,
  });
  assert.equal(calculateBillableSmsSegments('A'.repeat(160), 'SMS').billableSegments, 1);
  assert.equal(calculateBillableSmsSegments('A'.repeat(161), 'SMS').billableSegments, 2);

  // Nepali Devanagari Unicode (UCS-2): 70 single / 67 multipart
  const nepaliShort = 'नमस्ते! तपाईंको दाँतको अपोइन्टमेन्ट भोलि बिहान १० बजे छ।';
  const shortCalc = calculateBillableSmsSegments(nepaliShort, 'SMS');
  assert.equal(shortCalc.encoding, 'UCS_2_UNICODE');
  assert.equal(shortCalc.billableSegments, 1);

  const nepaliLong = `${nepaliShort} कृपया १५ मिनेट अगाडि क्लिनिकमा उपस्थित हुनुहोला। धन्यवाद!`;
  const longCalc = calculateBillableSmsSegments(nepaliLong, 'SMS');
  assert.equal(longCalc.encoding, 'UCS_2_UNICODE');
  assert.equal(longCalc.billableSegments, 2);

  // Email and WhatsApp / Viber deep-links are strictly unmetered (0 SMS credits)
  assert.equal(calculateBillableSmsSegments(nepaliLong, 'EMAIL').billableSegments, 0);
  assert.equal(calculateBillableSmsSegments(nepaliLong, 'WHATSAPP_DEEPLINK').billableSegments, 0);
  assert.equal(calculateBillableSmsSegments(nepaliLong, 'VIBER_DEEPLINK').billableSegments, 0);

  // Soft-threshold warnings (80% / 95%) & critical OTP reserve
  assert.equal(computeQuotaWarning(790, 1000).warning, null);
  assert.equal(computeQuotaWarning(800, 1000).warning, 'QUOTA_80_PERCENT');
  assert.equal(computeQuotaWarning(950, 1000).warning, 'QUOTA_95_PERCENT');
  assert.equal(computeCriticalSmsReserve(1000), 100);
  assert.equal(computeCriticalSmsReserve(200), 50);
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

test('P1 fix (Concurrent Burst Rate Limit): 20 concurrent platform/staff logins & MFA verifies allow only 5 verifications and return 15x 429', async () => {
  const cfg = loadAuthConfig({ NODE_ENV: 'test' });
  const burstInput = { valid: randomUUID(), wrong: randomUUID() };
  const sampleHash = await hashPassword(burstInput.valid);
  const totpSecret = generateTotpSecretBase32();
  const totpEnc = encryptMfaSecret(totpSecret, cfg.mfaEncryptionKey);

  // In-memory model of PostgreSQL row-locked auth_rate_limits table (serializes FOR UPDATE transactions)
  const rateRows = new Map<
    string,
    { attempt_count: number; window_started_at_utc: Date; locked_until_utc: Date | null }
  >();
  let rateMutex = Promise.resolve();
  const withRateLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const prev = rateMutex;
    let release!: () => void;
    rateMutex = new Promise<void>((res) => {
      release = res;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  let platformVerifyCount = 0;
  let staffVerifyCount = 0;
  let mfaVerifyCount = 0;

  const tenantId = '11111111-1111-1111-1111-111111111111';
  const accountId = '22222222-2222-2222-2222-222222222222';
  const membershipId = '33333333-3333-3333-3333-333333333333';
  const sessionId = '44444444-4444-4444-4444-444444444444';
  const familyId = '55555555-5555-5555-5555-555555555555';

  const makeRateClient = () => ({
    query: async (sql: string, params: unknown[] = []) => {
      const now = new Date();
      if (sql.includes('INSERT INTO auth_rate_limits')) {
        const key = params[0] as string;
        if (!rateRows.has(key)) {
          rateRows.set(key, { attempt_count: 0, window_started_at_utc: now, locked_until_utc: null });
        }
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM auth_rate_limits') && sql.includes('FOR UPDATE')) {
        const keys = [...(params[0] as string[])].sort();
        const rows = keys
          .filter((k) => rateRows.has(k))
          .map((k) => ({
            bucket_key: k,
            ...rateRows.get(k)!,
            db_now: now,
          }));
        return { rowCount: rows.length, rows };
      }
      if (sql.includes('UPDATE auth_rate_limits') && sql.includes('SET attempt_count = $2')) {
        const key = params[0] as string;
        const nextCount = params[1] as number;
        const resetWindow = params[2] as boolean;
        const lockSecs = params[3] as number | null;
        const existing = rateRows.get(key)!;
        rateRows.set(key, {
          attempt_count: nextCount,
          window_started_at_utc: resetWindow ? now : existing.window_started_at_utc,
          locked_until_utc: lockSecs !== null ? new Date(now.getTime() + lockSecs * 1000) : null,
        });
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('FROM tenants WHERE slug = $1')) {
        return { rowCount: 1, rows: [{ id: tenantId }] };
      }
      if (sql.includes('FROM platform_accounts') && sql.includes('WHERE lower(email)')) {
        platformVerifyCount += 1;
        // Simulate async DB/network latency so all 20 callers overlap in flight
        await new Promise((r) => setTimeout(r, 15));
        return {
          rowCount: 1,
          rows: [
            {
              id: accountId,
              email: 'burst-plat@dpms.np',
              password_hash: sampleHash,
              mfa_enabled: false,
              mfa_secret_enc: null,
              mfa_last_used_step: null,
              is_active: true,
              revocation_version: 1,
            },
          ],
        };
      }
      return { rowCount: 0, rows: [] };
    },
  });

  const fakeDb = {
    withPlatformTransaction: async <T>(fn: (client: unknown) => Promise<T>): Promise<T> => {
      const client = makeRateClient();
      // Serialize auth_rate_limits transactions just like PostgreSQL row locks, while leaving
      // verification transactions concurrent so a check-then-act bug would immediately fail!
      const wrappedClient = {
        query: async (sql: string, params?: unknown[]) => client.query(sql, params),
      };
      // Detect whether this transaction touches auth_rate_limits by running inside withRateLock only for rate ops
      let locked = false;
      let result!: T;
      const proxyClient = {
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('auth_rate_limits') && !locked) {
            throw new Error('UNEXPECTED_UNLOCKED_RATE_OP');
          }
          return wrappedClient.query(sql, params);
        },
      };
      // Probe: run rate-limit transactions under withRateLock; run other platform queries concurrently
      const fnStr = fn.toString();
      if (fnStr.includes('auth_rate_limits')) {
        return withRateLock(async () => {
          locked = true;
          result = await fn(proxyClient);
          return result;
        });
      }
      return fn(wrappedClient);
    },
    withTenantTransaction: async <T>(_tid: string, fn: (client: unknown) => Promise<T>): Promise<T> => {
      const tenantClient = {
        query: async (sql: string) => {
          if (sql.includes('FROM staff_accounts sa') && sql.includes('lower(sa.email)')) {
            staffVerifyCount += 1;
            await new Promise((r) => setTimeout(r, 15));
            return {
              rowCount: 1,
              rows: [
                {
                  account_id: accountId,
                  email: 'burst-staff@auth.np',
                  password_hash: sampleHash,
                  mfa_enabled: false,
                  mfa_secret_enc: null,
                  mfa_last_used_step: null,
                  membership_id: membershipId,
                  is_active: true,
                  revocation_version: 1,
                },
              ],
            };
          }
          if (sql.includes('SELECT sa.mfa_enabled, sa.mfa_secret_enc')) {
            mfaVerifyCount += 1;
            await new Promise((r) => setTimeout(r, 15));
            return {
              rowCount: 1,
              rows: [
                {
                  mfa_enabled: false,
                  mfa_secret_enc: totpEnc,
                  mfa_last_used_step: null,
                  revocation_version: 1,
                },
              ],
            };
          }
          if (sql.includes('SELECT id, token_family_id') && sql.includes('staff_sessions')) {
            return { rowCount: 1, rows: [{ id: sessionId, token_family_id: familyId }] };
          }
          if (sql.includes('SELECT id, revoked_at_utc, rotated_at_utc')) {
            return {
              rowCount: 1,
              rows: [
                {
                  id: sessionId,
                  revoked_at_utc: null,
                  rotated_at_utc: null,
                  expires_at_utc: new Date(Date.now() + 60_000).toISOString(),
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        },
      };
      return fn(tenantClient);
    },
  };

  const authService = new AuthService(fakeDb as never, new AuditService());

  // 1. 20 concurrent platform logins -> exactly 5 reach verification (401), 15 blocked with 429
  const platBurst = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      authService.loginPlatform({
        email: 'burst-plat@dpms.np',
        password: burstInput.wrong,
      }),
    ),
  );
  assert.equal(platformVerifyCount, 5, 'At most 5 concurrent platform login requests may reach password verification');
  assert.equal(
    platBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 401).length,
    5,
  );
  assert.equal(
    platBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 429).length,
    15,
  );

  // 2. 20 concurrent staff logins -> exactly 5 reach verification (401), 15 blocked with 429
  const staffBurst = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      authService.loginStaff({
        tenantSlug: 'burst-clinic',
        email: 'burst-staff@auth.np',
        password: burstInput.wrong,
        requestId: `req-unit-staff-burst-${i}`,
      }),
    ),
  );
  assert.equal(staffVerifyCount, 5, 'At most 5 concurrent staff login requests may reach password verification');
  assert.equal(
    staffBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 401).length,
    5,
  );
  assert.equal(
    staffBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 429).length,
    15,
  );

  // 3. 20 concurrent pre-MFA verifications -> exactly 5 reach TOTP verification (401), 15 blocked with 429
  const step = Math.floor(Date.now() / 1000 / 30);
  const validCodes = new Set([
    computeTotpForStep(totpSecret, step - 1),
    computeTotpForStep(totpSecret, step),
    computeTotpForStep(totpSecret, step + 1),
  ]);
  const badTotp = ['000000', '111111', '222222', '333333'].find((c) => !validCodes.has(c))!;
  const principal = {
    principalId: accountId,
    accountType: 'staff' as const,
    tenantId,
    membershipId,
    sessionId,
    branchIds: [],
    roles: ['CLINIC_OWNER_ADMIN' as const],
    mfaVerified: false,
  };
  const mfaBurst = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      authService.verifyAndActivateMfa(principal, badTotp, `req-unit-mfa-burst-${i}`),
    ),
  );
  assert.equal(mfaVerifyCount, 5, 'At most 5 concurrent MFA verify requests may reach TOTP verification');
  assert.equal(
    mfaBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 401).length,
    5,
  );
  assert.equal(
    mfaBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 429).length,
    15,
  );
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

test('US-P1-002 & US-P1-003 / AT-ID-01: Nepali phonetic normalization, 5-way query parsing, and Baisakh 1 auto-aging', () => {
  // Nepali Romanized spelling corpus produces matching normalized/phonetic keys
  const pairs: Array<[string, string]> = [
    ['Shrestha', 'Srestha'],
    ['Baneshwor', 'Baneswor'],
    ['Koteshwor', 'Koteswor'],
    ['Bhattarai', 'Bhattrai'],
    ['Chhetri', 'Kshetri'],
    ['Thapa', 'Tapa'],
  ];
  for (const [a, b] of pairs) {
    assert.equal(
      computeNepaliPhoneticKey(a),
      computeNepaliPhoneticKey(b),
      `Expected matching phonetic key for ${a} vs ${b}`,
    );
  }
  assert.equal(normalizeNepaliRomanizedText('Baneshwor'), normalizeNepaliRomanizedText('Baneswor'));
  assert.equal(normalizeNepalPhone('+977-9841-234567'), '9841234567');
  assert.equal(normalizeNepalPhone('09841234567'), '9841234567');

  // 5-Way search query parser detects OPD ID, Phone, Email, National ID, and Name+Age+Tole
  assert.equal(parseFiveWaySearchQuery('OPD-2083-0412').kind, 'OPD_ID');
  assert.equal(parseFiveWaySearchQuery('+977 9841-000111').normalizedPhone, '9841000111');
  assert.equal(parseFiveWaySearchQuery('Sita@Clinic.NP').normalizedEmail, 'sita@clinic.np');
  assert.equal(parseFiveWaySearchQuery('27-01-75-01234').kind, 'IDENTIFIER');
  const parsedFree = parseFiveWaySearchQuery('Hari Thapa 68 Koteshwor');
  assert.equal(parsedFree.kind, 'FREE_TEXT');
  assert.equal(parsedFree.nameText, 'Hari Thapa');
  assert.equal(parsedFree.extractedApproxAge, 68);
  assert.equal(parsedFree.locationText, 'Koteshwor');

  // Baisakh 1 auto-aging: 2026-04-13 (BS 2082-12-30) -> 2026-04-14 (BS 2083-01-01) increments estimated age by 1
  const beforeNewYear = new Date('2026-04-13T06:00:00Z'); // Asia/Kathmandu: 2026-04-13 = BS 2082-12-30
  const onBaisakh1 = new Date('2026-04-14T06:00:00Z'); // Asia/Kathmandu: 2026-04-14 = BS 2083-01-01
  const estBirthYearBs = computeEstimatedBirthYearBs(68, 'YEARS', beforeNewYear);
  assert.equal(estBirthYearBs, 2014);

  const ageBefore = computePatientAgeSummary(
    { dobAd: null, isAgeEstimated: true, estimatedBirthYearBs: estBirthYearBs, estimatedAgeValue: 68, estimatedAgeUnit: 'YEARS' },
    beforeNewYear,
  );
  const ageAfter = computePatientAgeSummary(
    { dobAd: null, isAgeEstimated: true, estimatedBirthYearBs: estBirthYearBs, estimatedAgeValue: 68, estimatedAgeUnit: 'YEARS' },
    onBaisakh1,
  );
  assert.equal(ageBefore.displayAgeYears, 68);
  assert.equal(ageBefore.precision, 'ESTIMATED');
  assert.equal(ageAfter.displayAgeYears, 69);
  assert.match(ageAfter.displayLabel, /~69 yrs \(Est\. BS 2014\)/);

  // Exact DOB patient computes exact age and dentition bracket
  const childExact = computePatientAgeSummary(
    { dobAd: '2018-05-10', isAgeEstimated: false, estimatedBirthYearBs: 2075 },
    onBaisakh1,
  );
  assert.equal(childExact.precision, 'EXACT');
  assert.equal(childExact.displayAgeYears, 7);
  assert.equal(childExact.dentitionBracket, 'MIXED');
});

test('US-P1-008 & US-P1-009 / FR-COM-01..03: RFC 5545 .ics, bilingual EN/NE privacy templates, WhatsApp/Viber deep-links, and fail-closed live adapters', () => {
  // 1. RFC 5545 .ics calendar generation (TENTATIVE -> CONFIRMED -> CANCELLED with stable UID & increasing SEQUENCE)
  const uid = 'appt-2083-01-15-001@dpms.clinic.np';
  const icsTentative = buildIcsCalendarFile({
    uid,
    sequence: 0,
    method: 'REQUEST',
    status: 'TENTATIVE',
    startUtcIso: '2026-04-28T04:45:00Z',
    endUtcIso: '2026-04-28T05:15:00Z',
    clinicName: 'Himalayan Dental, Pvt. Ltd.',
    branchAddress: 'Baneshwor; Kathmandu, Nepal',
    dtStampUtcIso: '2026-04-27T01:00:00Z',
  });
  assert.equal(icsTentative.contentType, 'text/calendar; charset=utf-8; method=REQUEST');
  assert.ok(icsTentative.content.includes('\r\n'), 'RFC 5545 requires CRLF line endings');
  assert.ok(icsTentative.content.includes(`UID:${uid}`));
  assert.ok(icsTentative.content.includes('SEQUENCE:0'));
  assert.ok(icsTentative.content.includes('STATUS:TENTATIVE'));
  assert.ok(icsTentative.content.includes('LOCATION:Baneshwor\\; Kathmandu\\, Nepal'));

  const icsCancelled = buildIcsCalendarFile({
    uid,
    sequence: 2,
    method: 'CANCEL',
    status: 'CANCELLED',
    startUtcIso: '2026-04-28T04:45:00Z',
    endUtcIso: '2026-04-28T05:15:00Z',
    clinicName: 'Himalayan Dental',
    dtStampUtcIso: '2026-04-27T02:00:00Z',
  });
  assert.equal(icsCancelled.contentType, 'text/calendar; charset=utf-8; method=CANCEL');
  assert.ok(icsCancelled.content.includes('METHOD:CANCEL'));
  assert.ok(icsCancelled.content.includes('SEQUENCE:2'));
  assert.ok(icsCancelled.content.includes('STATUS:CANCELLED'));

  // 2. Bilingual EN/NE templates with fallback to 'en' & ZERO clinical diagnosis/drug leakage in SMS/deep-link previews
  const rxNe = renderLocalizedNotification({
    templateKey: 'RX_ISSUED',
    locale: 'ne',
    clinicName: 'Himalayan Dental',
    patientName: 'Sita Sharma',
    variables: {
      portalDocumentUrl: 'https://clinic.np/portal/doc/abc',
      diagnosis: 'Acute Pulpitis Tooth 46',
      medication: 'Amoxicillin 500mg',
    },
  });
  assert.equal(rxNe.localeUsed, 'ne');
  assert.ok(rxNe.smsTextBody.includes('प्रेस्क्रिप्सन'));
  assert.equal(rxNe.smsTextBody.includes('Pulpitis'), false, 'Diagnosis must NEVER leak into SMS');
  assert.equal(rxNe.smsTextBody.includes('Amoxicillin'), false, 'Medication must NEVER leak into SMS');
  assert.equal(rxNe.manualShareText.includes('Pulpitis'), false, 'Diagnosis must NEVER leak into manual share');

  const fallbackEn = renderLocalizedNotification({
    templateKey: 'APPOINTMENT_ACK',
    locale: 'fr',
    clinicName: 'Himalayan Dental',
    patientName: 'Ram Thapa',
    variables: { visitDateBs: '2083-01-15', visitTimeLocal: '10:30 AM' },
  });
  assert.equal(fallbackEn.localeUsed, 'en');
  assert.ok(fallbackEn.smsTextBody.includes('2083-01-15 10:30 AM'));

  // 3. WhatsApp (https://wa.me/977...) & Viber (viber://chat?...) deep-link builders
  const waUrl = buildManualShareDeepLink('WHATSAPP_DEEPLINK', '9841234567', fallbackEn.manualShareText);
  assert.ok(waUrl.startsWith('https://wa.me/9779841234567?text='));
  const viberUrl = buildManualShareDeepLink('VIBER_DEEPLINK', '+977-9841234567', fallbackEn.manualShareText);
  assert.ok(viberUrl.startsWith('viber://chat?number=%2B9779841234567&draft='));
  assert.throws(() => buildManualShareDeepLink('WHATSAPP_DEEPLINK', '123', 'hi'));

  // 4. P1 fix (Honest Live Adapters): SES sandbox explicitly rejects live/production even with env vars set;
  //    NepalSmsGatewayAdapter requires credentials in live mode and executes real HTTP fetch (never fabricates DELIVERED).
  assert.throws(
    () =>
      new SesSandboxEmailAdapter({
        NODE_ENV: 'production',
        NOTIFICATION_PROVIDER_MODE: 'live',
        AWS_SES_FROM_EMAIL: 'noreply@clinic.np',
        AWS_REGION: 'ap-south-1',
      }),
    /LIVE_EMAIL_TRANSPORT_UNAVAILABLE/,
  );
  assert.throws(
    () => new NepalSmsGatewayAdapter('sparrow_sms', { NODE_ENV: 'production', NOTIFICATION_PROVIDER_MODE: 'live' }),
    /sparrow_sms/,
  );

  // 5. Webhook HMAC-SHA256 signature helper produces deterministic 64-hex digest
  const sig1 = computeWebhookSignature('{"event":"DELIVERED"}', 'dpms-unit-test-key');
  const sig2 = computeWebhookSignature('{"event":"DELIVERED"}', 'dpms-unit-test-key');
  assert.equal(sig1.length, 64);
  assert.equal(sig1, sig2);
});

test('P1 fix (Live SMS Transport): NepalSmsGatewayAdapter performs real HTTP fetch in live mode and never fabricates DELIVERED', async () => {
  const requests: Array<{ url: string; body: string }> = [];
  let mockStatus = 200;
  let mockPayload: Record<string, unknown> = { id: 'sparrow-live-991', response_code: 200 };
  let throwNetErr = false;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), body: String(init?.body || '') });
    if (throwNetErr) throw new Error('ECONNRESET');
    return new Response(JSON.stringify(mockPayload), {
      status: mockStatus,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  const liveSms = new NepalSmsGatewayAdapter(
    'sparrow_sms',
    {
      NODE_ENV: 'production',
      NOTIFICATION_PROVIDER_MODE: 'live',
      SPARROW_SMS_TOKEN: 'sparrow-live-tok',
      SPARROW_SMS_API_URL: 'https://api.sparrowsms.com/v2/sms/',
    },
    mockFetch,
  );

  const ok = await liveSms.sendSms({
    tenantId: 't-1',
    deliveryId: 'd-1',
    toPhone: '9841223344',
    senderId: 'DPMS',
    messageBody: 'Test OTP 123456',
    isUnicode: false,
    billableSegments: 1,
  });
  assert.equal(requests.length, 1, 'Live mode MUST execute an actual HTTP request');
  assert.equal(ok.outcome, 'PROVIDER_ACCEPTED');
  if (ok.outcome === 'PROVIDER_ACCEPTED') {
    assert.equal(ok.providerMessageId, 'sparrow-live-991');
  }

  // Without SPARROW_SMS_STATUS_URL configured, lookupStatus MUST return PENDING (never fabricated DELIVERED!)
  const lookup = await liveSms.lookupStatus('sparrow-live-991');
  assert.equal(lookup.status, 'PENDING');
  assert.equal(liveSms.capabilities().supportsStatusLookup, false);

  // HTTP 503 -> TRANSIENT_FAILURE; HTTP 400 -> PERMANENT_FAILURE; network error -> TIMEOUT_UNKNOWN
  mockStatus = 503;
  const transient = await liveSms.sendSms({
    tenantId: 't-1',
    deliveryId: 'd-2',
    toPhone: '9841223344',
    senderId: 'DPMS',
    messageBody: 'Test',
    isUnicode: false,
    billableSegments: 1,
  });
  assert.equal(transient.outcome, 'TRANSIENT_FAILURE');

  mockStatus = 400;
  const perm = await liveSms.sendSms({
    tenantId: 't-1',
    deliveryId: 'd-3',
    toPhone: '9841223344',
    senderId: 'DPMS',
    messageBody: 'Test',
    isUnicode: false,
    billableSegments: 1,
  });
  assert.equal(perm.outcome, 'PERMANENT_FAILURE');

  throwNetErr = true;
  const timedOut = await liveSms.sendSms({
    tenantId: 't-1',
    deliveryId: 'd-4',
    toPhone: '9841223344',
    senderId: 'DPMS',
    messageBody: 'Test',
    isUnicode: false,
    billableSegments: 1,
  });
  assert.equal(timedOut.outcome, 'TIMEOUT_UNKNOWN');
});

test('US-P1-006 & US-P1-010: Printable Wall QR Standee escapes HTML safely and portal HS256 JWT validates typ=portal', () => {
  const html = buildPrintableStandeeHtml({
    clinicName: 'Everest <script>alert(1)</script> Dental',
    branchName: 'Baneshwor & Main',
    standeeTitle: 'Walk-In Check-In',
    publicCode: 'qr_testcode1234',
    intakeUrl: 'https://clinic.dpms.np/qr-checkin/qr_testcode1234',
  });
  assert.equal(html.includes('<script>'), false, 'Standee HTML must escape untrusted clinic names');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('qr_testcode1234'));
  assert.ok(html.includes('मोबाइलबाट QR स्क्यान गर्नुहोस्'));

  // Portal JWT signing & verification (typ: 'portal', mid: null)
  const cfg = loadAuthConfig({ NODE_ENV: 'test' });
  const nowMs = 1_770_000_000_000;
  const { token } = signAccessToken(
    {
      typ: 'portal',
      sub: 'portal-acct-1',
      sid: 'portal-sess-1',
      tid: 'tenant-1',
      mid: null,
      rv: 1,
      mfa: false,
    },
    cfg,
    nowMs,
  );
  const claims = verifyAccessToken(token, cfg, nowMs + 10_000);
  assert.ok(claims);
  assert.equal(claims.typ, 'portal');
  assert.equal(claims.sub, 'portal-acct-1');
  assert.equal(claims.mid, null);
});

test('P2 fix (Local-Memory Patient Asset Signed URLs): scoped /api/v1/portal/assets/object signature verifies cleanly without weakening branding checks', async () => {
  const storage = new ObjectStorageService(loadObjectStorageConfig({ NODE_ENV: 'test' }));
  assert.equal(storage.config.mode, 'local_memory');

  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const branchId = randomUUID();
  const patientId = randomUUID();
  const assetId = randomUUID();
  const assetKey = `tenants/${tenantA}/branches/${branchId}/patients/${patientId}/assets/${assetId}.pdf`;
  const brandingKey = `tenants/${tenantA}/branding/logo-1.png`;

  await storage.putObject({
    key: assetKey,
    body: Buffer.from('%PDF-1.4\n%DPMS-UNIT-TEST\n'),
    contentType: 'application/pdf',
  });

  // Patient asset signs with /api/v1/portal/assets/object and verifies ONLY on verifyLocalPatientAssetSignature
  const assetSigned = storage.getPresignedDownloadUrl({ key: assetKey, expiresInSeconds: 180 });
  assert.ok(assetSigned.url.startsWith('/api/v1/portal/assets/object?'));
  const assetParams = new URL(`http://localhost${assetSigned.url}`).searchParams;
  const tid = assetParams.get('tid')!;
  const key = assetParams.get('key')!;
  const exp = Number(assetParams.get('exp'));
  const sig = assetParams.get('sig')!;

  assert.equal(tid, tenantA);
  assert.equal(key, assetKey);
  assert.equal(storage.verifyLocalPatientAssetSignature(tid, key, exp, sig), true);
  // Branding verifier MUST reject patient-asset signatures & keys
  assert.equal(storage.verifyLocalDownloadSignature(tid, key, exp, sig), false);
  // Cross-tenant, expired, tampered, and branding-key checks MUST fail closed
  assert.equal(storage.verifyLocalPatientAssetSignature(tenantB, key, exp, sig), false);
  assert.equal(storage.verifyLocalPatientAssetSignature(tid, key, exp, `${sig}x`), false);
  assert.equal(storage.verifyLocalPatientAssetSignature(tid, key, exp, sig, exp * 1000 + 1000), false);
  assert.equal(storage.verifyLocalPatientAssetSignature(tid, brandingKey, exp, sig), false);

  // Branding logo still signs with /api/v1/tenant/branding/logo/object and is rejected by patient-asset verifier
  const brandingSigned = storage.getPresignedDownloadUrl({ key: brandingKey, expiresInSeconds: 180 });
  assert.ok(brandingSigned.url.startsWith('/api/v1/tenant/branding/logo/object?'));
  const bParams = new URL(`http://localhost${brandingSigned.url}`).searchParams;
  assert.equal(
    storage.verifyLocalDownloadSignature(
      bParams.get('tid')!,
      bParams.get('key')!,
      Number(bParams.get('exp')),
      bParams.get('sig')!,
    ),
    true,
  );
  assert.equal(
    storage.verifyLocalPatientAssetSignature(
      bParams.get('tid')!,
      bParams.get('key')!,
      Number(bParams.get('exp')),
      bParams.get('sig')!,
    ),
    false,
  );

  // deleteObject cleans up local object cleanly
  assert.ok(storage.getLocalObject(assetKey));
  await storage.deleteObject(assetKey);
  assert.equal(storage.getLocalObject(assetKey), null);

  // Explicit S3 request timeout defaults to 60s and clamps <= 120s (below 5-min storage reservation TTL)
  const defaultCfg = loadObjectStorageConfig({ NODE_ENV: 'test' });
  assert.equal(defaultCfg.requestTimeoutMs, 60_000);
  const clampedHighCfg = loadObjectStorageConfig({ NODE_ENV: 'test', S3_REQUEST_TIMEOUT_MS: '999999' });
  assert.equal(clampedHighCfg.requestTimeoutMs, 120_000);
  const clampedLowCfg = loadObjectStorageConfig({ NODE_ENV: 'test', S3_REQUEST_TIMEOUT_MS: '100' });
  assert.equal(clampedLowCfg.requestTimeoutMs, 1_000);
});

test('Phase 2 (FR-SCH-02..04): HMAC scheduling tokens, immediate chair gap finder, and BS/AD recurring slots', () => {
  const secret = Buffer.from('test-scheduling-secret-key', 'utf8');
  const nowMs = 1_780_000_000_000;
  const expSec = Math.floor(nowMs / 1000) + 60;

  // 1. HMAC-SHA256 scheduling token sign/verify + tamper & expiry rejection
  const token = signSchedulingToken(
    {
      purpose: 'CONFIRM',
      tid: '11111111-1111-1111-1111-111111111111',
      targetId: '22222222-2222-2222-2222-222222222222',
      ver: 1,
      nonce: 'n-123',
      exp: expSec,
    },
    secret,
  );
  const verified = verifySchedulingToken(token, secret, nowMs + 1000);
  assert.equal(verified.valid, true);
  if (verified.valid) {
    assert.equal(verified.payload.targetId, '22222222-2222-2222-2222-222222222222');
    assert.equal(verified.payload.purpose, 'CONFIRM');
  }
  const tampered = verifySchedulingToken(`${token}x`, secret, nowMs + 1000);
  assert.equal(tampered.valid, false);
  const expired = verifySchedulingToken(token, secret, nowMs + 61_000);
  assert.equal(expired.valid, false);
  if (!expired.valid) assert.equal(expired.reason, 'EXPIRED');

  // 2. Immediate chair gap finder factors doctor shifts, breaks & chair cleanup buffers
  const base = Date.parse('2026-06-15T04:15:00.000Z'); // 10:00 NPT
  const gaps = computeImmediateChairGaps({
    nowMs: base,
    horizonEndMs: base + 180 * 60_000, // 13:00 NPT
    minGapMinutes: 20,
    doctors: [
      {
        doctorId: 'doc-1',
        doctorName: 'Dr. Suman',
        shiftWindow: { startMs: base - 60 * 60_000, endMs: base + 180 * 60_000 },
        busyIntervals: [{ startMs: base + 60 * 60_000, endMs: base + 90 * 60_000 }], // 11:00-11:30 lunch
      },
    ],
    chairs: [
      {
        chairId: 'ch-1',
        chairLabel: 'Chair 1',
        cleanupBufferMinutes: 10,
        busyIntervals: [{ startMs: base + 90 * 60_000, endMs: base + 120 * 60_000 }],
      },
    ],
  });
  // Doctor free until 11:00 (60m), minus 10m chair cleanup => 50m immediate gap
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].freeMinutes, 50);

  // 3. Deterministic BS monthly & AD weekly recurring slots (preserves days 1-27 AND clamps 29-32)
  const bsEarlyDaySeries = generateRecurringSlots({
    startAtUtc: new Date('2026-04-23T04:15:00.000Z'), // 2083-01-10 BS
    durationMinutes: 30,
    occurrenceCount: 3,
    seriesCalendar: 'BS',
    intervalType: 'MONTHLY',
  });
  assert.deepEqual(
    bsEarlyDaySeries.map((s) => s.bsDateFormatted),
    ['2083-01-10', '2083-02-10', '2083-03-10'],
  );

  const bsSeries = generateRecurringSlots({
    startAtUtc: new Date('2026-05-14T04:15:00.000Z'), // 2083-01-31 BS
    durationMinutes: 30,
    occurrenceCount: 3,
    seriesCalendar: 'BS',
    intervalType: 'MONTHLY',
  });
  assert.equal(bsSeries.length, 3);
  assert.ok(bsSeries[0].bsDateFormatted.startsWith('2083-01-'));
  assert.ok(bsSeries[1].bsDateFormatted.startsWith('2083-02-'));
  assert.ok(bsSeries[2].bsDateFormatted.startsWith('2083-03-'));

  const adSeries = generateRecurringSlots({
    startAtUtc: new Date('2026-06-01T05:00:00.000Z'),
    durationMinutes: 30,
    occurrenceCount: 3,
    seriesCalendar: 'AD',
    intervalType: 'WEEKLY',
  });
  assert.equal(adSeries.length, 3);
  assert.equal(adSeries[1].startAtUtc.getTime() - adSeries[0].startAtUtc.getTime(), 7 * 86_400_000);
});

test('Scheduling consumer renders actionable Nepal-local messages and resumes replayed intents', async () => {
  const { handleSchedulingOutboxEvent } = await import('./worker');
  let acknowledged = false;
  const pool = {
    query: async () => ({ rowCount: acknowledged ? 1 : 0, rows: [] }),
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('INSERT INTO consumer_inbox')) acknowledged = true;
        return { rowCount: 1, rows: [] };
      },
      release: () => {},
    }),
  } as unknown as Parameters<typeof handleSchedulingOutboxEvent>[0];
  let attempts = 0;
  let pending = true;
  let crashBeforeDispatch = true;
  let template: string | undefined;
  let variables: Record<string, unknown> | undefined;
  const notifications = {
    enqueueNotificationIntent: async (input: { templateKey: string; payloadJson: Record<string, unknown>; dispatchImmediately: boolean }) => {
      assert.equal(input.dispatchImmediately, false);
      template = input.templateKey;
      variables = input.payloadJson;
      return { intentId: 'existing-intent', replayed: true, deliveries: [{ status: 'QUEUED' }] };
    },
    dispatchIntentChannels: async (input: { intentId: string; ignoreBackoff: boolean }) => {
      assert.equal(input.intentId, 'existing-intent');
      assert.equal(input.ignoreBackoff, false);
      attempts += 1;
      if (crashBeforeDispatch) {
        crashBeforeDispatch = false;
        throw new Error('simulated crash after intent commit');
      }
      return { results: [{ status: pending ? 'QUEUED' : 'PROVIDER_ACCEPTED' }] };
    },
  } as unknown as Parameters<typeof handleSchedulingOutboxEvent>[1];
  const job = {
    event_id: 'event', tenant_id: 'tenant', aggregate_type: 'waitlist_slot_offer', aggregate_id: 'offer',
    payload: { patientId: 'patient', bsDateFormatted: '2083-08-20', startAtUtc: '2026-12-06T04:15:00Z', claimPath: '/waitlist-claim/signed-token' },
  };
  await assert.rejects(handleSchedulingOutboxEvent(pool, notifications, 'WAITLIST_SLOT_OFFER_QUEUED', job), /simulated crash/);
  assert.equal(acknowledged, false);
  await assert.rejects(handleSchedulingOutboxEvent(pool, notifications, 'WAITLIST_SLOT_OFFER_QUEUED', job), /pending deliveries/);
  assert.equal(acknowledged, false, 'Backoff/pending delivery must retain durable outbox retry');
  assert.equal(template, 'WAITLIST_SLOT_OFFER');
  const rendered = renderLocalizedNotification({ templateKey: 'WAITLIST_SLOT_OFFER', clinicName: 'Clinic', patientName: 'Patient', variables });
  assert.match(rendered.smsTextBody, /2083-08-20 10:00 NPT/);
  assert.match(rendered.smsTextBody, /https?:\/\/[^\s]+\/waitlist-claim\/signed-token/);
  assert.doesNotMatch(rendered.smsTextBody, /is booked/);
  pending = false;
  await handleSchedulingOutboxEvent(pool, notifications, 'WAITLIST_SLOT_OFFER_QUEUED', job);
  assert.equal(acknowledged, true);
  assert.equal(attempts, 3, 'Idempotent intent replay must still resume dispatch');
  const duplicate = await handleSchedulingOutboxEvent(pool, notifications, 'WAITLIST_SLOT_OFFER_QUEUED', job);
  assert.equal(duplicate.duplicate, true);
  assert.equal(attempts, 3, 'Acknowledged event must not dispatch again');

  acknowledged = false;
  await handleSchedulingOutboxEvent(pool, notifications, 'APPOINTMENT_T24_REMINDER_QUEUED', {
    ...job, payload: { ...job.payload, confirmPath: '/confirm/confirmation-token' },
  });
  assert.equal(template, 'REMINDER_T24H');
  const reminder = renderLocalizedNotification({ templateKey: 'REMINDER_T24H', clinicName: 'Clinic', patientName: 'Patient', variables });
  assert.match(reminder.smsTextBody, /2083-08-20 10:00 NPT/);
  assert.match(reminder.smsTextBody, /https?:\/\/[^\s]+\/confirm\/confirmation-token/);
});
