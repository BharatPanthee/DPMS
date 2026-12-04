import Dexie, { type Table } from 'dexie';

/**
 * DPMS V4.1 Scoped IndexedDB Offline Store (FR-PLAT-05 / SECURITY-AND-OFFLINE.md §§5–7).
 *
 * - Explicitly namespaced by tenantId + deviceId + originalAuthorId.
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

export interface OfflineLeaseRecord {
  leaseId: string;
  tenantId: string;
  branchId: string;
  deviceId: string;
  actorId: string;
  membershipId?: string;
  policyVersion: number;
  issuedAtUtc: string;
  expiresAtUtc: string; // Max 8h server-signed lease (D09)
  serverSignature: string; // Required HMAC-SHA256 signature issued by /api/v1/offline/leases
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

/**
 * Validates that an offline lease is unexpired, carries a server-issued signature,
 * and matches the active tenant, branch, workstation device, and clinician actor scope.
 */
export function isOfflineLeaseValid(
  lease: OfflineLeaseRecord | null,
  expectedScope?: OfflineLeaseScope,
  now = new Date(),
): boolean {
  if (!lease) return false;
  if (!lease.serverSignature || lease.serverSignature.length < 32) return false;
  if (new Date(lease.expiresAtUtc).getTime() <= now.getTime()) return false;
  if (expectedScope) {
    if (
      lease.tenantId !== expectedScope.tenantId ||
      lease.branchId !== expectedScope.branchId ||
      lease.deviceId !== expectedScope.deviceId ||
      lease.actorId !== expectedScope.actorId
    ) {
      return false;
    }
  }
  return true;
}
