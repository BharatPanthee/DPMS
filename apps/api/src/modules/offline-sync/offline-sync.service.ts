import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseService } from '../../common/db/database.service';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { AuditService } from '../audit/audit.service';

/**
 * Server-Authoritative Offline Workstation Binding, Lease Issuance & Idempotent Command Replay
 * (FR-PLAT-05 / SECURITY-AND-OFFLINE.md §§4–7 / US-P0-011 / #18).
 */

export const ONLINE_ONLY_SERVER_OPERATIONS = new Set<string>([
  'FINALIZE_INVOICE',
  'ISSUE_CREDIT_NOTE',
  'RECORD_REFUND',
  'SIGN_PRESCRIPTION',
  'SIGN_ENCOUNTER',
  'SIGN_CONSENT',
  'BOOK_APPOINTMENT',
  'CLAIM_WAITLIST_OFFER',
  'GRANT_PORTAL_ACCESS',
  'CHANGE_STAFF_ROLE',
  'ACTIVATE_STAFF_SEAT',
]);

export interface SignedOfflineLeasePayload {
  leaseId: string;
  tenantId: string;
  branchId: string;
  deviceId: string;
  actorId: string;
  membershipId: string;
  policyVersion: number;
  issuedAtUtc: string;
  expiresAtUtc: string;
  serverSignature: string;
}

function loadLeaseSigningKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const isProd = env.NODE_ENV === 'production';
  const raw = env.OFFLINE_LEASE_SIGNING_SECRET || (isProd ? '' : 'dpms-local-dev-offline-lease-key');
  if (isProd && raw.length < 32) {
    throw new Error('OFFLINE_LEASE_SIGNING_SECRET (>= 32 chars) is required in production.');
  }
  return createHash('sha256').update(raw).digest();
}

export function signOfflineLease(
  lease: Omit<SignedOfflineLeasePayload, 'serverSignature'>,
  signingKey: Buffer,
): string {
  const canonical = [
    lease.leaseId,
    lease.tenantId,
    lease.branchId,
    lease.deviceId,
    lease.actorId,
    lease.membershipId,
    String(lease.policyVersion),
    lease.issuedAtUtc,
    lease.expiresAtUtc,
  ].join('|');
  return createHmac('sha256', signingKey).update(canonical).digest('base64url');
}

export function verifyOfflineLeaseSignature(
  lease: SignedOfflineLeasePayload,
  signingKey: Buffer,
): boolean {
  const expected = signOfflineLease(lease, signingKey);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(lease.serverSignature || '', 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

@Injectable()
export class OfflineSyncService {
  private readonly leaseSigningKey: Buffer;

  constructor(
    private readonly db: DatabaseService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
  ) {
    this.leaseSigningKey = loadLeaseSigningKey();
  }

  /**
   * Registers a managed clinic workstation device (Owner + MFA required per SECURITY-AND-OFFLINE.md §4).
   * Binding expires after 30 days and can be revoked immediately online.
   */
  async bindWorkstationDevice(params: {
    tenantId: string;
    branchId: string;
    chairId?: string | null;
    deviceName: string;
    boundById: string;
    requestId: string;
  }) {
    const rawDeviceKey = randomBytes(32).toString('base64url');
    const deviceKeyHash = createHash('sha256').update(rawDeviceKey).digest('hex');

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const br = await client.query(
        'SELECT id FROM branches WHERE tenant_id = $1 AND id = $2 AND is_active = TRUE',
        [params.tenantId, params.branchId],
      );
      if (br.rowCount === 0) {
        throw new NotFoundException({ code: 'BRANCH_NOT_FOUND', message: 'Target branch not found.' });
      }

      const ins = await client.query(
        `INSERT INTO registered_devices
           (tenant_id, branch_id, chair_id, device_name, device_key_hash, bound_by_id, expires_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, now() + interval '30 days')
         RETURNING id, branch_id, device_name, expires_at_utc, created_at_utc`,
        [
          params.tenantId,
          params.branchId,
          params.chairId ?? null,
          params.deviceName.trim(),
          deviceKeyHash,
          params.boundById,
        ],
      );
      const row = ins.rows[0];

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.boundById,
        actorRole: 'CLINIC_OWNER_ADMIN',
        deviceId: row.id,
        requestId: params.requestId,
        entityType: 'registered_device',
        entityId: row.id,
        operation: 'BIND_WORKSTATION',
        change: { deviceName: row.device_name, expiresAtUtc: row.expires_at_utc },
      });

      return {
        deviceId: row.id as string,
        branchId: row.branch_id as string,
        deviceName: row.device_name as string,
        expiresAtUtc: new Date(row.expires_at_utc).toISOString(),
      };
    });
  }

  /**
   * Issues a server-signed, identity- and device-bound offline lease (max 8 hours per D09 / SECURITY-AND-OFFLINE.md §5).
   */
  async issueOfflineLease(params: {
    tenantId: string;
    actorId: string;
    membershipId: string;
    actorRole: string;
    branchId: string;
    deviceId: string;
    ttlHours?: number;
    requestId: string;
  }): Promise<SignedOfflineLeasePayload> {
    const ttlHours = Math.max(1, Math.min(params.ttlHours ?? 8, 8));

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      // Verify registered device is active, non-revoked, unexpired, and belongs to this tenant & branch
      const devRes = await client.query(
        `SELECT id, branch_id, expires_at_utc, revoked_at_utc
           FROM registered_devices
          WHERE tenant_id = $1 AND id = $2 AND branch_id = $3`,
        [params.tenantId, params.deviceId, params.branchId],
      );
      if (
        devRes.rowCount === 0 ||
        devRes.rows[0].revoked_at_utc !== null ||
        new Date(devRes.rows[0].expires_at_utc).getTime() <= Date.now()
      ) {
        throw new ForbiddenException({
          code: 'DEVICE_NOT_BOUND',
          message: 'Workstation device is not registered, has been revoked, or binding expired.',
        });
      }

      // Verify staff membership is active (and authorized for branch if branch assignments exist)
      const memRes = await client.query(
        `SELECT id, is_active
           FROM staff_memberships
          WHERE tenant_id = $1 AND id = $2 AND staff_account_id = $3`,
        [params.tenantId, params.membershipId, params.actorId],
      );
      if (memRes.rowCount === 0 || !memRes.rows[0].is_active) {
        throw new ForbiddenException({
          code: 'MEMBERSHIP_INACTIVE',
          message: 'Active staff membership is required to obtain an offline lease.',
        });
      }

      const brAssign = await client.query(
        'SELECT branch_id FROM membership_branches WHERE tenant_id = $1 AND membership_id = $2',
        [params.tenantId, params.membershipId],
      );
      if (
        brAssign.rowCount &&
        !brAssign.rows.some((r) => r.branch_id === params.branchId)
      ) {
        throw new ForbiddenException({
          code: 'BRANCH_SCOPE_DENIED',
          message: 'Staff membership is not assigned to the requested branch.',
        });
      }

      const policyRes = await client.query(
        `SELECT COALESCE(MAX(settings_version), 1)::int AS policy_version
           FROM tenant_settings_versions
          WHERE tenant_id = $1`,
        [params.tenantId],
      );
      const policyVersion = Number(policyRes.rows[0]?.policy_version ?? 1);

      const ins = await client.query(
        `INSERT INTO offline_leases
           (tenant_id, branch_id, device_id, membership_id, policy_version, issued_at_utc, expires_at_utc)
         VALUES ($1, $2, $3, $4, $5, now(), now() + make_interval(hours => $6::int))
         RETURNING id, issued_at_utc, expires_at_utc`,
        [params.tenantId, params.branchId, params.deviceId, params.membershipId, policyVersion, ttlHours],
      );
      const row = ins.rows[0];

      const unsigned: Omit<SignedOfflineLeasePayload, 'serverSignature'> = {
        leaseId: row.id as string,
        tenantId: params.tenantId,
        branchId: params.branchId,
        deviceId: params.deviceId,
        actorId: params.actorId,
        membershipId: params.membershipId,
        policyVersion,
        issuedAtUtc: new Date(row.issued_at_utc).toISOString(),
        expiresAtUtc: new Date(row.expires_at_utc).toISOString(),
      };
      const serverSignature = signOfflineLease(unsigned, this.leaseSigningKey);

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        deviceId: params.deviceId,
        requestId: params.requestId,
        entityType: 'offline_lease',
        entityId: unsigned.leaseId,
        operation: 'ISSUE_OFFLINE_LEASE',
        change: { policyVersion, expiresAtUtc: unsigned.expiresAtUtc },
      });

      return { ...unsigned, serverSignature };
    });
  }

  /**
   * Replays a queued offline unsigned-draft command with server-side idempotency (`command_results`),
   * author-attribution checks (`SECURITY-AND-OFFLINE.md §7`), and online-only operation rejection.
   */
  async replayOfflineCommand(params: {
    tenantId: string;
    currentActorId: string;
    actorRole: string;
    idempotencyKey: string;
    command: {
      mutationUuid: string;
      branchId: string;
      deviceId: string;
      originalAuthorId: string;
      entityType: 'ENCOUNTER_DRAFT' | 'VITALS_DRAFT' | 'CHART_DRAFT' | 'PROFORMA_DRAFT';
      entityId: string;
      baseVersion: number;
      operation: string;
      schemaVersion: number;
      payloadJson: string;
      observedAtLocalIso: string;
    };
    requestId: string;
  }) {
    if (params.idempotencyKey !== params.command.mutationUuid) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_MISMATCH',
        message: 'X-Idempotency-Key header must match command mutationUuid.',
      });
    }

    if (ONLINE_ONLY_SERVER_OPERATIONS.has(params.command.operation)) {
      throw new ForbiddenException({
        code: 'ONLINE_ONLY_OPERATION',
        message: `Operation ${params.command.operation} cannot be replayed as an offline command.`,
      });
    }

    // Enforce anti-impersonation rule (SECURITY-AND-OFFLINE.md §7)
    if (params.command.originalAuthorId !== params.currentActorId) {
      return {
        status: 'REVIEW_REQUIRED' as const,
        reason:
          'Command was authored by a different clinician; requires original author reauthentication or explicit addendum adoption.',
      };
    }

    try {
      const result = await this.db.withTenantTransaction(params.tenantId, async (client) => {
        return this.idempotency.execute(
          client,
          {
            tenantId: params.tenantId,
            principalId: params.currentActorId,
            routeKey: `POST /api/v1/offline/commands/replay:${params.command.entityType}`,
            idempotencyKey: params.idempotencyKey,
            requestPayload: params.command,
          },
          async () => {
            await this.audit.record(client, {
              tenantId: params.tenantId,
              actorId: params.currentActorId,
              actorRole: params.actorRole,
              requestId: params.requestId,
              entityType: params.command.entityType.toLowerCase(),
              operation: `REPLAY_${params.command.operation}`,
              change: {
                mutationUuid: params.command.mutationUuid,
                entityId: params.command.entityId,
                baseVersion: params.command.baseVersion,
                deviceId: params.command.deviceId,
              },
            });

            return {
              statusCode: 200,
              body: {
                status: 'APPLIED' as const,
                mutationUuid: params.command.mutationUuid,
                entityId: params.command.entityId,
                serverVersion: params.command.baseVersion + 1,
                acknowledgedAtUtc: new Date().toISOString(),
              },
            };
          },
        );
      });

      if (result.replayed) {
        return {
          ...(result.body as Record<string, unknown>),
          status: 'ALREADY_APPLIED' as const,
        };
      }
      return result.body as {
        status: 'APPLIED';
        mutationUuid: string;
        entityId: string;
        serverVersion: number;
        acknowledgedAtUtc: string;
      };
    } catch (err) {
      if (err instanceof ConflictException) {
        return {
          status: 'CONFLICT' as const,
          reason: err.message || 'Idempotency key reused with conflicting payload.',
        };
      }
      throw err;
    }
  }
}
