import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import { LICENSE_STATUSES, StaffRole } from '@dpms/shared';
import { DatabaseService } from '../../common/db/database.service';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';
import {
  AuthenticatedRequest,
  RequireMfa,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import { OutboxService } from '../../common/outbox/outbox.service';
import { AuditService } from '../audit/audit.service';
import { hashPassword } from '../auth/crypto.util';
import { UsageMeterService } from '../usage/usage-meter.service';
import { validateLicenseQuotaDowngrade } from './license-downgrade.validator';

const provisionTenantSchema = z.object({
  slug: z.string().regex(/^[a-z0-9-]{3,64}$/),
  name: z.string().min(2).max(160),
  legalName: z.string().min(2).max(200),
  initialBranchName: z.string().min(2).max(140).default('Main Branch'),
  initialBranchCode: z.string().regex(/^[A-Z0-9_-]{2,24}$/).default('MAIN'),
  planTier: z.enum(['CLINIC_STARTER', 'POLYCLINIC_PRO', 'ENTERPRISE_CUSTOM']).default('CLINIC_STARTER'),
  maxActiveUsers: z.number().int().min(1).max(250),
  roleSeatLimits: z.record(z.enum(['CLINIC_OWNER_ADMIN', 'DENTIST_SPECIALIST', 'HYGIENIST', 'RECEPTIONIST']), z.number().int().min(0)).nullable().optional(),
  maxBranches: z.number().int().min(1).max(50).default(1),
  maxDentalChairs: z.number().int().min(1).max(100).default(2),
  maxExternalLabPartners: z.number().int().min(0).max(50).default(2),
  storageQuotaGb: z.number().int().min(1).max(10_000).default(25),
  monthlySmsCredits: z.number().int().min(0).max(1_000_000).default(1000),
  featureFlags: z.record(z.string(), z.boolean()).default({ FEAT_CORE_PMS_5WAY_LOOKUP: true }),
  initialOwner: z
    .object({
      fullName: z.string().min(2).max(160),
      email: z.string().email().max(160),
      password: z.string().min(10).max(128),
    })
    .optional(),
});

const updateLicenseSchema = z.object({
  licenseStatus: z.enum(LICENSE_STATUSES).optional(),
  maxActiveUsers: z.number().int().min(1).max(250).optional(),
  roleSeatLimits: z.record(z.enum(['CLINIC_OWNER_ADMIN', 'DENTIST_SPECIALIST', 'HYGIENIST', 'RECEPTIONIST']), z.number().int().min(0)).nullable().optional(),
  maxBranches: z.number().int().min(1).max(50).optional(),
  maxDentalChairs: z.number().int().min(1).max(100).optional(),
  storageQuotaGb: z.number().int().min(1).max(10_000).optional(),
  monthlySmsCredits: z.number().int().min(0).max(1_000_000).optional(),
  featureFlags: z.record(z.string(), z.boolean()).optional(),
  reason: z.string().min(3).max(500),
});

/**
 * Platform Control Plane endpoints (TRD.md §5 / FR-PLAT-01 & FR-PLAT-03).
 * Strictly limited to MFA-verified SAAS_SUPER_ADMIN principals.
 */
@Controller('platform/tenants')
@RequireRoles('SAAS_SUPER_ADMIN')
@RequireMfa()
export class PlatformController {
  constructor(
    private readonly db: DatabaseService,
    private readonly entitlementCache: EntitlementCacheService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly usageMeters: UsageMeterService,
  ) {}

  @Get()
  async listTenants(@Req() req: AuthenticatedRequest) {
    const rows = await this.db.withPlatformTransaction(async (client) => {
      const res = await client.query(
        `SELECT t.id, t.slug, t.name, t.created_at_utc,
                tl.plan_tier, tl.license_status, tl.license_version,
                tl.max_active_users, tl.max_branches, tl.max_dental_chairs,
                tl.storage_quota_gb, tl.monthly_sms_credits, tl.feature_flags
           FROM tenants t
           JOIN tenant_licenses tl ON tl.tenant_id = t.id
          ORDER BY t.created_at_utc DESC
          LIMIT 100`,
      );
      return res.rows.map((r) => ({
        tenantId: r.id as string,
        slug: r.slug as string,
        name: r.name as string,
        createdAtUtc: new Date(r.created_at_utc).toISOString(),
        planTier: r.plan_tier as string,
        licenseStatus: r.license_status as string,
        licenseVersion: Number(r.license_version),
        maxActiveUsers: Number(r.max_active_users),
        maxBranches: Number(r.max_branches),
        maxDentalChairs: Number(r.max_dental_chairs),
        storageQuotaGb: Number(r.storage_quota_gb),
        monthlySmsCredits: Number(r.monthly_sms_credits),
        featureFlags: (r.feature_flags || {}) as Record<string, boolean>,
      }));
    });
    return { data: { tenants: rows }, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  @Get(':id/license')
  async getLicense(@Param('id') tenantId: string, @Req() req: AuthenticatedRequest) {
    const ent = await this.entitlementCache.getEntitlements(tenantId);
    if (!ent) {
      throw new NotFoundException({ code: 'TENANT_NOT_FOUND', message: 'Tenant license not found.' });
    }
    return { data: ent, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  @Get(':id/usage')
  async getTenantUsage(@Param('id') tenantId: string, @Req() req: AuthenticatedRequest) {
    const summary = await this.usageMeters.getTenantUsageSummary(tenantId);
    return { data: summary, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  @Post()
  async provisionTenant(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const parsed = provisionTenantSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid tenant provisioning payload.',
        details: parsed.error.flatten(),
      });
    }
    const dto = parsed.data;
    const requestId = req.id || 'req-unknown';

    const ownerPasswordHash = dto.initialOwner ? await hashPassword(dto.initialOwner.password) : null;

    let created: {
      tenantId: string;
      slug: string;
      legalEntityId: string;
      initialBranchId: string;
      ownerAccountId: string | null;
      ownerEmail: string | null;
    };

    try {
      created = await this.db.withPlatformTransaction(async (client) => {
        const tenantRes = await client.query(
          'INSERT INTO tenants (slug, name) VALUES ($1, $2) RETURNING id, slug, name, created_at_utc',
          [dto.slug, dto.name],
        );
        const tenantId = tenantRes.rows[0].id as string;

        await client.query(
          `INSERT INTO tenant_licenses
             (tenant_id, plan_tier, max_active_users, role_seat_limits, max_branches,
              max_dental_chairs, max_external_lab_partners, storage_quota_gb, monthly_sms_credits, feature_flags)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            tenantId,
            dto.planTier,
            dto.maxActiveUsers,
            dto.roleSeatLimits ? JSON.stringify(dto.roleSeatLimits) : null,
            dto.maxBranches,
            dto.maxDentalChairs,
            dto.maxExternalLabPartners,
            dto.storageQuotaGb,
            dto.monthlySmsCredits,
            JSON.stringify({ FEAT_CORE_PMS_5WAY_LOOKUP: true, ...dto.featureFlags }),
          ],
        );

        await client.query(
          `INSERT INTO license_versions (tenant_id, license_version, snapshot_json, reason)
           VALUES ($1, 1, $2, 'Initial tenant provisioning')`,
          [
            tenantId,
            JSON.stringify({
              ...dto,
              initialOwner: dto.initialOwner ? { email: dto.initialOwner.email, fullName: dto.initialOwner.fullName } : undefined,
            }),
          ],
        );

        // Set transaction-local tenant context to seed legal entity, initial branch, optional owner & audit
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
        const leRes = await client.query(
          'INSERT INTO legal_entities (tenant_id, legal_name) VALUES ($1, $2) RETURNING id',
          [tenantId, dto.legalName],
        );
        const branchRes = await client.query(
          `INSERT INTO branches (tenant_id, legal_entity_id, name, code)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [tenantId, leRes.rows[0].id, dto.initialBranchName, dto.initialBranchCode],
        );
        const initialBranchId = branchRes.rows[0].id as string;

        let ownerAccountId: string | null = null;
        if (dto.initialOwner && ownerPasswordHash) {
          const accRes = await client.query(
            `INSERT INTO staff_accounts (tenant_id, email, full_name, password_hash, mfa_enabled)
             VALUES ($1, $2, $3, $4, FALSE) RETURNING id`,
            [tenantId, dto.initialOwner.email.toLowerCase(), dto.initialOwner.fullName, ownerPasswordHash],
          );
          ownerAccountId = accRes.rows[0].id as string;
          const memRes = await client.query(
            `INSERT INTO staff_memberships (tenant_id, staff_account_id, is_active)
             VALUES ($1, $2, TRUE) RETURNING id`,
            [tenantId, ownerAccountId],
          );
          const membershipId = memRes.rows[0].id as string;
          await client.query(
            `INSERT INTO membership_roles (tenant_id, membership_id, role)
             VALUES ($1, $2, 'CLINIC_OWNER_ADMIN')`,
            [tenantId, membershipId],
          );
          await client.query(
            `INSERT INTO membership_branches (tenant_id, membership_id, branch_id)
             VALUES ($1, $2, $3)`,
            [tenantId, membershipId, initialBranchId],
          );
        }

        await this.audit.record(client, {
          tenantId,
          actorId: req.principal?.principalId ?? null,
          actorRole: 'SAAS_SUPER_ADMIN',
          requestId,
          entityType: 'tenant',
          entityId: tenantId,
          operation: 'PROVISION_TENANT',
          change: {
            planTier: dto.planTier,
            maxActiveUsers: dto.maxActiveUsers,
            storageQuotaGb: dto.storageQuotaGb,
            monthlySmsCredits: dto.monthlySmsCredits,
            initialOwnerBootstrapped: Boolean(ownerAccountId),
          },
        });

        await this.outbox.append(client, {
          tenantId,
          aggregateType: 'tenant_license',
          aggregateId: tenantId,
          aggregateVersion: 1,
          eventType: 'entitlement.changed',
          payload: { licenseVersion: 1, planTier: dto.planTier },
        });

        return {
          tenantId,
          slug: dto.slug,
          legalEntityId: leRes.rows[0].id as string,
          initialBranchId,
          ownerAccountId,
          ownerEmail: dto.initialOwner?.email.toLowerCase() ?? null,
        };
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw new ConflictException({
          code: 'TENANT_SLUG_TAKEN',
          message: `Clinic slug "${dto.slug}" is already registered.`,
        });
      }
      throw err;
    }

    await this.entitlementCache.invalidate(created.tenantId, 1);
    return { data: created, meta: { request_id: requestId }, error: null };
  }

  @Patch(':id/license')
  async updateLicense(
    @Param('id') tenantId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const parsed = updateLicenseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid license update payload.',
        details: parsed.error.flatten(),
      });
    }
    const dto = parsed.data;
    const requestId = req.id || 'req-unknown';

    const updated = await this.db.withPlatformTransaction(async (client) => {
      const cur = await client.query(
        'SELECT * FROM tenant_licenses WHERE tenant_id = $1 FOR UPDATE',
        [tenantId],
      );
      if (cur.rowCount === 0) {
        throw new BadRequestException({ code: 'TENANT_NOT_FOUND', message: 'Tenant license not found.' });
      }
      const row = cur.rows[0];
      const nextVersion = Number(row.license_version) + 1;

      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);

      // FR-PLAT-03: Validate ALL changed quotas (staff seats, per-role caps, branches, dental chairs)
      // inside the locked tenant_licenses transaction.
      const nextMaxUsers = dto.maxActiveUsers ?? Number(row.max_active_users);
      const nextFlags = dto.featureFlags
        ? { ...(row.feature_flags || {}), ...dto.featureFlags }
        : row.feature_flags;
      const nextStatus = dto.licenseStatus ?? row.license_status;
      const nextRoleCaps = dto.roleSeatLimits !== undefined ? dto.roleSeatLimits : row.role_seat_limits;
      const nextMaxBranches = dto.maxBranches ?? Number(row.max_branches);
      const nextMaxChairs = dto.maxDentalChairs ?? Number(row.max_dental_chairs);
      const nextStorageQuotaGb = dto.storageQuotaGb ?? Number(row.storage_quota_gb);
      const nextMonthlySmsCredits = dto.monthlySmsCredits ?? Number(row.monthly_sms_credits);

      const [activeUsersRes, activeBranchesRes, activeChairsRes, activeRolesRes] = await Promise.all([
        client.query(
          'SELECT COUNT(*)::int AS cnt FROM staff_memberships WHERE tenant_id = $1 AND is_active = TRUE',
          [tenantId],
        ),
        client.query(
          'SELECT COUNT(*)::int AS cnt FROM branches WHERE tenant_id = $1 AND is_active = TRUE',
          [tenantId],
        ),
        client.query(
          'SELECT COUNT(*)::int AS cnt FROM dental_chairs WHERE tenant_id = $1 AND is_active = TRUE',
          [tenantId],
        ),
        client.query(
          `SELECT mr.role, COUNT(DISTINCT sm.id)::int AS cnt
             FROM staff_memberships sm
             JOIN membership_roles mr
               ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
            WHERE sm.tenant_id = $1 AND sm.is_active = TRUE
            GROUP BY mr.role`,
          [tenantId],
        ),
      ]);

      const activeRoleCounts: Partial<Record<StaffRole, number>> = {};
      for (const r of activeRolesRes.rows) {
        activeRoleCounts[r.role as StaffRole] = Number(r.cnt);
      }

      const violations = validateLicenseQuotaDowngrade(
        {
          activeStaffCount: Number(activeUsersRes.rows[0].cnt),
          activeBranchesCount: Number(activeBranchesRes.rows[0].cnt),
          activeChairsCount: Number(activeChairsRes.rows[0].cnt),
          activeRoleCounts,
        },
        {
          maxActiveUsers: nextMaxUsers,
          maxBranches: nextMaxBranches,
          maxDentalChairs: nextMaxChairs,
          roleSeatLimits: nextRoleCaps,
        },
      );

      if (violations.length > 0) {
        throw new BadRequestException({
          code: 'QUOTA_BELOW_ACTIVE_USAGE',
          message: violations.map((v) => v.message).join(' '),
          details: { violations },
        });
      }

      await client.query(
        `UPDATE tenant_licenses
            SET license_status = $2,
                license_version = $3,
                max_active_users = $4,
                role_seat_limits = $5,
                max_branches = $6,
                max_dental_chairs = $7,
                storage_quota_gb = $8,
                monthly_sms_credits = $9,
                feature_flags = $10,
                updated_at_utc = now()
          WHERE tenant_id = $1`,
        [
          tenantId,
          nextStatus,
          nextVersion,
          nextMaxUsers,
          nextRoleCaps ? JSON.stringify(nextRoleCaps) : null,
          nextMaxBranches,
          nextMaxChairs,
          nextStorageQuotaGb,
          nextMonthlySmsCredits,
          JSON.stringify(nextFlags),
        ],
      );

      await client.query(
        `INSERT INTO license_versions (tenant_id, license_version, snapshot_json, reason)
         VALUES ($1, $2, $3, $4)`,
        [
          tenantId,
          nextVersion,
          JSON.stringify({
            nextStatus,
            nextMaxUsers,
            nextRoleCaps,
            nextMaxBranches,
            nextMaxChairs,
            nextStorageQuotaGb,
            nextMonthlySmsCredits,
            nextFlags,
          }),
          dto.reason,
        ],
      );

      await this.audit.record(client, {
        tenantId,
        actorId: req.principal?.principalId ?? null,
        actorRole: 'SAAS_SUPER_ADMIN',
        requestId,
        entityType: 'tenant_license',
        entityId: tenantId,
        operation: 'UPDATE_LICENSE',
        change: { fromVersion: row.license_version, toVersion: nextVersion, reason: dto.reason },
      });

      await this.outbox.append(client, {
        tenantId,
        aggregateType: 'tenant_license',
        aggregateId: tenantId,
        aggregateVersion: nextVersion,
        eventType: 'entitlement.changed',
        payload: { licenseVersion: nextVersion, licenseStatus: nextStatus },
      });

      return { tenantId, licenseVersion: nextVersion, licenseStatus: nextStatus };
    });

    await this.entitlementCache.invalidate(tenantId, updated.licenseVersion);
    return { data: updated, meta: { request_id: requestId }, error: null };
  }
}
