import test from 'node:test';
import assert from 'node:assert/strict';
import type { OfflineLeaseRecord } from './db';
import {
  InMemoryOfflineStorageAdapter,
  OfflineCapabilityError,
  quarantineUnsyncedDrafts,
  replayQueuedCommands,
  saveLocalDraftAndEnqueue,
} from './syncQueue';

function makeValidLease(now: Date): OfflineLeaseRecord {
  return {
    leaseId: 'lease-1',
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    actorId: 'doc-a',
    policyVersion: 1,
    issuedAtUtc: now.toISOString(),
    expiresAtUtc: new Date(now.getTime() + 4 * 3600_000).toISOString(),
  };
}

test('FR-PLAT-05 / US-P0-011: Offline capability boundaries block online-only actions and enforce unexpired offline lease', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const now = new Date('2026-12-03T10:00:00Z');
  const validLease = makeValidLease(now);

  // Online-only fiscal/signing/booking actions are rejected even with a valid lease
  for (const op of ['FINALIZE_INVOICE', 'SIGN_PRESCRIPTION', 'BOOK_APPOINTMENT', 'GRANT_PORTAL_ACCESS']) {
    await assert.rejects(
      saveLocalDraftAndEnqueue({
        storage,
        isOnline: false,
        offlineLease: validLease,
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        deviceId: 'chair-1',
        authorId: 'doc-a',
        entityType: 'ENCOUNTER_DRAFT',
        entityId: 'enc-1',
        baseVersion: 1,
        operation: op,
        payload: {},
        now,
      }),
      (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'ONLINE_ONLY_OPERATION',
    );
  }

  // Expired lease locks offline draft creation
  const expiredLease: OfflineLeaseRecord = {
    ...validLease,
    expiresAtUtc: new Date(now.getTime() - 1000).toISOString(),
  };
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: expiredLease,
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deviceId: 'chair-1',
      authorId: 'doc-a',
      entityType: 'ENCOUNTER_DRAFT',
      entityId: 'enc-1',
      baseVersion: 1,
      operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
      payload: { note: 'Draft' },
      now,
    }),
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_EXPIRED',
  );
});

test('SECURITY-AND-OFFLINE §§6-7: Clinician switch/logout quarantines unsynced drafts and blocks author impersonation', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const now = new Date('2026-12-03T10:00:00Z');
  const lease = makeValidLease(now);

  // Doctor A saves an unsigned draft offline
  const { draft, command } = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'CHART_DRAFT',
    entityId: 'patient-1',
    baseVersion: 2,
    operation: 'SAVE_ODONTOGRAM_DRAFT',
    payload: { tooth: 46, state: 'CARIES' },
    now,
  });
  assert.equal(draft.syncState, 'LOCAL_ONLY');
  assert.equal(draft.originalAuthorId, 'doc-a');
  assert.equal(command.status, 'QUEUED');

  // If Doctor B tries to replay Doctor A's queued command, impersonation is blocked without calling dispatch
  let dispatchCalls = 0;
  const blockedReplay = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-b',
    dispatch: async () => {
      dispatchCalls += 1;
      return { status: 'APPLIED' };
    },
  });
  assert.equal(dispatchCalls, 0, 'Doctor B must never submit Doctor A draft as Doctor B');
  assert.equal(blockedReplay.reviewRequired, 1);

  const afterBlocked = await storage.getDraft(draft.draftId);
  assert.equal(afterBlocked?.syncState, 'QUARANTINED');
  assert.equal(afterBlocked?.originalAuthorId, 'doc-a', 'Original authorship must be preserved');

  // Logout quarantines unsynced drafts rather than silently deleting them
  const second = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'VITALS_DRAFT',
    entityId: 'patient-2',
    baseVersion: 1,
    operation: 'SAVE_VITALS_DRAFT',
    payload: { bp: '120/80' },
    now: new Date(now.getTime() + 1000),
  });
  const q = await quarantineUnsyncedDrafts(storage, 'tenant-1', 'doc-a');
  assert.equal(q.quarantinedDrafts, 2);
  assert.equal(q.reviewCommands, 1);
  const kept = await storage.getDraft(second.draft.draftId);
  assert.ok(kept, 'Unsynced draft must never be deleted on logout');
  assert.equal(kept.syncState, 'QUARANTINED');
});

test('SECURITY-AND-OFFLINE §7: Per-aggregate conflict isolation allows other patients to sync cleanly in order', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const t0 = new Date('2026-12-03T10:00:00Z');
  const lease = makeValidLease(t0);

  await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'patient-conflict',
    baseVersion: 1,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Step 1' },
    now: t0,
  });
  await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'patient-conflict',
    baseVersion: 2,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Step 2 (must pause behind conflict)' },
    now: new Date(t0.getTime() + 1000),
  });
  const okDraft = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'patient-clean',
    baseVersion: 1,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Clean patient draft' },
    now: new Date(t0.getTime() + 2000),
  });

  const dispatchedEntities: string[] = [];
  const res = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      dispatchedEntities.push(cmd.entityId);
      if (cmd.entityId === 'patient-conflict') {
        return { status: 'CONFLICT', reason: 'Server encounter already signed' };
      }
      return { status: 'APPLIED' };
    },
  });

  assert.equal(res.conflicts, 1);
  assert.equal(res.applied, 1);
  // Step 2 for patient-conflict was NOT dispatched after Step 1 conflicted, while patient-clean succeeded!
  assert.deepEqual(dispatchedEntities, ['patient-conflict', 'patient-clean']);

  const cleanDraftAfter = await storage.getDraft(okDraft.draft.draftId);
  assert.equal(cleanDraftAfter?.syncState, 'SYNCHRONIZED');
});
