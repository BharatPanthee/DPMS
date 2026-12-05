import Dexie, { type Table } from 'dexie';

/**
 * DPMS V4.1 Scoped IndexedDB Offline Store (FR-PLAT-05 / SECURITY-AND-OFFLINE.md §§5–7).
 *
 * - Explicitly namespaced by tenantId + persisted deviceId + originalAuthorId.
 * - Cryptographically verifies ES256 server-signed offline leases via WebCrypto SubtleCrypto.
 * - Preserves original clinician authorship across clinician switches.
 * - Distinguishes LOCAL_ONLY, SYNCING, SYNCHRONIZED, CONFLICT, and QUARANTINED states.
 * - Never auto-deletes unsynced drafts on logout/app update; quarantines for authorized recovery.
 */

export type DraftSyncState =
  | 'LOCAL_ONLY'
  | 'SYNCING'
  | 'SYNCHRONIZED'
  | 'CONFLICT'
  | 'QUARANTINED';

export interface OfflineLeasePublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

export interface OfflineLeaseRecord {
  leaseId: string;
  tenantId: string;
  branchId: string;
  deviceId: string;
  actorId: string;
  membershipId: string;
  policyVersion: number;
  issuedAtUtc: string;
  expiresAtUtc: string; // Max 8h server-signed lease (D09)
  serverSignature: string; // ES256 (ECDSA P-256 SHA-256 IEEE-P1363) base64url signature
}

export interface OfflineLeaseScope {
  tenantId: string;
  branchId: string;
  deviceId: string;
  actorId: string;
}

export interface LocalDraftRecord {
  draftId: string; // Author-scoped: `${tenantId}:${entityType}:${entityId}:${originalAuthorId}`
  tenantId: string;
  branchId: string;
  deviceId: string;
  originalAuthorId: string;
  entityType: 'ENCOUNTER_DRAFT' | 'VITALS_DRAFT' | 'CHART_DRAFT' | 'PROFORMA_DRAFT';
  entityId: string;
  baseVersion: number;
  lastMutationUuid?: string;
  payloadJson: string;
  syncState: DraftSyncState;
  addendumToDraftId?: string;
  observedAtLocalIso: string;
  updatedAtIso: string;
}

export interface SyncCommandRecord {
  mutationUuid: string; // Sent as X-Idempotency-Key
  tenantId: string;
  branchId: string;
  deviceId: string;
  originalAuthorId: string;
  entityType: string;
  entityId: string;
  baseVersion: number;
  operation: string;
  schemaVersion: number;
  payloadJson: string;
  observedAtLocalIso: string;
  leaseId?: string;
  leaseSignature?: string;
  status: 'QUEUED' | 'IN_FLIGHT' | 'CONFLICT' | 'AUTH_REQUIRED' | 'REVIEW_REQUIRED' | 'APPLIED';
  lastError?: string;
}

export interface CachedTenantSnapshot {
  tenantId: string;
  licenseVersion: number;
  settingsVersion: number;
  entitlementsJson: string;
  brandingJson: string;
  cachedAtUtc: string;
}

export const DEXIE_SCHEMA_V2 = Object.freeze({
  leases: 'leaseId, tenantId, [tenantId+deviceId+actorId], expiresAtUtc',
  localDrafts: 'draftId, tenantId, [tenantId+originalAuthorId], syncState, entityId',
  syncCommands: 'mutationUuid, tenantId, [tenantId+status], entityId',
  tenantSnapshots: 'tenantId',
});

export class DpmsOfflineDatabase extends Dexie {
  leases!: Table<OfflineLeaseRecord, string>;
  localDrafts!: Table<LocalDraftRecord, string>;
  syncCommands!: Table<SyncCommandRecord, string>;
  tenantSnapshots!: Table<CachedTenantSnapshot, string>;

  constructor(namespace: string) {
    super(`dpms_offline_${namespace}`);
    this.version(1).stores({
      leases: 'leaseId, [tenantId+deviceId+actorId], expiresAtUtc',
      localDrafts: 'draftId, [tenantId+originalAuthorId], syncState, entityId',
      syncCommands: 'mutationUuid, [tenantId+status], entityId',
      tenantSnapshots: 'tenantId',
    });
    // v2 migration: add standalone tenantId indexes required by DexieOfflineStorageAdapter queries
    this.version(2).stores(DEXIE_SCHEMA_V2);
  }
}

export function canonicalizeOfflineLeasePayload(
  lease: Omit<OfflineLeaseRecord, 'serverSignature'>,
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

function decodeBase64UrlToUint8Array(input: string): Uint8Array | null {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  try {
    if (typeof atob === 'function') {
      const bin = atob(padded);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }
    // Node fallback
    const buf = Buffer.from(padded, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  } catch {
    return null;
  }
}

/**
 * Cryptographically verifies an ES256 (ECDSA P-256 + SHA-256) offline lease signature
 * against the server's pinned public JWK using WebCrypto SubtleCrypto.
 * Never falls back to length checks.
 */
export async function verifyOfflineLeaseSignatureClient(
  lease: OfflineLeaseRecord,
  trustedPublicKeyJwk: OfflineLeasePublicJwk | null | undefined,
): Promise<boolean> {
  if (!trustedPublicKeyJwk || trustedPublicKeyJwk.kty !== 'EC' || trustedPublicKeyJwk.crv !== 'P-256') {
    return false;
  }
  const sigBytes = decodeBase64UrlToUint8Array(lease.serverSignature);
  if (!sigBytes || sigBytes.byteLength !== 64) {
    return false;
  }
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    return false;
  }
  try {
    const key = await subtle.importKey(
      'jwk',
      {
        kty: 'EC',
        crv: 'P-256',
        x: trustedPublicKeyJwk.x,
        y: trustedPublicKeyJwk.y,
      },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    const data = new TextEncoder().encode(canonicalizeOfflineLeasePayload(lease));
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer,
      data,
    );
  } catch {
    return false;
  }
}

export type LeaseVerificationResult =
  | { valid: true }
  | { valid: false; reason: 'MISSING_OR_EXPIRED' | 'SCOPE_MISMATCH' | 'SIGNATURE_INVALID' };

/**
 * Authoritative client-side lease check: verifies expiry, tenant/branch/device/actor scope,
 * AND cryptographic ES256 authenticity against the server's pinned public key.
 */
export async function verifyOfflineLease(
  lease: OfflineLeaseRecord | null,
  expectedScope: OfflineLeaseScope,
  trustedPublicKeyJwk: OfflineLeasePublicJwk | null | undefined,
  now = new Date(),
): Promise<LeaseVerificationResult> {
  if (!lease) return { valid: false, reason: 'MISSING_OR_EXPIRED' };
  const expiresMs = Date.parse(lease.expiresAtUtc);
  if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
    return { valid: false, reason: 'MISSING_OR_EXPIRED' };
  }
  if (
    lease.tenantId !== expectedScope.tenantId ||
    lease.branchId !== expectedScope.branchId ||
    lease.deviceId !== expectedScope.deviceId ||
    lease.actorId !== expectedScope.actorId
  ) {
    return { valid: false, reason: 'SCOPE_MISMATCH' };
  }
  const sigOk = await verifyOfflineLeaseSignatureClient(lease, trustedPublicKeyJwk);
  if (!sigOk) {
    return { valid: false, reason: 'SIGNATURE_INVALID' };
  }
  return { valid: true };
}
