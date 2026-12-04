import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { TenantEntitlements } from '@dpms/shared';
import { DatabaseService } from '../db/database.service';

export const ENTITLEMENT_INVALIDATION_CHANNEL = 'dpms:entitlements:invalidated';

/**
 * Redis-accelerated entitlement cache with PostgreSQL authoritative fallback (ADR-04 / NFR-05).
 */
@Injectable()
export class EntitlementCacheService implements OnModuleDestroy {
  private readonly redis: Redis;
  private readonly ttlSeconds = 60;

  constructor(private readonly db: DatabaseService) {
    this.redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
    });
  }

  private cacheKey(tenantId: string): string {
    return `tenant:entitlements:${tenantId}`;
  }

  async getEntitlements(tenantId: string): Promise<TenantEntitlements | null> {
    try {
      const cached = await this.redis.get(this.cacheKey(tenantId));
      if (cached) {
        return JSON.parse(cached) as TenantEntitlements;
      }
    } catch {
      // Redis is acceleration only (ADR-04); fall through cleanly to PostgreSQL authority
    }

    const authoritative = await this.loadFromDatabase(tenantId);
    if (authoritative) {
      await this.cacheEntitlements(authoritative);
    }
    return authoritative;
  }

  async invalidate(tenantId: string, licenseVersion: number): Promise<TenantEntitlements | null> {
    try {
      await this.redis.del(this.cacheKey(tenantId));
    } catch {
      // Non-fatal: DB remains authoritative
    }

    // Warm-refresh cache immediately so active reads converge within < 1s without thundering herd
    const refreshed = await this.loadFromDatabase(tenantId);
    if (refreshed) {
      await this.cacheEntitlements(refreshed);
    }

    try {
      await this.redis.publish(
        ENTITLEMENT_INVALIDATION_CHANNEL,
        JSON.stringify({
          tenantId,
          licenseVersion: refreshed?.licenseVersion ?? licenseVersion,
          invalidatedAt: new Date().toISOString(),
        }),
      );
    } catch {
      // Non-fatal: TTL + DB authority guarantees convergence
    }
    return refreshed;
  }

  async ping(): Promise<boolean> {
    try {
      const pong = await this.redis.ping();
      return pong === 'PONG';
    } catch {
      return false;
    }
  }

  private async cacheEntitlements(entitlements: TenantEntitlements): Promise<void> {
    try {
      await this.redis.set(
        this.cacheKey(entitlements.tenantId),
        JSON.stringify(entitlements),
        'EX',
        this.ttlSeconds,
      );
    } catch {
      // Non-fatal cache write failure
    }
  }

  private async loadFromDatabase(tenantId: string): Promise<TenantEntitlements | null> {
    return this.db.withPlatformTransaction(async (client) => {
      const res = await client.query(
        `SELECT tenant_id, license_status, license_version, max_active_users, role_seat_limits,
                max_branches, max_dental_chairs, max_external_lab_partners,
                storage_quota_gb, monthly_sms_credits, feature_flags
           FROM tenant_licenses
          WHERE tenant_id = $1`,
        [tenantId],
      );
      if (res.rowCount === 0) return null;
      const r = res.rows[0];
      return {
        tenantId: r.tenant_id,
        licenseStatus: r.license_status,
        licenseVersion: Number(r.license_version),
        maxActiveUsers: Number(r.max_active_users),
        roleSeatLimits: r.role_seat_limits,
        maxBranches: Number(r.max_branches),
        maxDentalChairs: Number(r.max_dental_chairs),
        maxExternalLabPartners: Number(r.max_external_lab_partners),
        storageQuotaGb: Number(r.storage_quota_gb),
        monthlySmsCredits: Number(r.monthly_sms_credits),
        featureFlags: r.feature_flags || {},
      };
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.quit().catch(() => {});
  }
}
