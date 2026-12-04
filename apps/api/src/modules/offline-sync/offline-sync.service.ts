import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  KeyObject,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { DatabaseService } from '../../common/db/database.service';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { AuditService } from '../audit/audit.service';

/**
 * Server-Authoritative Offline Workstation Binding, Proof-of-Possession Lease Issuance,
 * ES256 Verifiable Signed Leases & Transactional Draft Replay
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

export interface OfflineLeasePublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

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

export interface LeaseKeypair {
  privateKey: KeyObject;
  publicKey: KeyObject;
  publicJwk: OfflineLeasePublicJwk;
}

class AuthorReviewRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthorReviewRequiredError';
  }
}

export function loadLeaseKeypair(env: NodeJS.ProcessEnv = process.env): LeaseKeypair {
  const isProd = env.NODE_ENV === 'production';
  const pem = env.OFFLINE_LEASE_SIGNING_PRIVATE_KEY_PEM?.trim();
  if (pem) {
    const privateKey = createPrivateKey(pem);
    const publicKey = createPublicKey(privateKey);
    const exported = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
    if (exported.kty !== 'EC' || exported.crv !== 'P-256' || typeof exported.x !== 'string' || typeof exported.y !== 'string') {
      throw new Error('OFFLINE_LEASE_SIGNING_PRIVATE_KEY_PEM must be an EC P-256 private key.');
    }
    return {
      privateKey,
      publicKey,
      publicJwk: { kty: 'EC', crv: 'P-256', x: exported.x, y: exported.y },
    };
  }

  const rawSecret = env.OFFLINE_LEASE_SIGNING_SECRET || (isProd ? '' : 'dpms-local-dev-offline-lease-key');
  if (isProd && rawSecret.length < 32) {
    throw new Error(
      'OFFLINE_LEASE_SIGNING_PRIVATE_KEY_PEM or OFFLINE_LEASE_SIGNING_SECRET (>= 32 chars) is required in production.',
    );
  }

  // Derive a deterministic valid P-256 scalar (1 <= d < n) from secret material
  const seed = createHash('sha256').update(`dpms-es256-lease-key:${rawSecret}`).digest();
  seed[0] &= 0x7f; // Guarantees scalar < 2^255 < P-256 curve order n
  if (seed.every((b) => b === 0)) {
    seed[31] = 1;
  }
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(seed);
  const pubUncompressed = ecdh.getPublicKey(); // 0x04 || x(32) || y(32)
  const x = pubUncompressed.subarray(1, 33).toString('base64url');
  const y = pubUncompressed.subarray(33, 65).toString('base64url');
  const d = seed.toString('base64url');

  const publicJwk: OfflineLeasePublicJwk = { kty: 'EC', crv: 'P-256', x, y };
  const privateKey = createPrivateKey({ key: { ...publicJwk, d }, format: 'jwk' });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey, publicJwk };
}

export function canonicalizeOfflineLease(
  lease: Omit<SignedOfflineLeasePayload, 'serverSignature'>,
): string {
  return [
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
}

export function signOfflineLease(
  lease: Omit<SignedOfflineLeasePayload, 'serverSignature'>,
  privateKey: KeyObject,
): string {
  const payload = Buffer.from(canonicalizeOfflineLease(lease), 'utf8');
  return cryptoSign('sha256', payload, {
    key: privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
}

export function verifyOfflineLeaseSignature(
  lease: SignedOfflineLeasePayload,
  publicKey: KeyObject,
): boolean {
  if (!lease.serverSignature || typeof lease.serverSignature !== 'string') {
    return false;
  }
  try {
    const sigBuf = Buffer.from(lease.serverSignature, 'base64url');
    if (sigBuf.length !== 64) {
      return false;
    }
    const payload = Buffer.from(canonicalizeOfflineLease(lease), 'utf8');
    return cryptoVerify('sha256', payload, { key: publicKey, dsaEncoding: 'ieee-p1363' }, sigBuf);
  } catch {
    return false;
  }
}

function hashWorkstationCredential(rawCredential: string): string {
  return createHash('sha256').update(rawCredential, 'utf8').digest('hex');
}

@Injectable()
export class OfflineSyncService {
  private readonly leaseKeys: LeaseKeypair;

  constructor(
    private readonly db: DatabaseService,
    private readonly idempotency: IdempotencyService,
    private readonly audit: AuditService,
  ) {
    this.leaseKeys = loadLeaseKeypair();
  }

  getLeasePublicKeyJwk(): OfflineLeasePublicJwk {
    return { ...this.leaseKeys.publicJwk };
  }

  /**
   * Registers a managed clinic workstation device (Owner + MFA required per SECURITY-AND-OFFLINE.md §4).
   * Returns a one-time high-entropy `deviceCredential`; server stores only SHA-256(deviceCredential).
   */
  async bindWorkstationDevice(params: {
    tenantId: string;
    branchId: string;
    chairId?: string | null;
    deviceName: string;
    boundById: string;
    requestId: string;
  }) {
    const deviceCredential = randomBytes(32).toString('base64url');
    const deviceKeyHash = hashWorkstationCredential(deviceCredential);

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
        deviceCredential,
        leasePublicKeyJwk: this.getLeasePublicKeyJwk(),
      };
    });
  }

  /**
   * Issues an ES256 server-signed, identity- and workstation-bound offline lease (max 8h).
   * Requires proof-of-possession of the workstation's bound `deviceCredential`.
   */
  async issueOfflineLease(params: {
    tenantId: string;
    actorId: string;
    membershipId: string;
    actorRole: string;
    branchId: string;
    deviceId: string;
    deviceCredential: string;
    ttlHours?: number;
    requestId: string;
  }): Promise<SignedOfflineLeasePayload> {
    if (!params.deviceCredential || params.deviceCredential.trim().length < 16) {
      throw new ForbiddenException({
        code: 'WORKSTATION_CREDENTIAL_REQUIRED',
        message: 'Workstation credential proof-of-possession is required to issue an offline lease.',
      });
    }

    const ttlHours = Math.max(1, Math.min(params.ttlHours ?? 8, 8));
    const presentedHash = hashWorkstationCredential(params.deviceCredential.trim());

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      // Verify registered device is active, non-revoked, unexpired, belongs to tenant+branch,
      // AND the caller possesses the workstation's bound credential.
      const devRes = await client.query(
        `SELECT id, branch_id, device_key_hash, expires_at_utc, revoked_at_utc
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

      const storedHash = String(devRes.rows[0].device_key_hash || '');
      const a = Buffer.from(presentedHash, 'utf8');
      const b = Buffer.from(storedHash, 'utf8');
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new ForbiddenException({
          code: 'WORKSTATION_CREDENTIAL_INVALID',
          message: 'Invalid workstation credential; lease issuance requires the bound workstation.',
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
      if (brAssign.rowCount && !brAssign.rows.some((r) => r.branch_id === params.branchId)) {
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
      const serverSignature = signOfflineLease(unsigned, this.leaseKeys.privateKey);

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
   * Replays a queued offline unsigned-draft command:
   *  1. Validates idempotency key, non-online-only operation, JSON payload structure, and author attribution.
   *  2. Verifies the presented signed offline lease cryptographically against PostgreSQL `offline_leases` +
   *     `registered_devices` (non-revoked, matching scope, valid observation window).
   *  3. Persists `payload_json` into `offline_drafts` transactionally with optimistic concurrency (`server_version`)
   *     inside `IdempotencyService.execute(...)`, returning authoritative `serverVersion` or `CONFLICT`.
   */
  async replayOfflineCommand(params: {
    tenantId: string;
    currentActorId: string;
    actorRole: string;
    idempotencyKey: string;
    lease: {
      leaseId: string;
      serverSignature: string;
    };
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

    let parsedPayload: Record<string, unknown>;
    try {
      const decoded = JSON.parse(params.command.payloadJson);
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
        throw new Error('Draft payload must be a JSON object.');
      }
      parsedPayload = decoded as Record<string, unknown>;
    } catch {
      throw new BadRequestException({
        code: 'INVALID_DRAFT_PAYLOAD',
        message: 'Command payloadJson must be a valid JSON object.',
      });
    }

    const observedAtMs = Date.parse(params.command.observedAtLocalIso);
    if (!Number.isFinite(observedAtMs)) {
      throw new BadRequestException({
        code: 'INVALID_OBSERVED_TIMESTAMP',
        message: 'observedAtLocalIso must be a valid ISO-8601 timestamp.',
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
        // 1. Validate authoritative server lease + workstation status + ES256 signature
        const leaseRes = await client.query(
          `SELECT l.id,
                  l.tenant_id,
                  l.branch_id,
                  l.device_id,
                  l.membership_id,
                  l.policy_version,
                  l.issued_at_utc,
                  l.expires_at_utc,
                  l.revoked_at_utc,
                  d.revoked_at_utc AS device_revoked_at_utc,
                  d.expires_at_utc AS device_expires_at_utc,
                  m.staff_account_id
             FROM offline_leases l
             JOIN registered_devices d
               ON d.tenant_id = l.tenant_id AND d.id = l.device_id
             JOIN staff_memberships m
               ON m.tenant_id = l.tenant_id AND m.id = l.membership_id
            WHERE l.tenant_id = $1 AND l.id = $2`,
          [params.tenantId, params.lease.leaseId],
        );

        if (leaseRes.rowCount === 0) {
          throw new ForbiddenException({
            code: 'INVALID_OFFLINE_LEASE',
            message: 'Offline lease was not issued for this tenant.',
          });
        }
        const lRow = leaseRes.rows[0];
        if (lRow.revoked_at_utc !== null || lRow.device_revoked_at_utc !== null) {
          throw new ForbiddenException({
            code: 'OFFLINE_LEASE_REVOKED',
            message: 'Offline lease or workstation binding has been revoked.',
          });
        }
        if (
          lRow.branch_id !== params.command.branchId ||
          lRow.device_id !== params.command.deviceId ||
          lRow.staff_account_id !== params.command.originalAuthorId
        ) {
          throw new ForbiddenException({
            code: 'OFFLINE_LEASE_SCOPE_MISMATCH',
            message: 'Offline lease does not authorize the command branch, workstation, or author.',
          });
        }

        const authoritativeLease: SignedOfflineLeasePayload = {
          leaseId: lRow.id,
          tenantId: lRow.tenant_id,
          branchId: lRow.branch_id,
          deviceId: lRow.device_id,
          actorId: lRow.staff_account_id,
          membershipId: lRow.membership_id,
          policyVersion: Number(lRow.policy_version),
          issuedAtUtc: new Date(lRow.issued_at_utc).toISOString(),
          expiresAtUtc: new Date(lRow.expires_at_utc).toISOString(),
          serverSignature: params.lease.serverSignature,
        };
        if (!verifyOfflineLeaseSignature(authoritativeLease, this.leaseKeys.publicKey)) {
          throw new ForbiddenException({
            code: 'OFFLINE_LEASE_SIGNATURE_INVALID',
            message: 'Offline lease cryptographic signature verification failed.',
          });
        }

        const leaseIssuedMs = Date.parse(authoritativeLease.issuedAtUtc);
        const leaseExpiresMs = Date.parse(authoritativeLease.expiresAtUtc);
        const deviceExpiresMs = new Date(lRow.device_expires_at_utc).getTime();
        const CLOCK_SKEW_MS = 5 * 60 * 1000;
        if (
          observedAtMs < leaseIssuedMs - CLOCK_SKEW_MS ||
          observedAtMs > leaseExpiresMs ||
          observedAtMs > deviceExpiresMs
        ) {
          throw new ForbiddenException({
            code: 'OFFLINE_LEASE_EXPIRED',
            message: 'Draft was observed outside the authorized offline lease or workstation validity window.',
          });
        }

        // 2. Idempotent transactional draft persistence with optimistic concurrency check
        return this.idempotency.execute(
          client,
          {
            tenantId: params.tenantId,
            principalId: params.currentActorId,
            routeKey: `POST /api/v1/offline/commands/replay:${params.command.entityType}`,
            idempotencyKey: params.idempotencyKey,
            requestPayload: {
              leaseId: params.lease.leaseId,
              command: params.command,
            },
          },
          async () => {
            const existingRes = await client.query(
              `SELECT id, server_version, original_author_id
                 FROM offline_drafts
                WHERE tenant_id = $1 AND entity_type = $2 AND entity_id = $3
                  FOR UPDATE`,
              [params.tenantId, params.command.entityType, params.command.entityId],
            );

            let draftId: string;
            let persistedServerVersion: number;
            let acknowledgedAtUtc: string;

            if (existingRes.rowCount === 0) {
              if (params.command.baseVersion !== 0) {
                throw new ConflictException({
                  code: 'DRAFT_VERSION_CONFLICT',
                  message: `Expected baseVersion 0 for new draft ${params.command.entityId}, received ${params.command.baseVersion}.`,
                  serverVersion: 0,
                });
              }

              const insDraft = await client.query(
                `INSERT INTO offline_drafts (
                   tenant_id, branch_id, device_id, entity_type, entity_id,
                   original_author_id, last_mutation_uuid, operation, schema_version,
                   server_version, payload_json, observed_at_local
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10::jsonb,$11)
                 RETURNING id, server_version, updated_at_utc`,
                [
                  params.tenantId,
                  params.command.branchId,
                  params.command.deviceId,
                  params.command.entityType,
                  params.command.entityId,
                  params.command.originalAuthorId,
                  params.command.mutationUuid,
                  params.command.operation,
                  params.command.schemaVersion,
                  JSON.stringify(parsedPayload),
                  params.command.observedAtLocalIso,
                ],
              );
              draftId = insDraft.rows[0].id;
              persistedServerVersion = Number(insDraft.rows[0].server_version);
              acknowledgedAtUtc = new Date(insDraft.rows[0].updated_at_utc).toISOString();
            } else {
              const existing = existingRes.rows[0];
              if (existing.original_author_id !== params.currentActorId) {
                throw new AuthorReviewRequiredError(
                  'Existing server draft belongs to another clinician; explicit addendum/handoff review is required.',
                );
              }
              const currentVersion = Number(existing.server_version);
              if (currentVersion !== params.command.baseVersion) {
                throw new ConflictException({
                  code: 'DRAFT_VERSION_CONFLICT',
                  message: `Version conflict on ${params.command.entityId}: server is at v${currentVersion}, command targeted baseVersion v${params.command.baseVersion}.`,
                  serverVersion: currentVersion,
                });
              }

              const updDraft = await client.query(
                `UPDATE offline_drafts
                    SET branch_id = $2,
                        device_id = $3,
                        last_mutation_uuid = $4,
                        operation = $5,
                        schema_version = $6,
                        server_version = server_version + 1,
                        payload_json = $7::jsonb,
                        observed_at_local = $8,
                        updated_at_utc = now()
                  WHERE tenant_id = $1 AND id = $9
                  RETURNING id, server_version, updated_at_utc`,
                [
                  params.tenantId,
                  params.command.branchId,
                  params.command.deviceId,
                  params.command.mutationUuid,
                  params.command.operation,
                  params.command.schemaVersion,
                  JSON.stringify(parsedPayload),
                  params.command.observedAtLocalIso,
                  existing.id,
                ],
              );
              draftId = updDraft.rows[0].id;
              persistedServerVersion = Number(updDraft.rows[0].server_version);
              acknowledgedAtUtc = new Date(updDraft.rows[0].updated_at_utc).toISOString();
            }

            await this.audit.record(client, {
              tenantId: params.tenantId,
              branchId: params.command.branchId,
              actorId: params.currentActorId,
              actorRole: params.actorRole,
              deviceId: params.command.deviceId,
              requestId: params.requestId,
              entityType: params.command.entityType.toLowerCase(),
              entityId: draftId,
              operation: `REPLAY_${params.command.operation}`,
              change: {
                mutationUuid: params.command.mutationUuid,
                entityId: params.command.entityId,
                baseVersion: params.command.baseVersion,
                serverVersion: persistedServerVersion,
                leaseId: params.lease.leaseId,
              },
            });

            return {
              statusCode: 200,
              body: {
                status: 'APPLIED' as const,
                draftId,
                mutationUuid: params.command.mutationUuid,
                entityId: params.command.entityId,
                serverVersion: persistedServerVersion,
                acknowledgedAtUtc,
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
        draftId: string;
        mutationUuid: string;
        entityId: string;
        serverVersion: number;
        acknowledgedAtUtc: string;
      };
    } catch (err) {
      if (err instanceof AuthorReviewRequiredError) {
        return {
          status: 'REVIEW_REQUIRED' as const,
          reason: err.message,
        };
      }
      if (err instanceof ConflictException) {
        const resp = err.getResponse() as Record<string, unknown>;
        return {
          status: 'CONFLICT' as const,
          reason: (typeof resp?.message === 'string' ? resp.message : err.message) || 'Draft version or idempotency conflict.',
          serverVersion: typeof resp?.serverVersion === 'number' ? resp.serverVersion : undefined,
        };
      }
      throw err;
    }
  }

  async getPersistedDraft(tenantId: string, entityType: string, entityId: string) {
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, branch_id, device_id, entity_type, entity_id, original_author_id,
                last_mutation_uuid, operation, schema_version, server_version,
                payload_json, observed_at_local, created_at_utc, updated_at_utc
           FROM offline_drafts
          WHERE tenant_id = $1 AND entity_type = $2 AND entity_id = $3`,
        [tenantId, entityType, entityId],
      );
      if (res.rowCount === 0) return null;
      const r = res.rows[0];
      return {
        draftId: r.id as string,
        branchId: r.branch_id as string,
        deviceId: r.device_id as string,
        entityType: r.entity_type as string,
        entityId: r.entity_id as string,
        originalAuthorId: r.original_author_id as string,
        lastMutationUuid: r.last_mutation_uuid as string,
        operation: r.operation as string,
        schemaVersion: Number(r.schema_version),
        serverVersion: Number(r.server_version),
        payload: r.payload_json as Record<string, unknown>,
        observedAtLocalIso: r.observed_at_local as string,
        updatedAtUtc: new Date(r.updated_at_utc).toISOString(),
      };
    });
  }
}
