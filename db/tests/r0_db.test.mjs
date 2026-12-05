/**
 * Live PostgreSQL 16 R0 Foundation Integration Tests (AT-PLAT-01 & AT-PLAT-02 + PR #119 fixes).
 *
 * Requires:
 *   DATABASE_ADMIN_URL (migration/control-plane owner)
 *   DATABASE_URL       (non-owner dpms_runtime role with NOBYPASSRLS)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import pg from 'pg';

const require = createRequire(import.meta.url);
const { IdempotencyService } = require('../../apps/api/dist/common/idempotency/idempotency.service.js');
const { dispatchOutboxBatch, processOutboxEventAtomically, handleSchedulingOutboxEvent } = require('../../apps/api/dist/worker.js');
const { DatabaseService } = require('../../apps/api/dist/common/db/database.service.js');
const { AuditService } = require('../../apps/api/dist/modules/audit/audit.service.js');
const { AuthService } = require('../../apps/api/dist/modules/auth/auth.service.js');
const { hashPassword, computeTotpForStep } = require('../../apps/api/dist/modules/auth/crypto.util.js');
const { ObjectStorageService, loadObjectStorageConfig } = require('../../apps/api/dist/common/storage/object-storage.service.js');
const { TenantBrandingService } = require('../../apps/api/dist/modules/tenant-settings/branding.service.js');
const { UsageMeterService } = require('../../apps/api/dist/modules/usage/usage-meter.service.js');
const { TenantTaxPrintService } = require('../../apps/api/dist/modules/tenant-settings/tax-print.service.js');
const { EntitlementCacheService } = require('../../apps/api/dist/common/cache/entitlement-cache.service.js');
const { OfflineSyncService, loadLeaseKeypair, verifyOfflineLeaseSignature } = require('../../apps/api/dist/modules/offline-sync/offline-sync.service.js');
const { PatientsService } = require('../../apps/api/dist/modules/patients/patients.service.js');
const { OutboxService } = require('../../apps/api/dist/common/outbox/outbox.service.js');
const {
  NotificationsService,
  computeWebhookSignature,
} = require('../../apps/api/dist/modules/notifications/notifications.service.js');
const {
  SesSandboxEmailAdapter,
  NepalSmsGatewayAdapter,
} = require('../../apps/api/dist/modules/notifications/notification-providers.js');
const { QrCheckinService } = require('../../apps/api/dist/modules/qr-checkin/qr-checkin.service.js');
const { PatientPortalService } = require('../../apps/api/dist/modules/portal/portal.service.js');
const { SchedulingService } = require('../../apps/api/dist/modules/scheduling/scheduling.service.js');

const adminUrl = process.env.DATABASE_ADMIN_URL;
const runtimeUrl = process.env.DATABASE_URL;

if (!adminUrl || !runtimeUrl) {
  test.skip('Live PostgreSQL R0 tests skipped: set DATABASE_ADMIN_URL and DATABASE_URL', () => {});
} else {
  const adminPool = new pg.Pool({ connectionString: adminUrl });
  const runtimePool = new pg.Pool({ connectionString: runtimeUrl });

  async function withTenant(pool, tenantId, fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async function provisionTenant(slug, maxUsers, roleSeatLimits = null) {
    const tenantId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    const branchId = crypto.randomUUID();

    const fullSlug = `${slug}-${tenantId.slice(0, 8)}`;

    await adminPool.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [
      tenantId,
      fullSlug,
      `Clinic ${slug}`,
    ]);
    await adminPool.query(
      `INSERT INTO tenant_licenses (tenant_id, max_active_users, role_seat_limits, max_branches, max_dental_chairs)
       VALUES ($1, $2, $3, 2, 2)`,
      [tenantId, maxUsers, roleSeatLimits ? JSON.stringify(roleSeatLimits) : null],
    );
    await withTenant(runtimePool, tenantId, async (c) => {
      await c.query(
        'INSERT INTO legal_entities (id, tenant_id, legal_name) VALUES ($1, $2, $3)',
        [legalEntityId, tenantId, `Legal ${slug}`],
      );
      await c.query(
        'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1, $2, $3, $4, $5)',
        [branchId, tenantId, legalEntityId, 'Main', 'MAIN'],
      );
    });
    return { tenantId, legalEntityId, branchId, slug: fullSlug };
  }

  test.after(async () => {
    await adminPool.end();
    await runtimePool.end();
  });

  test('AT-PLAT-02 (P1 fix): dpms_runtime has ZERO direct access to control-plane tables', async () => {
    for (const table of [
      'platform_accounts',
      'platform_sessions',
      'platform_mfa_recovery_codes',
      'auth_rate_limits',
      'tenants',
      'tenant_licenses',
      'license_versions',
      'qr_standee_directory',
      'schema_migrations',
    ]) {
      await assert.rejects(
        runtimePool.query(`SELECT 1 FROM ${table} LIMIT 1`),
        /permission denied/,
        `dpms_runtime must NOT be able to SELECT from ${table}`,
      );
    }
    await assert.rejects(
      runtimePool.query('UPDATE tenant_licenses SET max_active_users = 999'),
      /permission denied/,
      'dpms_runtime must NOT be able to UPDATE tenant_licenses',
    );
  });

  test('AT-PLAT-02: Non-owner RLS and composite FKs isolate Tenant A from Tenant B', async () => {
    const a = await provisionTenant('rls-a', 5);
    const b = await provisionTenant('rls-b', 5);

    const noCtx = await runtimePool.query('SELECT id FROM branches WHERE id IN ($1, $2)', [a.branchId, b.branchId]);
    assert.equal(noCtx.rowCount, 0);

    const aReadB = await withTenant(runtimePool, a.tenantId, (c) =>
      c.query('SELECT id FROM branches WHERE id = $1', [b.branchId]),
    );
    assert.equal(aReadB.rowCount, 0);

    await assert.rejects(
      withTenant(runtimePool, a.tenantId, (c) =>
        c.query(
          'INSERT INTO dental_chairs (tenant_id, branch_id, chair_label) VALUES ($1, $2, $3)',
          [a.tenantId, b.branchId, 'Chair-Illegal'],
        ),
      ),
    );
  });

  test('AT-PLAT-01 (P1 fix): Concurrent seat activations allow 1 winner & last-owner guard blocks deactivation, role delete, and role demotion', async () => {
    const t = await provisionTenant('race', 3);

    const mkStaff = (email, active, role) =>
      withTenant(runtimePool, t.tenantId, async (c) => {
        const acc = crypto.randomUUID();
        const mem = crypto.randomUUID();
        await c.query(
          'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
          [acc, t.tenantId, email, email, 'argon2id$stub'],
        );
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,$4)',
          [mem, t.tenantId, acc, active],
        );
        await c.query(
          'INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,$3)',
          [t.tenantId, mem, role],
        );
        return mem;
      });

    const owner1 = await mkStaff('owner1@clinic.np', true, 'CLINIC_OWNER_ADMIN');
    const r0 = await mkStaff('rec0@clinic.np', true, 'RECEPTIONIST');
    assert.ok(r0);
    const r1 = await mkStaff('rec1@clinic.np', false, 'RECEPTIONIST');
    const r2 = await mkStaff('rec2@clinic.np', false, 'RECEPTIONIST');

    // Race two concurrent activations for the single remaining seat (2 active of max 3)
    const outcomes = await Promise.allSettled([
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE staff_memberships SET is_active = TRUE WHERE id = $1', [r1]),
      ),
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE staff_memberships SET is_active = TRUE WHERE id = $1', [r2]),
      ),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0].reason), /SEAT_QUOTA_EXCEEDED/);

    // Last owner cannot be deactivated
    await assert.rejects(
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE staff_memberships SET is_active = FALSE WHERE id = $1', [owner1]),
      ),
      /LAST_OWNER_CANNOT_DEACTIVATE/,
    );

    // Last owner cannot have CLINIC_OWNER_ADMIN deleted or demoted via membership_roles
    await assert.rejects(
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "DELETE FROM membership_roles WHERE tenant_id = $1 AND membership_id = $2 AND role = 'CLINIC_OWNER_ADMIN'",
          [t.tenantId, owner1],
        ),
      ),
      /LAST_OWNER_CANNOT_DEMOTE/,
    );
    await assert.rejects(
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "UPDATE membership_roles SET role = 'RECEPTIONIST' WHERE tenant_id = $1 AND membership_id = $2 AND role = 'CLINIC_OWNER_ADMIN'",
          [t.tenantId, owner1],
        ),
      ),
      /LAST_OWNER_CANNOT_DEMOTE/,
    );

    // Once a second active owner holds CLINIC_OWNER_ADMIN, demoting owner1 succeeds cleanly
    await withTenant(runtimePool, t.tenantId, (c) =>
      c.query(
        "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1, $2, 'CLINIC_OWNER_ADMIN')",
        [t.tenantId, r0],
      ),
    );
    await withTenant(runtimePool, t.tenantId, (c) =>
      c.query(
        "DELETE FROM membership_roles WHERE tenant_id = $1 AND membership_id = $2 AND role = 'CLINIC_OWNER_ADMIN'",
        [t.tenantId, owner1],
      ),
    );
  });

  test('AT-PLAT-01: Per-Role Seat Cap mode permits 2 RECEPTIONISTs when configured and rejects omitted role', async () => {
    const t = await provisionTenant('rolecap', 5, {
      CLINIC_OWNER_ADMIN: 1,
      RECEPTIONIST: 2,
      DENTIST_SPECIALIST: 2,
    });

    const addActive = (email, role) =>
      withTenant(runtimePool, t.tenantId, async (c) => {
        const acc = crypto.randomUUID();
        const mem = crypto.randomUUID();
        await c.query(
          'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
          [acc, t.tenantId, email, email, 'argon2id$stub'],
        );
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,TRUE)',
          [mem, t.tenantId, acc],
        );
        await c.query(
          'INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,$3)',
          [t.tenantId, mem, role],
        );
      });

    await addActive('r1@clinic.np', 'RECEPTIONIST');
    await addActive('r2@clinic.np', 'RECEPTIONIST');
    await assert.rejects(addActive('r3@clinic.np', 'RECEPTIONIST'), /ROLE_SEAT_QUOTA_EXCEEDED/);
    await assert.rejects(addActive('h1@clinic.np', 'HYGIENIST'), /ROLE_DISALLOWED_BY_LICENSE/);
  });

  test('AT-PLAT-02: audit_events rejects UPDATE and DELETE for runtime role and trigger', async () => {
    const t = await provisionTenant('audit', 5);
    const auditId = crypto.randomUUID();
    await withTenant(runtimePool, t.tenantId, (c) =>
      c.query(
        `INSERT INTO audit_events (id, tenant_id, actor_role, request_id, entity_type, operation)
         VALUES ($1, $2, 'CLINIC_OWNER_ADMIN', 'req-1', 'tenant_settings', 'UPDATE')`,
        [auditId, t.tenantId],
      ),
    );
    await assert.rejects(
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query("UPDATE audit_events SET outcome = 'FAILED' WHERE id = $1", [auditId]),
      ),
    );
    await assert.rejects(
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('DELETE FROM audit_events WHERE id = $1', [auditId]),
      ),
    );
  });

  test('P1 fix: Outbox consumer crash rolls back business effect + ack, Redis-loss regenerates job, and retry commits effect exactly once', async () => {
    const t = await provisionTenant('outbox', 5);
    const eventId = crypto.randomUUID();
    const sourceRef = `outbox-effect-${eventId}`;
    await withTenant(runtimePool, t.tenantId, (c) =>
      c.query(
        `INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload_json)
         VALUES ($1, $2, 'tenant_license', $2, 1, 'entitlement.changed', '{"v":1}'::jsonb)`,
        [eventId, t.tenantId],
      ),
    );

    const enqueued = [];
    const fakeQueue = {
      async add(name, data, opts) {
        enqueued.push({ name, data, opts });
      },
    };

    const countEffects = () =>
      withTenant(runtimePool, t.tenantId, async (c) => {
        const res = await c.query(
          'SELECT COUNT(*)::int AS cnt FROM usage_events WHERE tenant_id = $1 AND source_ref = $2',
          [t.tenantId, sourceRef],
        );
        return res.rows[0].cnt;
      });

    // 1. Initial dispatch marks PUBLISHED with an ack lease
    const first = await dispatchOutboxBatch(adminPool, fakeQueue, { publishAckTimeoutSeconds: 60 });
    assert.ok(first.dispatched >= 1);
    assert.equal(enqueued.filter((j) => j.data.event_id === eventId).length, 1);

    // 2. Simulate consumer writing its business effect then crashing before COMMIT
    await assert.rejects(
      processOutboxEventAtomically(
        runtimePool,
        { tenantId: t.tenantId, consumerName: 'usage-projector', eventId },
        async (client) => {
          await client.query(
            `INSERT INTO usage_events (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
             VALUES ($1, 'SMS_SEGMENTS', 1, $2, '2083-08')`,
            [t.tenantId, sourceRef],
          );
          throw new Error('SIMULATED_CONSUMER_CRASH');
        },
      ),
      /SIMULATED_CONSUMER_CRASH/,
    );

    // Neither business effect nor PROCESSED ack may persist after crash rollback
    assert.equal(await countEffects(), 0, 'Business effect must roll back on consumer crash');
    const postCrashStatus = await adminPool.query('SELECT status FROM outbox_events WHERE id = $1', [eventId]);
    assert.equal(postCrashStatus.rows[0].status, 'PUBLISHED');

    // 3. Simulate Redis losing the job (lease expires) -> dispatcher regenerates from PostgreSQL
    await adminPool.query(
      "UPDATE outbox_events SET claimed_until_utc = now() - INTERVAL '5 seconds' WHERE id = $1",
      [eventId],
    );
    const second = await dispatchOutboxBatch(adminPool, fakeQueue, { publishAckTimeoutSeconds: 60 });
    assert.ok(second.dispatched >= 1);
    const matches = enqueued.filter((j) => j.data.event_id === eventId);
    assert.equal(matches.length, 2, 'Unacknowledged PUBLISHED event must be regenerated from PostgreSQL');
    assert.notEqual(matches[0].opts.jobId, matches[1].opts.jobId);

    // 4. Retry succeeds: business effect + consumer_inbox + PROCESSED commit atomically
    let handlerRuns = 0;
    const okRun = await processOutboxEventAtomically(
      runtimePool,
      { tenantId: t.tenantId, consumerName: 'usage-projector', eventId },
      async (client) => {
        handlerRuns += 1;
        await client.query(
          `INSERT INTO usage_events (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
           VALUES ($1, 'SMS_SEGMENTS', 1, $2, '2083-08')`,
          [t.tenantId, sourceRef],
        );
        return { applied: true };
      },
    );
    assert.equal(okRun.duplicate, false);
    assert.deepEqual(okRun.result, { applied: true });
    assert.equal(handlerRuns, 1);
    assert.equal(await countEffects(), 1, 'Business effect must commit exactly once');

    // 5. Duplicate redelivery skips handler and leaves business effect count at 1
    const dupRun = await processOutboxEventAtomically(
      runtimePool,
      { tenantId: t.tenantId, consumerName: 'usage-projector', eventId },
      async (client) => {
        handlerRuns += 1;
        await client.query(
          `INSERT INTO usage_events (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
           VALUES ($1, 'SMS_SEGMENTS', 1, $2, '2083-08')`,
          [t.tenantId, sourceRef],
        );
      },
    );
    assert.equal(dupRun.duplicate, true);
    assert.equal(handlerRuns, 1, 'Duplicate delivery must never re-run business handler');
    assert.equal(await countEffects(), 1, 'Duplicate delivery must not duplicate business effect');

    // 6. PROCESSED event is never re-dispatched
    await dispatchOutboxBatch(adminPool, fakeQueue, { publishAckTimeoutSeconds: 60 });
    assert.equal(enqueued.filter((j) => j.data.event_id === eventId).length, 2);
  });

  test('P2 fix: Concurrent identical idempotent commands execute handler once and both callers receive committed response', async () => {
    const t = await provisionTenant('idem', 5);
    const principalId = crypto.randomUUID();
    const idempotencyKey = `key-${crypto.randomUUID()}`;
    const service = new IdempotencyService();

    let handlerExecutions = 0;
    const runCommand = (payload) =>
      withTenant(runtimePool, t.tenantId, (c) =>
        service.execute(
          c,
          {
            tenantId: t.tenantId,
            principalId,
            routeKey: 'PATCH /api/v1/tenant/settings',
            idempotencyKey,
            requestPayload: payload,
          },
          async () => {
            handlerExecutions += 1;
            await new Promise((r) => setTimeout(r, 40));
            return { statusCode: 200, body: { savedVersion: 1, ok: true } };
          },
        ),
      );

    // Fire two simultaneous identical requests before any command_results row exists
    const [res1, res2] = await Promise.all([
      runCommand({ opdPrefix: 'KDC' }),
      runCommand({ opdPrefix: 'KDC' }),
    ]);

    assert.equal(handlerExecutions, 1, 'Handler must execute exactly once under concurrent identical requests');
    assert.deepEqual(res1.body, res2.body);
    assert.deepEqual([res1.replayed, res2.replayed].sort(), [false, true]);

    // Same idempotency key with different payload returns 409 IDEMPOTENCY_KEY_REUSED
    await assert.rejects(
      runCommand({ opdPrefix: 'DIFF' }),
      (err) => err?.getResponse?.()?.code === 'IDEMPOTENCY_KEY_REUSED',
    );
  });

  test('US-P0-005 / AT-PLAT-02: Staff login, mandatory MFA enrollment/TOTP replay/recovery, refresh reuse family revocation & immediate deactivation revocation', async () => {
    const dbService = new DatabaseService();
    const authService = new AuthService(dbService, new AuditService());

    try {
      const t = await provisionTenant('authflow', 5);
      const slugRes = await adminPool.query('SELECT slug FROM tenants WHERE id = $1', [t.tenantId]);
      const tenantSlug = slugRes.rows[0].slug;

      const testCreds = {
        owner: { email: 'owner@auth.np', input: crypto.randomUUID() },
        receptionist: { email: 'rec@auth.np', input: crypto.randomUUID() },
        invalidInput: crypto.randomUUID(),
      };
      const ownerPwHash = await hashPassword(testCreds.owner.input);
      const recPwHash = await hashPassword(testCreds.receptionist.input);

      const { ownerAccId, recMemId } = await withTenant(runtimePool, t.tenantId, async (c) => {
        const oAcc = crypto.randomUUID();
        const oMem = crypto.randomUUID();
        await c.query(
          'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
          [oAcc, t.tenantId, 'owner@auth.np', 'Clinic Owner', ownerPwHash],
        );
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,TRUE)',
          [oMem, t.tenantId, oAcc],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'CLINIC_OWNER_ADMIN')",
          [t.tenantId, oMem],
        );

        const rAcc = crypto.randomUUID();
        const rMem = crypto.randomUUID();
        await c.query(
          'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
          [rAcc, t.tenantId, 'rec@auth.np', 'Front Desk', recPwHash],
        );
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,TRUE)',
          [rMem, t.tenantId, rAcc],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'RECEPTIONIST')",
          [t.tenantId, rMem],
        );
        return { ownerAccId: oAcc, recMemId: rMem };
      });

      // 1. Bad password rejects AND durably commits DENIED audit_events row
      await assert.rejects(
        authService.loginStaff({
          tenantSlug,
          email: testCreds.owner.email,
          password: testCreds.invalidInput,
          requestId: 'req-bad-pw',
        }),
        (err) => err?.getResponse?.()?.code === 'INVALID_CREDENTIALS',
      );
      const deniedAudit = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "SELECT outcome FROM audit_events WHERE tenant_id = $1 AND request_id = 'req-bad-pw' AND operation = 'LOGIN'",
          [t.tenantId],
        ),
      );
      assert.equal(deniedAudit.rowCount, 1);
      assert.equal(deniedAudit.rows[0].outcome, 'DENIED');

      // 2. Owner initial login flags mfaEnrollmentRequired=true, mfaVerified=false
      const initLogin = await authService.loginStaff({
        tenantSlug,
        email: testCreds.owner.email,
        password: testCreds.owner.input,
        requestId: 'req-owner-login-1',
      });
      assert.equal(initLogin.mfaVerified, false);
      assert.equal(initLogin.mfaEnrollmentRequired, true);

      // 3. Enroll + verify TOTP MFA -> replaces pre-MFA session with brand-new session & revokes old credentials
      const preMfaAccessToken = initLogin.accessToken;
      const preMfaRefreshCookie = initLogin.refreshCookieValue;
      const enrolled = await authService.enrollMfa(initLogin.principal);
      assert.ok(enrolled.otpauthUri.startsWith('otpauth://totp/'));

      const step = Math.floor(Date.now() / 1000 / 30);
      const codeNow = computeTotpForStep(enrolled.secretBase32, step);
      const verified = await authService.verifyAndActivateMfa(initLogin.principal, codeNow, 'req-mfa-verify');
      assert.equal(verified.recoveryCodes.length, 8);
      assert.notEqual(verified.principal.sessionId, initLogin.principal.sessionId, 'MFA verify must mint a new session');
      assert.notEqual(verified.refreshCookieValue, preMfaRefreshCookie, 'MFA verify must rotate refresh token');

      // Copied pre-MFA access token AND pre-MFA refresh token must BOTH be immediately rejected
      await assert.rejects(
        authService.resolvePrincipalFromAccessToken(preMfaAccessToken),
        (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
      );
      await assert.rejects(
        authService.rotateRefreshToken({
          refreshCookieValue: preMfaRefreshCookie,
          requestId: 'req-premfa-refresh-replay',
        }),
        (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
      );

      const resolvedMfa = await authService.resolvePrincipalFromAccessToken(verified.accessToken);
      assert.equal(resolvedMfa.mfaVerified, true);
      assert.equal(resolvedMfa.principalId, ownerAccId);
      assert.equal(resolvedMfa.sessionId, verified.principal.sessionId);

      // Post-MFA rotated refresh cookie works and preserves mfaVerified=true
      const postMfaRotated = await authService.rotateRefreshToken({
        refreshCookieValue: verified.refreshCookieValue,
        requestId: 'req-postmfa-rotate',
      });
      assert.equal(postMfaRotated.mfaVerified, true);

      // Re-enrolling MFA on an already MFA-enabled account must be rejected (no downgrade)
      await assert.rejects(
        authService.enrollMfa(resolvedMfa),
        (err) => err?.getResponse?.()?.code === 'MFA_ALREADY_ENABLED',
      );

      // 4. Subsequent owner login without MFA code fails with MFA_CHALLENGE_REQUIRED; replayed TOTP fails
      await assert.rejects(
        authService.loginStaff({
          tenantSlug,
          email: testCreds.owner.email,
          password: testCreds.owner.input,
          requestId: 'req-mfa-missing',
        }),
        (err) => err?.getResponse?.()?.code === 'MFA_CHALLENGE_REQUIRED',
      );
      await assert.rejects(
        authService.loginStaff({
          tenantSlug,
          email: testCreds.owner.email,
          password: testCreds.owner.input,
          totpCode: codeNow, // same step already used during enrollment!
          requestId: 'req-totp-replay',
        }),
        (err) => err?.getResponse?.()?.code === 'INVALID_MFA_CODE',
      );

      // 5. One-time recovery code succeeds once, then rejects on second use
      const rcLogin = await authService.loginStaff({
        tenantSlug,
        email: testCreds.owner.email,
        password: testCreds.owner.input,
        recoveryCode: verified.recoveryCodes[0],
        requestId: 'req-rc-1',
      });
      assert.equal(rcLogin.mfaVerified, true);
      await assert.rejects(
        authService.loginStaff({
          tenantSlug,
          email: testCreds.owner.email,
          password: testCreds.owner.input,
          recoveryCode: verified.recoveryCodes[0],
          requestId: 'req-rc-reuse',
        }),
        (err) => err?.getResponse?.()?.code === 'INVALID_MFA_CODE',
      );

      // 6. Refresh token rotation & reuse detection revokes entire token family
      const r1Cookie = rcLogin.refreshCookieValue;
      const rotated = await authService.rotateRefreshToken({
        refreshCookieValue: r1Cookie,
        requestId: 'req-rotate-1',
      });
      const r2Cookie = rotated.refreshCookieValue;
      assert.notEqual(r1Cookie, r2Cookie);

      // Attacker replays already-rotated r1Cookie -> REFRESH_TOKEN_REUSED & revokes r2Cookie family
      await assert.rejects(
        authService.rotateRefreshToken({
          refreshCookieValue: r1Cookie,
          requestId: 'req-reuse-attack',
        }),
        (err) => err?.getResponse?.()?.code === 'REFRESH_TOKEN_REUSED',
      );
      await assert.rejects(
        authService.rotateRefreshToken({
          refreshCookieValue: r2Cookie,
          requestId: 'req-post-family-revoke',
        }),
        (err) => err?.getResponse?.()?.code === 'REFRESH_TOKEN_REUSED',
      );

      // 7. Immediate revocation on staff deactivation (existing unexpired JWT + refresh immediately denied)
      const recLogin = await authService.loginStaff({
        tenantSlug,
        email: testCreds.receptionist.email,
        password: testCreds.receptionist.input,
        requestId: 'req-rec-login',
      });
      const recPrincipalBefore = await authService.resolvePrincipalFromAccessToken(recLogin.accessToken);
      assert.deepEqual(recPrincipalBefore.roles, ['RECEPTIONIST']);

      // Deactivate receptionist & bump revocation_version (mirrors StaffController.deactivate)
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `UPDATE staff_memberships
              SET is_active = FALSE, revocation_version = revocation_version + 1
            WHERE tenant_id = $1 AND id = $2`,
          [t.tenantId, recMemId],
        ),
      );

      await assert.rejects(
        authService.resolvePrincipalFromAccessToken(recLogin.accessToken),
        (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
      );
      await assert.rejects(
        authService.rotateRefreshToken({
          refreshCookieValue: recLogin.refreshCookieValue,
          requestId: 'req-rec-refresh-after-deact',
        }),
        (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
      );
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('P1 fix (Concurrency): Concurrent refresh rotation vs old-token replay revokes entire family with zero surviving descendants (staff + platform)', async () => {
    const dbService = new DatabaseService();
    const authService = new AuthService(dbService, new AuditService());

    try {
      // --- Part A: Staff path concurrency (5 rounds) ---
      const t = await provisionTenant('refrace', 5);
      const slugRes = await adminPool.query('SELECT slug FROM tenants WHERE id = $1', [t.tenantId]);
      const tenantSlug = slugRes.rows[0].slug;
      const raceCreds = {
        staff: { email: 'race-staff@auth.np', input: crypto.randomUUID() },
        platform: { email: `plat-race-${crypto.randomUUID().slice(0, 8)}@dpms.np`, input: crypto.randomUUID() },
      };
      const staffHash = await hashPassword(raceCreds.staff.input);
      const platHash = await hashPassword(raceCreds.platform.input);

      await withTenant(runtimePool, t.tenantId, async (c) => {
        const acc = crypto.randomUUID();
        const mem = crypto.randomUUID();
        await c.query(
          'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
          [acc, t.tenantId, raceCreds.staff.email, 'Race Staff', staffHash],
        );
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,TRUE)',
          [mem, t.tenantId, acc],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'RECEPTIONIST')",
          [t.tenantId, mem],
        );
      });

      for (let round = 0; round < 5; round++) {
        const loginA = await authService.loginStaff({
          tenantSlug,
          email: raceCreds.staff.email,
          password: raceCreds.staff.input,
          requestId: `req-staff-race-login-${round}`,
        });
        const rotB = await authService.rotateRefreshToken({
          refreshCookieValue: loginA.refreshCookieValue,
          requestId: `req-staff-race-rotB-${round}`,
        });

        // Look up the shared token_family_id
        const famRow = await withTenant(runtimePool, t.tenantId, (c) =>
          c.query('SELECT token_family_id FROM staff_sessions WHERE tenant_id = $1 AND id = $2', [
            t.tenantId,
            rotB.principal.sessionId,
          ]),
        );
        const familyId = famRow.rows[0].token_family_id;

        // Race: attacker replays old token A concurrently with legitimate user rotating current token B
        const [replayOutcome, rotateOutcome] = await Promise.allSettled([
          authService.rotateRefreshToken({
            refreshCookieValue: loginA.refreshCookieValue,
            requestId: `req-staff-race-replayA-${round}`,
          }),
          authService.rotateRefreshToken({
            refreshCookieValue: rotB.refreshCookieValue,
            requestId: `req-staff-race-rotC-${round}`,
          }),
        ]);

        assert.equal(replayOutcome.status, 'rejected', 'Old token A replay must always fail');
        assert.equal(replayOutcome.reason?.getResponse?.()?.code, 'REFRESH_TOKEN_REUSED');

        // Zero unrevoked rows may survive in the family under either scheduling order
        const activeInFamily = await withTenant(runtimePool, t.tenantId, (c) =>
          c.query(
            'SELECT COUNT(*)::int AS cnt FROM staff_sessions WHERE tenant_id = $1 AND token_family_id = $2 AND revoked_at_utc IS NULL',
            [t.tenantId, familyId],
          ),
        );
        assert.equal(activeInFamily.rows[0].cnt, 0, 'No staff session descendant may remain unrevoked after reuse');

        if (rotateOutcome.status === 'fulfilled') {
          // If B committed before A acquired the family lock, A must have subsequently revoked C!
          const rotC = rotateOutcome.value;
          await assert.rejects(
            authService.resolvePrincipalFromAccessToken(rotC.accessToken),
            (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
          );
          await assert.rejects(
            authService.rotateRefreshToken({
              refreshCookieValue: rotC.refreshCookieValue,
              requestId: `req-staff-race-checkC-${round}`,
            }),
            (err) => err?.getResponse?.()?.code === 'REFRESH_TOKEN_REUSED',
          );
        } else {
          assert.equal(rotateOutcome.reason?.getResponse?.()?.code, 'REFRESH_TOKEN_REUSED');
        }
      }

      // --- Part B: Platform path (MFA session replacement + 5 concurrent rotation/reuse races) ---
      await adminPool.query(
        `INSERT INTO platform_accounts (email, full_name, password_hash, mfa_enabled, is_active)
         VALUES ($1, 'Platform Race Admin', $2, FALSE, TRUE)`,
        [raceCreds.platform.email, platHash],
      );

      const platInit = await authService.loginPlatform({
        email: raceCreds.platform.email,
        password: raceCreds.platform.input,
      });
      assert.equal(platInit.mfaVerified, false);
      assert.equal(platInit.mfaEnrollmentRequired, true);

      // Platform MFA enrollment replaces pre-MFA session & revokes old access/refresh tokens
      const platEnrolled = await authService.enrollMfa(platInit.principal);
      const platStep = Math.floor(Date.now() / 1000 / 30);
      const platCode = computeTotpForStep(platEnrolled.secretBase32, platStep);
      const platVerified = await authService.verifyAndActivateMfa(
        platInit.principal,
        platCode,
        'req-plat-mfa-verify',
      );
      assert.notEqual(platVerified.principal.sessionId, platInit.principal.sessionId);
      await assert.rejects(
        authService.resolvePrincipalFromAccessToken(platInit.accessToken),
        (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
      );
      await assert.rejects(
        authService.rotateRefreshToken({
          refreshCookieValue: platInit.refreshCookieValue,
          requestId: 'req-plat-premfa-refresh',
        }),
        (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
      );

      // Use recovery codes to start 5 fresh platform families and race concurrent rotation vs reuse
      for (let round = 0; round < 5; round++) {
        const platLoginA = await authService.loginPlatform({
          email: raceCreds.platform.email,
          password: raceCreds.platform.input,
          recoveryCode: platVerified.recoveryCodes[round],
        });
        const platRotB = await authService.rotateRefreshToken({
          refreshCookieValue: platLoginA.refreshCookieValue,
          requestId: `req-plat-race-rotB-${round}`,
        });

        const famRow = await adminPool.query('SELECT token_family_id FROM platform_sessions WHERE id = $1', [
          platRotB.principal.sessionId,
        ]);
        const familyId = famRow.rows[0].token_family_id;

        const [replayOutcome, rotateOutcome] = await Promise.allSettled([
          authService.rotateRefreshToken({
            refreshCookieValue: platLoginA.refreshCookieValue,
            requestId: `req-plat-race-replayA-${round}`,
          }),
          authService.rotateRefreshToken({
            refreshCookieValue: platRotB.refreshCookieValue,
            requestId: `req-plat-race-rotC-${round}`,
          }),
        ]);

        assert.equal(replayOutcome.status, 'rejected', 'Old platform token A replay must always fail');
        assert.equal(replayOutcome.reason?.getResponse?.()?.code, 'REFRESH_TOKEN_REUSED');

        const activeInFamily = await adminPool.query(
          'SELECT COUNT(*)::int AS cnt FROM platform_sessions WHERE token_family_id = $1 AND revoked_at_utc IS NULL',
          [familyId],
        );
        assert.equal(activeInFamily.rows[0].cnt, 0, 'No platform session descendant may remain unrevoked after reuse');

        if (rotateOutcome.status === 'fulfilled') {
          const platRotC = rotateOutcome.value;
          await assert.rejects(
            authService.resolvePrincipalFromAccessToken(platRotC.accessToken),
            (err) => err?.getResponse?.()?.code === 'SESSION_REVOKED',
          );
          await assert.rejects(
            authService.rotateRefreshToken({
              refreshCookieValue: platRotC.refreshCookieValue,
              requestId: `req-plat-race-checkC-${round}`,
            }),
            (err) => err?.getResponse?.()?.code === 'REFRESH_TOKEN_REUSED',
          );
        } else {
          assert.equal(rotateOutcome.reason?.getResponse?.()?.code, 'REFRESH_TOKEN_REUSED');
        }
      }
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('P1 fix (Rate Limiting): Concurrent 20-request bursts on staff login, platform login, and pre-MFA verify allow exactly 5 verifications and return 15x 429', async () => {
    const dbService = new DatabaseService();
    const authService = new AuthService(dbService, new AuditService());

    try {
      const t = await provisionTenant('ratelimit', 5);
      const slugRes = await adminPool.query('SELECT slug FROM tenants WHERE id = $1', [t.tenantId]);
      const tenantSlug = slugRes.rows[0].slug;

      const limitCreds = {
        staff: { email: 'lock-staff@auth.np', input: crypto.randomUUID() },
        mfaOwner: { email: 'lock-mfa@auth.np', input: crypto.randomUUID() },
        platform: { email: `lock-plat-${crypto.randomUUID().slice(0, 8)}@dpms.np`, input: crypto.randomUUID() },
        wrongInput: crypto.randomUUID(),
      };
      const staffHash = await hashPassword(limitCreds.staff.input);
      const mfaOwnerHash = await hashPassword(limitCreds.mfaOwner.input);
      const platHash = await hashPassword(limitCreds.platform.input);

      await withTenant(runtimePool, t.tenantId, async (c) => {
        for (const [email, pwHash, role] of [
          [limitCreds.staff.email, staffHash, 'RECEPTIONIST'],
          [limitCreds.mfaOwner.email, mfaOwnerHash, 'CLINIC_OWNER_ADMIN'],
        ]) {
          const acc = crypto.randomUUID();
          const mem = crypto.randomUUID();
          await c.query(
            'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
            [acc, t.tenantId, email, email, pwHash],
          );
          await c.query(
            'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,TRUE)',
            [mem, t.tenantId, acc],
          );
          await c.query(
            'INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,$3)',
            [t.tenantId, mem, role],
          );
        }
      });

      await adminPool.query(
        `INSERT INTO platform_accounts (email, full_name, password_hash, mfa_enabled, is_active)
         VALUES ($1, 'Platform RateLimit Admin', $2, FALSE, TRUE)`,
        [limitCreds.platform.email, platHash],
      );

      // 1. Staff login 20-request concurrent burst: exactly 5 reach Argon2id (401) & 15 blocked with 429
      const staffBurst = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          authService.loginStaff({
            tenantSlug,
            email: limitCreds.staff.email,
            password: limitCreds.wrongInput,
            ipAddress: '198.51.100.10',
            requestId: `req-rl-staff-burst-${i}`,
          }),
        ),
      );
      assert.equal(
        staffBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 401).length,
        5,
        'Staff login burst must allow exactly 5 verification attempts',
      );
      assert.equal(
        staffBurst.filter(
          (r) =>
            r.status === 'rejected' &&
            r.reason?.getStatus?.() === 429 &&
            r.reason?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS',
        ).length,
        15,
        'Staff login burst must reject 15 excess concurrent requests with 429',
      );
      const staffBurstAudits = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "SELECT COUNT(*)::int AS cnt FROM audit_events WHERE tenant_id = $1 AND request_id LIKE 'req-rl-staff-burst-%' AND outcome = 'DENIED'",
          [t.tenantId],
        ),
      );
      assert.equal(staffBurstAudits.rows[0].cnt, 5, 'Exactly 5 denied login audits must be recorded');

      // Subsequent attempt even with the CORRECT password stays blocked with 429
      await assert.rejects(
        authService.loginStaff({
          tenantSlug,
          email: limitCreds.staff.email,
          password: limitCreds.staff.input,
          ipAddress: '198.51.100.10',
          requestId: 'req-rl-staff-blocked',
        }),
        (err) =>
          err?.getStatus?.() === 429 &&
          err?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS' &&
          Number(err?.getResponse?.()?.retryAfterSeconds) > 0,
      );

      // 2. Platform login 20-request concurrent burst: exactly 5 reach Argon2id (401) & 15 blocked with 429
      const platBurst = await Promise.allSettled(
        Array.from({ length: 20 }, () =>
          authService.loginPlatform({
            email: limitCreds.platform.email,
            password: limitCreds.wrongInput,
            ipAddress: '198.51.100.11',
          }),
        ),
      );
      assert.equal(
        platBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 401).length,
        5,
        'Platform login burst must allow exactly 5 verification attempts',
      );
      assert.equal(
        platBurst.filter(
          (r) =>
            r.status === 'rejected' &&
            r.reason?.getStatus?.() === 429 &&
            r.reason?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS',
        ).length,
        15,
        'Platform login burst must reject 15 excess concurrent requests with 429',
      );
      await assert.rejects(
        authService.loginPlatform({
          email: limitCreds.platform.email,
          password: limitCreds.platform.input,
          ipAddress: '198.51.100.11',
        }),
        (err) =>
          err?.getStatus?.() === 429 &&
          err?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS' &&
          Number(err?.getResponse?.()?.retryAfterSeconds) > 0,
      );

      // 3. Pre-MFA TOTP 20-request concurrent burst on verifyAndActivateMfa: exactly 5 reach TOTP (401) & 15 blocked with 429
      const ownerLogin = await authService.loginStaff({
        tenantSlug,
        email: limitCreds.mfaOwner.email,
        password: limitCreds.mfaOwner.input,
        ipAddress: '198.51.100.12',
        requestId: 'req-rl-mfa-login',
      });
      const enrolled = await authService.enrollMfa(ownerLogin.principal);
      const step = Math.floor(Date.now() / 1000 / 30);
      const validCodes = new Set([
        computeTotpForStep(enrolled.secretBase32, step - 1),
        computeTotpForStep(enrolled.secretBase32, step),
        computeTotpForStep(enrolled.secretBase32, step + 1),
      ]);
      const badTotp = ['000000', '111111', '222222', '333333'].find((c) => !validCodes.has(c));

      const mfaBurst = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) =>
          authService.verifyAndActivateMfa(ownerLogin.principal, badTotp, `req-rl-mfa-burst-${i}`, {
            ipAddress: '198.51.100.12',
          }),
        ),
      );
      assert.equal(
        mfaBurst.filter((r) => r.status === 'rejected' && r.reason?.getStatus?.() === 401).length,
        5,
        'Pre-MFA verify burst must allow exactly 5 verification attempts',
      );
      assert.equal(
        mfaBurst.filter(
          (r) =>
            r.status === 'rejected' &&
            r.reason?.getStatus?.() === 429 &&
            r.reason?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS',
        ).length,
        15,
        'Pre-MFA verify burst must reject 15 excess concurrent requests with 429',
      );

      const realCode = computeTotpForStep(enrolled.secretBase32, step);
      await assert.rejects(
        authService.verifyAndActivateMfa(ownerLogin.principal, realCode, 'req-rl-mfa-blocked', {
          ipAddress: '198.51.100.12',
        }),
        (err) =>
          err?.getStatus?.() === 429 &&
          err?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS' &&
          Number(err?.getResponse?.()?.retryAfterSeconds) > 0,
      );
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('US-P0-013 / FR-PLAT-01 & FR-PLAT-04: Branding logo upload reserves & debits storage meter, supports branch override fallback, releases failed uploads, and enforces quota', async () => {
    const dbService = new DatabaseService();
    const storage = new ObjectStorageService(loadObjectStorageConfig({ NODE_ENV: 'test' }));
    const brandingService = new TenantBrandingService(dbService, new AuditService(), storage);

    const makePngBase64 = (w, h) => {
      const buf = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
      buf.writeUInt32BE(13, 8);
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(w, 16);
      buf.writeUInt32BE(h, 20);
      return buf.toString('base64');
    };

    try {
      const t = await provisionTenant('brandtest', 5);
      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)',
          [branch2Id, t.tenantId, t.legalEntityId, 'Lalitpur Branch', 'LAL'],
        ),
      );

      // 1. Upload tenant default logo -> commits settings v1, usage_reservations COMMITTED, usage_events debited, signed URL <= 300s
      const idem1 = `logo-idem-${crypto.randomUUID()}`;
      const up1 = await brandingService.uploadLogo({
        tenantId: t.tenantId,
        actorId: null,
        base64Content: makePngBase64(600, 200),
        primaryColorHex: '#123456',
        idempotencyKey: idem1,
        requestId: 'req-brand-up1',
      });
      assert.equal(up1.settingsVersion, 1);
      assert.equal(up1.qualityWarning, null);
      assert.equal(up1.storageUsedBytes, 24);
      assert.ok(up1.signedLogoUrl && up1.signedLogoUrl.includes('sig='));

      // Duplicate committed idempotency key rejected with 409 without double-charging usage_events
      await assert.rejects(
        brandingService.uploadLogo({
          tenantId: t.tenantId,
          actorId: null,
          base64Content: makePngBase64(600, 200),
          idempotencyKey: idem1,
          requestId: 'req-brand-dup',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'IDEMPOTENCY_KEY_REUSED',
      );

      // 2. Branch 2 falls back to tenant default logo before branch override
      const beforeOverride = await brandingService.getActiveBranding(t.tenantId, branch2Id);
      assert.equal(beforeOverride.resolvedScope, 'TENANT_DEFAULT');
      assert.equal(beforeOverride.resolvedLogo?.objectKey, up1.resolvedLogo.objectKey);

      // 3. Upload Branch 2 override logo -> Branch 2 gets BRANCH_OVERRIDE while Main keeps TENANT_DEFAULT
      const upBranch = await brandingService.uploadLogo({
        tenantId: t.tenantId,
        actorId: null,
        branchId: branch2Id,
        base64Content: makePngBase64(120, 40),
        requestId: 'req-brand-branch2',
      });
      assert.equal(upBranch.settingsVersion, 2);
      assert.equal(upBranch.qualityWarning, 'LOW_RESOLUTION_FOR_PRINT');
      assert.equal(upBranch.storageUsedBytes, 48);

      const branch2State = await brandingService.getActiveBranding(t.tenantId, branch2Id);
      const mainState = await brandingService.getActiveBranding(t.tenantId, t.branchId);
      assert.equal(branch2State.resolvedScope, 'BRANCH_OVERRIDE');
      assert.equal(branch2State.resolvedLogo?.objectKey, upBranch.resolvedLogo.objectKey);
      assert.equal(mainState.resolvedScope, 'TENANT_DEFAULT');
      assert.equal(mainState.resolvedLogo?.objectKey, up1.resolvedLogo.objectKey);

      // 4. Failed S3 putObject releases reservation cleanly so quota is never leaked
      const failingStorage = {
        putObject: async () => {
          throw new Error('Simulated MinIO outage');
        },
        getPresignedDownloadUrl: storage.getPresignedDownloadUrl.bind(storage),
      };
      const failingBranding = new TenantBrandingService(dbService, new AuditService(), failingStorage);
      const failIdem = `logo-fail-${crypto.randomUUID()}`;
      await assert.rejects(
        failingBranding.uploadLogo({
          tenantId: t.tenantId,
          actorId: null,
          base64Content: makePngBase64(400, 120),
          idempotencyKey: failIdem,
          requestId: 'req-brand-s3fail',
        }),
        /Simulated MinIO outage/,
      );
      const relRes = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "SELECT status FROM usage_reservations WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES' AND idempotency_key = $2",
          [t.tenantId, failIdem],
        ),
      );
      assert.equal(relRes.rows[0].status, 'RELEASED');

      // 5. Removing active logo creates immutable v3 while preserving v1/v2 and stored S3 objects
      const removed = await brandingService.removeLogo({
        tenantId: t.tenantId,
        actorId: null,
        requestId: 'req-brand-remove',
      });
      assert.equal(removed.settingsVersion, 3);
      assert.equal(removed.branding.logo, null);
      assert.ok(storage.getLocalObject(up1.resolvedLogo.objectKey), 'Historical S3 logo object must be retained');

      // 6. Enforcing storage quota: zero remaining quota blocks new uploads with 403 STORAGE_QUOTA_EXCEEDED
      await adminPool.query('UPDATE tenant_licenses SET storage_quota_gb = 0 WHERE tenant_id = $1', [t.tenantId]);
      await assert.rejects(
        brandingService.uploadLogo({
          tenantId: t.tenantId,
          actorId: null,
          base64Content: makePngBase64(400, 120),
          requestId: 'req-brand-quota-exceeded',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'STORAGE_QUOTA_EXCEEDED',
      );
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('US-P0-004 / FR-PLAT-01 & FR-COM-03: UsageMeterService enforces Unicode SMS billing, critical OTP reserve, 80%/95% alerts, unmetered channels, and retention-safe storage reclaim', async () => {
    const dbService = new DatabaseService();
    const usageService = new UsageMeterService(dbService, new AuditService());

    try {
      const t = await provisionTenant('usage-meters', 5);
      // Configure small monthly SMS quota (100 credits -> 50 critical OTP reserve, 50 promotional ceiling)
      await adminPool.query('UPDATE tenant_licenses SET monthly_sms_credits = 100 WHERE tenant_id = $1', [t.tenantId]);

      // 1. Email & WhatsApp deep-links consume 0 SMS credits
      const emailRes = await usageService.reserveSmsCredits({
        tenantId: t.tenantId,
        channel: 'EMAIL',
        messageBody: 'Appointment confirmation email',
        priorityClass: 'OPERATIONAL_CONFIRM',
        requestId: 'req-email-unmetered',
      });
      assert.equal(emailRes.unmetered, true);
      assert.equal(emailRes.billableSegments, 0);

      // 2. Nepali Unicode multipart SMS (>70 chars) reserves & commits 2 billable segments
      const nepaliMsg =
        'नमस्ते! तपाईंको दाँतको अपोइन्टमेन्ट भोलि बिहान १० बजे छ। कृपया १५ मिनेट अगाडि क्लिनिकमा उपस्थित हुनुहोला। धन्यवाद!';
      const smsRes = await usageService.reserveSmsCredits({
        tenantId: t.tenantId,
        channel: 'SMS',
        messageBody: nepaliMsg,
        priorityClass: 'OPERATIONAL_CONFIRM',
        idempotencyKey: `sms-np-${crypto.randomUUID()}`,
        requestId: 'req-sms-np',
      });
      assert.equal(smsRes.encoding, 'UCS_2_UNICODE');
      assert.equal(smsRes.billableSegments, 2);
      await usageService.commitSmsReservation({
        tenantId: t.tenantId,
        reservationId: smsRes.reservationId,
        providerMessageRef: 'sparrow-msg-001',
        billingPeriod: smsRes.billingPeriod,
      });

      // 3. Seed 48 more committed segments -> 50/100 used -> promotional recall SMS now blocked to protect 50-credit OTP reserve!
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `INSERT INTO usage_events (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
           VALUES ($1, 'SMS_SEGMENTS', 48, 'seed-sms', $2)`,
          [t.tenantId, smsRes.billingPeriod],
        ),
      );

      await assert.rejects(
        usageService.reserveSmsCredits({
          tenantId: t.tenantId,
          channel: 'SMS',
          messageBody: '6-month dental recall promotion',
          priorityClass: 'PROMOTIONAL_RECALL',
          requestId: 'req-sms-promo-blocked',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'SMS_PROMOTIONAL_RESERVE_PROTECTED',
      );

      // Critical OTP still succeeds within the protected reserve
      const otpRes = await usageService.reserveSmsCredits({
        tenantId: t.tenantId,
        channel: 'SMS',
        messageBody: 'Your DPMS OTP is 482910',
        priorityClass: 'CRITICAL_OTP',
        requestId: 'req-sms-otp-ok',
      });
      assert.equal(otpRes.billableSegments, 1);
      await usageService.commitSmsReservation({
        tenantId: t.tenantId,
        reservationId: otpRes.reservationId,
        providerMessageRef: 'sparrow-otp-001',
        billingPeriod: otpRes.billingPeriod,
      });

      // 4. Push usage to 96/100 -> QUOTA_95_PERCENT warning on Owner Dashboard summary
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `INSERT INTO usage_events (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
           VALUES ($1, 'SMS_SEGMENTS', 45, 'seed-sms-96', $2)`,
          [t.tenantId, smsRes.billingPeriod],
        ),
      );
      const summary = await usageService.getTenantUsageSummary(t.tenantId);
      assert.equal(summary.sms.usedSegments, 96);
      assert.equal(summary.sms.warning, 'QUOTA_95_PERCENT');
      assert.deepEqual(summary.unmeteredChannels, ['EMAIL', 'WHATSAPP_DEEPLINK', 'VIBER_DEEPLINK']);

      // 5. Storage reclaim respects active retention hold before allowing decrement
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `INSERT INTO usage_events (tenant_id, meter_type, delta_quantity, source_ref, billing_period)
           VALUES ($1, 'STORAGE_BYTES', 5000, 'rvg-001.png', $2)`,
          [t.tenantId, smsRes.billingPeriod],
        ),
      );
      await assert.rejects(
        usageService.recordStorageReclaim({
          tenantId: t.tenantId,
          actorId: null,
          bytesReclaimed: 2000,
          sourceRef: 'rvg-001.png',
          retentionHoldActive: true,
          requestId: 'req-reclaim-blocked',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'RETENTION_HOLD_ACTIVE',
      );
      await usageService.recordStorageReclaim({
        tenantId: t.tenantId,
        actorId: null,
        bytesReclaimed: 2000,
        sourceRef: 'rvg-001.png',
        retentionHoldActive: false,
        requestId: 'req-reclaim-ok',
      });
      const afterReclaim = await usageService.getTenantUsageSummary(t.tenantId);
      assert.equal(afterReclaim.storage.usedBytes, 3000);
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('US-P0-009 / FR-PLAT-04: Effective-dated Nepal IRD tax profile enforces 9-digit PAN/VAT & D01/D02 gate, and per-branch Rx letterhead margins resolve with tenant fallback', async () => {
    const dbService = new DatabaseService();
    const taxPrint = new TenantTaxPrintService(dbService, new AuditService());

    try {
      const t = await provisionTenant('irdtax', 5);
      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)',
          [branch2Id, t.tenantId, t.legalEntityId, 'Pokhara Branch', 'PKR'],
        ),
      );

      // 1. VAT_13_PCT without a valid 9-digit PAN/VAT number is rejected
      await assert.rejects(
        taxPrint.updateTaxProfile({
          tenantId: t.tenantId,
          actorId: null,
          legalName: 'Himalayan Smiles Pvt. Ltd.',
          taxIdentifier: '12345',
          taxMode: 'VAT_13_PCT',
          requestId: 'req-bad-pan',
        }),
        (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.code === 'INVALID_PAN_VAT_NUMBER',
      );

      // 2. Valid 9-digit VAT profile persists to legal_entities + immutable settings v1 with PENDING_D01_D02_APPROVAL
      const savedTax = await taxPrint.updateTaxProfile({
        tenantId: t.tenantId,
        actorId: null,
        legalName: 'Himalayan Smiles Dental Pvt. Ltd.',
        taxIdentifier: '301234567',
        taxMode: 'VAT_13_PCT',
        effectiveFromBsDate: '2083-04-01',
        requestId: 'req-good-pan',
      });
      assert.equal(savedTax.settingsVersion, 1);
      assert.equal(savedTax.taxProfile.taxProfileStatus, 'PENDING_D01_D02_APPROVAL');
      assert.equal(savedTax.taxProfile.effectiveFromAdDate, '2026-07-17');

      // 3. Per-branch letterhead margin override applies to Branch 2 while Main falls back to tenant defaults
      const brPrint = await taxPrint.updateBranchPrintConfig({
        tenantId: t.tenantId,
        branchId: branch2Id,
        actorId: null,
        receiptPaperSize: 'A5_HALF_SHEET',
        rxPrintMode: 'PREPRINTED_LETTERHEAD_OVERLAY',
        rxPaperSize: 'A4',
        letterheadTopMarginMm: 42,
        letterheadBottomMarginMm: 25,
        requestId: 'req-br-print',
      });
      assert.equal(brPrint.settingsVersion, 2);
      assert.equal(brPrint.printLayout.cssVariables['--rx-top-margin-mm'], '42mm');
      assert.equal(brPrint.printLayout.cssVariables['--rx-bottom-margin-mm'], '25mm');

      const resolvedBranch2 = await taxPrint.getResolvedSettings(t.tenantId, branch2Id);
      const resolvedMain = await taxPrint.getResolvedSettings(t.tenantId, t.branchId);
      assert.equal(resolvedBranch2.printLayout.source, 'BRANCH_OVERRIDE');
      assert.equal(resolvedBranch2.printLayout.letterheadTopMarginMm, 42);
      assert.equal(resolvedMain.printLayout.source, 'TENANT_DEFAULT');
      assert.equal(resolvedMain.printLayout.letterheadTopMarginMm, 38);
      assert.equal(resolvedMain.taxProfile.taxIdentifier, '301234567');
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('US-P0-002 / FR-PLAT-03: Live seat & feature-flag upgrade refreshes Redis entitlement cache immediately without relogin', async () => {
    const dbService = new DatabaseService();
    const entitlementCache = new EntitlementCacheService(dbService);

    try {
      const t = await provisionTenant('liveupg', 5);
      const v1 = await entitlementCache.getEntitlements(t.tenantId);
      assert.ok(v1);
      assert.equal(v1.licenseVersion, 1);
      assert.equal(v1.maxActiveUsers, 5);
      assert.equal(Boolean(v1.featureFlags.FEAT_EXTERNAL_LAB_PORTAL), false);

      // Simulate live platform upgrade to 7 seats + FEAT_EXTERNAL_LAB_PORTAL enabled
      await adminPool.query(
        `UPDATE tenant_licenses
            SET license_version = 2,
                max_active_users = 7,
                feature_flags = feature_flags || '{"FEAT_EXTERNAL_LAB_PORTAL": true}'::jsonb
          WHERE tenant_id = $1`,
        [t.tenantId],
      );
      await entitlementCache.invalidate(t.tenantId, 2);

      const v2 = await entitlementCache.getEntitlements(t.tenantId);
      assert.ok(v2);
      assert.equal(v2.licenseVersion, 2);
      assert.equal(v2.maxActiveUsers, 7);
      assert.equal(v2.featureFlags.FEAT_EXTERNAL_LAB_PORTAL, true);
    } finally {
      await entitlementCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });

  test('P1 fixes (Quota Concurrency + Server Offline Leases & Sync Replay): Concurrent SMS/storage commits cannot exceed quota, and server-signed leases & idempotent replay enforce attribution', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const usageService = new UsageMeterService(dbService, auditService);
    const offlineSync = new OfflineSyncService(dbService, new IdempotencyService(), auditService);

    try {
      const t = await provisionTenant('quota-sync', 5);
      // Set exact SMS quota = 3 segments so concurrent reserve+commit bursts of 8 callers can allow AT MOST 3 winners
      await adminPool.query('UPDATE tenant_licenses SET monthly_sms_credits = 3 WHERE tenant_id = $1', [t.tenantId]);

      const smsBurst = await Promise.allSettled(
        Array.from({ length: 8 }, async (_, i) => {
          const r = await usageService.reserveSmsCredits({
            tenantId: t.tenantId,
            channel: 'SMS',
            messageBody: `OTP code ${100000 + i}`,
            priorityClass: 'CRITICAL_OTP',
            idempotencyKey: `race-sms-${i}-${crypto.randomUUID()}`,
            requestId: `req-sms-race-${i}`,
          });
          await usageService.commitSmsReservation({
            tenantId: t.tenantId,
            reservationId: r.reservationId,
            providerMessageRef: `provider-${i}`,
            billingPeriod: r.billingPeriod,
          });
          return r;
        }),
      );
      const winners = smsBurst.filter((r) => r.status === 'fulfilled');
      const denied = smsBurst.filter((r) => r.status === 'rejected');
      assert.equal(winners.length, 3, 'Concurrent SMS reserve+commit must allow at most 3 winners for quota=3');
      assert.equal(denied.length, 5);
      const summary = await usageService.getTenantUsageSummary(t.tenantId);
      assert.equal(summary.sms.usedSegments, 3, 'Committed SMS usage must never exceed quota under concurrency');

      // Server-issued workstation binding, signed offline lease & real idempotent command replay
      const { staffAccId, staffMemId } = await withTenant(runtimePool, t.tenantId, async (c) => {
        const acc = crypto.randomUUID();
        const mem = crypto.randomUUID();
        await c.query(
          'INSERT INTO staff_accounts (id, tenant_id, email, full_name, password_hash) VALUES ($1,$2,$3,$4,$5)',
          [acc, t.tenantId, 'doc@offline.np', 'Dr Offline', 'argon2id$stub'],
        );
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,TRUE)',
          [mem, t.tenantId, acc],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'CLINIC_OWNER_ADMIN')",
          [t.tenantId, mem],
        );
        return { staffAccId: acc, staffMemId: mem };
      });

      const bound = await offlineSync.bindWorkstationDevice({
        tenantId: t.tenantId,
        branchId: t.branchId,
        deviceName: 'Chair 1 iPad',
        boundById: staffAccId,
        requestId: 'req-bind-dev',
      });
      assert.ok(bound.deviceCredential.length >= 32, 'bindWorkstationDevice must issue one-time workstation credential');
      assert.equal(bound.leasePublicKeyJwk.kty, 'EC');
      assert.equal(bound.leasePublicKeyJwk.crv, 'P-256');

      // Proof-of-possession check: knowing deviceId alone without workstation credential MUST fail with 403
      await assert.rejects(
        offlineSync.issueOfflineLease({
          tenantId: t.tenantId,
          actorId: staffAccId,
          membershipId: staffMemId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          branchId: t.branchId,
          deviceId: bound.deviceId,
          deviceCredential: '',
          ttlHours: 8,
          requestId: 'req-lease-no-cred',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'WORKSTATION_CREDENTIAL_REQUIRED',
      );
      await assert.rejects(
        offlineSync.issueOfflineLease({
          tenantId: t.tenantId,
          actorId: staffAccId,
          membershipId: staffMemId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          branchId: t.branchId,
          deviceId: bound.deviceId,
          deviceCredential: 'wrong-workstation-credential-0123456789abcdef',
          ttlHours: 8,
          requestId: 'req-lease-wrong-cred',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'WORKSTATION_CREDENTIAL_INVALID',
      );

      // Valid workstation credential issues ES256-signed lease verified against server public key
      const lease = await offlineSync.issueOfflineLease({
        tenantId: t.tenantId,
        actorId: staffAccId,
        membershipId: staffMemId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        branchId: t.branchId,
        deviceId: bound.deviceId,
        deviceCredential: bound.deviceCredential,
        ttlHours: 8,
        requestId: 'req-issue-lease',
      });
      const serverKeys = loadLeaseKeypair();
      assert.equal(verifyOfflineLeaseSignature(lease, serverKeys.publicKey), true);

      const mutUuid1 = crypto.randomUUID();
      const cmdPayload1 = {
        mutationUuid: mutUuid1,
        branchId: t.branchId,
        deviceId: bound.deviceId,
        originalAuthorId: staffAccId,
        entityType: 'ENCOUNTER_DRAFT',
        entityId: 'enc-101',
        baseVersion: 0,
        operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
        schemaVersion: 1,
        payloadJson: JSON.stringify({ note: 'BP 120/80 — molar #46 sensitivity' }),
        observedAtLocalIso: new Date().toISOString(),
      };

      // Forged lease signature on replay MUST fail with 403 OFFLINE_LEASE_SIGNATURE_INVALID
      await assert.rejects(
        offlineSync.replayOfflineCommand({
          tenantId: t.tenantId,
          currentActorId: staffAccId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          idempotencyKey: mutUuid1,
          lease: {
            leaseId: lease.leaseId,
            serverSignature: Buffer.alloc(64, 0xcd).toString('base64url'),
          },
          command: cmdPayload1,
          requestId: 'req-replay-forged-lease',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'OFFLINE_LEASE_SIGNATURE_INVALID',
      );

      // Real replay -> persists payload_json into `offline_drafts` with authoritative serverVersion=1
      const firstAck = await offlineSync.replayOfflineCommand({
        tenantId: t.tenantId,
        currentActorId: staffAccId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        idempotencyKey: mutUuid1,
        lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
        command: cmdPayload1,
        requestId: 'req-replay-1',
      });
      assert.equal(firstAck.status, 'APPLIED');
      assert.equal(firstAck.serverVersion, 1);

      const persistedV1 = await offlineSync.getPersistedDraft(t.tenantId, 'ENCOUNTER_DRAFT', 'enc-101');
      assert.ok(persistedV1, 'Clinical draft must be persisted in PostgreSQL offline_drafts');
      assert.equal(persistedV1.serverVersion, 1);
      assert.equal(persistedV1.payload.note, 'BP 120/80 — molar #46 sensitivity');

      // Duplicate replay with same mutationUuid -> ALREADY_APPLIED without mutating serverVersion
      const repeatAck = await offlineSync.replayOfflineCommand({
        tenantId: t.tenantId,
        currentActorId: staffAccId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        idempotencyKey: mutUuid1,
        lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
        command: cmdPayload1,
        requestId: 'req-replay-2',
      });
      assert.equal(repeatAck.status, 'ALREADY_APPLIED');
      assert.equal(repeatAck.serverVersion, 1);

      // Second edit targeting baseVersion=1 -> updates payload_json and advances serverVersion=2
      const mutUuid2 = crypto.randomUUID();
      const updateAck = await offlineSync.replayOfflineCommand({
        tenantId: t.tenantId,
        currentActorId: staffAccId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        idempotencyKey: mutUuid2,
        lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
        command: {
          ...cmdPayload1,
          mutationUuid: mutUuid2,
          baseVersion: 1,
          payloadJson: JSON.stringify({ note: 'BP 120/80 — composite restoration planned' }),
        },
        requestId: 'req-replay-3',
      });
      assert.equal(updateAck.status, 'APPLIED');
      assert.equal(updateAck.serverVersion, 2);

      // Stale edit targeting baseVersion=0 -> CONFLICT (serverVersion=2) and v2 payload stays intact
      const mutUuidStale = crypto.randomUUID();
      const conflictAck = await offlineSync.replayOfflineCommand({
        tenantId: t.tenantId,
        currentActorId: staffAccId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        idempotencyKey: mutUuidStale,
        lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
        command: {
          ...cmdPayload1,
          mutationUuid: mutUuidStale,
          baseVersion: 0,
          payloadJson: JSON.stringify({ note: 'Stale overwrite attempt' }),
        },
        requestId: 'req-replay-stale',
      });
      assert.equal(conflictAck.status, 'CONFLICT');
      assert.equal(conflictAck.serverVersion, 2);
      const persistedV2 = await offlineSync.getPersistedDraft(t.tenantId, 'ENCOUNTER_DRAFT', 'enc-101');
      assert.equal(persistedV2.serverVersion, 2);
      assert.equal(persistedV2.payload.note, 'BP 120/80 — composite restoration planned');

      // Different clinician -> REVIEW_REQUIRED
      const wrongActorAck = await offlineSync.replayOfflineCommand({
        tenantId: t.tenantId,
        currentActorId: crypto.randomUUID(),
        actorRole: 'DENTIST_SPECIALIST',
        idempotencyKey: mutUuid1,
        lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
        command: cmdPayload1,
        requestId: 'req-replay-wrong-actor',
      });
      assert.equal(wrongActorAck.status, 'REVIEW_REQUIRED');

      // Online-only op -> 403 ONLINE_ONLY_OPERATION
      await assert.rejects(
        offlineSync.replayOfflineCommand({
          tenantId: t.tenantId,
          currentActorId: staffAccId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          idempotencyKey: mutUuid1,
          lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
          command: { ...cmdPayload1, operation: 'FINALIZE_INVOICE' },
          requestId: 'req-replay-online-only',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'ONLINE_ONLY_OPERATION',
      );

      // Revoking lease immediately blocks subsequent replay with 403 OFFLINE_LEASE_REVOKED
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE offline_leases SET revoked_at_utc = now() WHERE tenant_id = $1 AND id = $2', [
          t.tenantId,
          lease.leaseId,
        ]),
      );
      const mutUuidRevoked = crypto.randomUUID();
      await assert.rejects(
        offlineSync.replayOfflineCommand({
          tenantId: t.tenantId,
          currentActorId: staffAccId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          idempotencyKey: mutUuidRevoked,
          lease: { leaseId: lease.leaseId, serverSignature: lease.serverSignature },
          command: { ...cmdPayload1, mutationUuid: mutUuidRevoked, baseVersion: 2 },
          requestId: 'req-replay-revoked-lease',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'OFFLINE_LEASE_REVOKED',
      );
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 1 (AT-ID-01 & AT-ID-03 / US-P1-001..005): Permanent OPD ID, auto-aging, 5-way phonetic search, duplicate review, cycle guard & scoped family comms', async () => {
    const dbService = new DatabaseService();
    const patientsService = new PatientsService(dbService, new IdempotencyService(), new AuditService());

    try {
      const tA = await provisionTenant('p1-clinic-a', 5);
      const tB = await provisionTenant('p1-clinic-b', 5);
      const actorId = crypto.randomUUID();
      const doctorId = crypto.randomUUID();

      // Configure custom OPD prefix 'SMC' for Tenant A
      await withTenant(runtimePool, tA.tenantId, (c) =>
        c.query(
          `INSERT INTO tenant_settings_versions (tenant_id, settings_version, settings_json, branding_json)
           VALUES ($1, 1, '{"opdPrefix":"SMC"}'::jsonb, '{}'::jsonb)`,
          [tA.tenantId],
        ),
      );

      // 1. Register Guardian with approximate age (68), Nepali Romanized name "Hari Bahadur Shrestha", Tole "Baneshwor", shared mobile, Citizenship ID
      const regTime = new Date('2026-04-13T06:00:00Z'); // BS 2082-12-30
      const guardian = await patientsService.registerPatient({
        tenantId: tA.tenantId,
        branchId: tA.branchId,
        actorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: 'reg-hari-1',
        requestId: 'req-reg-hari',
        fullName: 'Hari Bahadur Shrestha',
        gender: 'MALE',
        estimatedAgeValue: 68,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '+977-9841-223344',
        email: 'shrestha.family@clinic.np',
        district: 'Kathmandu',
        tole: 'Baneshwor',
        identifiers: [{ type: 'CITIZENSHIP', value: '27-01-75-01234' }],
        medicalHistoryStatus: 'RECORDED',
        triageRedFlags: { bp: true },
        chiefComplaint: 'Molar sensitivity',
        painScore: 4,
        primaryDoctorId: doctorId,
        now: regTime,
      });
      assert.equal(guardian.opdId, 'SMC-2082-0001');
      assert.equal(guardian.age.displayAgeYears, 68);
      assert.equal(guardian.age.precision, 'ESTIMATED');
      // P1 fix: registerPatient returns full PatientDetail shape (defined contacts/identifiers/relationships/communicationAuthorizations)
      assert.deepEqual(guardian.relationships, []);
      assert.deepEqual(guardian.communicationAuthorizations, []);
      assert.equal(guardian.contacts.length, 2);
      assert.equal(guardian.contacts.every((c) => c.isVerified === false), true);
      assert.equal(guardian.identifiers.length, 1);

      // Idempotent retry with IDENTICAL full payload returns identical OPD ID without incrementing sequence
      const guardianRetry = await patientsService.registerPatient({
        tenantId: tA.tenantId,
        branchId: tA.branchId,
        actorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: 'reg-hari-1',
        requestId: 'req-reg-hari-retry',
        fullName: 'Hari Bahadur Shrestha',
        gender: 'MALE',
        estimatedAgeValue: 68,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '+977-9841-223344',
        email: 'shrestha.family@clinic.np',
        district: 'Kathmandu',
        tole: 'Baneshwor',
        identifiers: [{ type: 'CITIZENSHIP', value: '27-01-75-01234' }],
        medicalHistoryStatus: 'RECORDED',
        triageRedFlags: { bp: true },
        chiefComplaint: 'Molar sensitivity',
        painScore: 4,
        primaryDoctorId: doctorId,
        now: regTime,
      });
      assert.equal(guardianRetry.patientId, guardian.patientId);
      assert.equal(guardianRetry.opdId, 'SMC-2082-0001');

      // P2 fix: Reusing the same idempotency key with CHANGED clinical flags/painScore MUST fail with 409!
      await assert.rejects(
        patientsService.registerPatient({
          tenantId: tA.tenantId,
          branchId: tA.branchId,
          actorId,
          actorRole: 'RECEPTIONIST',
          idempotencyKey: 'reg-hari-1',
          requestId: 'req-reg-hari-changed-triage',
          fullName: 'Hari Bahadur Shrestha',
          gender: 'MALE',
          estimatedAgeValue: 68,
          estimatedAgeUnit: 'YEARS',
          phonePrimary: '+977-9841-223344',
          email: 'shrestha.family@clinic.np',
          district: 'Kathmandu',
          tole: 'Baneshwor',
          identifiers: [{ type: 'CITIZENSHIP', value: '27-01-75-01234' }],
          medicalHistoryStatus: 'RECORDED',
          triageRedFlags: { bp: true, allergies: true },
          chiefComplaint: 'Molar sensitivity',
          painScore: 9,
          primaryDoctorId: doctorId,
          now: regTime,
        }),
        (err) => err?.getStatus?.() === 409,
        'Reusing registration idempotency key with changed clinical fields must reject with 409',
      );

      // OPD ID immutability trigger rejects mutation even under admin/runtime update
      await assert.rejects(
        withTenant(runtimePool, tA.tenantId, (c) =>
          c.query("UPDATE patients SET opd_id = 'HACK-2082-9999' WHERE tenant_id = $1 AND id = $2", [
            tA.tenantId,
            guardian.patientId,
          ]),
        ),
        /IMMUTABLE_OPD_ID/,
      );

      // Append-only patient_demographic_versions rejects UPDATE for both runtime role and owner trigger
      await assert.rejects(
        withTenant(runtimePool, tA.tenantId, (c) =>
          c.query("UPDATE patient_demographic_versions SET change_reason = 'tampered' WHERE tenant_id = $1", [
            tA.tenantId,
          ]),
        ),
        /permission denied/,
      );
      await assert.rejects(
        withTenant(adminPool, tA.tenantId, (c) =>
          c.query("UPDATE patient_demographic_versions SET change_reason = 'tampered' WHERE tenant_id = $1", [
            tA.tenantId,
          ]),
        ),
        /IMMUTABLE_RECORD/,
      );

      // 2. Mandatory Duplicate Review (FR-ID-02): registering adult spouse with SAME phone triggers 409 until confirmed
      await assert.rejects(
        patientsService.registerPatient({
          tenantId: tA.tenantId,
          branchId: tA.branchId,
          actorId,
          actorRole: 'RECEPTIONIST',
          idempotencyKey: 'reg-spouse-unconfirmed',
          requestId: 'req-reg-spouse-1',
          fullName: 'Sita Shrestha',
          gender: 'FEMALE',
          dobAd: '1965-06-15',
          phonePrimary: '9841223344',
          now: regTime,
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'DUPLICATE_CANDIDATES_FOUND',
      );

      // Confirming new patient with audited reason succeeds & allows non-unique shared mobile!
      const spouse = await patientsService.registerPatient({
        tenantId: tA.tenantId,
        branchId: tA.branchId,
        actorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: 'reg-spouse-confirmed',
        requestId: 'req-reg-spouse-2',
        fullName: 'Sita Shrestha',
        gender: 'FEMALE',
        dobAd: '1965-06-15',
        phonePrimary: '9841223344',
        duplicateReviewDecision: 'CONFIRMED_NEW_PATIENT',
        duplicateOverrideReason: 'Spouse sharing household mobile number',
        now: regTime,
      });
      assert.equal(spouse.opdId, 'SMC-2082-0002');
      assert.equal(spouse.age.precision, 'EXACT');

      // 3. Phone-less / Email-less urgent walk-in child (noPhoneConfirmed: true, exact DOB)
      const child = await patientsService.registerPatient({
        tenantId: tA.tenantId,
        branchId: tA.branchId,
        actorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: 'reg-child-phoneless',
        requestId: 'req-reg-child',
        fullName: 'Aarav Shrestha',
        gender: 'MALE',
        dobAd: '2018-05-10',
        noPhoneConfirmed: true,
        noEmailConfirmed: true,
        tole: 'Baneshwor',
        duplicateReviewDecision: 'CONFIRMED_NEW_PATIENT',
        duplicateOverrideReason: 'Grandson of Hari Shrestha',
        now: regTime,
      });
      assert.equal(child.opdId, 'SMC-2082-0003');
      assert.equal(child.phonePrimary, null);
      assert.equal(child.noPhoneConfirmed, true);

      // Phone-less adult with NO communication authorization -> must NOT inherit anyone else's phone
      const unrelatedAdult = await patientsService.registerPatient({
        tenantId: tA.tenantId,
        branchId: tA.branchId,
        actorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: 'reg-adult-nophone',
        requestId: 'req-reg-adult-nophone',
        fullName: 'Bikash Gurung',
        gender: 'MALE',
        estimatedAgeValue: 40,
        estimatedAgeUnit: 'YEARS',
        noPhoneConfirmed: true,
        noEmailConfirmed: true,
        now: regTime,
      });
      const noAuthRoute = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: unrelatedAdult.patientId,
        category: 'CLINICAL_DOCUMENTS',
        channel: 'SMS',
      });
      assert.equal(noAuthRoute.allowed, false);
      assert.equal(noAuthRoute.fallback, 'MANUAL_PRINT_FOLLOWUP');

      // 4. Household relationship + scoped communication authorization (AT-ID-03)
      // Self-link rejected
      await assert.rejects(
        patientsService.linkFamilyRelationship({
          tenantId: tA.tenantId,
          subjectPatientId: child.patientId,
          relatedPatientId: child.patientId,
          relationshipType: 'GUARDIAN',
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-self-link',
        }),
        (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.code === 'SELF_RELATIONSHIP_DISALLOWED',
      );

      // Link child -> guardian with ONLY APPOINTMENT_REMINDERS & BILLING_RECEIPTS (NOT CLINICAL_DOCUMENTS!)
      const link = await patientsService.linkFamilyRelationship({
        tenantId: tA.tenantId,
        subjectPatientId: child.patientId,
        relatedPatientId: guardian.patientId,
        relationshipType: 'GUARDIAN',
        isFinancialResponsible: true,
        communicationAuthorization: {
          allowedCategories: ['APPOINTMENT_REMINDERS', 'BILLING_RECEIPTS'],
          allowedChannels: ['SMS', 'EMAIL'],
        },
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-link-child',
      });

      // Reverse link (cycle: guardian -> child) MUST be rejected!
      await assert.rejects(
        patientsService.linkFamilyRelationship({
          tenantId: tA.tenantId,
          subjectPatientId: guardian.patientId,
          relatedPatientId: child.patientId,
          relationshipType: 'DEPENDENT',
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-cycle-link',
        }),
        (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.code === 'CYCLIC_RELATIONSHIP_DISALLOWED',
      );

      // Authorized category (APPOINTMENT_REMINDERS) routes to guardian; unauthorized CLINICAL_DOCUMENTS is SUPPRESSED!
      const remRoute = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'APPOINTMENT_REMINDERS',
        channel: 'SMS',
      });
      assert.equal(remRoute.allowed, true);
      assert.equal(remRoute.source, 'AUTHORIZED_GUARDIAN');
      assert.equal(remRoute.destination, '9841223344');

      const rxRouteDenied = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'CLINICAL_DOCUMENTS',
        channel: 'EMAIL',
      });
      assert.equal(rxRouteDenied.allowed, false, 'Guardian without CLINICAL_DOCUMENTS grant must NOT receive Rx');

      // P1 fix (Verified Contact Required for CLINICAL_DOCUMENTS — FR-ID-03):
      // Even WITH a CLINICAL_DOCUMENTS category grant, an UNVERIFIED guardian email MUST be rejected!
      const clinGrant = await patientsService.grantCommunicationAuthorization({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        recipientPatientId: guardian.patientId,
        relationshipId: link.relationshipId,
        allowedCategories: ['CLINICAL_DOCUMENTS'],
        allowedChannels: ['EMAIL'],
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-grant-clin-docs',
      });
      const rxUnverifiedDenied = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'CLINICAL_DOCUMENTS',
        channel: 'EMAIL',
      });
      assert.equal(rxUnverifiedDenied.allowed, false, 'Unverified guardian email must NOT receive CLINICAL_DOCUMENTS');
      assert.match(rxUnverifiedDenied.reason, /UNVERIFIED_RECIPIENT_CONTACT/);

      // Unverified self email also cannot receive CLINICAL_DOCUMENTS until verified
      const selfUnverifiedDenied = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: guardian.patientId,
        category: 'CLINICAL_DOCUMENTS',
        channel: 'EMAIL',
      });
      assert.equal(selfUnverifiedDenied.allowed, false);
      assert.match(selfUnverifiedDenied.reason, /UNVERIFIED_RECIPIENT_CONTACT/);

      // Explicitly verify guardian's EMAIL contact -> now CLINICAL_DOCUMENTS routing succeeds!
      const guardianEmailContact = guardian.contacts.find((c) => c.type === 'EMAIL');
      assert.ok(guardianEmailContact);
      await patientsService.verifyPatientContact({
        tenantId: tA.tenantId,
        patientId: guardian.patientId,
        contactId: guardianEmailContact.id,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-verify-guardian-email',
      });
      const rxVerifiedAllowed = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'CLINICAL_DOCUMENTS',
        channel: 'EMAIL',
      });
      assert.equal(rxVerifiedAllowed.allowed, true);
      assert.equal(rxVerifiedAllowed.source, 'AUTHORIZED_GUARDIAN');
      assert.equal(rxVerifiedAllowed.contactVerified, true);
      assert.equal(rxVerifiedAllowed.destination, 'shrestha.family@clinic.np');

      // Revoke explicit clinical docs grant before continuing
      await patientsService.revokeCommunicationAuthorization({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        authorizationId: clinGrant.authorizationId,
        reason: 'Reset after verification test',
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-revoke-clin-grant',
      });

      // 5. All 5 Search Paths live against PostgreSQL 16 (pg_trgm + dmetaphone + Baisakh 1 auto-aging)
      const onBaisakh1 = new Date('2026-04-14T06:00:00Z'); // BS 2083-01-01 -> Hari auto-aged from 68 to 69!

      // Method 1: Mobile returns both primary holders AND linked dependent (Method 4) without merging!
      const byPhone = await patientsService.searchPatients({
        tenantId: tA.tenantId,
        q: '9841-223344',
        now: onBaisakh1,
      });
      assert.equal(byPhone.queryKind, 'PHONE');
      const phoneIds = new Set(byPhone.results.map((r) => r.patientId));
      assert.ok(phoneIds.has(guardian.patientId));
      assert.ok(phoneIds.has(spouse.patientId));
      assert.ok(phoneIds.has(child.patientId), 'Linked dependent must surface via family relationship');
      const childHit = byPhone.results.find((r) => r.patientId === child.patientId);
      assert.equal(childHit.linkedVia?.relatedPatientId, guardian.patientId);

      // Method 2: Exact OPD Card ID (also confirms Baisakh-1 auto-aging to 69!)
      const byOpd = await patientsService.searchPatients({
        tenantId: tA.tenantId,
        q: 'SMC-2082-0001',
        now: onBaisakh1,
      });
      assert.equal(byOpd.results[0].patientId, guardian.patientId);
      assert.equal(byOpd.results[0].age.displayAgeYears, 69, 'Estimated age must auto-increment on Baisakh 1');

      // Method 3: Phonetic spelling variant ("Hari Srestha 68 Baneswor" matches "Hari Bahadur Shrestha", Tole "Baneshwor")
      const byPhonetic = await patientsService.searchPatients({
        tenantId: tA.tenantId,
        q: 'Hari Srestha 68 Baneswor',
        now: onBaisakh1,
      });
      assert.equal(byPhonetic.results[0]?.patientId, guardian.patientId);
      assert.ok(byPhonetic.results[0].matchMethods.includes('TOLE_PHONETIC_MATCH'));

      // Method 5a & 5b: Citizenship ID and Doctor filter
      const byId = await patientsService.searchPatients({
        tenantId: tA.tenantId,
        q: '27-01-75-01234',
        now: onBaisakh1,
      });
      assert.equal(byId.results[0]?.patientId, guardian.patientId);

      const byDoc = await patientsService.searchPatients({
        tenantId: tA.tenantId,
        doctorId,
        now: onBaisakh1,
      });
      assert.equal(byDoc.results[0]?.patientId, guardian.patientId);

      // 6. Revoking guardian relationship immediately suppresses previously allowed reminder routing (AT-ID-03)
      const rev = await patientsService.revokeFamilyRelationship({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        relationshipId: link.relationshipId,
        reason: 'Guardian custody updated',
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-revoke-link',
      });
      assert.equal(rev.revoked, true);
      assert.equal(rev.cascadedAuthorizationsRevoked, 1);

      const remRouteAfterRevoke = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'APPOINTMENT_REMINDERS',
        channel: 'SMS',
      });
      assert.equal(remRouteAfterRevoke.allowed, false, 'Revoked guardian must be blocked immediately');

      // 7. Cross-tenant RLS isolation: Tenant B cannot find or view Tenant A's patients
      const crossSearch = await patientsService.searchPatients({
        tenantId: tB.tenantId,
        q: 'SMC-2082-0001',
        now: onBaisakh1,
      });
      assert.equal(crossSearch.results.length, 0);
      await assert.rejects(
        patientsService.getPatientDetail(tB.tenantId, guardian.patientId),
        (err) => err?.getStatus?.() === 404,
      );

      // 8. P1 fix (Branch Scope Isolation): Branch-A receptionist cannot search, read, link, or manage Branch-B patients
      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, tA.tenantId, (c) =>
        c.query(
          'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)',
          [branch2Id, tA.tenantId, tA.legalEntityId, 'Pokhara Branch', 'PKR'],
        ),
      );
      const branch2Patient = await patientsService.registerPatient({
        tenantId: tA.tenantId,
        branchId: branch2Id,
        actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        actorBranchIds: [], // Owner has tenant-wide branch access
        idempotencyKey: 'reg-branch2-patient',
        requestId: 'req-reg-branch2',
        fullName: 'Prakash Poudel',
        gender: 'MALE',
        estimatedAgeValue: 35,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9856000099',
        tole: 'Lakeside',
        now: regTime,
      });

      const branchAScope = [tA.branchId];
      const branchASearch = await patientsService.searchPatients({
        tenantId: tA.tenantId,
        actorBranchIds: branchAScope,
        q: branch2Patient.opdId,
        now: onBaisakh1,
      });
      assert.equal(branchASearch.results.length, 0, 'Branch-A staff must NOT discover Branch-B patients via search');

      await assert.rejects(
        patientsService.getPatientDetail(tA.tenantId, branch2Patient.patientId, branchAScope),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );
      await assert.rejects(
        patientsService.linkFamilyRelationship({
          tenantId: tA.tenantId,
          subjectPatientId: guardian.patientId,
          relatedPatientId: branch2Patient.patientId,
          relationshipType: 'SIBLING',
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: branchAScope,
          requestId: 'req-cross-branch-link',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );
      await assert.rejects(
        patientsService.grantCommunicationAuthorization({
          tenantId: tA.tenantId,
          patientId: branch2Patient.patientId,
          recipientPatientId: guardian.patientId,
          allowedCategories: ['APPOINTMENT_REMINDERS'],
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: branchAScope,
          requestId: 'req-cross-branch-grant',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );
      await assert.rejects(
        patientsService.resolveCommunicationDestination({
          tenantId: tA.tenantId,
          patientId: branch2Patient.patientId,
          category: 'APPOINTMENT_REMINDERS',
          channel: 'SMS',
          actorBranchIds: branchAScope,
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );
      // Owner with tenant-wide scope (`[]`) can still access Branch-B patient cleanly AND create a cross-branch link
      const ownerReadB2 = await patientsService.getPatientDetail(tA.tenantId, branch2Patient.patientId, []);
      assert.equal(ownerReadB2.patientId, branch2Patient.patientId);

      // P1 fix (Linked-Record Branch Isolation): When Owner links Branch-A patient (`child`) to Branch-B guardian
      // (`branch2Patient`), Branch-A staff calling getPatientDetail or resolveCommunicationDestination on `child`
      // MUST NOT receive Branch-B's UUID, OPD ID, name, relationship, or phone number!
      const ownerCrossLink = await patientsService.linkFamilyRelationship({
        tenantId: tA.tenantId,
        subjectPatientId: child.patientId,
        relatedPatientId: branch2Patient.patientId,
        relationshipType: 'GUARDIAN',
        communicationAuthorization: {
          allowedCategories: ['APPOINTMENT_REMINDERS'],
          allowedChannels: ['SMS'],
        },
        actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        actorBranchIds: [],
        requestId: 'req-owner-cross-branch-link',
      });

      const branchAChildDetail = await patientsService.getPatientDetail(tA.tenantId, child.patientId, branchAScope);
      assert.equal(
        branchAChildDetail.relationships.some((r) => r.relatedPatientId === branch2Patient.patientId),
        false,
        'Branch-A staff must NOT see Branch-B linked patient in relationships',
      );
      assert.equal(
        branchAChildDetail.communicationAuthorizations.some(
          (a) => a.recipientPatientId === branch2Patient.patientId,
        ),
        false,
        'Branch-A staff must NOT see Branch-B recipient in communicationAuthorizations',
      );

      const branchARoute = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'APPOINTMENT_REMINDERS',
        channel: 'SMS',
        actorBranchIds: branchAScope,
      });
      assert.equal(
        branchARoute.allowed,
        false,
        'Branch-A staff must NOT receive Branch-B guardian phone via communication routing',
      );

      await assert.rejects(
        patientsService.revokeCommunicationAuthorization({
          tenantId: tA.tenantId,
          patientId: child.patientId,
          authorizationId: ownerCrossLink.authorizationId,
          reason: 'Unauthorized cross-branch revoke attempt',
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: branchAScope,
          requestId: 'req-cross-branch-auth-revoke',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );

      // Tenant-wide Owner (`[]`) DOES see the cross-branch link & routing cleanly
      const ownerChildDetail = await patientsService.getPatientDetail(tA.tenantId, child.patientId, []);
      assert.equal(
        ownerChildDetail.relationships.some((r) => r.relatedPatientId === branch2Patient.patientId),
        true,
      );
      const ownerRoute = await patientsService.resolveCommunicationDestination({
        tenantId: tA.tenantId,
        patientId: child.patientId,
        category: 'APPOINTMENT_REMINDERS',
        channel: 'SMS',
        actorBranchIds: [],
      });
      assert.equal(ownerRoute.allowed, true);
      assert.equal(ownerRoute.destination, '9856000099');
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 1 PR 2 (EPIC-P1-05 / US-P1-008 & US-P1-009 / AT-COM-01, AT-COM-03, AT-ID-03): Parallel Email+SMS+DeepLink dispatch, channel independence, SMS reservation lifecycle, bounce suppression, guardian revocation, entitlement gating & branch scope', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const idempotencyService = new IdempotencyService();
    const outboxService = new OutboxService();
    const usageMeter = new UsageMeterService(dbService, auditService);
    const entitlementsCache = new EntitlementCacheService(dbService);
    const patientsService = new PatientsService(dbService, idempotencyService, auditService);

    // Deterministic controllable mock adapters to prove exact call counts, retries, timeouts, and ICS attachments
    const emailCalls = [];
    const smsCalls = [];
    let smsBehavior = async (req) => ({
      outcome: 'PROVIDER_ACCEPTED',
      providerMessageId: `sparrow-ok-${smsCalls.length}`,
      rawMeta: { billableSegments: req.billableSegments },
    });
    let smsLookupBehavior = async (msgId) => ({
      status: 'DELIVERED',
      providerMessageId: msgId,
    });

    const mockEmailAdapter = {
      providerName: 'aws_ses',
      capabilities: () => ({
        supportsIcsAttachments: true,
        supportsDeliveryWebhooks: true,
        supportsStatusLookup: false,
      }),
      sendEmail: async (req) => {
        emailCalls.push(req);
        return {
          outcome: 'PROVIDER_ACCEPTED',
          providerMessageId: `ses-msg-${emailCalls.length}`,
          rawMeta: { attachmentCount: req.attachments?.length ?? 0 },
        };
      },
    };

    const mockSmsAdapter = {
      providerName: 'sparrow_sms',
      capabilities: () => ({
        supportsUnicode: true,
        supportsCustomSenderId: true,
        supportsDeliveryWebhooks: true,
        supportsStatusLookup: true,
      }),
      sendSms: async (req) => {
        smsCalls.push(req);
        return smsBehavior(req);
      },
      lookupStatus: async (msgId) => smsLookupBehavior(msgId),
    };

    const notificationsService = new NotificationsService(
      dbService,
      idempotencyService,
      outboxService,
      auditService,
      patientsService,
      usageMeter,
      entitlementsCache,
      mockEmailAdapter,
      mockSmsAdapter,
    );

    try {
      const t = await provisionTenant('notiftest', 10);
      const actorId = crypto.randomUUID();

      // Enable FEAT_PARALLEL_EMAIL_ENGINE on this clinic license
      await adminPool.query(
        `UPDATE tenant_licenses
            SET feature_flags = feature_flags || '{"FEAT_PARALLEL_EMAIL_ENGINE": true}'::jsonb
          WHERE tenant_id = $1`,
        [t.tenantId],
      );
      await entitlementsCache.invalidate(t.tenantId, 2);

      // Add a second branch for cross-branch isolation verification
      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)',
          [branch2Id, t.tenantId, t.legalEntityId, 'Patan Clinic', 'PAT'],
        ),
      );

      // Register Adult Patient in Branch 1 with phone + email
      const adult = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        fullName: 'Sita Shrestha',
        gender: 'FEMALE',
        dobAd: '1993-04-14',
        phonePrimary: '9841223344',
        email: 'sita.notif@example.np',
        idempotencyKey: `reg-notif-adult-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-reg-adult',
      });

      // 1. Parallel dispatch: EMAIL (.ics) + Nepali Unicode SMS + WhatsApp + Viber deep-links
      const idem1 = `notif-parallel-${crypto.randomUUID()}`;
      const parallelRes = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'APPOINTMENT_BOOKED',
        sourceEntityId: 'appt-101',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'APPOINTMENT_ACK',
        locale: 'ne',
        requestedChannels: ['EMAIL', 'SMS', 'WHATSAPP_DEEPLINK', 'VIBER_DEEPLINK'],
        payloadJson: {
          visitDateBs: '2083-01-15',
          visitTimeLocal: '10:30 AM',
          startUtcIso: '2026-04-28T04:45:00Z',
          endUtcIso: '2026-04-28T05:15:00Z',
        },
        icsUid: 'appt-101@dpms.clinic.np',
        icsSequence: 0,
        idempotencyKey: idem1,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-notif-parallel-1',
      });

      assert.equal(parallelRes.replayed, false);
      const byCh = Object.fromEntries(parallelRes.dispatchedResults.map((r) => [r.channel, r]));
      assert.equal(byCh.EMAIL.status, 'PROVIDER_ACCEPTED');
      assert.equal(byCh.EMAIL.billableSegments, 0);
      assert.equal(byCh.SMS.status, 'PROVIDER_ACCEPTED');
      assert.ok(byCh.SMS.billableSegments >= 1, 'Nepali Unicode SMS must debit >= 1 segment');
      assert.equal(byCh.WHATSAPP_DEEPLINK.status, 'MANUAL_SHARE', 'WhatsApp deep-link must NEVER be DELIVERED');
      assert.equal(byCh.WHATSAPP_DEEPLINK.billableSegments, 0);
      assert.ok(byCh.WHATSAPP_DEEPLINK.deepLinkUrl.startsWith('https://wa.me/9779841223344?text='));
      assert.equal(byCh.VIBER_DEEPLINK.status, 'MANUAL_SHARE', 'Viber deep-link must NEVER be DELIVERED');
      assert.equal(byCh.VIBER_DEEPLINK.billableSegments, 0);
      assert.ok(byCh.VIBER_DEEPLINK.deepLinkUrl.startsWith('viber://chat?number=%2B9779841223344&draft='));

      assert.equal(emailCalls.length, 1);
      assert.equal(emailCalls[0].attachments.length, 1, 'Appointment email must include RFC 5545 .ics attachment');
      assert.ok(emailCalls[0].attachments[0].content.includes('UID:appt-101@dpms.clinic.np'));
      assert.ok(emailCalls[0].attachments[0].content.includes('STATUS:TENTATIVE'));
      assert.equal(smsCalls.length, 1);
      assert.equal(smsCalls[0].isUnicode, true);

      const usageAfter1 = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfter1.sms.usedSegments, byCh.SMS.billableSegments);
      assert.equal(usageAfter1.sms.reservedSegments, 0);

      // Idempotency replay with same key returns replayed:true without calling providers again; modified payload -> 409
      const replayRes = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'APPOINTMENT_BOOKED',
        sourceEntityId: 'appt-101',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'APPOINTMENT_ACK',
        locale: 'ne',
        requestedChannels: ['EMAIL', 'SMS', 'WHATSAPP_DEEPLINK', 'VIBER_DEEPLINK'],
        payloadJson: {
          visitDateBs: '2083-01-15',
          visitTimeLocal: '10:30 AM',
          startUtcIso: '2026-04-28T04:45:00Z',
          endUtcIso: '2026-04-28T05:15:00Z',
        },
        icsUid: 'appt-101@dpms.clinic.np',
        icsSequence: 0,
        idempotencyKey: idem1,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-notif-parallel-replay',
      });
      assert.equal(replayRes.replayed, true);
      assert.equal(emailCalls.length, 1);
      assert.equal(smsCalls.length, 1);

      await assert.rejects(
        notificationsService.enqueueNotificationIntent({
          tenantId: t.tenantId,
          patientId: adult.patientId,
          sourceEventType: 'APPOINTMENT_BOOKED',
          sourceEntityId: 'appt-101',
          category: 'APPOINTMENT_REMINDERS',
          templateKey: 'APPOINTMENT_CONFIRMED', // Changed!
          locale: 'ne',
          requestedChannels: ['EMAIL', 'SMS'],
          idempotencyKey: idem1,
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-notif-idem-conflict',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'IDEMPOTENCY_KEY_REUSED',
      );

      // 2. Channel independence (AT-COM-01 & AT-COM-03): SMS transient failure releases credits and retries WITHOUT resending Email
      const emailCountBeforeIndep = emailCalls.length;
      const smsUsedBeforeIndep = usageAfter1.sms.usedSegments;
      let smsAttemptCounter = 0;
      smsBehavior = async (req) => {
        smsAttemptCounter += 1;
        if (smsAttemptCounter === 1) {
          return { outcome: 'TRANSIENT_FAILURE', errorCode: 'GATEWAY_503', message: 'Temporary SMS gateway outage' };
        }
        return {
          outcome: 'PROVIDER_ACCEPTED',
          providerMessageId: `sparrow-retry-ok-${smsAttemptCounter}`,
          rawMeta: { billableSegments: req.billableSegments },
        };
      };

      const indepRes = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'APPOINTMENT_CONFIRMED',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'APPOINTMENT_CONFIRMED',
        locale: 'en',
        requestedChannels: ['EMAIL', 'SMS'],
        idempotencyKey: `notif-indep-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-indep-1',
      });
      const indepMap1 = Object.fromEntries(indepRes.dispatchedResults.map((r) => [r.channel, r]));
      assert.equal(indepMap1.EMAIL.status, 'PROVIDER_ACCEPTED');
      assert.equal(indepMap1.SMS.status, 'QUEUED', 'Transient failure attempt 1 must stay QUEUED for retry');
      assert.equal(emailCalls.length, emailCountBeforeIndep + 1);

      // Verify SMS credit reservation was released on transient failure (0 wasted credits)
      const usageAfterTransient = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterTransient.sms.usedSegments, smsUsedBeforeIndep);
      assert.equal(usageAfterTransient.sms.reservedSegments, 0);

      // Retry intent: Email MUST be skipped (not resent), SMS succeeds and commits 1 segment
      const retryRes = await notificationsService.dispatchIntentChannels({
        tenantId: t.tenantId,
        intentId: indepRes.intentId,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-indep-retry',
        ignoreBackoff: true,
      });
      const retryMap = Object.fromEntries(retryRes.results.map((r) => [r.channel, r]));
      assert.equal(retryMap.EMAIL.skipped, true, 'Already-accepted EMAIL must NEVER be resent');
      assert.equal(emailCalls.length, emailCountBeforeIndep + 1, 'Email provider call count must not increase');
      assert.equal(retryMap.SMS.status, 'PROVIDER_ACCEPTED');
      const usageAfterRetryOk = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterRetryOk.sms.usedSegments, smsUsedBeforeIndep + retryMap.SMS.billableSegments);

      // 3. TIMEOUT_UNKNOWN holds SMS credit reservation until reconciliation (INTEGRATIONS.md §§2, 8)
      const smsUsedBeforeTimeout = usageAfterRetryOk.sms.usedSegments;
      smsBehavior = async () => ({
        outcome: 'TIMEOUT_UNKNOWN',
        providerMessageId: 'sparrow-timeout-commit',
        message: 'Gateway read timeout after request sent',
      });
      smsLookupBehavior = async (msgId) => ({ status: 'DELIVERED', providerMessageId: msgId });

      const timeoutRes1 = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'REMINDER_T24H',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'REMINDER_T24H',
        locale: 'en',
        requestedChannels: ['SMS'],
        idempotencyKey: `notif-timeout-commit-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-timeout-1',
      });
      const timeoutDel1 = timeoutRes1.dispatchedResults[0];
      assert.equal(timeoutDel1.status, 'UNKNOWN_OUTCOME');

      // Reservation must be HELD (not committed, not released yet)
      const usageHeld = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageHeld.sms.usedSegments, smsUsedBeforeTimeout);
      assert.equal(usageHeld.sms.reservedSegments, timeoutDel1.billableSegments);

      const recCommit = await notificationsService.reconcileUnknownDelivery({
        tenantId: t.tenantId,
        deliveryId: timeoutDel1.deliveryId,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-rec-commit',
      });
      assert.equal(recCommit.reconciled, true);
      assert.equal(recCommit.status, 'DELIVERED');
      const usageAfterCommit = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterCommit.sms.usedSegments, smsUsedBeforeTimeout + timeoutDel1.billableSegments);
      assert.equal(usageAfterCommit.sms.reservedSegments, 0);

      // Second timeout reconciled as FAILED -> releases held reservation cleanly (0 credits charged)
      const smsUsedBeforeFailTimeout = usageAfterCommit.sms.usedSegments;
      smsBehavior = async () => ({
        outcome: 'TIMEOUT_UNKNOWN',
        providerMessageId: 'sparrow-timeout-fail',
        message: 'Gateway read timeout',
      });
      smsLookupBehavior = async () => ({ status: 'NOT_FOUND', reason: 'Message not found on provider' });

      const timeoutRes2 = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'REMINDER_T24H',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'REMINDER_T24H',
        locale: 'en',
        requestedChannels: ['SMS'],
        idempotencyKey: `notif-timeout-fail-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-timeout-2',
      });
      const recFail = await notificationsService.reconcileUnknownDelivery({
        tenantId: t.tenantId,
        deliveryId: timeoutRes2.dispatchedResults[0].deliveryId,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-rec-fail',
      });
      assert.equal(recFail.reconciled, true);
      assert.equal(recFail.status, 'FAILED');
      const usageAfterFailRec = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterFailRec.sms.usedSegments, smsUsedBeforeFailTimeout);
      assert.equal(usageAfterFailRec.sms.reservedSegments, 0);

      // Restore normal SMS adapter
      smsBehavior = async (req) => ({
        outcome: 'PROVIDER_ACCEPTED',
        providerMessageId: `sparrow-ok-${smsCalls.length}`,
        rawMeta: { billableSegments: req.billableSegments },
      });

      // 3b. P1 fix (Non-Bypassable In-Flight Claim): Two concurrent dispatchDeliveryChannel calls with ignoreBackoff:true
      //     on the SAME queued delivery MUST execute provider send ONLY ONCE!
      const smsCallsBeforeRace = smsCalls.length;
      smsBehavior = async (req) => {
        await new Promise((resolve) => setTimeout(resolve, 45));
        return {
          outcome: 'PROVIDER_ACCEPTED',
          providerMessageId: `sparrow-race-single-${smsCalls.length}`,
          rawMeta: { billableSegments: req.billableSegments },
        };
      };
      const queuedForRace = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'REMINDER_T24H',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'REMINDER_T24H',
        locale: 'en',
        requestedChannels: ['SMS'],
        idempotencyKey: `notif-concurrent-claim-${crypto.randomUUID()}`,
        dispatchImmediately: false,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-race-enqueue',
      });
      const raceDeliveryId = queuedForRace.deliveries[0].deliveryId;
      const [dispA, dispB] = await Promise.all([
        notificationsService.dispatchDeliveryChannel({
          tenantId: t.tenantId,
          deliveryId: raceDeliveryId,
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-notif-race-a',
          ignoreBackoff: true,
        }),
        notificationsService.dispatchDeliveryChannel({
          tenantId: t.tenantId,
          deliveryId: raceDeliveryId,
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-notif-race-b',
          ignoreBackoff: true,
        }),
      ]);
      assert.equal(smsCalls.length, smsCallsBeforeRace + 1, 'Concurrent dispatches MUST call SMS provider strictly ONCE');
      const raceOutcomes = [dispA, dispB];
      assert.equal(raceOutcomes.filter((r) => !r.skipped && r.status === 'PROVIDER_ACCEPTED').length, 1);
      assert.equal(
        raceOutcomes.filter((r) => r.skipped && r.reason === 'IN_FLIGHT_ALREADY_CLAIMED').length,
        1,
        'Second concurrent caller must be blocked by non-bypassable IN_FLIGHT_ALREADY_CLAIMED',
      );
      smsBehavior = async (req) => ({
        outcome: 'PROVIDER_ACCEPTED',
        providerMessageId: `sparrow-ok-${smsCalls.length}`,
        rawMeta: { billableSegments: req.billableSegments },
      });

      // 4. Hard-bounce webhook verification, deduplication, suppression & audited clearing (AT-COM-01)
      const bouncePayload = {
        tenantId: t.tenantId,
        providerEventId: 'ses-evt-bounce-001',
        eventType: 'HARD_BOUNCE',
        providerMessageId: byCh.EMAIL.providerMessageId,
        reason: 'Mailbox does not exist',
      };
      const bounceRaw = JSON.stringify(bouncePayload);

      // Invalid signature rejected with 401
      await assert.rejects(
        notificationsService.processProviderWebhook({
          providerName: 'aws_ses',
          tenantId: t.tenantId,
          providerEventId: bouncePayload.providerEventId,
          eventType: 'HARD_BOUNCE',
          providerMessageId: bouncePayload.providerMessageId,
          reason: bouncePayload.reason,
          payload: bouncePayload,
          rawBody: bounceRaw,
          signature: 'deadbeef',
        }),
        (err) => err?.getStatus?.() === 401 && err?.getResponse?.()?.code === 'INVALID_WEBHOOK_SIGNATURE',
      );

      const validSig = computeWebhookSignature(bounceRaw);
      const wh1 = await notificationsService.processProviderWebhook({
        providerName: 'aws_ses',
        tenantId: t.tenantId,
        providerEventId: bouncePayload.providerEventId,
        eventType: 'HARD_BOUNCE',
        providerMessageId: bouncePayload.providerMessageId,
        reason: bouncePayload.reason,
        payload: bouncePayload,
        rawBody: bounceRaw,
        signature: validSig,
      });
      assert.equal(wh1.deduplicated, false);
      assert.equal(wh1.applied, true);
      assert.equal(wh1.suppressedDestination, 'sita.notif@example.np');

      // Duplicate webhook event is safely ignored
      const whDup = await notificationsService.processProviderWebhook({
        providerName: 'aws_ses',
        tenantId: t.tenantId,
        providerEventId: bouncePayload.providerEventId,
        eventType: 'HARD_BOUNCE',
        providerMessageId: bouncePayload.providerMessageId,
        reason: bouncePayload.reason,
        payload: bouncePayload,
        rawBody: bounceRaw,
        signature: validSig,
      });
      assert.equal(whDup.deduplicated, true);
      assert.equal(whDup.applied, false);

      // Subsequent EMAIL to bounced address is SUPPRESSED with 0 provider calls
      const emailCountBeforeSuppressed = emailCalls.length;
      const supRes = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'RECEIPT_ISSUED',
        category: 'BILLING_RECEIPTS',
        templateKey: 'RECEIPT_ISSUED',
        locale: 'en',
        requestedChannels: ['EMAIL'],
        idempotencyKey: `notif-suppressed-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-suppressed',
      });
      assert.equal(supRes.dispatchedResults[0].status, 'SUPPRESSED');
      assert.match(supRes.dispatchedResults[0].suppressionReason, /HARD_BOUNCE/);
      assert.equal(emailCalls.length, emailCountBeforeSuppressed, 'Suppressed email must never reach provider');

      // Clear suppression -> next EMAIL dispatches cleanly again
      const activeSups = await notificationsService.listSuppressions(t.tenantId, true);
      assert.equal(activeSups.suppressions.length, 1);
      await notificationsService.clearSuppression({
        tenantId: t.tenantId,
        suppressionId: activeSups.suppressions[0].suppressionId,
        reason: 'Patient confirmed corrected inbox',
        actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: 'req-notif-clear-sup',
      });

      // 5. Live Privacy Re-Check Before Send (AT-ID-03): Guardian revoked between enqueue & dispatch + Unverified CLINICAL_DOCUMENTS
      const minor = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        fullName: 'Aarav Shrestha',
        gender: 'MALE',
        dobAd: '2019-06-01',
        noPhoneConfirmed: true,
        noEmailConfirmed: true,
        idempotencyKey: `reg-notif-minor-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-reg-minor',
      });

      const link = await patientsService.linkFamilyRelationship({
        tenantId: t.tenantId,
        subjectPatientId: minor.patientId,
        relatedPatientId: adult.patientId,
        relationshipType: 'GUARDIAN',
        communicationAuthorization: {
          allowedCategories: ['APPOINTMENT_REMINDERS', 'CLINICAL_DOCUMENTS'],
          allowedChannels: ['EMAIL', 'SMS'],
        },
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-link-guardian',
      });

      // Unverified guardian email MUST be suppressed for CLINICAL_DOCUMENTS (RX_ISSUED)
      const emailCountBeforeUnverified = emailCalls.length;
      const rxUnverified = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        sourceEventType: 'RX_ISSUED',
        category: 'CLINICAL_DOCUMENTS',
        templateKey: 'RX_ISSUED',
        locale: 'en',
        requestedChannels: ['EMAIL'],
        idempotencyKey: `notif-rx-unverified-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-notif-rx-unverified',
      });
      assert.equal(rxUnverified.dispatchedResults[0].status, 'SUPPRESSED');
      assert.match(rxUnverified.dispatchedResults[0].suppressionReason, /UNVERIFIED_RECIPIENT_CONTACT/);
      assert.equal(emailCalls.length, emailCountBeforeUnverified);

      // Verify guardian email -> CLINICAL_DOCUMENTS now dispatches cleanly via guardian fallback!
      const adultEmailContact = adult.contacts.find((c) => c.type === 'EMAIL');
      assert.ok(adultEmailContact, 'Adult email contact must be present');
      await patientsService.verifyPatientContact({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        contactId: adultEmailContact.id,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-verify-email',
      });
      const rxVerified = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        sourceEventType: 'RX_ISSUED',
        category: 'CLINICAL_DOCUMENTS',
        templateKey: 'RX_ISSUED',
        locale: 'en',
        requestedChannels: ['EMAIL'],
        idempotencyKey: `notif-rx-verified-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-notif-rx-verified',
      });
      assert.equal(rxVerified.dispatchedResults[0].status, 'PROVIDER_ACCEPTED');
      assert.equal(emailCalls.length, emailCountBeforeUnverified + 1);

      // Enqueue reminder BEFORE revoking guardian, then revoke BEFORE dispatch -> MUST suppress at send time!
      const queuedBeforeRevoke = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        sourceEventType: 'REMINDER_T24H',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'REMINDER_T24H',
        locale: 'en',
        requestedChannels: ['EMAIL', 'SMS'],
        idempotencyKey: `notif-pre-revoke-${crypto.randomUUID()}`,
        dispatchImmediately: false,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-pre-revoke',
      });

      await patientsService.revokeFamilyRelationship({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        relationshipId: link.relationshipId,
        reason: 'Guardian revoked before reminder sent',
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-revoke-rel',
      });

      const emailCountBeforeRevokedDispatch = emailCalls.length;
      const smsCountBeforeRevokedDispatch = smsCalls.length;
      const postRevokeDispatch = await notificationsService.dispatchIntentChannels({
        tenantId: t.tenantId,
        intentId: queuedBeforeRevoke.intentId,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-post-revoke-dispatch',
      });
      for (const r of postRevokeDispatch.results) {
        assert.equal(r.status, 'SUPPRESSED', `${r.channel} must be SUPPRESSED after guardian revocation`);
      }
      assert.equal(emailCalls.length, emailCountBeforeRevokedDispatch, 'Revoked guardian must receive 0 emails');
      assert.equal(smsCalls.length, smsCountBeforeRevokedDispatch, 'Revoked guardian must receive 0 SMS');

      // 6. FEAT_PARALLEL_EMAIL_ENGINE disabled -> EMAIL suppressed (ENTITLEMENT_DISABLED) while SMS still works
      await adminPool.query(
        `UPDATE tenant_licenses
            SET feature_flags = feature_flags || '{"FEAT_PARALLEL_EMAIL_ENGINE": false}'::jsonb
          WHERE tenant_id = $1`,
        [t.tenantId],
      );
      await entitlementsCache.invalidate(t.tenantId, 3);

      const entOffRes = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: adult.patientId,
        sourceEventType: 'RECEIPT_ISSUED',
        category: 'BILLING_RECEIPTS',
        templateKey: 'RECEIPT_ISSUED',
        locale: 'en',
        requestedChannels: ['EMAIL', 'SMS'],
        idempotencyKey: `notif-ent-off-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-notif-ent-off',
      });
      const entOffMap = Object.fromEntries(entOffRes.dispatchedResults.map((r) => [r.channel, r]));
      assert.equal(entOffMap.EMAIL.status, 'SUPPRESSED');
      assert.match(entOffMap.EMAIL.suppressionReason, /ENTITLEMENT_DISABLED/);
      assert.equal(entOffMap.SMS.status, 'PROVIDER_ACCEPTED', 'Disabling Email add-on must not block SMS');

      // 7. Cross-branch isolation & append-only notification_attempts immutability
      const branch2Patient = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: branch2Id,
        fullName: 'Patan Branch Patient',
        gender: 'MALE',
        dobAd: '1988-02-02',
        phonePrimary: '9851000088',
        idempotencyKey: `reg-notif-b2-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: 'req-notif-reg-b2',
      });

      await assert.rejects(
        notificationsService.enqueueNotificationIntent({
          tenantId: t.tenantId,
          patientId: branch2Patient.patientId,
          sourceEventType: 'REMINDER_T24H',
          category: 'APPOINTMENT_REMINDERS',
          templateKey: 'REMINDER_T24H',
          locale: 'en',
          requestedChannels: ['SMS'],
          idempotencyKey: `notif-b2-denied-${crypto.randomUUID()}`,
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId], // Branch 1 only!
          requestId: 'req-notif-b2-denied',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );

      // Owner dispatches for Branch 2 patient -> Branch 1 staff must NOT see it in listDeliveries
      const b2OwnerNotif = await notificationsService.enqueueNotificationIntent({
        tenantId: t.tenantId,
        patientId: branch2Patient.patientId,
        sourceEventType: 'REMINDER_T24H',
        category: 'APPOINTMENT_REMINDERS',
        templateKey: 'REMINDER_T24H',
        locale: 'en',
        requestedChannels: ['SMS'],
        idempotencyKey: `notif-b2-owner-${crypto.randomUUID()}`,
        dispatchImmediately: true,
        actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        actorBranchIds: [],
        requestId: 'req-notif-b2-owner',
      });
      const b1List = await notificationsService.listDeliveries({
        tenantId: t.tenantId,
        actorBranchIds: [t.branchId],
        limit: 100,
      });
      assert.equal(
        b1List.deliveries.some((d) => d.patientId === branch2Patient.patientId),
        false,
        'Branch-1 staff must NOT see Branch-2 deliveries',
      );
      await assert.rejects(
        notificationsService.dispatchDeliveryChannel({
          tenantId: t.tenantId,
          deliveryId: b2OwnerNotif.deliveries[0].deliveryId,
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-notif-b2-dispatch-denied',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );

      // Verify append-only immutability trigger on notification_attempts
      await assert.rejects(
        withTenant(adminPool, t.tenantId, (c) =>
          c.query("UPDATE notification_attempts SET provider_name = 'tampered' WHERE tenant_id = $1", [t.tenantId]),
        ),
        /IMMUTABLE_RECORD/,
      );
      await assert.rejects(
        withTenant(adminPool, t.tenantId, (c) =>
          c.query('DELETE FROM notification_attempts WHERE tenant_id = $1', [t.tenantId]),
        ),
        /IMMUTABLE_RECORD/,
      );
    } finally {
      await entitlementsCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 1 Remaining (EPIC-P1-04 / US-P1-006 & US-P1-007 / AT-ID-02 & AT-SCH-05): Wall QR Standee, staging isolation, duplicate match, replay-safe approval, daily token & waiting board', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const idempotencyService = new IdempotencyService();
    const outboxService = new OutboxService();
    const authService = new AuthService(dbService, auditService);
    const entitlementsCache = new EntitlementCacheService(dbService);
    const patientsService = new PatientsService(dbService, idempotencyService, auditService);
    const qrService = new QrCheckinService(
      dbService,
      outboxService,
      auditService,
      authService,
      entitlementsCache,
      patientsService,
    );

    try {
      const t = await provisionTenant('qrtest', 5);
      const actorId = crypto.randomUUID();

      // 1. Disabled FEAT_WALL_QR_SELF_CHECKIN rejects standee generation
      await assert.rejects(
        qrService.generateOrRotateStandee({
          tenantId: t.tenantId,
          branchId: t.branchId,
          actorId,
          actorRole: 'CLINIC_OWNER_ADMIN',
          requestId: 'req-qr-disabled',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'FEATURE_DISABLED',
      );

      // Enable FEAT_WALL_QR_SELF_CHECKIN
      await adminPool.query(
        `UPDATE tenant_licenses
            SET feature_flags = feature_flags || '{"FEAT_WALL_QR_SELF_CHECKIN": true}'::jsonb
          WHERE tenant_id = $1`,
        [t.tenantId],
      );
      await entitlementsCache.invalidate(t.tenantId, 2);

      // Branch 2 for cross-branch isolation test
      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          'INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)',
          [branch2Id, t.tenantId, t.legalEntityId, 'Pokhara Branch', 'PKR'],
        ),
      );

      // Existing patient so staging queue highlights 5-Way duplicate candidate
      const existing = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        fullName: 'Bishnu Gurung',
        gender: 'MALE',
        estimatedAgeValue: 42,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841665544',
        tole: 'Baneshwor',
        idempotencyKey: `qr-existing-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-qr-existing',
      });

      // 2. Owner rotates branch Wall QR Standee -> opaque publicCode & printable bilingual HTML
      const standee = await qrService.generateOrRotateStandee({
        tenantId: t.tenantId,
        branchId: t.branchId,
        standeeTitle: 'Main Lobby Self Check-In',
        actorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        requestId: 'req-qr-rotate',
      });
      assert.ok(standee.publicCode.startsWith('qr_'));
      assert.ok(standee.printableHtml.includes(standee.publicCode));

      // Public standee info leaks ZERO tenantId/branchId UUIDs
      const pubInfo = await qrService.getPublicStandeeInfo(standee.publicCode);
      assert.equal(pubInfo.requiresLogin, false);
      assert.equal('tenantId' in pubInfo, false);
      assert.equal('branchId' in pubInfo, false);

      // 3. Public smartphone submit writes ONLY to staging_qr_checkins (NEVER patients)
      const countBefore = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      const sub1 = await qrService.submitPublicCheckin({
        publicCode: standee.publicCode,
        locale: 'en',
        fullName: 'Bishnu Gurung',
        gender: 'MALE',
        estimatedAgeValue: 42,
        estimatedAgeUnit: 'YEARS',
        phone: '9841-665544',
        tole: 'Baneswor',
        chiefComplaint: 'Severe toothache lower right',
        painScore: 9,
        ipAddress: '198.51.100.77',
      });
      assert.equal(sub1.status, 'PENDING_REVIEW');
      assert.match(sub1.confirmationMessage, /wait for reception/i);

      const countAfterSubmit = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      assert.equal(countAfterSubmit.rows[0].cnt, countBefore.rows[0].cnt, 'QR submit must NOT write directly to patients');

      // Staging queue shows unreadCount=1 and highlights existing patient from 5-Way Search!
      const queue = await qrService.listStagingQueue({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorBranchIds: [t.branchId],
      });
      assert.equal(queue.unreadCount, 1);
      assert.equal(queue.items[0].stagingId, sub1.stagingId);
      assert.equal(
        queue.items[0].duplicateCandidates.some((c) => c.patientId === existing.patientId),
        true,
        'Staging queue must highlight 5-Way duplicate candidate',
      );

      // 4. AT-ID-02 Replay safety: Approve MATCH_EXISTING twice -> exactly ONE arrival token & severe pain priority!
      const app1 = await qrService.approveStagingCheckin({
        tenantId: t.tenantId,
        stagingId: sub1.stagingId,
        action: 'MATCH_EXISTING',
        existingPatientId: existing.patientId,
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-qr-approve-1',
      });
      assert.equal(app1.alreadyApproved, false);
      assert.equal(app1.patientId, existing.patientId);
      assert.equal(app1.tokenDisplay, 'T-001');
      assert.equal(app1.priorityFlag, true, 'Severe pain (>=8) must raise priority flag');

      const app1Replay = await qrService.approveStagingCheckin({
        tenantId: t.tenantId,
        stagingId: sub1.stagingId,
        action: 'MATCH_EXISTING',
        existingPatientId: existing.patientId,
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-qr-approve-1-replay',
      });
      assert.equal(app1Replay.alreadyApproved, true);
      assert.equal(app1Replay.arrivalId, app1.arrivalId);
      assert.equal(app1Replay.tokenDisplay, 'T-001');

      // 5. P1 fix (Single-Transaction Atomic QR Approval): Concurrent APPROVE_NEW by TWO DIFFERENT staff actors
      //    must create EXACTLY ONE new patient (0 orphan patients!) and ONE arrival token (T-002)!
      const sub2 = await qrService.submitPublicCheckin({
        publicCode: standee.publicCode,
        locale: 'ne',
        fullName: 'Kamala Magar',
        gender: 'FEMALE',
        estimatedAgeValue: 31,
        estimatedAgeUnit: 'YEARS',
        phone: '9841990011',
        ipAddress: '198.51.100.78',
      });
      assert.match(sub2.confirmationMessage, /दर्ता भयो/);

      const patientsBeforeRace = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      const actorId2 = crypto.randomUUID();

      const [raceA, raceB] = await Promise.all([
        qrService.approveStagingCheckin({
          tenantId: t.tenantId,
          stagingId: sub2.stagingId,
          action: 'APPROVE_NEW',
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-qr-race-a',
        }),
        qrService.approveStagingCheckin({
          tenantId: t.tenantId,
          stagingId: sub2.stagingId,
          action: 'APPROVE_NEW',
          actorId: actorId2, // Different receptionist!
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-qr-race-b',
        }),
      ]);
      assert.equal(raceA.patientId, raceB.patientId, 'Concurrent QR approve by two staff must yield ONE patient');
      assert.equal(raceA.arrivalId, raceB.arrivalId, 'Concurrent QR approve by two staff must yield ONE arrival');
      assert.equal(raceA.tokenDisplay, 'T-002');
      assert.equal(Number(raceA.alreadyApproved) + Number(raceB.alreadyApproved), 1);

      const patientsAfterRace = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      assert.equal(
        patientsAfterRace.rows[0].cnt,
        patientsBeforeRace.rows[0].cnt + 1,
        'Concurrent QR approvals by different actors must NEVER leave orphan patients',
      );

      // 6. Reject + cannot override rejection + FR-ID-02 retention purge scrubs PHI while keeping audit evidence
      const sub3 = await qrService.submitPublicCheckin({
        publicCode: standee.publicCode,
        locale: 'en',
        fullName: 'Spam Submission',
        estimatedAgeValue: 25,
        estimatedAgeUnit: 'YEARS',
        phone: '9800000001',
        ipAddress: '198.51.100.79',
      });
      await qrService.rejectStagingCheckin({
        tenantId: t.tenantId,
        stagingId: sub3.stagingId,
        reason: 'Test duplicate noise',
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-qr-reject',
      });
      // Attempting to approve a rejected item fails with 409 STAGING_NOT_APPROVABLE and creates 0 patients
      const patientsBeforeRejectedApprove = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      await assert.rejects(
        qrService.approveStagingCheckin({
          tenantId: t.tenantId,
          stagingId: sub3.stagingId,
          action: 'APPROVE_NEW',
          actorId: actorId2,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-qr-approve-after-reject',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'STAGING_NOT_APPROVABLE',
      );
      const patientsAfterRejectedApprove = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      assert.equal(patientsAfterRejectedApprove.rows[0].cnt, patientsBeforeRejectedApprove.rows[0].cnt);

      // Concurrent Approve vs Reject race on sub4: strictly mutually exclusive, zero orphan patients if rejected!
      const sub4 = await qrService.submitPublicCheckin({
        publicCode: standee.publicCode,
        locale: 'en',
        fullName: 'Race Reject Approve',
        estimatedAgeValue: 29,
        estimatedAgeUnit: 'YEARS',
        phone: '9841880022',
        ipAddress: '198.51.100.76',
      });
      const patientsBeforeSub4 = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      const [arApprove, arReject] = await Promise.allSettled([
        qrService.approveStagingCheckin({
          tenantId: t.tenantId,
          stagingId: sub4.stagingId,
          action: 'APPROVE_NEW',
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-qr-sub4-approve',
        }),
        qrService.rejectStagingCheckin({
          tenantId: t.tenantId,
          stagingId: sub4.stagingId,
          reason: 'Concurrent reject race',
          actorId: actorId2,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-qr-sub4-reject',
        }),
      ]);
      assert.equal(
        Number(arApprove.status === 'fulfilled') + Number(arReject.status === 'fulfilled'),
        1,
        'Exactly one of concurrent approve vs reject must succeed',
      );
      const patientsAfterSub4 = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patients WHERE tenant_id = $1', [t.tenantId]),
      );
      assert.equal(
        patientsAfterSub4.rows[0].cnt,
        patientsBeforeSub4.rows[0].cnt + (arApprove.status === 'fulfilled' ? 1 : 0),
        'Rejected race must leave 0 orphan patients',
      );
      // Clean up sub4 arrival if approve won so board length assertion below stays exact
      if (arApprove.status === 'fulfilled') {
        await qrService.transitionArrivalStage({
          tenantId: t.tenantId,
          arrivalId: arApprove.value.arrivalId,
          nextStage: 'CANCELLED',
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-qr-sub4-cleanup',
        });
      }
      const purged = await qrService.purgeRejectedStagingPayloads(t.tenantId, 0);
      assert.equal(purged.purgedCount, 1 + (arReject.status === 'fulfilled' ? 1 : 0));
      const purgedRow = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT full_name_display, phone_display, payload_purged_at_utc FROM staging_qr_checkins WHERE id = $1', [
          sub3.stagingId,
        ]),
      );
      assert.equal(purgedRow.rows[0].full_name_display, '[PURGED]');
      assert.equal(purgedRow.rows[0].phone_display, null);
      assert.ok(purgedRow.rows[0].payload_purged_at_utc);

      // 7. Waiting board stage transitions & terminal lock + cross-branch denial
      const board = await qrService.listWaitingBoard({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorBranchIds: [t.branchId],
      });
      assert.ok(board.arrivals.length >= 2);
      assert.equal(board.arrivals[0].tokenDisplay, 'T-001', 'Priority severe-pain patient sorts first');

      await qrService.transitionArrivalStage({
        tenantId: t.tenantId,
        arrivalId: app1.arrivalId,
        nextStage: 'WAITING',
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-stage-1',
      });
      await qrService.transitionArrivalStage({
        tenantId: t.tenantId,
        arrivalId: app1.arrivalId,
        nextStage: 'CHECKED_OUT',
        actorId,
        actorRole: 'RECEPTIONIST',
        actorBranchIds: [t.branchId],
        requestId: 'req-stage-2',
      });
      await assert.rejects(
        qrService.transitionArrivalStage({
          tenantId: t.tenantId,
          arrivalId: app1.arrivalId,
          nextStage: 'IN_CHAIR',
          actorId,
          actorRole: 'RECEPTIONIST',
          actorBranchIds: [t.branchId],
          requestId: 'req-stage-invalid',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'ARRIVAL_ALREADY_TERMINAL',
      );

      // Branch-2 staff cannot access Branch-1 waiting board or staging queue
      await assert.rejects(
        qrService.listStagingQueue({
          tenantId: t.tenantId,
          branchId: t.branchId,
          actorBranchIds: [branch2Id],
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'BRANCH_SCOPE_DENIED',
      );
    } finally {
      await entitlementsCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 1 Remaining (EPIC-P1-06 / US-P1-010 & US-P1-011 / AT-ID-04 & AT-ID-03): Patient Portal OTP brute-force/reuse/expiry, no enumeration, 0 staff seats, shared-phone isolation, scoped grants, ORIGINAL/COPY watermark & verified email update', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const idempotencyService = new IdempotencyService();
    const authService = new AuthService(dbService, auditService);
    const entitlementsCache = new EntitlementCacheService(dbService);
    const usageMeter = new UsageMeterService(dbService, auditService);
    const storage = new ObjectStorageService(loadObjectStorageConfig({ NODE_ENV: 'test' }));
    const patientsService = new PatientsService(dbService, idempotencyService, auditService);

    const capturedSms = [];
    const capturedEmails = [];
    let smsFailNext = false;

    const mockEmailAdapter = {
      providerName: 'aws_ses',
      capabilities: () => ({ supportsIcsAttachments: true, supportsDeliveryWebhooks: true, supportsStatusLookup: false }),
      sendEmail: async (req) => {
        capturedEmails.push(req);
        return { outcome: 'PROVIDER_ACCEPTED', providerMessageId: `ses-portal-${capturedEmails.length}` };
      },
    };
    const mockSmsAdapter = {
      providerName: 'sparrow_sms',
      capabilities: () => ({ supportsUnicode: true, supportsCustomSenderId: true, supportsDeliveryWebhooks: true, supportsStatusLookup: true }),
      sendSms: async (req) => {
        capturedSms.push(req);
        if (smsFailNext) {
          smsFailNext = false;
          return { outcome: 'TRANSIENT_FAILURE', errorCode: 'SMS_DOWN', message: 'Simulated SMS provider outage' };
        }
        return { outcome: 'PROVIDER_ACCEPTED', providerMessageId: `sparrow-portal-${capturedSms.length}` };
      },
      lookupStatus: async (id) => ({ status: 'DELIVERED', providerMessageId: id }),
    };

    const portalService = new PatientPortalService(
      dbService,
      auditService,
      authService,
      entitlementsCache,
      usageMeter,
      storage,
      mockEmailAdapter,
      mockSmsAdapter,
    );

    const extractOtp = (text) => {
      const m = /\b(\d{6})\b/.exec(text);
      assert.ok(m, `Expected 6-digit OTP in: ${text}`);
      return m[1];
    };

    try {
      // Provision tenant with ONLY 1 max staff seat to prove portal accounts consume 0 staff seats!
      const t = await provisionTenant('portaltest', 1);
      const actorId = crypto.randomUUID();
      await adminPool.query(
        `UPDATE tenant_licenses
            SET feature_flags = feature_flags || '{"FEAT_CLIENT_PATIENT_PORTAL": true}'::jsonb
          WHERE tenant_id = $1`,
        [t.tenantId],
      );
      await entitlementsCache.invalidate(t.tenantId, 2);

      // Register TWO adults sharing the EXACT SAME phone number + 1 minor dependent
      const sharedPhone = '9841777888';
      const adultA = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        fullName: 'Ramesh Adhikari',
        gender: 'MALE',
        dobAd: '1985-05-10',
        phonePrimary: sharedPhone,
        email: 'ramesh.old@example.np',
        idempotencyKey: `p-adult-a-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-p-adult-a',
      });
      const adultB = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        fullName: 'Sunita Adhikari',
        gender: 'FEMALE',
        dobAd: '1987-08-20',
        phonePrimary: sharedPhone,
        duplicateReviewDecision: 'CONFIRMED_NEW_PATIENT',
        duplicateOverrideReason: 'Shared household mobile number (adult spouse)',
        idempotencyKey: `p-adult-b-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-p-adult-b',
      });
      const minor = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        fullName: 'Pranav Adhikari',
        gender: 'MALE',
        dobAd: '2018-02-14',
        noPhoneConfirmed: true,
        noEmailConfirmed: true,
        idempotencyKey: `p-minor-${crypto.randomUUID()}`,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-p-minor',
      });

      // 1. Staff grants explicit SELF portal access ONLY to Adult A (consumes 0 staff seats!)
      const grantA = await portalService.grantPortalAccess({
        tenantId: t.tenantId,
        patientId: adultA.patientId,
        primaryChannel: 'SMS',
        contactValue: sharedPhone,
        grantBasis: 'SELF',
        allowedScopes: ['PROFILE_VIEW', 'APPOINTMENTS', 'FINANCE_RECEIPTS', 'CLINICAL_DOCUMENTS', 'SHARED_IMAGING'],
        evidenceReference: 'Citizenship ID verified at reception',
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-grant-a',
      });

      // Verify staff_memberships count is still 0 (0 clinic staff seats consumed)
      const staffCount = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM staff_memberships WHERE tenant_id = $1', [t.tenantId]),
      );
      assert.equal(staffCount.rows[0].cnt, 0);

      // 2. No Account Enumeration (AT-ID-04): unknown phone returns identical generic response & sends 0 SMS
      const smsCountBeforeUnknown = capturedSms.length;
      const unknownResp = await portalService.requestPortalOtp({
        tenantSlug: t.slug,
        channel: 'SMS',
        contactValue: '9800009999',
        ipAddress: '198.51.100.80',
      });
      assert.equal(unknownResp.accepted, true);
      assert.equal(unknownResp.expiresInSeconds, 300);
      assert.equal(capturedSms.length, smsCountBeforeUnknown, 'Unknown phone must dispatch 0 SMS');

      // 3. Provider failure cannot mark challenge verified (SECURITY-AND-OFFLINE.md §2)
      smsFailNext = true;
      await portalService.requestPortalOtp({
        tenantSlug: t.slug,
        channel: 'SMS',
        contactValue: sharedPhone,
        ipAddress: '198.51.100.81',
      });
      const failedOtpCode = extractOtp(capturedSms[capturedSms.length - 1].messageBody);
      await assert.rejects(
        portalService.verifyPortalOtp({
          tenantSlug: t.slug,
          channel: 'SMS',
          contactValue: sharedPhone,
          otpCode: failedOtpCode,
        }),
        (err) => err?.getStatus?.() === 401 && err?.getResponse?.()?.code === 'INVALID_OTP_CODE',
      );

      // 4. OTP Brute-Force (max 5 wrong attempts locks out challenge even for correct code!)
      await portalService.requestPortalOtp({
        tenantSlug: t.slug,
        channel: 'SMS',
        contactValue: sharedPhone,
        ipAddress: '198.51.100.82',
      });
      const bruteOtp = extractOtp(capturedSms[capturedSms.length - 1].messageBody);
      const wrongOtp = bruteOtp === '000000' ? '111111' : '000000';
      for (let i = 0; i < 5; i += 1) {
        await assert.rejects(
          portalService.verifyPortalOtp({
            tenantSlug: t.slug,
            channel: 'SMS',
            contactValue: sharedPhone,
            otpCode: wrongOtp,
          }),
          (err) => err?.getStatus?.() === 401,
        );
      }
      // Attempt #6 with the REAL code is now rejected because max_attempts=5 was exhausted!
      await assert.rejects(
        portalService.verifyPortalOtp({
          tenantSlug: t.slug,
          channel: 'SMS',
          contactValue: sharedPhone,
          otpCode: bruteOtp,
        }),
        (err) => err?.getStatus?.() === 401,
      );

      // 5. Fresh OTP (3rd send within 15 min) + 4th send triggers 429 destination throttle!
      await portalService.requestPortalOtp({
        tenantSlug: t.slug,
        channel: 'SMS',
        contactValue: sharedPhone,
        ipAddress: '198.51.100.83',
      });
      const liveOtp = extractOtp(capturedSms[capturedSms.length - 1].messageBody);

      await assert.rejects(
        portalService.requestPortalOtp({
          tenantSlug: t.slug,
          channel: 'SMS',
          contactValue: sharedPhone,
          ipAddress: '198.51.100.84',
        }),
        (err) => err?.getStatus?.() === 429 && err?.getResponse?.()?.code === 'TOO_MANY_ATTEMPTS',
      );

      // Expired OTP (> 5 minutes) rejected cleanly
      await assert.rejects(
        portalService.verifyPortalOtp({
          tenantSlug: t.slug,
          channel: 'SMS',
          contactValue: sharedPhone,
          otpCode: liveOtp,
          now: new Date(Date.now() + 305_000),
        }),
        (err) => err?.getStatus?.() === 401,
      );

      // Valid OTP succeeds ONCE, yields valid PATIENT_PORTAL JWT; replay is rejected!
      const login = await portalService.verifyPortalOtp({
        tenantSlug: t.slug,
        channel: 'SMS',
        contactValue: sharedPhone,
        otpCode: liveOtp,
      });
      assert.equal(login.role, 'PATIENT_PORTAL');
      assert.equal(login.portalAccountId, grantA.portalAccountId);

      const resolvedPrincipal = await authService.resolvePrincipalFromAccessToken(login.accessToken);
      assert.equal(resolvedPrincipal.accountType, 'portal');
      assert.deepEqual(resolvedPrincipal.roles, ['PATIENT_PORTAL']);

      // Replay of consumed one-time OTP fails with 401
      await assert.rejects(
        portalService.verifyPortalOtp({
          tenantSlug: t.slug,
          channel: 'SMS',
          contactValue: sharedPhone,
          otpCode: liveOtp,
        }),
        (err) => err?.getStatus?.() === 401,
      );

      // 6. Strict Explicit-Grant Isolation: Adult A sees ONLY Adult A — NEVER Adult B despite identical phone!
      const profilesAOnly = await portalService.listGrantedProfiles(t.tenantId, login.portalAccountId);
      assert.equal(profilesAOnly.profiles.length, 1);
      assert.equal(profilesAOnly.profiles[0].patientId, adultA.patientId);
      await assert.rejects(
        portalService.getPatientPortalOverview(t.tenantId, login.portalAccountId, adultB.patientId),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'PORTAL_ACCESS_DENIED',
      );

      // 7. Guardian Household Switcher, Scoped Documents, Unshared X-Ray Blocking & ORIGINAL/COPY Watermarks
      const minorGrant = await portalService.grantPortalAccess({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        primaryChannel: 'SMS',
        contactValue: sharedPhone,
        grantBasis: 'GUARDIAN',
        allowedScopes: ['PROFILE_VIEW', 'APPOINTMENTS', 'FINANCE_RECEIPTS', 'SHARED_IMAGING'], // NO CLINICAL_DOCUMENTS!
        evidenceReference: 'Birth certificate verified at desk',
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-grant-minor',
      });

      // P1 fix (Authorized Patient Assets): Upload server-owned assets bound to (tenantId, branchId, patientId)
      const samplePdfB64 = Buffer.from('%PDF-1.4\n%DPMS-TEST-RECEIPT\n').toString('base64');
      const sampleImgB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString('base64');

      const adultAAsset = await portalService.uploadPatientAsset({
        tenantId: t.tenantId,
        patientId: adultA.patientId,
        mimeType: 'application/pdf',
        base64Content: samplePdfB64,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-asset-adult-a',
      });
      const minorReceiptAsset = await portalService.uploadPatientAsset({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        mimeType: 'application/pdf',
        base64Content: samplePdfB64,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-asset-minor-receipt',
      });
      const minorSharedXrayAsset = await portalService.uploadPatientAsset({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        mimeType: 'image/jpeg',
        base64Content: sampleImgB64,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-asset-minor-xray',
      });
      const minorPrivateXrayAsset = await portalService.uploadPatientAsset({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        mimeType: 'image/jpeg',
        base64Content: sampleImgB64,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-asset-minor-private-xray',
      });

      // P1 fix (Storage Quota & Usage Accounting): All 4 uploads MUST be reflected in tenant STORAGE_BYTES usage
      // with 0 leaked RESERVED rows!
      const expectedStorageBytes =
        adultAAsset.sizeBytes +
        minorReceiptAsset.sizeBytes +
        minorSharedXrayAsset.sizeBytes +
        minorPrivateXrayAsset.sizeBytes;
      const usageAfterAssets = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterAssets.storage.usedBytes, expectedStorageBytes);
      assert.equal(usageAfterAssets.storage.reservedBytes, 0);

      // Exceeding licensed storage_quota_gb MUST fail closed with 403 STORAGE_QUOTA_EXCEEDED without changing usage
      await adminPool.query(
        'UPDATE tenant_licenses SET storage_quota_gb = 0.00 WHERE tenant_id = $1',
        [t.tenantId],
      );
      try {
        await assert.rejects(
          portalService.uploadPatientAsset({
            tenantId: t.tenantId,
            patientId: adultA.patientId,
            mimeType: 'application/pdf',
            base64Content: samplePdfB64,
            actorId,
            actorRole: 'RECEPTIONIST',
            requestId: 'req-asset-over-quota',
          }),
          (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'STORAGE_QUOTA_EXCEEDED',
        );
      } finally {
        await adminPool.query(
          'UPDATE tenant_licenses SET storage_quota_gb = 25.00 WHERE tenant_id = $1',
          [t.tenantId],
        );
      }
      const usageAfterQuotaDenial = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterQuotaDenial.storage.usedBytes, expectedStorageBytes);
      assert.equal(usageAfterQuotaDenial.storage.reservedBytes, 0);

      // Failed storage putObject MUST immediately release its STORAGE_BYTES reservation cleanly
      const origPutObject = storage.putObject.bind(storage);
      storage.putObject = async () => {
        throw new Error('SIMULATED_S3_OUTAGE');
      };
      try {
        await assert.rejects(
          portalService.uploadPatientAsset({
            tenantId: t.tenantId,
            patientId: adultA.patientId,
            mimeType: 'application/pdf',
            base64Content: samplePdfB64,
            actorId,
            actorRole: 'RECEPTIONIST',
            requestId: 'req-asset-put-fail',
          }),
          /SIMULATED_S3_OUTAGE/,
        );
      } finally {
        storage.putObject = origPutObject;
      }
      const usageAfterPutFailure = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterPutFailure.storage.usedBytes, expectedStorageBytes);
      assert.equal(usageAfterPutFailure.storage.reservedBytes, 0);
      const releasedResCount = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `SELECT COUNT(*)::int AS cnt FROM usage_reservations
            WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES' AND status = 'RELEASED'`,
          [t.tenantId],
        ),
      );
      assert.equal(releasedResCount.rows[0].cnt, 1, 'Failed putObject must mark reservation RELEASED');

      // Stalled upload (> 5 min reservation expiry) MUST NEVER commit over quota and MUST clean up uploaded object!
      let stalledOverQuotaKey = null;
      storage.putObject = async (putParams) => {
        const res = await origPutObject(putParams);
        stalledOverQuotaKey = res.key;
        // Simulate upload stalling beyond 5-minute reservation TTL AND capacity being consumed before commit
        await withTenant(runtimePool, t.tenantId, (c) =>
          c.query(
            `UPDATE usage_reservations
                SET expires_at_utc = now() - interval '10 seconds'
              WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES' AND status = 'RESERVED'`,
            [t.tenantId],
          ),
        );
        await adminPool.query(
          'UPDATE tenant_licenses SET storage_quota_gb = 0.00 WHERE tenant_id = $1',
          [t.tenantId],
        );
        return res;
      };
      try {
        await assert.rejects(
          portalService.uploadPatientAsset({
            tenantId: t.tenantId,
            patientId: adultA.patientId,
            mimeType: 'application/pdf',
            base64Content: samplePdfB64,
            actorId,
            actorRole: 'RECEPTIONIST',
            requestId: 'req-asset-stalled-over-quota',
          }),
          (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'STORAGE_QUOTA_EXCEEDED',
        );
      } finally {
        storage.putObject = origPutObject;
        await adminPool.query(
          'UPDATE tenant_licenses SET storage_quota_gb = 25.00 WHERE tenant_id = $1',
          [t.tenantId],
        );
      }
      assert.ok(stalledOverQuotaKey, 'putObject hook should have captured uploaded key');
      assert.equal(storage.getLocalObject(stalledOverQuotaKey), null, 'Over-quota stalled upload must delete object');

      // Stalled upload whose reservation expired even with capacity remaining MUST reject with 409 and delete object
      let stalledExpiredKey = null;
      storage.putObject = async (putParams) => {
        const res = await origPutObject(putParams);
        stalledExpiredKey = res.key;
        await withTenant(runtimePool, t.tenantId, (c) =>
          c.query(
            `UPDATE usage_reservations
                SET expires_at_utc = now() - interval '10 seconds'
              WHERE tenant_id = $1 AND meter_type = 'STORAGE_BYTES' AND status = 'RESERVED'`,
            [t.tenantId],
          ),
        );
        return res;
      };
      try {
        await assert.rejects(
          portalService.uploadPatientAsset({
            tenantId: t.tenantId,
            patientId: adultA.patientId,
            mimeType: 'application/pdf',
            base64Content: samplePdfB64,
            actorId,
            actorRole: 'RECEPTIONIST',
            requestId: 'req-asset-stalled-expired',
          }),
          (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'UPLOAD_RESERVATION_EXPIRED',
        );
      } finally {
        storage.putObject = origPutObject;
      }
      assert.ok(stalledExpiredKey, 'putObject hook should have captured expired upload key');
      assert.equal(storage.getLocalObject(stalledExpiredKey), null, 'Expired reservation upload must delete object');

      const usageAfterStalledTests = await usageMeter.getTenantUsageSummary(t.tenantId);
      assert.equal(usageAfterStalledTests.storage.usedBytes, expectedStorageBytes);
      assert.equal(usageAfterStalledTests.storage.reservedBytes, 0);
      const assetCountAfterStalled = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('SELECT COUNT(*)::int AS cnt FROM patient_assets WHERE tenant_id = $1', [t.tenantId]),
      );
      assert.equal(assetCountAfterStalled.rows[0].cnt, 4, 'Rejected stalled uploads must never insert patient_assets');

      // Attempting to attach Adult A's asset to Minor's portal share MUST fail with 403 ASSET_OWNERSHIP_MISMATCH!
      await assert.rejects(
        portalService.publishSharedRecord({
          tenantId: t.tenantId,
          patientId: minor.patientId,
          recordType: 'IRD_RECEIPT_PDF',
          title: 'Cross-Patient Asset Injection Attempt',
          sharedWithPatient: true,
          assetId: adultAAsset.assetId,
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-pub-cross-patient-denied',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'ASSET_OWNERSHIP_MISMATCH',
      );
      // Attempting to attach a non-existent / foreign-tenant asset UUID MUST fail with 404 ASSET_NOT_FOUND!
      await assert.rejects(
        portalService.publishSharedRecord({
          tenantId: t.tenantId,
          patientId: minor.patientId,
          recordType: 'IRD_RECEIPT_PDF',
          title: 'Cross-Tenant Asset Injection Attempt',
          sharedWithPatient: true,
          assetId: crypto.randomUUID(),
          actorId,
          actorRole: 'RECEPTIONIST',
          requestId: 'req-pub-foreign-asset-denied',
        }),
        (err) => err?.getStatus?.() === 404 && err?.getResponse?.()?.code === 'ASSET_NOT_FOUND',
      );

      const receiptRec = await portalService.publishSharedRecord({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        recordType: 'IRD_RECEIPT_PDF',
        title: 'IRD Receipt #2083-001',
        sharedWithPatient: true,
        assetId: minorReceiptAsset.assetId,
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-pub-receipt',
      });
      const rxRec = await portalService.publishSharedRecord({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        recordType: 'RX_PDF',
        title: 'Pediatric Rx #1',
        sharedWithPatient: true,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-pub-rx',
      });
      const sharedXray = await portalService.publishSharedRecord({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        recordType: 'SHARED_IMAGE',
        title: 'OPG Panoramic X-Ray',
        sharedWithPatient: true,
        assetId: minorSharedXrayAsset.assetId,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-pub-xray-shared',
      });
      const privateXray = await portalService.publishSharedRecord({
        tenantId: t.tenantId,
        patientId: minor.patientId,
        recordType: 'SHARED_IMAGE',
        title: 'Unshared Internal RVG',
        sharedWithPatient: false,
        assetId: minorPrivateXrayAsset.assetId,
        actorId,
        actorRole: 'DENTIST_SPECIALIST',
        requestId: 'req-pub-xray-private',
      });

      const profilesWithMinor = await portalService.listGrantedProfiles(t.tenantId, login.portalAccountId);
      assert.equal(profilesWithMinor.profiles.length, 2);

      const minorOverview = await portalService.getPatientPortalOverview(
        t.tenantId,
        login.portalAccountId,
        minor.patientId,
      );
      const visibleIds = new Set(minorOverview.sharedDocuments.map((d) => d.recordId));
      assert.equal(visibleIds.has(receiptRec.recordId), true);
      assert.equal(visibleIds.has(sharedXray.recordId), true);
      assert.equal(visibleIds.has(privateXray.recordId), false, 'Unshared X-ray must NEVER be visible');
      assert.equal(visibleIds.has(rxRec.recordId), false, 'RX_PDF must be hidden without CLINICAL_DOCUMENTS scope');

      // Direct download of unshared X-ray and out-of-scope RX_PDF rejected with 403
      await assert.rejects(
        portalService.downloadPortalDocument({
          tenantId: t.tenantId,
          portalAccountId: login.portalAccountId,
          patientId: minor.patientId,
          recordId: privateXray.recordId,
          requestId: 'req-dl-private',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'DOCUMENT_NOT_SHARED',
      );
      await assert.rejects(
        portalService.downloadPortalDocument({
          tenantId: t.tenantId,
          portalAccountId: login.portalAccountId,
          patientId: minor.patientId,
          recordId: rxRec.recordId,
          requestId: 'req-dl-rx-denied',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'PORTAL_GRANT_SCOPE_DENIED',
      );

      // Receipt download #1 -> ORIGINAL (printCount=1); download #2 -> COPY OF ORIGINAL (printCount=2)
      const dl1 = await portalService.downloadPortalDocument({
        tenantId: t.tenantId,
        portalAccountId: login.portalAccountId,
        patientId: minor.patientId,
        recordId: receiptRec.recordId,
        requestId: 'req-dl-receipt-1',
      });
      assert.equal(dl1.printCount, 1);
      assert.equal(dl1.watermarkLabel, 'ORIGINAL');
      assert.ok(dl1.signedUrl && dl1.signedUrlExpiresInSeconds <= 300);
      // P2 fix (Local-Memory Patient Asset Downloads): Fresh URL must use /api/v1/portal/assets/object,
      // verify against verifyLocalPatientAssetSignature, fail branding verifier, and resolve the stored PDF bytes!
      assert.ok(dl1.signedUrl.startsWith('/api/v1/portal/assets/object?'));
      const dl1Params = new URL(`http://localhost${dl1.signedUrl}`).searchParams;
      assert.equal(
        storage.verifyLocalPatientAssetSignature(
          dl1Params.get('tid'),
          dl1Params.get('key'),
          Number(dl1Params.get('exp')),
          dl1Params.get('sig'),
        ),
        true,
        'Fresh patient-asset local signed URL must verify cleanly',
      );
      assert.equal(
        storage.verifyLocalDownloadSignature(
          dl1Params.get('tid'),
          dl1Params.get('key'),
          Number(dl1Params.get('exp')),
          dl1Params.get('sig'),
        ),
        false,
        'Branding signature verifier must remain strictly scoped to tenants/<id>/branding/',
      );
      const localObj = storage.getLocalObject(dl1Params.get('key'));
      assert.ok(localObj && localObj.contentType === 'application/pdf' && localObj.body.length === minorReceiptAsset.sizeBytes);

      const dl2 = await portalService.downloadPortalDocument({
        tenantId: t.tenantId,
        portalAccountId: login.portalAccountId,
        patientId: minor.patientId,
        recordId: receiptRec.recordId,
        requestId: 'req-dl-receipt-2',
      });
      assert.equal(dl2.printCount, 2);
      assert.equal(dl2.watermarkLabel, 'COPY OF ORIGINAL');

      // Append-only immutability on portal_document_issuances
      await assert.rejects(
        withTenant(adminPool, t.tenantId, (c) =>
          c.query("UPDATE portal_document_issuances SET watermark_label = 'ORIGINAL' WHERE tenant_id = $1", [
            t.tenantId,
          ]),
        ),
        /IMMUTABLE_RECORD/,
      );

      // 8. Immediate Grant Revocation blocks Minor access immediately (AT-ID-04)
      await portalService.revokePortalAccess({
        tenantId: t.tenantId,
        grantId: minorGrant.grantId,
        reason: 'Guardian delegation revoked',
        actorId,
        actorRole: 'RECEPTIONIST',
        requestId: 'req-revoke-minor-grant',
      });
      const profilesAfterRevoke = await portalService.listGrantedProfiles(t.tenantId, login.portalAccountId);
      assert.equal(profilesAfterRevoke.profiles.length, 1);
      await assert.rejects(
        portalService.getPatientPortalOverview(t.tenantId, login.portalAccountId, minor.patientId),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'PORTAL_ACCESS_DENIED',
      );

      // 9. Verified Self-Service Email Update (notifies prior email, updates patient email without transferring grants)
      const emailsBeforeChange = capturedEmails.length;
      await portalService.requestContactEmailChange({
        tenantId: t.tenantId,
        portalAccountId: login.portalAccountId,
        patientId: adultA.patientId,
        newEmail: 'ramesh.verified@example.np',
        ipAddress: '198.51.100.85',
        requestId: 'req-email-change-1',
      });
      // Must send OTP to new email AND security notice to prior email
      const newEmails = capturedEmails.slice(emailsBeforeChange);
      const otpEmail = newEmails.find((e) => e.toEmail === 'ramesh.verified@example.np');
      const noticeEmail = newEmails.find((e) => e.toEmail === 'ramesh.old@example.np');
      assert.ok(otpEmail, 'Must send OTP to new email');
      assert.ok(noticeEmail, 'Must notify prior email address on contact change');

      const changeOtp = extractOtp(otpEmail.textBody);
      const confirmed = await portalService.confirmContactEmailChange({
        tenantId: t.tenantId,
        portalAccountId: login.portalAccountId,
        patientId: adultA.patientId,
        newEmail: 'ramesh.verified@example.np',
        otpCode: changeOtp,
        requestId: 'req-email-change-confirm',
      });
      assert.equal(confirmed.email, 'ramesh.verified@example.np');
      assert.equal(confirmed.verified, true);
      assert.equal(confirmed.grantsUnchanged, true);

      // Adult B still has ZERO unauthorized grants
      await assert.rejects(
        portalService.getPatientPortalOverview(t.tenantId, login.portalAccountId, adultB.patientId),
        (err) => err?.getStatus?.() === 403,
      );
    } finally {
      await entitlementsCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 2 (US-P2-001..004 / AT-SCH-01 & AT-SCH-02): Chair quota trigger, doctor rosters/leaves/attendance/contracts, dual-resource GiST overlap exclusion, BS recurring series & immediate gap finder', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const idempotencyService = new IdempotencyService();
    const outboxService = new OutboxService();
    const authService = new AuthService(dbService, auditService);
    const entitlementsCache = new EntitlementCacheService(dbService);
    const patientsService = new PatientsService(dbService, idempotencyService, auditService);
    const schedulingService = new SchedulingService(
      dbService,
      outboxService,
      auditService,
      authService,
      entitlementsCache,
    );

    try {
      const t = await provisionTenant('p2-sched', 10);
      await adminPool.query('UPDATE tenant_licenses SET max_dental_chairs = 2 WHERE tenant_id = $1', [t.tenantId]);

      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)', [
          branch2Id,
          t.tenantId,
          t.legalEntityId,
          'Patan Branch',
          'PAT',
        ]),
      );

      // Create doctor account + membership
      const doctorId = crypto.randomUUID();
      const docEmail = `dr-${doctorId.slice(0, 8)}@everest.np`;
      await adminPool.query(
        'INSERT INTO staff_accounts (id, tenant_id, email, password_hash, full_name) VALUES ($1,$2,$3,$4,$5)',
        [doctorId, t.tenantId, docEmail, 'hash-placeholder', 'Dr. Suman Karki'],
      );
      const memId = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, async (c) => {
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,true)',
          [memId, t.tenantId, doctorId],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'DENTIST_SPECIALIST')",
          [t.tenantId, memId],
        );
        await c.query(
          'INSERT INTO membership_branches (tenant_id, membership_id, branch_id) VALUES ($1,$2,$3), ($1,$2,$4)',
          [t.tenantId, memId, t.branchId, branch2Id],
        );
      });

      const actorBase = {
        tenantId: t.tenantId,
        actorId: doctorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        actorBranchIds: [t.branchId, branch2Id],
      };

      // 1. Chair Registry + License Quota Enforcement (max_dental_chairs = 2)
      const ch1 = await schedulingService.createChair({
        ...actorBase,
        branchId: t.branchId,
        chairLabel: 'Chair 1 - Operatory A',
        cleanupBufferMinutes: 10,
        requestId: 'req-p2-ch1',
      });
      const ch2 = await schedulingService.createChair({
        ...actorBase,
        branchId: branch2Id,
        chairLabel: 'Chair 2 - Patan',
        cleanupBufferMinutes: 10,
        requestId: 'req-p2-ch2',
      });
      await assert.rejects(
        schedulingService.createChair({
          ...actorBase,
          branchId: t.branchId,
          chairLabel: 'Chair 3 - Over Quota',
          requestId: 'req-p2-ch3',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'CHAIR_QUOTA_EXCEEDED',
      );

      // 2. Doctor Shift Template + Attendance + Specialist Contract
      // Configure shift for every weekday (0..6) 09:00-17:00 NPT with lunch 13:00-13:30 NPT
      let shift;
      for (let dow = 0; dow <= 6; dow += 1) {
        shift = await schedulingService.upsertShiftTemplate({
          ...actorBase,
          branchId: t.branchId,
          staffAccountId: doctorId,
          dayOfWeek: dow,
          startTimeLocal: '09:00',
          endTimeLocal: '17:00',
          breakStartLocal: '13:00',
          breakEndLocal: '13:30',
          requestId: `req-p2-shift-${dow}`,
        });
      }
      assert.ok(shift.shiftId);
      const att = await schedulingService.logStaffAttendance({
        ...actorBase,
        branchId: t.branchId,
        staffAccountId: doctorId,
        action: 'CHECK_IN',
        notes: 'Morning arrival',
        requestId: 'req-p2-att',
      });
      assert.equal(att.action, 'CHECK_IN');
      const contract = await schedulingService.createSpecialistContract({
        ...actorBase,
        branchId: t.branchId,
        staffAccountId: doctorId,
        specialty: 'Endodontist',
        effectiveFromAd: '2026-06-01',
        scheduleSummary: 'Mon/Wed/Fri',
        requestId: 'req-p2-contract',
      });
      assert.ok(contract.contractId);

      // Register two patients
      const p1 = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2-p1-${crypto.randomUUID()}`,
        requestId: 'req-p2-p1',
        fullName: 'Aarav Sharma',
        gender: 'MALE',
        estimatedAgeValue: 30,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841222333',
        noEmailConfirmed: true,
      });
      const p2 = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2-p2-${crypto.randomUUID()}`,
        requestId: 'req-p2-p2',
        fullName: 'Sita Gurung',
        gender: 'FEMALE',
        estimatedAgeValue: 26,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841444555',
        noEmailConfirmed: true,
      });

      // 3. Dual-Resource GiST Overlap Exclusion (Chair + Cleanup Buffer & Cross-Branch Doctor) + Shift/Break Validation
      // Outside shift (08:00 NPT) and overlapping lunch break (13:15 NPT) MUST be rejected with OUTSIDE_DOCTOR_SHIFT
      await assert.rejects(
        schedulingService.bookAppointment({
          ...actorBase,
          branchId: t.branchId,
          patientId: p1.patientId,
          doctorId,
          dentalChairId: ch1.chairId,
          procedureCode: 'CONSULT',
          durationMinutes: 30,
          startAtUtc: '2026-07-15T02:15:00.000Z', // 08:00 NPT (< 09:00 shift start)
          initialStatus: 'ACKNOWLEDGED_PENDING',
          requestId: 'req-p2-outside-shift',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'OUTSIDE_DOCTOR_SHIFT',
      );
      await assert.rejects(
        schedulingService.bookAppointment({
          ...actorBase,
          branchId: t.branchId,
          patientId: p1.patientId,
          doctorId,
          dentalChairId: ch1.chairId,
          procedureCode: 'CONSULT',
          durationMinutes: 30,
          startAtUtc: '2026-07-15T07:30:00.000Z', // 13:15 NPT (during 13:00-13:30 lunch break)
          initialStatus: 'ACKNOWLEDGED_PENDING',
          requestId: 'req-p2-lunch-break',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'OUTSIDE_DOCTOR_SHIFT',
      );

      const slotStart = '2026-07-15T04:15:00.000Z'; // 10:00 NPT
      const booked1 = await schedulingService.bookAppointment({
        ...actorBase,
        branchId: t.branchId,
        patientId: p1.patientId,
        doctorId,
        dentalChairId: ch1.chairId,
        procedureCode: 'RCT_SITTING',
        durationMinutes: 60,
        startAtUtc: slotStart, // 10:00-11:00 NPT (+10m cleanup => chair reserved until 11:10 NPT)
        initialStatus: 'ACKNOWLEDGED_PENDING',
        requestId: 'req-p2-book1',
      });
      assert.equal(booked1.bookedCount, 1);

      // Chair cleanup buffer enforcement (P2 fix): booking at 11:00 NPT (inside 10m cleanup) MUST fail with 409 RESOURCE_OVERLAP!
      await assert.rejects(
        schedulingService.bookAppointment({
          ...actorBase,
          branchId: t.branchId,
          patientId: p2.patientId,
          doctorId,
          dentalChairId: ch1.chairId,
          procedureCode: 'CONSULT',
          durationMinutes: 15,
          startAtUtc: '2026-07-15T05:15:00.000Z', // 11:00 NPT (within 11:00-11:10 cleanup buffer)
          initialStatus: 'ACKNOWLEDGED_PENDING',
          requestId: 'req-p2-cleanup-clash',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'RESOURCE_OVERLAP',
      );

      // Booking at 11:10 NPT (after 10m cleanup buffer) succeeds!
      const afterCleanup = await schedulingService.bookAppointment({
        ...actorBase,
        branchId: t.branchId,
        patientId: p2.patientId,
        doctorId,
        dentalChairId: ch1.chairId,
        procedureCode: 'CONSULT',
        durationMinutes: 15,
        startAtUtc: '2026-07-15T05:25:00.000Z', // 11:10 NPT
        initialStatus: 'ACKNOWLEDGED_PENDING',
        requestId: 'req-p2-after-cleanup',
      });
      assert.equal(afterCleanup.bookedCount, 1);

      // Cross-branch same-doctor overlap on Chair 2 MUST fail with 409 RESOURCE_OVERLAP
      await assert.rejects(
        schedulingService.bookAppointment({
          ...actorBase,
          branchId: branch2Id,
          patientId: p2.patientId,
          doctorId,
          dentalChairId: ch2.chairId,
          procedureCode: 'CONSULT',
          durationMinutes: 30,
          startAtUtc: '2026-07-15T04:30:00.000Z',
          initialStatus: 'ACKNOWLEDGED_PENDING',
          requestId: 'req-p2-overlap-doc',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'RESOURCE_OVERLAP',
      );

      // SLOT_REQUESTED does NOT hold chair/doctor (overlap with active reservation is permitted until acknowledged)
      const reqOnly = await schedulingService.bookAppointment({
        ...actorBase,
        branchId: t.branchId,
        patientId: p2.patientId,
        doctorId,
        dentalChairId: ch1.chairId,
        procedureCode: 'CONSULT',
        durationMinutes: 15,
        startAtUtc: slotStart,
        initialStatus: 'SLOT_REQUESTED',
        requestId: 'req-p2-slot-req',
      });
      assert.equal(reqOnly.appointments[0].confirmStatus, 'SLOT_REQUESTED');

      // 4. Doctor Leave Block reports impacted appointments (both booked1 and afterCleanup on 2026-07-15)
      const leaveRes = await schedulingService.createAvailabilityBlock({
        ...actorBase,
        branchId: t.branchId,
        staffAccountId: doctorId,
        blockType: 'DOCTOR_LEAVE',
        startAtUtc: '2026-07-15T00:00:00.000Z',
        endAtUtc: '2026-07-15T18:00:00.000Z',
        reason: 'Dental conference',
        requestId: 'req-p2-leave',
      });
      assert.equal(leaveRes.impactedAppointments.length, 2);
      assert.ok(leaveRes.impactedAppointments.some((a) => a.appointmentId === booked1.appointments[0].appointmentId));

      // 5. BS Monthly Recurring Series: ALL_OR_NONE rolls back on conflict; ACCEPT_PARTIAL skips conflict
      await assert.rejects(
        schedulingService.bookAppointment({
          ...actorBase,
          branchId: t.branchId,
          patientId: p2.patientId,
          doctorId,
          dentalChairId: ch1.chairId,
          procedureCode: 'ORTHO_ADJUST',
          durationMinutes: 20,
          startAtUtc: slotStart, // collides on occurrence #1
          occurrenceCount: 2,
          seriesCalendar: 'BS',
          intervalType: 'MONTHLY',
          conflictPolicy: 'ALL_OR_NONE',
          requestId: 'req-p2-rec-all',
        }),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'AVAILABILITY_BLOCKED',
      );

      const partialRes = await schedulingService.bookAppointment({
        ...actorBase,
        branchId: t.branchId,
        patientId: p2.patientId,
        doctorId,
        dentalChairId: ch1.chairId,
        procedureCode: 'ORTHO_ADJUST',
        durationMinutes: 20,
        startAtUtc: slotStart, // occurrence #1 conflicts, occurrence #2 succeeds
        occurrenceCount: 2,
        seriesCalendar: 'BS',
        intervalType: 'MONTHLY',
        conflictPolicy: 'ACCEPT_PARTIAL',
        requestId: 'req-p2-rec-partial',
      });
      assert.equal(partialRes.bookedCount, 1);
      assert.equal(partialRes.skippedConflicts.length, 1);

      // 6. Immediate Chair Gap Finder executes cleanly
      const gapRes = await schedulingService.findImmediateGaps({
        tenantId: t.tenantId,
        branchId: t.branchId,
        minGapMinutes: 15,
        actorBranchIds: [t.branchId, branch2Id],
      });
      assert.ok(Array.isArray(gapRes.gaps));
    } finally {
      await entitlementsCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 2 (US-P2-005..008 / AT-SCH-03 & AT-SCH-04): 2-Way Confirmation FSM, read-only GET link, T-24h/T-4h non-auto-cancel, release follow-up & atomic single-winner waitlist claim', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const idempotencyService = new IdempotencyService();
    const outboxService = new OutboxService();
    const authService = new AuthService(dbService, auditService);
    const entitlementsCache = new EntitlementCacheService(dbService);
    const patientsService = new PatientsService(dbService, idempotencyService, auditService);
    const schedulingService = new SchedulingService(
      dbService,
      outboxService,
      auditService,
      authService,
      entitlementsCache,
    );

    try {
      const t = await provisionTenant('p2-confirm', 10);
      await adminPool.query(
        `UPDATE tenant_licenses
            SET feature_flags = jsonb_set(COALESCE(feature_flags, '{}'::jsonb), '{FEAT_2WAY_VISIT_CONFIRM}', 'true'::jsonb)
          WHERE tenant_id = $1`,
        [t.tenantId],
      );
      await entitlementsCache.invalidate(t.tenantId);

      const doctorId = crypto.randomUUID();
      await adminPool.query(
        'INSERT INTO staff_accounts (id, tenant_id, email, password_hash, full_name) VALUES ($1,$2,$3,$4,$5)',
        [doctorId, t.tenantId, `dr2-${doctorId.slice(0, 8)}@everest.np`, 'hash', 'Dr. Maya Thapa'],
      );
      const memId = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, async (c) => {
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,true)',
          [memId, t.tenantId, doctorId],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'DENTIST_SPECIALIST')",
          [t.tenantId, memId],
        );
        await c.query(
          'INSERT INTO membership_branches (tenant_id, membership_id, branch_id) VALUES ($1,$2,$3)',
          [t.tenantId, memId, t.branchId],
        );
      });
      const actorBase = {
        tenantId: t.tenantId,
        actorId: doctorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        actorBranchIds: [t.branchId],
      };

      const ch = await schedulingService.createChair({
        ...actorBase,
        branchId: t.branchId,
        chairLabel: 'Chair A',
        requestId: 'req-p2c-ch',
      });
      const p1 = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2c-p1-${crypto.randomUUID()}`,
        requestId: 'req-p2c-p1',
        fullName: 'Bikram Rai',
        gender: 'MALE',
        estimatedAgeValue: 35,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841666777',
        noEmailConfirmed: true,
      });
      const p2 = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2c-p2-${crypto.randomUUID()}`,
        requestId: 'req-p2c-p2',
        fullName: 'Nisha Lama',
        gender: 'FEMALE',
        estimatedAgeValue: 28,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841888999',
        noEmailConfirmed: true,
      });
      const p3 = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2c-p3-${crypto.randomUUID()}`,
        requestId: 'req-p2c-p3',
        fullName: 'Kiran Adhikari',
        gender: 'MALE',
        estimatedAgeValue: 42,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841000111',
        noEmailConfirmed: true,
      });

      // 1. SLOT_REQUESTED -> Acknowledge -> Read-Only GET -> Deliberate POST CONFIRM
      const futureStart = new Date(Date.now() + 48 * 3600_000).toISOString();
      const reqBooked = await schedulingService.bookAppointment({
        ...actorBase,
        branchId: t.branchId,
        patientId: p1.patientId,
        doctorId,
        dentalChairId: ch.chairId,
        procedureCode: 'SCALING',
        durationMinutes: 30,
        startAtUtc: futureStart,
        initialStatus: 'SLOT_REQUESTED',
        requestId: 'req-p2c-req1',
      });
      const apptId = reqBooked.appointments[0].appointmentId;

      const acked = await schedulingService.acknowledgeSlotRequest({
        ...actorBase,
        appointmentId: apptId,
        requestId: 'req-p2c-ack',
      });
      assert.equal(acked.confirmStatus, 'ACKNOWLEDGED_PENDING');
      assert.ok(acked.confirmToken);

      // GET inspect MUST NOT mutate confirm_status
      const inspected = await schedulingService.inspectConfirmationToken(acked.confirmToken);
      assert.equal(inspected.confirmStatus, 'ACKNOWLEDGED_PENDING');
      assert.equal(inspected.canAct, true);

      // Deliberate POST CONFIRM mutates state & is idempotent
      const confirmed = await schedulingService.actOnConfirmationToken({
        token: acked.confirmToken,
        action: 'CONFIRM',
      });
      assert.equal(confirmed.confirmStatus, 'CONFIRMED_BY_PATIENT');
      assert.equal(confirmed.alreadyConfirmed, false);

      const confirmedAgain = await schedulingService.actOnConfirmationToken({
        token: acked.confirmToken,
        action: 'CONFIRM',
      });
      assert.equal(confirmedAgain.alreadyConfirmed, true);

      // Attendance status updates independently of confirmation status
      const attUpdated = await schedulingService.updateAttendanceStatus({
        ...actorBase,
        appointmentId: apptId,
        attendanceStatus: 'ARRIVED',
        requestId: 'req-p2c-att',
      });
      assert.equal(attUpdated.attendanceStatus, 'ARRIVED');

      // 2. T-4h UNCONFIRMED_AT_RISK evaluation (never auto-cancels) -> Release -> Atomic Single-Winner Waitlist Blast
      const soonStart = new Date(Date.now() + 2 * 60_000).toISOString(); // T-2m also exercises minimum 5-minute token TTL
      const soonAppt = await schedulingService.bookAppointment({
        ...actorBase,
        branchId: t.branchId,
        patientId: p1.patientId,
        doctorId,
        dentalChairId: ch.chairId,
        procedureCode: 'FILLING',
        durationMinutes: 45,
        startAtUtc: soonStart,
        initialStatus: 'ACKNOWLEDGED_PENDING',
        requestId: 'req-p2c-soon',
      });
      const soonId = soonAppt.appointments[0].appointmentId;
      const staleToken = soonAppt.appointments[0].confirmToken;

      const evalRes = await schedulingService.evaluateConfirmationLeadTimes({
        ...actorBase,
        requestId: 'req-p2c-eval',
      });
      assert.equal(evalRes.deliveryStatus, 'QUEUED');
      assert.ok(evalRes.t24RemindersQueuedAppointmentIds.includes(soonId));
      assert.equal(evalRes.t24OutboxEventIds.length, 1);
      assert.ok(evalRes.t4AtRiskAppointmentIds.includes(soonId));

      const reminderEvent = await withTenant(runtimePool, t.tenantId, (c) => c.query(
        "SELECT payload_json FROM outbox_events WHERE tenant_id = $1 AND aggregate_id = $2 AND event_type = 'APPOINTMENT_T24_REMINDER_QUEUED'",
        [t.tenantId, soonId],
      ));
      const reminderToken = reminderEvent.rows[0].payload_json.confirmPath.slice('/confirm/'.length);
      assert.equal(reminderToken, staleToken, 'Reminder must preserve the original valid confirmation link');
      const reminderInspection = await schedulingService.inspectConfirmationToken(reminderToken);
      assert.equal(reminderInspection.canAct, true);

      // Verify T-24h reminder outbox event was persisted transactionally
      const remOutbox = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "SELECT event_type FROM outbox_events WHERE tenant_id = $1 AND aggregate_id = $2 AND event_type = 'APPOINTMENT_T24_REMINDER_QUEUED'",
          [t.tenantId, soonId],
        ),
      );
      assert.equal(remOutbox.rowCount, 1);

      // Release to waitlist -> invalidates stale confirm token & creates RESCHEDULE_FOLLOWUP
      const released = await schedulingService.releaseAppointmentToWaitlist({
        ...actorBase,
        appointmentId: soonId,
        reason: 'No answer on phone follow-up',
        requestId: 'req-p2c-rel',
      });
      assert.equal(released.confirmStatus, 'RELEASED_TO_WAITLIST');
      assert.ok(released.followUpEntryId);

      // Stale confirm link MUST be rejected with 410 Gone
      await assert.rejects(
        schedulingService.actOnConfirmationToken({ token: staleToken, action: 'CONFIRM' }),
        (err) => err?.getStatus?.() === 410,
      );

      // Add p2 and p3 to short-notice waitlist & blast slot recovery offers
      const w2 = await schedulingService.addWaitlistEntry({
        ...actorBase,
        branchId: t.branchId,
        patientId: p2.patientId,
        procedureLabel: 'Filling',
        desiredDurationMinutes: 45,
        requestId: 'req-p2c-w2',
      });
      const w3 = await schedulingService.addWaitlistEntry({
        ...actorBase,
        branchId: t.branchId,
        patientId: p3.patientId,
        procedureLabel: 'Filling',
        desiredDurationMinutes: 45,
        requestId: 'req-p2c-w3',
      });
      const blast = await schedulingService.blastWaitlistOffers({
        ...actorBase,
        releasedAppointmentId: soonId,
        waitlistEntryIds: [w2.waitlistEntryId, w3.waitlistEntryId],
        requestId: 'req-p2c-blast',
      });
      assert.equal(blast.deliveryStatus, 'QUEUED');
      assert.equal(blast.offersQueued, 2);

      // Verify transactional outbox events were queued for every waitlist offer
      const offerOutbox = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          "SELECT COUNT(*)::int AS cnt FROM outbox_events WHERE tenant_id = $1 AND event_type = 'WAITLIST_SLOT_OFFER_QUEUED'",
          [t.tenantId],
        ),
      );
      assert.equal(offerOutbox.rows[0].cnt, 2);

      // P1 end-to-end verification: consume queued T-24h reminder + waitlist blast outbox events
      // through handleSchedulingOutboxEvent -> NotificationsService dispatch -> outbox PROCESSED!
      const usageMeter = new UsageMeterService(dbService, auditService);
      const notificationsService = new NotificationsService(
        dbService,
        idempotencyService,
        outboxService,
        auditService,
        patientsService,
        usageMeter,
        entitlementsCache,
        new SesSandboxEmailAdapter(),
        new NepalSmsGatewayAdapter(),
      );
      const pendingSchedEvents = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `SELECT id, tenant_id, aggregate_type, aggregate_id, event_type, payload_json
             FROM outbox_events
            WHERE tenant_id = $1
              AND event_type IN ('APPOINTMENT_T24_REMINDER_QUEUED', 'WAITLIST_SLOT_OFFER_QUEUED')
              AND status = 'PENDING'`,
          [t.tenantId],
        ),
      );
      assert.equal(pendingSchedEvents.rowCount, 3, 'Expected 1 T-24h reminder + 2 waitlist offer outbox events');
      for (const ev of pendingSchedEvents.rows) {
        const consumed = await handleSchedulingOutboxEvent(adminPool, notificationsService, ev.event_type, {
          event_id: ev.id,
          tenant_id: ev.tenant_id,
          aggregate_type: ev.aggregate_type,
          aggregate_id: ev.aggregate_id,
          payload: ev.payload_json,
        });
        assert.equal(consumed.handled, true);
        assert.equal(consumed.duplicate, false);
        assert.ok(consumed.intentId, 'Consumer must create a real notification intent');
        assert.ok((consumed.dispatchedCount ?? 0) >= 1, 'Consumer must dispatch notification deliveries');

        // Re-delivery of same outbox event is idempotent
        const redelivered = await handleSchedulingOutboxEvent(adminPool, notificationsService, ev.event_type, {
          event_id: ev.id,
          tenant_id: ev.tenant_id,
          aggregate_type: ev.aggregate_type,
          aggregate_id: ev.aggregate_id,
          payload: ev.payload_json,
        });
        assert.equal(redelivered.duplicate, true);
      }

      const processedCountRes = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `SELECT COUNT(*)::int AS cnt FROM outbox_events
            WHERE tenant_id = $1
              AND event_type IN ('APPOINTMENT_T24_REMINDER_QUEUED', 'WAITLIST_SLOT_OFFER_QUEUED')
              AND status = 'PROCESSED'`,
          [t.tenantId],
        ),
      );
      assert.equal(processedCountRes.rows[0].cnt, 3, 'All 3 scheduling outbox events must be marked PROCESSED');

      const dispatchedDeliveriesRes = await withTenant(runtimePool, t.tenantId, (c) =>
        c.query(
          `SELECT COUNT(*)::int AS cnt
             FROM notification_channel_deliveries d
             JOIN notification_intents i ON i.tenant_id = d.tenant_id AND i.id = d.intent_id
            WHERE d.tenant_id = $1
              AND i.source_event_type IN ('APPOINTMENT_T24_REMINDER_QUEUED', 'WAITLIST_SLOT_OFFER_QUEUED')
              AND d.status IN ('PROVIDER_ACCEPTED', 'DELIVERED', 'SUPPRESSED')`,
          [t.tenantId],
        ),
      );
      assert.ok(dispatchedDeliveriesRes.rows[0].cnt >= 3, 'Dispatched notification deliveries must be persisted');

      // P2 verification: Waitlist claim MUST revalidate current chair activity & doctor leave before claiming!
      await schedulingService.updateChair({
        ...actorBase,
        chairId: ch.chairId,
        isActive: false,
        requestId: 'req-p2c-deact-ch',
      });
      await assert.rejects(
        schedulingService.claimWaitlistOffer(blast.offers[0].claimToken),
        (err) => err?.getStatus?.() === 409 && err?.getResponse?.()?.code === 'CHAIR_UNAVAILABLE',
      );
      await schedulingService.updateChair({
        ...actorBase,
        chairId: ch.chairId,
        isActive: true,
        requestId: 'req-p2c-react-ch',
      });

      // Concurrent first-click-wins claim (deadlock-free advisory lock before row locks):
      // EXACTLY ONE succeeds, the other gets 409 SLOT_ALREADY_CLAIMED (never 40P01 deadlock!)
      const [claimA, claimB] = await Promise.allSettled([
        schedulingService.claimWaitlistOffer(blast.offers[0].claimToken),
        schedulingService.claimWaitlistOffer(blast.offers[1].claimToken),
      ]);
      const fulfilled = [claimA, claimB].filter((r) => r.status === 'fulfilled');
      const rejected = [claimA, claimB].filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'Exactly one patient must win the atomic waitlist slot');
      assert.equal(rejected.length, 1, 'Second concurrent claim must lose atomically');
      assert.equal(rejected[0].reason?.getStatus?.(), 409);
      assert.equal(rejected[0].reason?.getResponse?.()?.code, 'SLOT_ALREADY_CLAIMED');
    } finally {
      await entitlementsCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });

  test('Phase 2 (US-P2-009 & US-P2-010 / AT-SCH-05): 5-Stage Patient Workflow Board, routine triage bypass, Pain Score >= 8 auto Emergency Priority pinning & manual override', async () => {
    const dbService = new DatabaseService();
    const auditService = new AuditService();
    const idempotencyService = new IdempotencyService();
    const outboxService = new OutboxService();
    const authService = new AuthService(dbService, auditService);
    const entitlementsCache = new EntitlementCacheService(dbService);
    const patientsService = new PatientsService(dbService, idempotencyService, auditService);
    const schedulingService = new SchedulingService(
      dbService,
      outboxService,
      auditService,
      authService,
      entitlementsCache,
    );

    try {
      const t = await provisionTenant('p2-workflow', 10);
      const doctorId = crypto.randomUUID();
      await adminPool.query(
        'INSERT INTO staff_accounts (id, tenant_id, email, password_hash, full_name) VALUES ($1,$2,$3,$4,$5)',
        [doctorId, t.tenantId, `dr3-${doctorId.slice(0, 8)}@everest.np`, 'hash', 'Dr. Anil Basnet'],
      );
      const memId = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, async (c) => {
        await c.query(
          'INSERT INTO staff_memberships (id, tenant_id, staff_account_id, is_active) VALUES ($1,$2,$3,true)',
          [memId, t.tenantId, doctorId],
        );
        await c.query(
          "INSERT INTO membership_roles (tenant_id, membership_id, role) VALUES ($1,$2,'RECEPTIONIST')",
          [t.tenantId, memId],
        );
        await c.query(
          'INSERT INTO membership_branches (tenant_id, membership_id, branch_id) VALUES ($1,$2,$3)',
          [t.tenantId, memId, t.branchId],
        );
      });
      const actorBase = {
        tenantId: t.tenantId,
        actorId: doctorId,
        actorRole: 'CLINIC_OWNER_ADMIN',
        actorBranchIds: [t.branchId],
      };

      const ch = await schedulingService.createChair({
        ...actorBase,
        branchId: t.branchId,
        chairLabel: 'Chair 1',
        requestId: 'req-p2w-ch',
      });
      const pNormal = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2w-p1-${crypto.randomUUID()}`,
        requestId: 'req-p2w-p1',
        fullName: 'Routine Patient',
        gender: 'MALE',
        estimatedAgeValue: 25,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841111222',
        noEmailConfirmed: true,
      });
      const pEmergency = await patientsService.registerPatient({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorId: doctorId,
        actorRole: 'RECEPTIONIST',
        idempotencyKey: `idem-p2w-p2-${crypto.randomUUID()}`,
        requestId: 'req-p2w-p2',
        fullName: 'Emergency Pain Patient',
        gender: 'FEMALE',
        estimatedAgeValue: 40,
        estimatedAgeUnit: 'YEARS',
        phonePrimary: '9841333444',
        noEmailConfirmed: true,
      });

      // 1. Check in routine patient with bypassTriage=true -> lands directly in WAITING
      const a1 = await schedulingService.checkInArrival({
        ...actorBase,
        branchId: t.branchId,
        patientId: pNormal.patientId,
        painScore: 2,
        bypassTriage: true,
        requestId: 'req-p2w-a1',
      });
      assert.equal(a1.stage, 'WAITING');
      assert.equal(a1.priorityFlag, false);

      // 2. Check in severe pain patient (painScore = 9 >= 8) -> auto priorityFlag = true and pinned FIRST on board
      const a2 = await schedulingService.checkInArrival({
        ...actorBase,
        branchId: t.branchId,
        patientId: pEmergency.patientId,
        painScore: 9,
        chiefComplaint: 'Acute abscess pain',
        bypassTriage: true,
        requestId: 'req-p2w-a2',
      });
      assert.equal(a2.priorityFlag, true);

      const board = await schedulingService.listWorkflowBoard({
        tenantId: t.tenantId,
        branchId: t.branchId,
        actorBranchIds: [t.branchId],
      });
      assert.equal(board.arrivals.length, 2);
      // Emergency patient MUST be pinned at index 0 ahead of earlier token!
      assert.equal(board.arrivals[0].arrivalId, a2.arrivalId);
      assert.equal(board.arrivals[0].priorityFlag, true);
      assert.equal(board.arrivals[0].painScore, 9);

      // 3. Cross-branch / wrong-patient check-in security guard (P1 fix)
      const branch2Id = crypto.randomUUID();
      await withTenant(runtimePool, t.tenantId, (c) =>
        c.query('INSERT INTO branches (id, tenant_id, legal_entity_id, name, code) VALUES ($1,$2,$3,$4,$5)', [
          branch2Id,
          t.tenantId,
          t.legalEntityId,
          'Other Branch',
          'OTH',
        ]),
      );
      const chB2 = await schedulingService.createChair({
        ...actorBase,
        actorBranchIds: [t.branchId, branch2Id],
        branchId: branch2Id,
        chairLabel: 'Chair B2',
        requestId: 'req-p2w-chb2',
      });
      const apptB2 = await schedulingService.bookAppointment({
        ...actorBase,
        actorBranchIds: [t.branchId, branch2Id],
        branchId: branch2Id,
        patientId: pNormal.patientId,
        doctorId,
        dentalChairId: chB2.chairId,
        procedureCode: 'CONSULT',
        durationMinutes: 15,
        startAtUtc: '2026-07-16T04:15:00.000Z',
        initialStatus: 'ACKNOWLEDGED_PENDING',
        requestId: 'req-p2w-apptb2',
      });
      // Attempting to check in Branch 2's appointment from Branch 1 MUST fail with 403 APPOINTMENT_BRANCH_MISMATCH
      await assert.rejects(
        schedulingService.checkInArrival({
          ...actorBase,
          branchId: t.branchId,
          patientId: pNormal.patientId,
          appointmentId: apptB2.appointments[0].appointmentId,
          requestId: 'req-p2w-xbranch',
        }),
        (err) => err?.getStatus?.() === 403 && err?.getResponse?.()?.code === 'APPOINTMENT_BRANCH_MISMATCH',
      );
      // Attempting to check in with wrong patient MUST fail with 400 APPOINTMENT_PATIENT_MISMATCH
      await assert.rejects(
        schedulingService.checkInArrival({
          ...actorBase,
          actorBranchIds: [t.branchId, branch2Id],
          branchId: branch2Id,
          patientId: pEmergency.patientId,
          appointmentId: apptB2.appointments[0].appointmentId,
          requestId: 'req-p2w-xpatient',
        }),
        (err) => err?.getStatus?.() === 400 && err?.getResponse?.()?.code === 'APPOINTMENT_PATIENT_MISMATCH',
      );

      // 4. Stage transitions: WAITING -> IN_CHAIR -> READY_FOR_CHECKOUT -> CHECKED_OUT
      const inChair = await schedulingService.transitionWorkflowStage({
        ...actorBase,
        arrivalId: a2.arrivalId,
        nextStage: 'IN_CHAIR',
        assignedDoctorId: doctorId,
        assignedChairId: ch.chairId,
        requestId: 'req-p2w-chair',
      });
      assert.equal(inChair.stage, 'IN_CHAIR');

      const ready = await schedulingService.transitionWorkflowStage({
        ...actorBase,
        arrivalId: a2.arrivalId,
        nextStage: 'READY_FOR_CHECKOUT',
        requestId: 'req-p2w-ready',
      });
      assert.equal(ready.stage, 'READY_FOR_CHECKOUT');

      const done = await schedulingService.transitionWorkflowStage({
        ...actorBase,
        arrivalId: a2.arrivalId,
        nextStage: 'CHECKED_OUT',
        requestId: 'req-p2w-done',
      });
      assert.equal(done.stage, 'CHECKED_OUT');
    } finally {
      await entitlementsCache.onModuleDestroy();
      await dbService.onModuleDestroy();
    }
  });
}
