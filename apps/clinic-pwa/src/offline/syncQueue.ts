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
 * - Requires a cryptographically verified ES256, unexpired, identity- and device-bound offline lease when disconnected.
 * - Coalesces repeated pending `QUEUED` edits for the same author-scoped draft+operation and chains
 *   authoritative `serverVersion` across any dependent `QUEUED` commands on acknowledgement so repeated
 *   offline saves never self-conflict.
 * - Executes every replay acknowledgement transactionally against the CURRENT draft & queue state so
 *   edits saved while a request is in-flight are never overwritten or prematurely marked `SYNCHRONIZED`.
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
  runTransaction<T>(fn: (tx: OfflineStorageAdapter) => Promise<T>): Promise<T>;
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

  async runTransaction<T>(fn: (tx: OfflineStorageAdapter) => Promise<T>): Promise<T> {
    return this.db.transaction('rw', this.db.localDrafts, this.db.syncCommands, async () => fn(this));
  }
}

export class InMemoryOfflineStorageAdapter implements OfflineStorageAdapter {
  private readonly drafts = new Map<string, LocalDraftRecord>();
  private readonly commands = new Map<string, SyncCommandRecord>();
  private txTail: Promise<void> = Promise.resolve();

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

  async runTransaction<T>(fn: (tx: OfflineStorageAdapter) => Promise<T>): Promise<T> {
    const prev = this.txTail;
    let release!: () => void;
    this.txTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn(this);
    } finally {
      release();
    }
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
  /**
   * When true (default), repeated saves while a matching `QUEUED` (not yet dispatched) command
   * already exists for the same author-scoped draft & operation coalesce into that queued command,
   * preventing self-conflicting duplicate `baseVersion` submissions.
   */
  coalesceQueued?: boolean;
  now?: Date;
}

/**
 * Persists an unsigned local clinical/proforma draft immediately under an author-scoped key and
 * enqueues (or coalesces into a pending `QUEUED`) idempotent sync command inside a single storage
 * transaction.
 * - Enforces V4.1 offline capability matrix & cryptographically verified ES256 offline lease when offline.
 * - If another clinician holds an unsynced/quarantined draft for the same entity, preserves that
 *   clinician's draft untouched and records the new clinician's entry as a linked addendum draft.
 */
export async function saveLocalDraftAndEnqueue(
  params: EnqueueDraftParams,
): Promise<{ draft: LocalDraftRecord; command: SyncCommandRecord; coalesced: boolean }> {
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
  const shouldCoalesce = params.coalesceQueued !== false;

  return params.storage.runTransaction(async (tx) => {
    const [existingTenantDrafts, existingTenantCommands, currentDraft] = await Promise.all([
      tx.listDrafts(params.tenantId),
      tx.listCommands(params.tenantId),
      tx.getDraft(draftId),
    ]);

    const priorOtherAuthorDraft = existingTenantDrafts.find(
      (d) =>
        d.entityType === params.entityType &&
        d.entityId === params.entityId &&
        d.originalAuthorId !== params.authorId &&
        d.syncState !== 'SYNCHRONIZED',
    );

    const payloadJson = JSON.stringify(
      priorOtherAuthorDraft
        ? { ...params.payload, addendumToDraftId: priorOtherAuthorDraft.draftId }
        : params.payload,
    );

    // Find an unsent `QUEUED` command for the exact same author-scoped draft & operation
    const existingQueuedCmd = shouldCoalesce
      ? existingTenantCommands
          .filter(
            (c) =>
              c.status === 'QUEUED' &&
              c.entityType === params.entityType &&
              c.entityId === params.entityId &&
              c.originalAuthorId === params.authorId &&
              c.operation === params.operation,
          )
          .sort((a, b) => b.observedAtLocalIso.localeCompare(a.observedAtLocalIso))[0]
      : undefined;

    const effectiveBaseVersion = existingQueuedCmd
      ? existingQueuedCmd.baseVersion
      : currentDraft
        ? Math.max(currentDraft.baseVersion, params.baseVersion)
        : params.baseVersion;

    const mutationUuid = existingQueuedCmd ? existingQueuedCmd.mutationUuid : generateUuid();

    const command: SyncCommandRecord = {
      mutationUuid,
      tenantId: params.tenantId,
      branchId: params.branchId,
      deviceId: params.deviceId,
      originalAuthorId: params.authorId,
      entityType: params.entityType,
      entityId: params.entityId,
      baseVersion: effectiveBaseVersion,
      operation: params.operation,
      schemaVersion: 1,
      payloadJson,
      observedAtLocalIso: nowIso,
      ...(params.offlineLease
        ? {
            leaseId: params.offlineLease.leaseId,
            leaseSignature: params.offlineLease.serverSignature,
          }
        : existingQueuedCmd?.leaseId
          ? {
              leaseId: existingQueuedCmd.leaseId,
              leaseSignature: existingQueuedCmd.leaseSignature,
            }
          : {}),
      status: 'QUEUED',
    };

    const draft: LocalDraftRecord = {
      draftId,
      tenantId: params.tenantId,
      branchId: params.branchId,
      deviceId: params.deviceId,
      originalAuthorId: params.authorId,
      entityType: params.entityType,
      entityId: params.entityId,
      baseVersion: effectiveBaseVersion,
      lastMutationUuid: mutationUuid,
      payloadJson,
      syncState: 'LOCAL_ONLY',
      ...(priorOtherAuthorDraft ? { addendumToDraftId: priorOtherAuthorDraft.draftId } : {}),
      observedAtLocalIso: nowIso,
      updatedAtIso: nowIso,
    };

    await tx.putDraft(draft);
    await tx.putCommand(command);
    return { draft, command, coalesced: Boolean(existingQueuedCmd) };
  });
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
  return storage.runTransaction(async (tx) => {
    const [drafts, commands] = await Promise.all([
      tx.listDrafts(tenantId),
      tx.listCommands(tenantId),
    ]);

    let quarantinedDrafts = 0;
    for (const draft of drafts) {
      if (draft.originalAuthorId === originalAuthorId && draft.syncState !== 'SYNCHRONIZED') {
        await tx.putDraft({ ...draft, syncState: 'QUARANTINED' });
        quarantinedDrafts += 1;
      }
    }

    let reviewCommands = 0;
    for (const cmd of commands) {
      if (cmd.originalAuthorId === originalAuthorId && (cmd.status === 'QUEUED' || cmd.status === 'IN_FLIGHT')) {
        await tx.putCommand({
          ...cmd,
          status: 'REVIEW_REQUIRED',
          lastError: 'Original clinician session ended before sync; requires original author reauth or explicit addendum review.',
        });
        reviewCommands += 1;
      }
    }

    return { quarantinedDrafts, reviewCommands };
  });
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
  return params.storage.runTransaction(async (tx) => {
    const cmd = await tx.getCommand(params.mutationUuid);
    if (!cmd) return null;
    const updated: SyncCommandRecord = {
      ...cmd,
      baseVersion: params.updatedBaseVersion ?? cmd.baseVersion,
      payloadJson: params.updatedPayloadJson ?? cmd.payloadJson,
      status: params.resolution === 'REQUEUE' ? 'QUEUED' : 'APPLIED',
      lastError: undefined,
    };
    await tx.putCommand(updated);
    const draftId = buildAuthorScopedDraftId(cmd.tenantId, cmd.entityType, cmd.entityId, cmd.originalAuthorId);
    const draft = await tx.getDraft(draftId);
    if (draft) {
      const tenantCmds = await tx.listCommands(cmd.tenantId);
      const hasOtherPending = tenantCmds.some(
        (c) =>
          c.mutationUuid !== updated.mutationUuid &&
          c.entityType === cmd.entityType &&
          c.entityId === cmd.entityId &&
          c.originalAuthorId === cmd.originalAuthorId &&
          c.status !== 'APPLIED',
      );
      await tx.putDraft({
        ...draft,
        baseVersion: updated.baseVersion,
        ...(params.updatedPayloadJson !== undefined ? { payloadJson: params.updatedPayloadJson } : {}),
        syncState:
          params.resolution === 'REQUEUE' || hasOtherPending ? 'LOCAL_ONLY' : 'SYNCHRONIZED',
      });
    }
    return updated;
  });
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
 * - Re-reads each command and draft transactionally right before dispatch and right on acknowledgement
 *   so:
 *     (a) newer edits saved while a request is in-flight are NEVER overwritten or falsely marked
 *         `SYNCHRONIZED`, and
 *     (b) remaining queued commands for the same draft automatically advance their `baseVersion` to
 *         the server's acknowledged `serverVersion` (preventing false self-conflicts).
 * - Blocks clinician impersonation (`originalAuthorId !== currentActorId` -> REVIEW_REQUIRED).
 * - Isolates failures per aggregate so one conflicted patient never blocks other patients' syncs.
 */
export async function replayQueuedCommands(params: {
  storage: OfflineStorageAdapter;
  tenantId: string;
  currentActorId: string;
  dispatch: (command: SyncCommandRecord) => Promise<ServerSyncOutcome>;
}): Promise<ReplaySyncResult> {
  const initialCommands = await params.storage.listCommands(params.tenantId);

  // Persist blocking across repeated replay invocations until explicit resolution
  const blockedAggregates = new Set<string>();
  for (const cmd of initialCommands) {
    if (BLOCKING_COMMAND_STATUSES.has(cmd.status)) {
      blockedAggregates.add(cmd.entityId);
    }
  }

  const queuedMutationIds = initialCommands
    .filter((c) => c.status === 'QUEUED')
    .sort((a, b) => a.observedAtLocalIso.localeCompare(b.observedAtLocalIso))
    .map((c) => c.mutationUuid);

  const summary: ReplaySyncResult = {
    applied: 0,
    conflicts: 0,
    reviewRequired: 0,
    authRequired: 0,
    retryable: 0,
    blockedSkipped: 0,
  };

  for (const mutationUuid of queuedMutationIds) {
    // Re-read current command state transactionally before dispatch (picks up chained baseVersion updates)
    const preDispatch = await params.storage.runTransaction(async (tx) => {
      const currentCmd = await tx.getCommand(mutationUuid);
      if (!currentCmd || currentCmd.status !== 'QUEUED') {
        return { action: 'SKIP_MISSING' as const };
      }

      if (blockedAggregates.has(currentCmd.entityId)) {
        return { action: 'BLOCKED' as const };
      }

      const draftId = buildAuthorScopedDraftId(
        currentCmd.tenantId,
        currentCmd.entityType,
        currentCmd.entityId,
        currentCmd.originalAuthorId,
      );
      const currentDraft = await tx.getDraft(draftId);

      // Prevent clinician impersonation across workstation handoff (SECURITY-AND-OFFLINE.md §7)
      if (currentCmd.originalAuthorId !== params.currentActorId) {
        await tx.putCommand({
          ...currentCmd,
          status: 'REVIEW_REQUIRED',
          lastError: `Authored by ${currentCmd.originalAuthorId}; current clinician ${params.currentActorId} cannot submit without explicit addendum review.`,
        });
        if (currentDraft) {
          await tx.putDraft({ ...currentDraft, syncState: 'QUARANTINED' });
        }
        blockedAggregates.add(currentCmd.entityId);
        return { action: 'REVIEW_REQUIRED' as const };
      }

      const inFlightCmd: SyncCommandRecord = { ...currentCmd, status: 'IN_FLIGHT' };
      await tx.putCommand(inFlightCmd);
      if (currentDraft && (!currentDraft.lastMutationUuid || currentDraft.lastMutationUuid === currentCmd.mutationUuid)) {
        await tx.putDraft({ ...currentDraft, syncState: 'SYNCING' });
      }
      return { action: 'DISPATCH' as const, command: inFlightCmd, draftId };
    });

    if (preDispatch.action === 'SKIP_MISSING') {
      continue;
    }
    if (preDispatch.action === 'BLOCKED') {
      summary.blockedSkipped += 1;
      continue;
    }
    if (preDispatch.action === 'REVIEW_REQUIRED') {
      summary.reviewRequired += 1;
      continue;
    }

    const activeCmd = preDispatch.command;
    const draftId = preDispatch.draftId;

    let outcome: ServerSyncOutcome;
    try {
      outcome = await params.dispatch(activeCmd);
    } catch (err) {
      outcome = {
        status: 'RETRYABLE',
        reason: err instanceof Error ? err.message : 'Network error during sync replay.',
      };
    }

    // Apply acknowledgement transactionally against the CURRENT draft & queue (never overwriting newer edits!)
    await params.storage.runTransaction(async (tx) => {
      const [currentDraft, tenantCommands] = await Promise.all([
        tx.getDraft(draftId),
        tx.listCommands(params.tenantId),
      ]);

      if (outcome.status === 'APPLIED' || outcome.status === 'ALREADY_APPLIED') {
        await tx.putCommand({ ...activeCmd, status: 'APPLIED', lastError: undefined });

        const nextServerVersion =
          typeof outcome.serverVersion === 'number'
            ? outcome.serverVersion
            : Math.max(currentDraft?.baseVersion ?? 0, activeCmd.baseVersion + 1);

        // Advance `baseVersion` on any remaining QUEUED commands for the same draft that targeted
        // the just-applied baseVersion, preventing false self-conflicts on dependent edits.
        let hasRemainingPendingForDraft = false;
        for (const other of tenantCommands) {
          if (other.mutationUuid === activeCmd.mutationUuid) continue;
          if (
            other.entityType === activeCmd.entityType &&
            other.entityId === activeCmd.entityId &&
            other.originalAuthorId === activeCmd.originalAuthorId &&
            other.status !== 'APPLIED'
          ) {
            hasRemainingPendingForDraft = true;
            if (other.status === 'QUEUED' && other.baseVersion === activeCmd.baseVersion) {
              await tx.putCommand({ ...other, baseVersion: nextServerVersion });
            }
          }
        }

        if (currentDraft) {
          const isLatestMutation =
            !currentDraft.lastMutationUuid ||
            currentDraft.lastMutationUuid === activeCmd.mutationUuid;
          const nextSyncState =
            isLatestMutation && !hasRemainingPendingForDraft
              ? 'SYNCHRONIZED'
              : currentDraft.syncState === 'QUARANTINED'
                ? 'QUARANTINED'
                : 'LOCAL_ONLY';

          // Preserve currentDraft's latest payloadJson, updatedAtIso, and lastMutationUuid!
          await tx.putDraft({
            ...currentDraft,
            baseVersion: Math.max(currentDraft.baseVersion, nextServerVersion),
            syncState: nextSyncState,
          });
        }
        summary.applied += 1;
      } else if (outcome.status === 'CONFLICT') {
        await tx.putCommand({ ...activeCmd, status: 'CONFLICT', lastError: outcome.reason });
        if (currentDraft) {
          await tx.putDraft({ ...currentDraft, syncState: 'CONFLICT' });
        }
        blockedAggregates.add(activeCmd.entityId);
        summary.conflicts += 1;
      } else if (outcome.status === 'AUTH_REQUIRED') {
        await tx.putCommand({ ...activeCmd, status: 'AUTH_REQUIRED', lastError: outcome.reason });
        if (currentDraft) {
          await tx.putDraft({
            ...currentDraft,
            syncState: currentDraft.syncState === 'QUARANTINED' ? 'QUARANTINED' : 'LOCAL_ONLY',
          });
        }
        blockedAggregates.add(activeCmd.entityId);
        summary.authRequired += 1;
      } else if (outcome.status === 'REVIEW_REQUIRED') {
        await tx.putCommand({ ...activeCmd, status: 'REVIEW_REQUIRED', lastError: outcome.reason });
        if (currentDraft) {
          await tx.putDraft({ ...currentDraft, syncState: 'QUARANTINED' });
        }
        blockedAggregates.add(activeCmd.entityId);
        summary.reviewRequired += 1;
      } else {
        await tx.putCommand({ ...activeCmd, status: 'QUEUED', lastError: outcome.reason });
        if (currentDraft) {
          await tx.putDraft({
            ...currentDraft,
            syncState: currentDraft.syncState === 'QUARANTINED' ? 'QUARANTINED' : 'LOCAL_ONLY',
          });
        }
        blockedAggregates.add(activeCmd.entityId);
        summary.retryable += 1;
      }
    });
  }

  return summary;
}
