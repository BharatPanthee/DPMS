/**
 * Live PostgreSQL 16 R0 Foundation Integration Tests (AT-PLAT-01 & AT-PLAT-02).
 *
 * Requires:
 *   DATABASE_ADMIN_URL (migration/control-plane owner)
 *   DATABASE_URL       (non-owner dpms_runtime role with NOBYPASSRLS)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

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

    await adminPool.query('INSERT INTO tenants (id, slug, name) VALUES ($1, $2, $3)', [
      tenantId,
      `${slug}-${tenantId.slice(0, 8)}`,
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
    return { tenantId, legalEntityId, branchId };
  }

  test.after(async () => {
    await adminPool.end();
    await runtimePool.end();
  });

  test('AT-PLAT-02: Non-owner RLS and composite FKs isolate Tenant A from Tenant B', async () => {
    const a = await provisionTenant('rls-a', 5);
    const b = await provisionTenant('rls-b', 5);

    // Without app.tenant_id set, runtime sees 0 rows
    const noCtx = await runtimePool.query('SELECT id FROM branches WHERE id IN ($1, $2)', [a.branchId, b.branchId]);
    assert.equal(noCtx.rowCount, 0);

    // Tenant A cannot read Tenant B's branch
    const aReadB = await withTenant(runtimePool, a.tenantId, (c) =>
      c.query('SELECT id FROM branches WHERE id = $1', [b.branchId]),
    );
    assert.equal(aReadB.rowCount, 0);

    // Tenant A cannot insert a dental chair referencing Tenant B's branch (composite FK + RLS)
    await assert.rejects(
      withTenant(runtimePool, a.tenantId, (c) =>
        c.query(
          'INSERT INTO dental_chairs (tenant_id, branch_id, chair_label) VALUES ($1, $2, $3)',
          [a.tenantId, b.branchId, 'Chair-Illegal'],
        ),
      ),
    );
  });

  test('AT-PLAT-01: Concurrent activations for 1 remaining seat allow exactly 1 winner & last-owner guard holds', async () => {
    const t = await provisionTenant('race', 2);

    // Create 1 active owner + 2 inactive staff accounts
    const ids = await withTenant(runtimePool, t.tenantId, async (c) => {
      const mkStaff = async (email, active, role) => {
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
      };
      const owner = await mkStaff('owner@clinic.np', true, 'CLINIC_OWNER_ADMIN');
      const r1 = await mkStaff('rec1@clinic.np', false, 'RECEPTIONIST');
      const r2 = await mkStaff('rec2@clinic.np', false, 'RECEPTIONIST');
      return { owner, r1, r2 };
    });

    // Race two concurrent activations for the single remaining seat (max_active_users = 2)
    const outcomes = await Promise.allSettled([
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE staff_memberships SET is_active = TRUE WHERE id = $1', [ids.r1]),
      ),
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE staff_memberships SET is_active = TRUE WHERE id = $1', [ids.r2]),
      ),
    ]);

    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1, 'Exactly one concurrent seat activation must succeed');
    assert.equal(rejected.length, 1, 'Exactly one concurrent seat activation must fail');
    assert.match(String(rejected[0].reason), /SEAT_QUOTA_EXCEEDED/);

    // Last owner cannot be deactivated
    await assert.rejects(
      withTenant(runtimePool, t.tenantId, (c) =>
        c.query('UPDATE staff_memberships SET is_active = FALSE WHERE id = $1', [ids.owner]),
      ),
      /LAST_OWNER_CANNOT_DEACTIVATE/,
    );
  });

  test('AT-PLAT-01: Per-Role Seat Cap mode permits 2 RECEPTIONISTs when configured and rejects omitted role', async () => {
    const t = await provisionTenant('rolecap', 5, {
      CLINIC_OWNER_ADMIN: 1,
      RECEPTIONIST: 2,
      DENTIST_SPECIALIST: 2,
    });

    await withTenant(runtimePool, t.tenantId, async (c) => {
      const addActive = async (email, role) => {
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
      };

      await addActive('r1@clinic.np', 'RECEPTIONIST');
      await addActive('r2@clinic.np', 'RECEPTIONIST');
      await assert.rejects(addActive('r3@clinic.np', 'RECEPTIONIST'), /ROLE_SEAT_QUOTA_EXCEEDED/);
      await assert.rejects(addActive('h1@clinic.np', 'HYGIENIST'), /ROLE_DISALLOWED_BY_LICENSE/);
    });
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
}
