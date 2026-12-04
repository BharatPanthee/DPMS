import test from 'node:test';
import assert from 'node:assert/strict';
import { DEXIE_SCHEMA_V2, type OfflineLeaseRecord, isOfflineLeaseValid } from './db';
import {
  InMemoryOfflineStorageAdapter,
  OfflineCapabilityError,
  quarantineUnsyncedDrafts,
  replayQueuedCommands,
  resolveBlockedCommand,
  saveLocalDraftAndEnqueue,
} from './syncQueue';

function makeValidLease(now: Date, overrides: Partial<OfflineLeaseRecord> = {}): OfflineLeaseRecord {
  return {
    leaseId: 'lease-1',
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    actorId: 'doc-a',
    policyVersion: 1,
    issuedAtUtc: now.toISOString(),
    expiresAtUtc: new Date(now.getTime() + 4 * 3600_000).toISOString(),
    serverSignature: 'server-hmac-signature-0123456789abcdef0123456789abcdef',
    ...overrides,
  };
}

test('P1 fix (Dexie schema v2): localDrafts and syncCommands define standalone tenantId indexes', () => {
  const draftIndexes = DEXIE_SCHEMA_V2.localDrafts.split(',').map((s) => s.trim());
  const cmdIndexes = DEXIE_SCHEMA_V2.syncCommands.split(',').map((s) => s.trim());
  assert.ok(draftIndexes.includes('tenantId'), 'localDrafts must index tenantId');
  assert.ok(cmdIndexes.includes('tenantId'), 'syncCommands must index tenantId');
});

test('FR-PLAT-05 / P1 fix (Lease Scope): Offline boundaries block online-only actions, expired leases, unsigned leases, and scope mismatches', async () => {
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
  const expiredLease = makeValidLease(now, { expiresAtUtc: new Date(now.getTime() - 1000).toISOString() });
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

  // Unsigned (client-forged) lease or wrong actor/branch/device lease is rejected
  const unsignedLease = makeValidLease(now, { serverSignature: '' });
  assert.equal(isOfflineLeaseValid(unsignedLease, { tenantId: 'tenant-1', branchId: 'branch-1', deviceId: 'chair-1', actorId: 'doc-a' }, now), false);
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: unsignedLease,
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
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_SCOPE_MISMATCH',
  );

  const wrongActorLease = makeValidLease(now, { actorId: 'doc-other' });
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: wrongActorLease,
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
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_SCOPE_MISMATCH',
  );
});

test('P1 fix (Author Preservation): Saving same entity after clinician handoff preserves quarantined original draft as distinct author-scoped record', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const now = new Date('2026-12-03T10:00:00Z');
  const leaseA = makeValidLease(now, { actorId: 'doc-a' });
  const leaseB = makeValidLease(now, { actorId: 'doc-b' });

  // Doctor A saves an unsigned draft offline and signs out -> quarantined
  const docA = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: leaseA,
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
  const q = await quarantineUnsyncedDrafts(storage, 'tenant-1', 'doc-a');
  assert.equal(q.quarantinedDrafts, 1);

  // Doctor B now edits the EXACT same patient-1 entity -> must NOT overwrite Doctor A's draft!
  const docB = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: leaseB,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-b',
    entityType: 'CHART_DRAFT',
    entityId: 'patient-1',
    baseVersion: 2,
    operation: 'SAVE_ODONTOGRAM_DRAFT',
    payload: { tooth: 46, state: 'COMPOSITE_FILLING_PLANNED' },
    now: new Date(now.getTime() + 5000),
  });

  assert.notEqual(docA.draft.draftId, docB.draft.draftId, 'Draft IDs must be author-scoped');
  assert.equal(docB.draft.addendumToDraftId, docA.draft.draftId, 'Doctor B draft must link as addendum');

  const storedDocA = await storage.getDraft(docA.draft.draftId);
  assert.ok(storedDocA, 'Doctor A quarantined draft must still exist');
  assert.equal(storedDocA.originalAuthorId, 'doc-a');
  assert.equal(storedDocA.syncState, 'QUARANTINED');
  assert.equal(JSON.parse(storedDocA.payloadJson).state, 'CARIES');

  // Replay as Doctor B must NOT submit Doctor A's REVIEW_REQUIRED command AND keeps patient-1 blocked
  let dispatchCalls = 0;
  const replayRes = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-b',
    dispatch: async () => {
      dispatchCalls += 1;
      return { status: 'APPLIED' };
    },
  });
  assert.equal(dispatchCalls, 0, 'Unresolved REVIEW_REQUIRED predecessor by doc-a must block doc-b replay on same entity');
  assert.equal(replayRes.blockedSkipped, 1);
});

test('P1 fix (Persistent Conflict Blocking): Unresolved conflict stays blocked across subsequent replays until explicitly resolved', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const t0 = new Date('2026-12-03T10:00:00Z');
  const lease = makeValidLease(t0);

  const cmdA = await saveLocalDraftAndEnqueue({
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
  const cmdB = await saveLocalDraftAndEnqueue({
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
    payload: { note: 'Step 2 (must stay blocked across repeated replays)' },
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

  // Replay #1: Step 1 conflicts -> Step 2 skipped, patient-clean applied
  const dispatchedRound1: string[] = [];
  const res1 = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      dispatchedRound1.push(cmd.mutationUuid);
      if (cmd.entityId === 'patient-conflict') {
        return { status: 'CONFLICT', reason: 'Server encounter already signed' };
      }
      return { status: 'APPLIED' };
    },
  });
  assert.equal(res1.conflicts, 1);
  assert.equal(res1.applied, 1);
  assert.equal(res1.blockedSkipped, 1);
  assert.deepEqual(dispatchedRound1, [cmdA.command.mutationUuid, okDraft.command.mutationUuid]);

  // Replay #2 WITHOUT resolving Step 1 -> Step 2 MUST STILL BE BLOCKED (0 dispatches!)
  const dispatchedRound2: string[] = [];
  const res2 = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      dispatchedRound2.push(cmd.mutationUuid);
      return { status: 'APPLIED' };
    },
  });
  assert.deepEqual(dispatchedRound2, [], 'Dependent Step 2 must NOT dispatch while Step 1 remains in CONFLICT');
  assert.equal(res2.blockedSkipped, 1);

  // Explicitly resolve Step 1 -> Replay #3 now safely dispatches Step 2!
  await resolveBlockedCommand({
    storage,
    mutationUuid: cmdA.command.mutationUuid,
    resolution: 'DISCARD_AS_APPLIED',
  });
  const dispatchedRound3: string[] = [];
  const res3 = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      dispatchedRound3.push(cmd.mutationUuid);
      return { status: 'APPLIED' };
    },
  });
  assert.deepEqual(dispatchedRound3, [cmdB.command.mutationUuid]);
  assert.equal(res3.applied, 1);
});
