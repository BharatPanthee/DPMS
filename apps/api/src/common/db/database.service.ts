import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

/**
 * Authoritative PostgreSQL 16 access layer (TRD.md §3 & ADR-04).
 *
 * Tenant-scoped commands MUST execute inside `withTenantTransaction` so `app.tenant_id`
 * is bound transaction-locally via parameterized `set_config(..., true)` on the exact PoolClient.
 */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly runtimePool: Pool;
  private readonly platformPool: Pool;

  constructor() {
    const runtimeUrl = process.env.DATABASE_URL || 'postgres://dpms_runtime@localhost:5432/dpms';
    const platformUrl = process.env.DATABASE_ADMIN_URL || runtimeUrl;

    this.runtimePool = new Pool({ connectionString: runtimeUrl, max: 20 });
    this.platformPool = new Pool({ connectionString: platformUrl, max: 5 });
  }

  async withTenantTransaction<T>(tenantId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.runtimePool.connect();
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

  async withPlatformTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.platformPool.connect();
    try {
      await client.query('BEGIN');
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

  async ping(): Promise<boolean> {
    const res = await this.runtimePool.query('SELECT 1 AS ok');
    return res.rowCount === 1;
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([this.runtimePool.end(), this.platformPool.end()]);
  }
}
