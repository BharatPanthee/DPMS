import {
  DpmsOfflineDatabase,
  LocalDraftRecord,
  OfflineLeasePublicJwk,
  OfflineLeaseRecord,
  SyncCommandRecord,
  verifyOfflineLease,
} from './db';

/**
 * DPMS V4.1 Offline Draft & Idempotent Sync Queue Engine (FR-PLAT-05 / US-P0-011 / SECURITY-AND-OFFLINE.md §§5–7).
 *
 * - Enforces offline capability boundaries (blocks online-only fiscal/signing/booking actions offline).
 * - Requires a server-signed, unexpired, identity- and device-bound offline lease when disconnected.
 * - Scopes drafts by author (`tenantId:entityType:entityId:originalAuthorId`) so clinician handoff never
 *   overwrites an earlier clinician's unsynced or quarantined draft.
 * - Persists aggregate blocking across replay invocations whenever any predecessor command is in
 *   `CONFLICT`, `AUTH_REQUIRED`, `REVIEW_REQUIRED`, or `IN_FLIGHT` until explicitly resolved.
 */

export const ONLINE_ONLY_OPERATIONS = new Set<string>([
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

export const BLOCKING_COMMAND_STATUSES = new Set<SyncCommandRecord['status']>([
  'CONFLICT',
  'AUTH_REQUIRED',
  'REVIEW_REQUIRED',
  'IN_FLIGHT',
]);

export type ServerSyncOutcome =
  | { status: 'APPLIED'; serverVersion?: number }
  | { status: 'ALREADY_APPLIED'; serverVersion?: number }
  | { status: 'CONFLICT'; reason: string; serverVersion?: number }
  | { status: 'AUTH_REQUIRED'; reason: string }
  | { status: 'REVIEW_REQUIRED'; reason: string }
  | { status: 'RETRYABLE'; reason: string };

export class OfflineCapabilityError extends Error {
  readonly code:
    | 'ONLINE_ONLY_OPERATION'
    | 'OFFLINE_LEASE_EXPIRED'
    | 'OFFLINE_LEASE_SCOPE_MISMATCH'
    | 'OFFLINE_LEASE_SIGNATURE_INVALID'
    | 'STORAGE_WRITE_FAILED';
  constructor(
    code:
      | 'ONLINE_ONLY_OPERATION'
      | 'OFFLINE_LEASE_EXPIRED'
      | 'OFFLINE_LEASE_SCOPE_MISMATCH'
      | 'OFFLINE_LEASE_SIGNATURE_INVALID'
      | 'STORAGE_WRITE_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'OfflineCapabilityError';
    this.code = code;
  }
}

export function buildAuthorScopedDraftId(
  tenantId: string,
  entityType: string,
  entityId: string,
  originalAuthorId: string,
): string {
  return `${tenantId}:${entityType}:${entityId}:${originalAuthorId}`;
}

export interface OfflineStorageAdapter {
  putDraft(draft: LocalDraftRecord): Promise<void>;
  getDraft(draftId: string): Promise<LocalDraftRecord | undefined>;
  listDrafts(tenantId: string): Promise<LocalDraftRecord[]>;
  putCommand(command: SyncCommandRecord): Promise<void>;
  getCommand(mutationUuid: string): Promise<SyncCommandRecord | undefined>;
  listCommands(tenantId: string): Promise<SyncCommandRecord[]>;
}

export class DexieOfflineStorageAdapter implements OfflineStorageAdapter {
  constructor(private readonly db: DpmsOfflineDatabase) {}

  async putDraft(draft: LocalDraftRecord): Promise<void> {
    try {
      await this.db.localDrafts.put(draft);
    } catch (err) {
      throw new OfflineCapabilityError(
        'STORAGE_WRITE_FAILED',
        `IndexedDB write failed; draft may be unsaved: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async getDraft(draftId: string): Promise<LocalDraftRecord | undefined> {
    return this.db.localDrafts.get(draftId);
  }

  async listDrafts(tenantId: string): Promise<LocalDraftRecord[]> {
    return this.db.localDrafts.where('tenantId').equals(tenantId).toArray();
  }

  async putCommand(command: SyncCommandRecord): Promise<void> {
    try {
      await this.db.syncCommands.put(command);
    } catch (err) {
      throw new OfflineCapabilityError(
        'STORAGE_WRITE_FAILED',
        `IndexedDB command queue write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async getCommand(mutationUuid: string): Promise<SyncCommandRecord | undefined> {
    return this.db.syncCommands.get(mutationUuid);
  }

  async listCommands(tenantId: string): Promise<SyncCommandRecord[]> {
    return this.db.syncCommands.where('tenantId').equals(tenantId).toArray();
  }
}

export class InMemoryOfflineStorageAdapter implements OfflineStorageAdapter {
  private readonly drafts = new Map<string, LocalDraftRecord>();
  private readonly commands = new Map<string, SyncCommandRecord>();

  async putDraft(draft: LocalDraftRecord): Promise<void> {
    this.drafts.set(draft.draftId, { ...draft });
  }

  async getDraft(draftId: string): Promise<LocalDraftRecord | undefined> {
    const d = this.drafts.get(draftId);
    return d ? { ...d } : undefined;
  }

  async listDrafts(tenantId: string): Promise<LocalDraftRecord[]> {
    return [...this.drafts.values()].filter((d) => d.tenantId === tenantId).map((d) => ({ ...d }));
  }

  async putCommand(command: SyncCommandRecord): Promise<void> {
    this.commands.set(command.mutationUuid, { ...command });
  }

  async getCommand(mutationUuid: string): Promise<SyncCommandRecord | undefined> {
    const c = this.commands.get(mutationUuid);
    return c ? { ...c } : undefined;
  }

  async listCommands(tenantId: string): Promise<SyncCommandRecord[]> {
    return [...this.commands.values()].filter((c) => c.tenantId === tenantId).map((c) => ({ ...c }));
  }
}

function generateUuid(): string {
  if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `mut-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export interface EnqueueDraftParams {
  storage: OfflineStorageAdapter;
  isOnline: boolean;
  offlineLease: OfflineLeaseRecord | null;
  trustedLeasePublicKeyJwk: OfflineLeasePublicJwk | null;
  tenantId: string;
  branchId: string;
  deviceId: string;
  authorId: string;
  entityType: LocalDraftRecord['entityType'];
  entityId: string;
  baseVersion: number;
  operation: string;
  payload: Record<string, unknown>;
  now?: Date;
}

/**
 * Persists an unsigned local clinical/proforma draft immediately under an author-scoped key and
 * enqueues an idempotent sync command.
 * - Enforces V4.1 offline capability matrix & cryptographically verified ES256 offline lease when offline.
 * - If another clinician holds an unsynced/quarantined draft for the same entity, preserves that
 *   clinician's draft untouched and records the new clinician's entry as a linked addendum draft.
 */
export async function saveLocalDraftAndEnqueue(
  params: EnqueueDraftParams,
): Promise<{ draft: LocalDraftRecord; command: SyncCommandRecord }> {
  const now = params.now ?? new Date();

  if (ONLINE_ONLY_OPERATIONS.has(params.operation)) {
    throw new OfflineCapabilityError(
      'ONLINE_ONLY_OPERATION',
      `Operation ${params.operation} requires live server authorization and cannot be queued offline.`,
    );
  }

  if (!params.isOnline) {
    const scope = {
      tenantId: params.tenantId,
      branchId: params.branchId,
      deviceId: params.deviceId,
      actorId: params.authorId,
    };
    const verification = await verifyOfflineLease(
      params.offlineLease,
      scope,
      params.trustedLeasePublicKeyJwk,
      now,
    );
    if (!verification.valid) {
      if (verification.reason === 'MISSING_OR_EXPIRED') {
        throw new OfflineCapabilityError(
          'OFFLINE_LEASE_EXPIRED',
          'An unexpired server-issued offline lease is required to edit drafts while offline.',
        );
      }
      if (verification.reason === 'SCOPE_MISMATCH') {
        throw new OfflineCapabilityError(
          'OFFLINE_LEASE_SCOPE_MISMATCH',
          'Offline lease does not match the active tenant, branch, device, and clinician identity.',
        );
      }
      throw new OfflineCapabilityError(
        'OFFLINE_LEASE_SIGNATURE_INVALID',
        'Offline lease failed ES256 cryptographic signature verification against the server public key.',
      );
    }
  }

  const nowIso = now.toISOString();
  const draftId = buildAuthorScopedDraftId(
    params.tenantId,
    params.entityType,
    params.entityId,
    params.authorId,
  );

  // Check if another clinician has an unsynced/quarantined draft for the same entity -> link as addendum
  const existingTenantDrafts = await params.storage.listDrafts(params.tenantId);
  const priorOtherAuthorDraft = existingTenantDrafts.find(
    (d) =>
      d.entityType === params.entityType &&
      d.entityId === params.entityId &&
      d.originalAuthorId !== params.authorId &&
      d.syncState !== 'SYNCHRONIZED',
  );

  const mutationUuid = generateUuid();
  const payloadJson = JSON.stringify(
    priorOtherAuthorDraft
      ? { ...params.payload, addendumToDraftId: priorOtherAuthorDraft.draftId }
      : params.payload,
  );

  const draft: LocalDraftRecord = {
    draftId,
    tenantId: params.tenantId,
    branchId: params.branchId,
    deviceId: params.deviceId,
    originalAuthorId: params.authorId,
    entityType: params.entityType,
    entityId: params.entityId,
    baseVersion: params.baseVersion,
    payloadJson,
    syncState: 'LOCAL_ONLY',
    ...(priorOtherAuthorDraft ? { addendumToDraftId: priorOtherAuthorDraft.draftId } : {}),
    observedAtLocalIso: nowIso,
    updatedAtIso: nowIso,
  };

  const command: SyncCommandRecord = {
    mutationUuid,
    tenantId: params.tenantId,
    branchId: params.branchId,
    deviceId: params.deviceId,
    originalAuthorId: params.authorId,
    entityType: params.entityType,
    entityId: params.entityId,
    baseVersion: params.baseVersion,
    operation: params.operation,
    schemaVersion: 1,
    payloadJson,
    observedAtLocalIso: nowIso,
    ...(params.offlineLease
      ? {
          leaseId: params.offlineLease.leaseId,
          leaseSignature: params.offlineLease.serverSignature,
        }
      : {}),
    status: 'QUEUED',
  };

  await params.storage.putDraft(draft);
  await params.storage.putCommand(command);
  return { draft, command };
}

/**
 * Quarantines unsynced drafts on logout or clinician handoff (SECURITY-AND-OFFLINE.md §§6–7).
 * Never silently deletes unsynced drafts and always preserves original clinician authorship.
 */
export async function quarantineUnsyncedDrafts(
  storage: OfflineStorageAdapter,
  tenantId: string,
  originalAuthorId: string,
): Promise<{ quarantinedDrafts: number; reviewCommands: number }> {
  const [drafts, commands] = await Promise.all([
    storage.listDrafts(tenantId),
    storage.listCommands(tenantId),
  ]);

  let quarantinedDrafts = 0;
  for (const draft of drafts) {
    if (draft.originalAuthorId === originalAuthorId && draft.syncState !== 'SYNCHRONIZED') {
      await storage.putDraft({ ...draft, syncState: 'QUARANTINED' });
      quarantinedDrafts += 1;
    }
  }

  let reviewCommands = 0;
  for (const cmd of commands) {
    if (cmd.originalAuthorId === originalAuthorId && (cmd.status === 'QUEUED' || cmd.status === 'IN_FLIGHT')) {
      await storage.putCommand({
        ...cmd,
        status: 'REVIEW_REQUIRED',
        lastError: 'Original clinician session ended before sync; requires original author reauth or explicit addendum review.',
      });
      reviewCommands += 1;
    }
  }

  return { quarantinedDrafts, reviewCommands };
}

/**
 * Explicitly resolves a previously blocked command (`CONFLICT`, `AUTH_REQUIRED`, `REVIEW_REQUIRED`)
 * by either requeueing it (e.g. after reauth or conflict merge) or marking it superseded/applied.
 */
export async function resolveBlockedCommand(params: {
  storage: OfflineStorageAdapter;
  mutationUuid: string;
  resolution: 'REQUEUE' | 'DISCARD_AS_APPLIED';
  updatedBaseVersion?: number;
  updatedPayloadJson?: string;
}): Promise<SyncCommandRecord | null> {
  const cmd = await params.storage.getCommand(params.mutationUuid);
  if (!cmd) return null;
  const updated: SyncCommandRecord = {
    ...cmd,
    baseVersion: params.updatedBaseVersion ?? cmd.baseVersion,
    payloadJson: params.updatedPayloadJson ?? cmd.payloadJson,
    status: params.resolution === 'REQUEUE' ? 'QUEUED' : 'APPLIED',
    lastError: undefined,
  };
  await params.storage.putCommand(updated);
  const draftId = buildAuthorScopedDraftId(cmd.tenantId, cmd.entityType, cmd.entityId, cmd.originalAuthorId);
  const draft = await params.storage.getDraft(draftId);
  if (draft) {
    await params.storage.putDraft({
      ...draft,
      baseVersion: updated.baseVersion,
      payloadJson: updated.payloadJson,
      syncState: params.resolution === 'REQUEUE' ? 'LOCAL_ONLY' : 'SYNCHRONIZED',
    });
  }
  return updated;
}

export interface ReplaySyncResult {
  applied: number;
  conflicts: number;
  reviewRequired: number;
  authRequired: number;
  retryable: number;
  blockedSkipped: number;
}

/**
 * Replays queued commands in FIFO order per aggregate (`entityId`) upon reconnect.
 * - Pre-seeds `blockedAggregates` from ANY existing unresolved `CONFLICT`, `AUTH_REQUIRED`,
 *   `REVIEW_REQUIRED`, or `IN_FLIGHT` command so unresolved predecessors keep blocking across replays.
 * - Blocks clinician impersonation (`originalAuthorId !== currentActorId` -> REVIEW_REQUIRED).
 * - Isolates failures per aggregate so one conflicted patient never blocks other patients' syncs.
 */
export async function replayQueuedCommands(params: {
  storage: OfflineStorageAdapter;
  tenantId: string;
  currentActorId: string;
  dispatch: (command: SyncCommandRecord) => Promise<ServerSyncOutcome>;
}): Promise<ReplaySyncResult> {
  const allCommands = await params.storage.listCommands(params.tenantId);

  // Persist blocking across repeated replay invocations until explicit resolution
  const blockedAggregates = new Set<string>();
  for (const cmd of allCommands) {
    if (BLOCKING_COMMAND_STATUSES.has(cmd.status)) {
      blockedAggregates.add(cmd.entityId);
    }
  }

  const queuedCommands = allCommands
    .filter((c) => c.status === 'QUEUED')
    .sort((a, b) => a.observedAtLocalIso.localeCompare(b.observedAtLocalIso));

  const summary: ReplaySyncResult = {
    applied: 0,
    conflicts: 0,
    reviewRequired: 0,
    authRequired: 0,
    retryable: 0,
    blockedSkipped: 0,
  };

  for (const cmd of queuedCommands) {
    if (blockedAggregates.has(cmd.entityId)) {
      summary.blockedSkipped += 1;
      continue;
    }

    const draftId = buildAuthorScopedDraftId(
      cmd.tenantId,
      cmd.entityType,
      cmd.entityId,
      cmd.originalAuthorId,
    );
    const draft = await params.storage.getDraft(draftId);

    // Prevent clinician impersonation across workstation handoff (SECURITY-AND-OFFLINE.md §7)
    if (cmd.originalAuthorId !== params.currentActorId) {
      await params.storage.putCommand({
        ...cmd,
        status: 'REVIEW_REQUIRED',
        lastError: `Authored by ${cmd.originalAuthorId}; current clinician ${params.currentActorId} cannot submit without explicit addendum review.`,
      });
      if (draft) {
        await params.storage.putDraft({ ...draft, syncState: 'QUARANTINED' });
      }
      blockedAggregates.add(cmd.entityId);
      summary.reviewRequired += 1;
      continue;
    }

    await params.storage.putCommand({ ...cmd, status: 'IN_FLIGHT' });
    if (draft) {
      await params.storage.putDraft({ ...draft, syncState: 'SYNCING' });
    }

    let outcome: ServerSyncOutcome;
    try {
      outcome = await params.dispatch(cmd);
    } catch (err) {
      outcome = {
        status: 'RETRYABLE',
        reason: err instanceof Error ? err.message : 'Network error during sync replay.',
      };
    }

    if (outcome.status === 'APPLIED' || outcome.status === 'ALREADY_APPLIED') {
      await params.storage.putCommand({ ...cmd, status: 'APPLIED', lastError: undefined });
      if (draft) {
        await params.storage.putDraft({
          ...draft,
          baseVersion: typeof outcome.serverVersion === 'number' ? outcome.serverVersion : draft.baseVersion,
          syncState: 'SYNCHRONIZED',
        });
      }
      summary.applied += 1;
    } else if (outcome.status === 'CONFLICT') {
      await params.storage.putCommand({ ...cmd, status: 'CONFLICT', lastError: outcome.reason });
      if (draft) {
        await params.storage.putDraft({ ...draft, syncState: 'CONFLICT' });
      }
      blockedAggregates.add(cmd.entityId);
      summary.conflicts += 1;
    } else if (outcome.status === 'AUTH_REQUIRED') {
      await params.storage.putCommand({ ...cmd, status: 'AUTH_REQUIRED', lastError: outcome.reason });
      if (draft) {
        await params.storage.putDraft({ ...draft, syncState: 'LOCAL_ONLY' });
      }
      blockedAggregates.add(cmd.entityId);
      summary.authRequired += 1;
    } else if (outcome.status === 'REVIEW_REQUIRED') {
      await params.storage.putCommand({ ...cmd, status: 'REVIEW_REQUIRED', lastError: outcome.reason });
      if (draft) {
        await params.storage.putDraft({ ...draft, syncState: 'QUARANTINED' });
      }
      blockedAggregates.add(cmd.entityId);
      summary.reviewRequired += 1;
    } else {
      await params.storage.putCommand({ ...cmd, status: 'QUEUED', lastError: outcome.reason });
      if (draft) {
        await params.storage.putDraft({ ...draft, syncState: 'LOCAL_ONLY' });
      }
      blockedAggregates.add(cmd.entityId);
      summary.retryable += 1;
    }
  }

  return summary;
}
