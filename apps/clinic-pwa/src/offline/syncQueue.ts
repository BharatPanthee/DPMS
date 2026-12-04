import {
  DpmsOfflineDatabase,
  LocalDraftRecord,
  OfflineLeaseRecord,
  SyncCommandRecord,
  isOfflineLeaseValid,
} from './db';

/**
 * DPMS V4.1 Offline Draft & Idempotent Sync Queue Engine (FR-PLAT-05 / US-P0-011 / SECURITY-AND-OFFLINE.md §§5–7).
 *
 * - Enforces offline capability boundaries (blocks online-only fiscal/signing/booking actions offline).
 * - Requires an unexpired server-signed offline lease when disconnected.
 * - Preserves original clinician authorship across handoffs & never deletes unsynced drafts on logout.
 * - Replays queued commands in FIFO order per aggregate (`entityId`) with `X-Idempotency-Key` and
 *   per-aggregate conflict isolation.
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

export type ServerSyncOutcome =
  | { status: 'APPLIED' }
  | { status: 'ALREADY_APPLIED' }
  | { status: 'CONFLICT'; reason: string }
  | { status: 'AUTH_REQUIRED'; reason: string }
  | { status: 'REVIEW_REQUIRED'; reason: string }
  | { status: 'RETRYABLE'; reason: string };

export class OfflineCapabilityError extends Error {
  readonly code: 'ONLINE_ONLY_OPERATION' | 'OFFLINE_LEASE_EXPIRED' | 'STORAGE_WRITE_FAILED';
  constructor(
    code: 'ONLINE_ONLY_OPERATION' | 'OFFLINE_LEASE_EXPIRED' | 'STORAGE_WRITE_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'OfflineCapabilityError';
    this.code = code;
  }
}

export interface OfflineStorageAdapter {
  putDraft(draft: LocalDraftRecord): Promise<void>;
  getDraft(draftId: string): Promise<LocalDraftRecord | undefined>;
  listDrafts(tenantId: string): Promise<LocalDraftRecord[]>;
  putCommand(command: SyncCommandRecord): Promise<void>;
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
 * Persists an unsigned local clinical/proforma draft immediately and enqueues an idempotent sync command.
 * Enforces V4.1 offline capability matrix & unexpired offline lease when offline.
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

  if (!params.isOnline && !isOfflineLeaseValid(params.offlineLease, now)) {
    throw new OfflineCapabilityError(
      'OFFLINE_LEASE_EXPIRED',
      'An unexpired device/user offline lease is required to edit drafts while offline.',
    );
  }

  const nowIso = now.toISOString();
  const draftId = `${params.tenantId}:${params.entityType}:${params.entityId}`;
  const mutationUuid = generateUuid();
  const payloadJson = JSON.stringify(params.payload);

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

export interface ReplaySyncResult {
  applied: number;
  conflicts: number;
  reviewRequired: number;
  authRequired: number;
  retryable: number;
}

/**
 * Replays queued commands in FIFO order per aggregate (`entityId`) upon reconnect.
 * - Blocks clinician impersonation (`originalAuthorId !== currentActorId` -> REVIEW_REQUIRED).
 * - Isolates failures per aggregate so one conflicted patient never blocks other patients' syncs.
 */
export async function replayQueuedCommands(params: {
  storage: OfflineStorageAdapter;
  tenantId: string;
  currentActorId: string;
  dispatch: (command: SyncCommandRecord) => Promise<ServerSyncOutcome>;
}): Promise<ReplaySyncResult> {
  const commands = (await params.storage.listCommands(params.tenantId))
    .filter((c) => c.status === 'QUEUED')
    .sort((a, b) => a.observedAtLocalIso.localeCompare(b.observedAtLocalIso));

  const blockedAggregates = new Set<string>();
  const summary: ReplaySyncResult = {
    applied: 0,
    conflicts: 0,
    reviewRequired: 0,
    authRequired: 0,
    retryable: 0,
  };

  for (const cmd of commands) {
    if (blockedAggregates.has(cmd.entityId)) {
      continue;
    }

    const draftId = `${cmd.tenantId}:${cmd.entityType}:${cmd.entityId}`;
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
        await params.storage.putDraft({ ...draft, syncState: 'SYNCHRONIZED' });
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
