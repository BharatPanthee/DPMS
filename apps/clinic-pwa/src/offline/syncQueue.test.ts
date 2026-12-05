import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEXIE_SCHEMA_V2,
  type OfflineLeasePublicJwk,
  type OfflineLeaseRecord,
  canonicalizeOfflineLeasePayload,
  verifyOfflineLease,
} from './db';
import {
  InMemoryOfflineStorageAdapter,
  OfflineCapabilityError,
  quarantineUnsyncedDrafts,
  replayQueuedCommands,
  resolveBlockedCommand,
  saveLocalDraftAndEnqueue,
} from './syncQueue';
import {
  type KeyValueStorage,
  clearWorkstationBinding,
  isWorkstationBindingActive,
  loadActiveWorkstationBinding,
  loadWorkstationBinding,
  resolveOfflineDbNamespace,
  saveWorkstationBinding,
} from './workstationStore';
import {
  type TaxSettingsSnapshot,
  createInitialTaxFormState,
  editTaxFormFields,
  syncTaxFormWithServer,
} from '../components/taxFormState';
import {
  createEmptyPatientIntakeFormState,
  normalizePatientDetailShape,
} from '../components/patientIntakeState';

async function createTestEs256Signer() {
  const kp = await globalThis.crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  );
  const rawPub = await globalThis.crypto.subtle.exportKey('jwk', kp.publicKey);
  const publicKeyJwk: OfflineLeasePublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: rawPub.x!,
    y: rawPub.y!,
  };

  async function signLease(
    now: Date,
    overrides: Partial<Omit<OfflineLeaseRecord, 'serverSignature'>> = {},
  ): Promise<OfflineLeaseRecord> {
    const unsigned: Omit<OfflineLeaseRecord, 'serverSignature'> = {
      leaseId: '11111111-1111-4111-8111-111111111111',
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deviceId: 'chair-1',
      actorId: 'doc-a',
      membershipId: 'mem-a',
      policyVersion: 1,
      issuedAtUtc: now.toISOString(),
      expiresAtUtc: new Date(now.getTime() + 4 * 3600_000).toISOString(),
      ...overrides,
    };
    const sigBuf = await globalThis.crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      kp.privateKey,
      new TextEncoder().encode(canonicalizeOfflineLeasePayload(unsigned)),
    );
    const serverSignature = Buffer.from(sigBuf).toString('base64url');
    return { ...unsigned, serverSignature };
  }

  return { publicKeyJwk, signLease };
}

function makeMemoryKvStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makeTenantSettings(
  legalName: string,
  pan: string,
  version: number,
  taxMode: 'PAN_EXEMPT' | 'VAT_13_PCT' = 'PAN_EXEMPT',
): TaxSettingsSnapshot {
  return {
    settingsVersion: version,
    settings: {
      smsSenderId: 'SMILE',
      replyToEmail: 'care@clinic.np',
    },
    taxProfile: {
      legalName,
      taxIdentifier: pan,
      taxMode,
    },
    printLayout: {
      receiptPaperSize: '80MM_THERMAL',
      rxPrintMode: 'FULL_BRANDED_HEADER',
      letterheadTopMarginMm: 38,
      letterheadBottomMarginMm: 22,
    },
  };
}

test('P1 fix (Dexie schema v2): localDrafts and syncCommands define standalone tenantId indexes', () => {
  const draftIndexes = DEXIE_SCHEMA_V2.localDrafts.split(',').map((s) => s.trim());
  const cmdIndexes = DEXIE_SCHEMA_V2.syncCommands.split(',').map((s) => s.trim());
  assert.ok(draftIndexes.includes('tenantId'), 'localDrafts must index tenantId');
  assert.ok(cmdIndexes.includes('tenantId'), 'syncCommands must index tenantId');
});

test('FR-PLAT-05 / P1 fix (ES256 Cryptographic Lease Verification): Rejects fabricated signatures, tampered claims, expired leases, scope mismatches, and online-only ops', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const now = new Date('2026-12-03T10:00:00Z');
  const { publicKeyJwk, signLease } = await createTestEs256Signer();
  const validLease = await signLease(now);

  // Genuine ES256 signature verifies cleanly
  const validCheck = await verifyOfflineLease(
    validLease,
    { tenantId: 'tenant-1', branchId: 'branch-1', deviceId: 'chair-1', actorId: 'doc-a' },
    publicKeyJwk,
    now,
  );
  assert.deepEqual(validCheck, { valid: true });

  // Online-only fiscal/signing/booking actions are rejected even with a cryptographically valid lease
  for (const op of ['FINALIZE_INVOICE', 'SIGN_PRESCRIPTION', 'BOOK_APPOINTMENT', 'GRANT_PORTAL_ACCESS']) {
    await assert.rejects(
      saveLocalDraftAndEnqueue({
        storage,
        isOnline: false,
        offlineLease: validLease,
        trustedLeasePublicKeyJwk: publicKeyJwk,
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        deviceId: 'chair-1',
        authorId: 'doc-a',
        entityType: 'ENCOUNTER_DRAFT',
        entityId: 'enc-1',
        baseVersion: 0,
        operation: op,
        payload: {},
        now,
      }),
      (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'ONLINE_ONLY_OPERATION',
    );
  }

  // Fabricated 86-char signature (matching ES256 base64url length) MUST BE REJECTED!
  const forgedLease: OfflineLeaseRecord = {
    ...validLease,
    serverSignature: Buffer.alloc(64, 0xab).toString('base64url'),
  };
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: forgedLease,
      trustedLeasePublicKeyJwk: publicKeyJwk,
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deviceId: 'chair-1',
      authorId: 'doc-a',
      entityType: 'ENCOUNTER_DRAFT',
      entityId: 'enc-1',
      baseVersion: 0,
      operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
      payload: { note: 'Forged' },
      now,
    }),
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_SIGNATURE_INVALID',
  );

  // Tampering with expiresAtUtc on a genuinely signed lease MUST BE REJECTED!
  const tamperedExpiry: OfflineLeaseRecord = {
    ...validLease,
    expiresAtUtc: new Date(now.getTime() + 24 * 3600_000).toISOString(),
  };
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: tamperedExpiry,
      trustedLeasePublicKeyJwk: publicKeyJwk,
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deviceId: 'chair-1',
      authorId: 'doc-a',
      entityType: 'ENCOUNTER_DRAFT',
      entityId: 'enc-1',
      baseVersion: 0,
      operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
      payload: { note: 'Extended expiry' },
      now,
    }),
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_SIGNATURE_INVALID',
  );

  // Expired lease locks offline draft creation
  const expiredLease = await signLease(now, { expiresAtUtc: new Date(now.getTime() - 1000).toISOString() });
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: expiredLease,
      trustedLeasePublicKeyJwk: publicKeyJwk,
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deviceId: 'chair-1',
      authorId: 'doc-a',
      entityType: 'ENCOUNTER_DRAFT',
      entityId: 'enc-1',
      baseVersion: 0,
      operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
      payload: { note: 'Expired' },
      now,
    }),
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_EXPIRED',
  );

  // Wrong actor scope is rejected
  const wrongActorLease = await signLease(now, { actorId: 'doc-other' });
  await assert.rejects(
    saveLocalDraftAndEnqueue({
      storage,
      isOnline: false,
      offlineLease: wrongActorLease,
      trustedLeasePublicKeyJwk: publicKeyJwk,
      tenantId: 'tenant-1',
      branchId: 'branch-1',
      deviceId: 'chair-1',
      authorId: 'doc-a',
      entityType: 'ENCOUNTER_DRAFT',
      entityId: 'enc-1',
      baseVersion: 0,
      operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
      payload: { note: 'Wrong actor' },
      now,
    }),
    (err: unknown) => err instanceof OfflineCapabilityError && err.code === 'OFFLINE_LEASE_SCOPE_MISMATCH',
  );
});

test('P1 fix (Workstation Binding Persistence & Expiry Recovery): Reload and expiry preserve IndexedDB namespace while rejecting expired authorization', async () => {
  const kv = makeMemoryKvStorage();
  const now = new Date('2026-12-04T12:00:00Z');
  const { publicKeyJwk } = await createTestEs256Signer();

  const binding = saveWorkstationBinding(
    {
      tenantId: 'tenant-a',
      branchId: 'branch-1',
      deviceId: 'device-bound-uuid-001',
      deviceName: 'Chair 1 iPad',
      deviceCredential: 'workstation-secret-credential-0123456789abcdef',
      leasePublicKeyJwk: publicKeyJwk,
      expiresAtUtc: new Date(now.getTime() + 30 * 86400_000).toISOString(),
    },
    kv,
  );
  const nsBeforeReload = resolveOfflineDbNamespace('tenant-a', binding);

  // 1. Normal reload restores identical namespace and active authorization
  const restored = loadWorkstationBinding('tenant-a', kv);
  assert.ok(restored, 'Bound workstation identity must be restored after page reload');
  assert.equal(isWorkstationBindingActive(restored, now), true);
  assert.equal(loadActiveWorkstationBinding('tenant-a', kv, now)?.deviceId, binding.deviceId);
  assert.equal(resolveOfflineDbNamespace('tenant-a', restored), nsBeforeReload);

  // Other tenants do not inherit tenant-a's workstation binding
  assert.equal(loadWorkstationBinding('tenant-b', kv), null);

  // 2. After expiry: authorization is REJECTED, yet local DB namespace is RETAINED so saved drafts are never stranded!
  const afterExpiry = new Date(now.getTime() + 31 * 86400_000);
  assert.equal(isWorkstationBindingActive(restored, afterExpiry), false);
  assert.equal(loadActiveWorkstationBinding('tenant-a', kv, afterExpiry), null);
  const retainedIdentity = loadWorkstationBinding('tenant-a', kv);
  assert.ok(retainedIdentity, 'Expired workstation identity must remain loadable for local draft recovery');
  assert.equal(
    resolveOfflineDbNamespace('tenant-a', retainedIdentity),
    nsBeforeReload,
    'Expired binding must NOT fall back to unbound-workstation namespace',
  );

  // 3. Rebinding with a new server deviceId preserves the original local DB namespace
  const rebound = saveWorkstationBinding(
    {
      tenantId: 'tenant-a',
      branchId: 'branch-1',
      deviceId: 'device-bound-uuid-002',
      deviceName: 'Chair 1 iPad (Rebound)',
      deviceCredential: 'new-workstation-secret-credential-0123456789abcd',
      leasePublicKeyJwk: publicKeyJwk,
      expiresAtUtc: new Date(afterExpiry.getTime() + 30 * 86400_000).toISOString(),
    },
    kv,
  );
  assert.equal(rebound.deviceId, 'device-bound-uuid-002');
  assert.equal(
    resolveOfflineDbNamespace('tenant-a', rebound),
    nsBeforeReload,
    'Rebinding an expired workstation must preserve local IndexedDB namespace so old drafts stay accessible',
  );

  clearWorkstationBinding('tenant-a', kv);
  assert.equal(loadWorkstationBinding('tenant-a', kv), null);
});

test('P1 fix (Repeated Offline Saves): Coalescing and dependent version chaining eliminate false self-conflicts', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const t0 = new Date('2026-12-04T10:00:00Z');
  const { publicKeyJwk, signLease } = await createTestEs256Signer();
  const lease = await signLease(t0);

  // Part A: Repeated saves of the same new draft (baseVersion: 0) coalesce into 1 pending command
  const save1 = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'enc-repeat',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Initial offline draft' },
    now: t0,
  });
  const save2 = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'enc-repeat',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Updated offline draft before reconnect' },
    now: new Date(t0.getTime() + 5000),
  });
  assert.equal(save1.coalesced, false);
  assert.equal(save2.coalesced, true);
  assert.equal(save2.command.mutationUuid, save1.command.mutationUuid);
  const queuedAfterRepeat = (await storage.listCommands('tenant-1')).filter((c) => c.status === 'QUEUED');
  assert.equal(queuedAfterRepeat.length, 1, 'Repeated offline saves must coalesce into one pending command');

  let strictServerVersion = 0;
  let serverSavedNote = '';
  const strictReplay = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      if (cmd.baseVersion !== strictServerVersion) {
        return { status: 'CONFLICT', reason: `Version conflict: expected ${strictServerVersion}, got ${cmd.baseVersion}`, serverVersion: strictServerVersion };
      }
      strictServerVersion += 1;
      serverSavedNote = JSON.parse(cmd.payloadJson).note;
      return { status: 'APPLIED', serverVersion: strictServerVersion };
    },
  });
  assert.equal(strictReplay.applied, 1);
  assert.equal(strictReplay.conflicts, 0);
  assert.equal(serverSavedNote, 'Updated offline draft before reconnect');

  // Part B: Two separate non-coalesced commands both queued with baseVersion=0 chain serverVersion cleanly (0 -> 1 -> 2)
  const storageChain = new InMemoryOfflineStorageAdapter();
  await saveLocalDraftAndEnqueue({
    storage: storageChain,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'enc-chain',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Step 1' },
    coalesceQueued: false,
    now: t0,
  });
  await saveLocalDraftAndEnqueue({
    storage: storageChain,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'enc-chain',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Step 2' },
    coalesceQueued: false,
    now: new Date(t0.getTime() + 1000),
  });
  let chainServerVer = 0;
  const seenBaseVersions: number[] = [];
  const chainRes = await replayQueuedCommands({
    storage: storageChain,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      seenBaseVersions.push(cmd.baseVersion);
      if (cmd.baseVersion !== chainServerVer) {
        return { status: 'CONFLICT', reason: 'Version mismatch', serverVersion: chainServerVer };
      }
      chainServerVer += 1;
      return { status: 'APPLIED', serverVersion: chainServerVer };
    },
  });
  assert.deepEqual(seenBaseVersions, [0, 1], 'Dependent queued command must advance baseVersion from 0 to 1');
  assert.equal(chainRes.applied, 2);
  assert.equal(chainRes.conflicts, 0);
});

test('P1 fix (In-Flight Edit Preservation): Replay acknowledgement preserves edits made while request is in-flight and keeps draft LOCAL_ONLY until newer command syncs', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const t0 = new Date('2026-12-04T11:00:00Z');
  const { publicKeyJwk, signLease } = await createTestEs256Signer();
  const lease = await signLease(t0);

  const first = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'enc-inflight',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'First version sent over network' },
    now: t0,
  });

  let serverVer = 0;
  let secondMutationUuid = '';

  // Replay #1: While cmd1 is IN_FLIGHT inside dispatch(), clinician saves a newer local edit!
  const r1 = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      const editedDuringFlight = await saveLocalDraftAndEnqueue({
        storage,
        isOnline: false,
        offlineLease: lease,
        trustedLeasePublicKeyJwk: publicKeyJwk,
        tenantId: 'tenant-1',
        branchId: 'branch-1',
        deviceId: 'chair-1',
        authorId: 'doc-a',
        entityType: 'ENCOUNTER_DRAFT',
        entityId: 'enc-inflight',
        baseVersion: 0,
        operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
        payload: { note: 'Newer edit saved while request was in-flight' },
        now: new Date(t0.getTime() + 2000),
      });
      secondMutationUuid = editedDuringFlight.command.mutationUuid;
      assert.equal(cmd.baseVersion, serverVer);
      serverVer += 1;
      return { status: 'APPLIED', serverVersion: serverVer };
    },
  });
  assert.equal(r1.applied, 1);

  // Immediately after Replay #1: newer local edit MUST NOT be overwritten and MUST stay LOCAL_ONLY!
  const draftAfterR1 = await storage.getDraft(first.draft.draftId);
  assert.ok(draftAfterR1);
  assert.equal(
    JSON.parse(draftAfterR1.payloadJson).note,
    'Newer edit saved while request was in-flight',
    'Replay acknowledgement must NOT overwrite newer local edits with pre-dispatch snapshot',
  );
  assert.equal(draftAfterR1.syncState, 'LOCAL_ONLY', 'Draft with newer queued command must remain LOCAL_ONLY');
  assert.equal(draftAfterR1.baseVersion, 1);

  const queuedCmd2 = await storage.getCommand(secondMutationUuid);
  assert.equal(queuedCmd2?.status, 'QUEUED');
  assert.equal(queuedCmd2?.baseVersion, 1, 'Queued in-flight follow-up command must advance baseVersion to 1');

  // Replay #2: Dispatches newer edit cleanly at baseVersion=1 -> advances server to v2 and marks SYNCHRONIZED
  let finalServerNote = '';
  const r2 = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      assert.equal(cmd.mutationUuid, secondMutationUuid);
      assert.equal(cmd.baseVersion, 1);
      serverVer += 1;
      finalServerNote = JSON.parse(cmd.payloadJson).note;
      return { status: 'APPLIED', serverVersion: serverVer };
    },
  });
  assert.equal(r2.applied, 1);
  assert.equal(r2.conflicts, 0);
  assert.equal(finalServerNote, 'Newer edit saved while request was in-flight');

  const draftAfterR2 = await storage.getDraft(first.draft.draftId);
  assert.equal(draftAfterR2?.syncState, 'SYNCHRONIZED');
  assert.equal(draftAfterR2?.baseVersion, 2);
});

test('P1 fix (Tax Form Tenant Reset): Dirty edits in Tenant A are cleared on logout/tenant switch and never overwrite Tenant B', () => {
  const settingsA = makeTenantSettings('Himalaya Dental Pvt. Ltd.', '301111111', 3, 'VAT_13_PCT');
  const settingsB = makeTenantSettings('Pokhara Smile Clinic', '302222222', 1, 'PAN_EXEMPT');

  // 1. Load Tenant A settings and make dirty unsaved edits
  let state = createInitialTaxFormState('tenant-a', settingsA);
  state = editTaxFormFields(state, { legalName: 'EDITED TENANT A DIRTY', taxIdentifier: '309999999' });
  assert.equal(state.isDirty, true);
  assert.equal(state.fields.legalName, 'EDITED TENANT A DIRTY');

  // Same-tenant background refresh preserves dirty edits & raises staleServerNotice
  const sameTenantRefresh = syncTaxFormWithServer(
    state,
    'tenant-a',
    makeTenantSettings('Himalaya Dental Pvt. Ltd.', '301111111', 4, 'VAT_13_PCT'),
  );
  assert.equal(sameTenantRefresh.isDirty, true);
  assert.equal(sameTenantRefresh.fields.legalName, 'EDITED TENANT A DIRTY');
  assert.equal(sameTenantRefresh.staleServerNotice, true);

  // 2. Log out of Tenant A -> MUST reset isDirty and clear Tenant A field values
  state = syncTaxFormWithServer(state, null, null);
  assert.equal(state.isDirty, false);
  assert.equal(state.fields.legalName, '');
  assert.equal(state.fields.taxIdentifier, '');

  // 3. Log into Tenant B -> Tenant B settings hydrate cleanly with ZERO bleed from Tenant A
  state = syncTaxFormWithServer(state, 'tenant-b', settingsB);
  assert.equal(state.tenantId, 'tenant-b');
  assert.equal(state.isDirty, false);
  assert.equal(state.fields.legalName, 'Pokhara Smile Clinic');
  assert.equal(state.fields.taxIdentifier, '302222222');
  assert.equal(state.fields.taxMode, 'PAN_EXEMPT');

  // 4. Direct tenant switch without intermediate null also resets dirty state immediately
  const dirtyB = editTaxFormFields(state, { legalName: 'DIRTY B' });
  const switchedToA = syncTaxFormWithServer(dirtyB, 'tenant-a', settingsA);
  assert.equal(switchedToA.isDirty, false);
  assert.equal(switchedToA.fields.legalName, 'Himalaya Dental Pvt. Ltd.');
});

test('P1 fix (Author Preservation): Saving same entity after clinician handoff preserves quarantined original draft as distinct author-scoped record', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const now = new Date('2026-12-03T10:00:00Z');
  const { publicKeyJwk, signLease } = await createTestEs256Signer();
  const leaseA = await signLease(now, { actorId: 'doc-a' });
  const leaseB = await signLease(now, { actorId: 'doc-b' });

  const docA = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: leaseA,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'CHART_DRAFT',
    entityId: 'patient-1',
    baseVersion: 0,
    operation: 'SAVE_ODONTOGRAM_DRAFT',
    payload: { tooth: 46, state: 'CARIES' },
    now,
  });
  const q = await quarantineUnsyncedDrafts(storage, 'tenant-1', 'doc-a');
  assert.equal(q.quarantinedDrafts, 1);

  const docB = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: leaseB,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-b',
    entityType: 'CHART_DRAFT',
    entityId: 'patient-1',
    baseVersion: 0,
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
  assert.equal(dispatchCalls, 0);
  assert.equal(replayRes.blockedSkipped, 1);
});

test('P1 fix (Persistent Conflict Blocking): Unresolved conflict stays blocked across subsequent replays until explicitly resolved', async () => {
  const storage = new InMemoryOfflineStorageAdapter();
  const t0 = new Date('2026-12-03T10:00:00Z');
  const { publicKeyJwk, signLease } = await createTestEs256Signer();
  const lease = await signLease(t0);

  const cmdA = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'patient-conflict',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Step 1' },
    now: t0,
  });
  const cmdB = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'patient-conflict',
    baseVersion: 1,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Step 2' },
    coalesceQueued: false,
    now: new Date(t0.getTime() + 1000),
  });
  const okDraft = await saveLocalDraftAndEnqueue({
    storage,
    isOnline: false,
    offlineLease: lease,
    trustedLeasePublicKeyJwk: publicKeyJwk,
    tenantId: 'tenant-1',
    branchId: 'branch-1',
    deviceId: 'chair-1',
    authorId: 'doc-a',
    entityType: 'ENCOUNTER_DRAFT',
    entityId: 'patient-clean',
    baseVersion: 0,
    operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
    payload: { note: 'Clean patient draft' },
    now: new Date(t0.getTime() + 2000),
  });

  // Command carries the signed lease metadata for server-side replay verification
  assert.equal(cmdA.command.leaseId, lease.leaseId);
  assert.equal(cmdA.command.leaseSignature, lease.serverSignature);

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
      return { status: 'APPLIED', serverVersion: 1 };
    },
  });
  assert.equal(res1.conflicts, 1);
  assert.equal(res1.applied, 1);
  assert.equal(res1.blockedSkipped, 1);
  assert.deepEqual(dispatchedRound1, [cmdA.command.mutationUuid, okDraft.command.mutationUuid]);

  // Synchronized clean draft updated its baseVersion to authoritative serverVersion=1
  const syncedClean = await storage.getDraft(okDraft.draft.draftId);
  assert.equal(syncedClean?.baseVersion, 1);

  const dispatchedRound2: string[] = [];
  const res2 = await replayQueuedCommands({
    storage,
    tenantId: 'tenant-1',
    currentActorId: 'doc-a',
    dispatch: async (cmd) => {
      dispatchedRound2.push(cmd.mutationUuid);
      return { status: 'APPLIED', serverVersion: 2 };
    },
  });
  assert.deepEqual(dispatchedRound2, []);
  assert.equal(res2.blockedSkipped, 1);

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
      return { status: 'APPLIED', serverVersion: 2 };
    },
  });
  assert.deepEqual(dispatchedRound3, [cmdB.command.mutationUuid]);
  assert.equal(res3.applied, 1);
});

test('P1 fixes (Reception Intake Reset & Detail Normalization): Reset clears all clinical flags/demographics and detail shape never crashes on .relationships.length', () => {
  // Simulate a prior patient with high-risk medical red flags, RECORDED history, exact DOB, gender & address
  const dirtyPatient = {
    ...createEmptyPatientIntakeFormState(),
    fullName: 'Sita Devi',
    gender: 'FEMALE' as const,
    ageMode: 'EXACT_DOB' as const,
    dobAd: '1992-03-15',
    approxAge: '34',
    noPhone: true,
    district: 'Lalitpur',
    tole: 'Patan',
    medicalHistoryStatus: 'RECORDED' as const,
    redFlags: {
      bp: true,
      diabetes: true,
      bloodThinners: true,
      allergies: true,
      pregnancy: true,
    },
    painScoreInput: '8',
    chiefComplaint: 'Severe molar pain',
    duplicateOverrideReason: 'Different person',
  };
  assert.equal(dirtyPatient.redFlags.pregnancy, true);
  assert.equal(dirtyPatient.medicalHistoryStatus, 'RECORDED');

  // After registration succeeds, reset MUST clear every patient-specific field so next walk-in inherits nothing
  const reset = createEmptyPatientIntakeFormState();
  assert.equal(reset.fullName, '');
  assert.equal(reset.gender, 'UNDISCLOSED');
  assert.equal(reset.ageMode, 'APPROXIMATE');
  assert.equal(reset.dobAd, '');
  assert.equal(reset.approxAge, '');
  assert.equal(reset.district, '');
  assert.equal(reset.tole, '');
  assert.equal(reset.medicalHistoryStatus, 'UNKNOWN');
  assert.deepEqual(reset.redFlags, {
    bp: false,
    diabetes: false,
    bloodThinners: false,
    allergies: false,
    pregnancy: false,
  });
  assert.equal(reset.painScoreInput, '');
  assert.equal(reset.chiefComplaint, '');
  assert.equal(reset.duplicateOverrideReason, '');

  // Detail normalization guarantees defined arrays so selectedPatient.relationships.length never throws TypeError
  const normalized = normalizePatientDetailShape({
    patientId: 'p-1',
    opdId: 'OPD-2083-0001',
    fullName: 'Hari Thapa',
  });
  assert.equal(normalized.relationships.length, 0);
  assert.equal(normalized.contacts.length, 0);
  assert.equal(normalized.identifiers.length, 0);
  assert.equal(normalized.communicationAuthorizations.length, 0);
});
