import {
  BadRequestException,
  ConflictException,
  Controller,
  ForbiddenException,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import { DatabaseService } from '../../common/db/database.service';
import {
  AuthenticatedRequest,
  RequireFeature,
  RequireMfa,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import { OutboxService } from '../../common/outbox/outbox.service';
import { AuditService } from '../audit/audit.service';

/**
 * Clinic staff membership activation & deactivation (TRD.md §5 / FR-PLAT-01).
 * Relies on both serialized DB license-row locking and last-owner protection triggers.
 */
@Controller('staff')
@RequireRoles('CLINIC_OWNER_ADMIN')
@RequireMfa()
export class StaffController {
  constructor(
    private readonly db: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
  ) {}

  @Post(':membershipId/activate')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async activate(@Param('membershipId') membershipId: string, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const requestId = req.id || 'req-unknown';

    try {
      const updated = await this.db.withTenantTransaction(tenantId, async (client) => {
        const res = await client.query(
          `UPDATE staff_memberships
              SET is_active = TRUE,
                  activated_at_utc = now(),
                  deactivated_at_utc = NULL,
                  version = version + 1
            WHERE tenant_id = $1 AND id = $2
            RETURNING id, is_active, version`,
          [tenantId, membershipId],
        );
        if (res.rowCount === 0) {
          throw new BadRequestException({ code: 'MEMBERSHIP_NOT_FOUND', message: 'Staff membership not found.' });
        }

        await this.audit.record(client, {
          tenantId,
          actorId: req.principal?.principalId ?? null,
          actorRole: 'CLINIC_OWNER_ADMIN',
          requestId,
          entityType: 'staff_membership',
          entityId: membershipId,
          operation: 'ACTIVATE_STAFF',
        });

        return res.rows[0];
      });
      return { data: updated, meta: { request_id: requestId }, error: null };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SEAT_QUOTA_EXCEEDED') || msg.includes('ROLE_SEAT_QUOTA_EXCEEDED') || msg.includes('ROLE_DISALLOWED_BY_LICENSE')) {
        throw new ForbiddenException({
          code: 'SEAT_LICENSE_LIMIT_REACHED',
          message: msg,
        });
      }
      throw err;
    }
  }

  @Post(':membershipId/deactivate')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'IN_PROGRESS_COMPLETION')
  async deactivate(@Param('membershipId') membershipId: string, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const requestId = req.id || 'req-unknown';

    try {
      const updated = await this.db.withTenantTransaction(tenantId, async (client) => {
        const res = await client.query(
          `UPDATE staff_memberships
              SET is_active = FALSE,
                  deactivated_at_utc = now(),
                  revocation_version = revocation_version + 1,
                  version = version + 1
            WHERE tenant_id = $1 AND id = $2
            RETURNING id, is_active, revocation_version, version`,
          [tenantId, membershipId],
        );
        if (res.rowCount === 0) {
          throw new BadRequestException({ code: 'MEMBERSHIP_NOT_FOUND', message: 'Staff membership not found.' });
        }

        await this.audit.record(client, {
          tenantId,
          actorId: req.principal?.principalId ?? null,
          actorRole: 'CLINIC_OWNER_ADMIN',
          requestId,
          entityType: 'staff_membership',
          entityId: membershipId,
          operation: 'DEACTIVATE_STAFF',
        });

        await this.outbox.append(client, {
          tenantId,
          aggregateType: 'staff_membership',
          aggregateId: membershipId,
          aggregateVersion: Number(res.rows[0].version),
          eventType: 'membership.revoked',
          payload: { revocationVersion: Number(res.rows[0].revocation_version) },
        });

        return res.rows[0];
      });
      return { data: updated, meta: { request_id: requestId }, error: null };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('LAST_OWNER_CANNOT_DEACTIVATE')) {
        throw new ConflictException({
          code: 'LAST_OWNER_CANNOT_DEACTIVATE',
          message: 'Cannot deactivate the last active CLINIC_OWNER_ADMIN; assign another active owner first.',
        });
      }
      throw err;
    }
  }
}
