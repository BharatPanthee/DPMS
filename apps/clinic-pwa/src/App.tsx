import { FormEvent, useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  BS_DATASET_METADATA,
  adToBs,
  getClinicBusinessDateAd,
  getNepalFiscalYearBs,
} from '@dpms/bs-calendar';
import { FEATURE_FLAGS, FeatureFlagKey } from '@dpms/shared';
import {
  ApiClientError,
  TenantSettingsState,
  TenantUsageState,
  clinicApi,
  resolveApiUrl,
} from './api/client';
import { BsAdDatePicker } from './components/BsAdDatePicker';
import { NotificationOpsCard } from './components/NotificationOpsCard';
import { PatientPortalCard } from './components/PatientPortalCard';
import { PatientReceptionCard } from './components/PatientReceptionCard';
import { QrCheckinDeskCard } from './components/QrCheckinDeskCard';
import { TaxPrintAlignmentCard } from './components/TaxPrintAlignmentCard';
import {
  DpmsOfflineDatabase,
  LocalDraftRecord,
  SyncCommandRecord,
  verifyOfflineLease,
} from './offline/db';
import {
  DexieOfflineStorageAdapter,
  OfflineCapabilityError,
  buildAuthorScopedDraftId,
  quarantineUnsyncedDrafts,
  replayQueuedCommands,
  saveLocalDraftAndEnqueue,
} from './offline/syncQueue';
import {
  PersistedWorkstationBinding,
  isWorkstationBindingActive,
  loadWorkstationBinding,
  resolveOfflineDbNamespace,
  saveWorkstationBinding,
} from './offline/workstationStore';
import { useClinicSessionStore } from './store/sessionStore';

const NAV_MODULES: ReadonlyArray<{ label: string; flag: FeatureFlagKey; release: string }> = [
  { label: 'Reception & 5-Way Lookup', flag: 'FEAT_CORE_PMS_5WAY_LOOKUP', release: 'R1' },
  { label: '2-Way Visit Confirmation', flag: 'FEAT_2WAY_VISIT_CONFIRM', release: 'R1' },
  { label: 'Wall QR Staging Queue', flag: 'FEAT_WALL_QR_SELF_CHECKIN', release: 'R2' },
  { label: 'Patient Portal Admin', flag: 'FEAT_CLIENT_PATIENT_PORTAL', release: 'R2' },
  { label: 'RVG Sensor Bridge', flag: 'FEAT_RVG_FOLDER_BRIDGE', release: 'R2' },
  { label: 'External Lab Portal', flag: 'FEAT_EXTERNAL_LAB_PORTAL', release: 'R3' },
  { label: 'FIFO Inventory & PO/GRN', flag: 'FEAT_FIFO_INVENTORY_PO_GRN', release: 'R3' },
  { label: 'Specialist Commissions', flag: 'FEAT_SPECIALIST_COMMISSIONS', release: 'R3' },
  { label: 'Dynamic QR Gateways', flag: 'FEAT_DYNAMIC_QR_WEBHOOKS', release: 'R2' },
  { label: 'Multi-Branch Roll-Up', flag: 'FEAT_MULTI_BRANCH_ROLLUP', release: 'R3' },
];

const WORKSTATION_DEVICE_ID = 'r0-workstation-local';

export function App() {
  const {
    isOnline,
    setOnline,
    accessToken,
    principal,
    mfaEnrollmentRequired,
    setAuthSession,
    clearAuthSession,
    calendarPrimaryMode,
    setCalendarPrimaryMode,
    branding,
    setBranding,
    entitlements,
    setEntitlements,
    offlineLease,
    setOfflineLease,
    canUseFeature,
    hasValidOfflineLease,
  } = useClinicSessionStore();

  const tenantSlugId = useId();
  const emailId = useId();
  const passwordId = useId();
  const totpId = useId();
  const mfaVerifyId = useId();
  const logoFileId = useId();
  const draftEntityId = useId();
  const draftNotesId = useId();

  // Auth form state
  const [tenantSlug, setTenantSlug] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [mfaChallengeNeeded, setMfaChallengeNeeded] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authStatus, setAuthStatus] = useState<string | null>(null);
  const [busyAuth, setBusyAuth] = useState(false);

  // MFA enrollment state
  const [enrollData, setEnrollData] = useState<{ secretBase32: string; otpauthUri: string } | null>(null);
  const [enrollTotp, setEnrollTotp] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  // Branding upload, usage meters & IRD tax/print settings state
  const [brandingMessage, setBrandingMessage] = useState<string | null>(null);
  const [brandingError, setBrandingError] = useState<string | null>(null);
  const [busyBranding, setBusyBranding] = useState(false);
  const [usageSummary, setUsageSummary] = useState<TenantUsageState | null>(null);
  const [tenantSettings, setTenantSettings] = useState<TenantSettingsState | null>(null);

  // Dual BS/AD date picker state
  const todayAd = getClinicBusinessDateAd(new Date());
  const [selectedAdDate, setSelectedAdDate] = useState(todayAd);

  // Scoped IndexedDB offline draft & sync queue state
  // Restore persisted workstation binding synchronously BEFORE selecting IndexedDB namespace
  const activeTenantId = principal?.tenantId || entitlements?.tenantId || '00000000-0000-0000-0000-000000000000';
  const activeActorId = principal?.principalId || 'local-demo-clinician';
  const activeBranchId = principal?.branchIds[0] || '';
  const [workstationBinding, setWorkstationBinding] = useState<PersistedWorkstationBinding | null>(() =>
    loadWorkstationBinding(activeTenantId),
  );
  useEffect(() => {
    setWorkstationBinding(loadWorkstationBinding(activeTenantId));
  }, [activeTenantId]);

  const effectiveBinding =
    workstationBinding && workstationBinding.tenantId === activeTenantId
      ? workstationBinding
      : loadWorkstationBinding(activeTenantId);
  // Separate local DB identity (retained on expiry for draft recovery) from active authorization
  const activeBinding = isWorkstationBindingActive(effectiveBinding) ? effectiveBinding : null;
  const workstationBindingExpired = Boolean(effectiveBinding && !activeBinding);
  const boundDeviceId = activeBinding?.deviceId ?? null;
  const activeDeviceId = activeBinding?.deviceId || effectiveBinding?.deviceId || WORKSTATION_DEVICE_ID;
  const activeLeaseScope = useMemo(
    () =>
      principal?.tenantId && activeBranchId && boundDeviceId
        ? {
            tenantId: principal.tenantId,
            branchId: activeBranchId,
            deviceId: boundDeviceId,
            actorId: principal.principalId,
          }
        : undefined,
    [principal, activeBranchId, boundDeviceId],
  );
  const offlineDbNamespace = useMemo(
    () => resolveOfflineDbNamespace(activeTenantId, effectiveBinding),
    [activeTenantId, effectiveBinding],
  );
  const offlineDb = useMemo(
    () => new DpmsOfflineDatabase(offlineDbNamespace),
    [offlineDbNamespace],
  );
  const offlineStorage = useMemo(() => new DexieOfflineStorageAdapter(offlineDb), [offlineDb]);

  const [drafts, setDrafts] = useState<LocalDraftRecord[]>([]);
  const [commands, setCommands] = useState<SyncCommandRecord[]>([]);
  const [draftPatientRef, setDraftPatientRef] = useState('encounter-draft-001');
  const [draftNoteText, setDraftNoteText] = useState('');
  const [offlineFeedback, setOfflineFeedback] = useState<string | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);

  const refreshLocalQueue = useCallback(async () => {
    try {
      const [nextDrafts, nextCmds] = await Promise.all([
        offlineStorage.listDrafts(activeTenantId),
        offlineStorage.listCommands(activeTenantId),
      ]);
      setDrafts(nextDrafts);
      setCommands(nextCmds);
    } catch {
      // IndexedDB unavailable in non-browser contexts
    }
  }, [offlineStorage, activeTenantId]);

  useEffect(() => {
    void refreshLocalQueue();
  }, [refreshLocalQueue]);

  // Restore and cryptographically verify any persisted offline lease ONLY while workstation binding is active
  useEffect(() => {
    if (!activeLeaseScope || !activeBinding) {
      if (workstationBindingExpired) {
        setOfflineLease(null, false);
      }
      return;
    }
    let cancelled = false;
    offlineDb.leases
      .where('tenantId')
      .equals(activeLeaseScope.tenantId)
      .toArray()
      .then(async (records) => {
        const matching = records
          .filter(
            (r) =>
              r.deviceId === activeLeaseScope.deviceId &&
              r.branchId === activeLeaseScope.branchId &&
              r.actorId === activeLeaseScope.actorId,
          )
          .sort((a, b) => Date.parse(b.expiresAtUtc) - Date.parse(a.expiresAtUtc));
        for (const candidate of matching) {
          const check = await verifyOfflineLease(
            candidate,
            activeLeaseScope,
            activeBinding.leasePublicKeyJwk,
          );
          if (check.valid && !cancelled) {
            setOfflineLease(candidate, true);
            return;
          }
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [offlineDb, activeLeaseScope, activeBinding, workstationBindingExpired, setOfflineLease]);

  // Load cached branding snapshot from IndexedDB when offline or before server fetch
  useEffect(() => {
    offlineDb.tenantSnapshots
      .get(activeTenantId)
      .then((snap) => {
        if (snap && !branding) {
          try {
            const parsed = JSON.parse(snap.brandingJson);
            setBranding(parsed);
          } catch {
            // Ignore malformed cached snapshot
          }
        }
      })
      .catch(() => {});
  }, [offlineDb, activeTenantId, branding, setBranding]);

  // Apply clinic primary brand color CSS custom property
  useEffect(() => {
    const primary = branding?.branding?.primaryColorHex || '#0f4c81';
    document.documentElement.style.setProperty('--dpms-primary', primary);
  }, [branding]);

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [setOnline]);

  const loadLiveBranding = useCallback(
    async (token: string, tenantId: string) => {
      try {
        const [nextEntitlements, nextBranding, nextSettings] = await Promise.all([
          clinicApi.fetchEntitlements(token).catch(() => null),
          clinicApi.fetchBranding(token).catch(() => null),
          clinicApi.fetchSettings(token).catch(() => null),
        ]);
        if (nextEntitlements) {
          setEntitlements(nextEntitlements);
        }
        if (nextSettings) {
          setTenantSettings(nextSettings);
        }
        if (nextBranding) {
          setBranding(nextBranding);
          await offlineDb.tenantSnapshots.put({
            tenantId,
            licenseVersion: nextEntitlements?.licenseVersion ?? entitlements?.licenseVersion ?? 1,
            settingsVersion: nextBranding.settingsVersion,
            entitlementsJson: JSON.stringify(nextEntitlements ?? entitlements ?? {}),
            brandingJson: JSON.stringify(nextBranding),
            cachedAtUtc: new Date().toISOString(),
          });
        }
        const nextUsage = await clinicApi.fetchUsage(token).catch(() => null);
        if (nextUsage) {
          setUsageSummary(nextUsage);
        }
      } catch {
        // Retain cached snapshot if network/API is unreachable
      }
    },
    [entitlements, offlineDb, setBranding, setEntitlements],
  );

  const handleStaffLogin = async (e: FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthStatus(null);
    setBusyAuth(true);
    try {
      const res = await clinicApi.loginStaff({
        tenantSlug: tenantSlug.trim().toLowerCase(),
        email: email.trim(),
        password,
        totpCode: totpCode.trim() || undefined,
      });
      setAuthSession({
        accessToken: res.accessToken,
        principal: res.principal,
        mfaEnrollmentRequired: res.mfaEnrollmentRequired,
      });
      setPassword('');
      setTotpCode('');
      setMfaChallengeNeeded(false);
      setAuthStatus(`Signed in as ${res.principal.roles.join(', ')}.`);
      if (res.principal.tenantId) {
        await loadLiveBranding(res.accessToken, res.principal.tenantId);
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.code === 'MFA_CHALLENGE_REQUIRED') {
          setMfaChallengeNeeded(true);
          setAuthError('Enter your 6-digit authenticator TOTP code to complete login.');
        } else if (err.status === 429) {
          setAuthError(
            `Too many failed attempts. Retry after ${err.retryAfterSeconds ?? 60} seconds.`,
          );
        } else {
          setAuthError(`${err.code}: ${err.message}`);
        }
      } else {
        setAuthError('Unable to reach DPMS API.');
      }
    } finally {
      setBusyAuth(false);
    }
  };

  const handleSilentRefresh = async () => {
    setAuthError(null);
    setBusyAuth(true);
    try {
      const res = await clinicApi.refreshSession();
      setAuthSession({
        accessToken: res.accessToken,
        principal: res.principal,
        mfaEnrollmentRequired: res.mfaEnrollmentRequired,
      });
      setAuthStatus('Session refreshed via HttpOnly rotating cookie.');
      if (res.principal.tenantId) {
        await loadLiveBranding(res.accessToken, res.principal.tenantId);
      }
    } catch (err) {
      setAuthError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Session refresh failed.');
    } finally {
      setBusyAuth(false);
    }
  };

  const handleLogout = async () => {
    setAuthError(null);
    let quarantinedDrafts = 0;
    let quarantineFailed = false;
    try {
      const quarantined = await quarantineUnsyncedDrafts(offlineStorage, activeTenantId, activeActorId);
      quarantinedDrafts = quarantined.quarantinedDrafts;
    } catch {
      quarantineFailed = true;
    }
    if (accessToken && isOnline) {
      try {
        await clinicApi.logoutSession(accessToken);
      } catch {
        // Proceed with local session clear even if server unreachable
      }
    }
    clearAuthSession();
    setOfflineLease(null, false);
    setBranding(null);
    setTenantSettings(null);
    setUsageSummary(null);
    setEnrollData(null);
    setRecoveryCodes(null);
    await refreshLocalQueue();
    if (quarantineFailed) {
      setAuthError('Signed out, but local IndexedDB quarantine encountered a storage error. Check local drafts.');
    } else {
      setAuthStatus(
        quarantinedDrafts > 0
          ? `Signed out. ${quarantinedDrafts} unsynced draft(s) quarantined for safe recovery.`
          : 'Signed out cleanly.',
      );
    }
  };

  const handleStartMfaEnroll = async () => {
    if (!accessToken) return;
    setAuthError(null);
    try {
      const data = await clinicApi.enrollMfa(accessToken);
      setEnrollData(data);
    } catch (err) {
      setAuthError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'MFA enrollment failed.');
    }
  };

  const handleVerifyMfaEnroll = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken) return;
    setAuthError(null);
    try {
      const verified = await clinicApi.verifyMfa(accessToken, enrollTotp.trim());
      setAuthSession({
        accessToken: verified.accessToken,
        principal: verified.principal,
        mfaEnrollmentRequired: false,
      });
      setRecoveryCodes(verified.recoveryCodes);
      setEnrollData(null);
      setEnrollTotp('');
      setAuthStatus('MFA activated and session rotated to MFA-verified credentials.');
    } catch (err) {
      setAuthError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'MFA verification failed.');
    }
  };

  const handleLogoFileChange = async (file: File | null) => {
    if (!file || !accessToken || !principal?.tenantId) return;
    setBrandingError(null);
    setBrandingMessage(null);

    if (file.size > 2 * 1024 * 1024) {
      setBrandingError('Logo exceeds 2 MB limit (FR-PLAT-04).');
      return;
    }
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
      setBrandingError('Only PNG, JPEG, and WebP raster logos are accepted under V4.1 FR-PLAT-04.');
      return;
    }

    setBusyBranding(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64Content = btoa(binary);
      const result = await clinicApi.uploadBrandingLogo(accessToken, {
        base64Content,
        idempotencyKey: crypto.randomUUID(),
      });
      setBranding(result);
      await loadLiveBranding(accessToken, principal.tenantId);
      setBrandingMessage(
        result.qualityWarning === 'LOW_RESOLUTION_FOR_PRINT'
          ? `Logo v${result.settingsVersion} uploaded. Warning: low source resolution for print headers.`
          : `Logo v${result.settingsVersion} uploaded and stored in private S3 storage.`,
      );
    } catch (err) {
      setBrandingError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Logo upload failed.');
    } finally {
      setBusyBranding(false);
    }
  };

  const handleRemoveLogo = async () => {
    if (!accessToken || !principal?.tenantId) return;
    setBrandingError(null);
    setBusyBranding(true);
    try {
      const res = await clinicApi.removeBrandingLogo(accessToken);
      await loadLiveBranding(accessToken, principal.tenantId);
      setBrandingMessage(`Active logo cleared (settings v${res.settingsVersion}); historical document logos retained.`);
    } catch (err) {
      setBrandingError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to clear logo.');
    } finally {
      setBusyBranding(false);
    }
  };

  const handleBindWorkstationAndLease = async () => {
    setOfflineError(null);
    setOfflineFeedback(null);
    if (!accessToken || !principal?.tenantId || !isOnline) {
      setOfflineError('Online authenticated session is required to obtain a server-signed offline lease.');
      return;
    }
    if (!activeBranchId) {
      setOfflineError('Staff membership must be assigned to an active branch to issue an offline lease.');
      return;
    }
    try {
      let binding = activeBinding;
      if (!binding || binding.branchId !== activeBranchId) {
        const bound = await clinicApi.bindWorkstationDevice(accessToken, {
          branchId: activeBranchId,
          deviceName: 'Clinic PWA Workstation',
        });
        // Preserve existing localDbNamespaceDeviceId so rebinding an expired workstation keeps saved drafts accessible
        binding = saveWorkstationBinding({
          tenantId: principal.tenantId,
          branchId: bound.branchId,
          deviceId: bound.deviceId,
          localDbNamespaceDeviceId:
            effectiveBinding?.localDbNamespaceDeviceId || effectiveBinding?.deviceId || bound.deviceId,
          deviceName: bound.deviceName,
          deviceCredential: bound.deviceCredential,
          leasePublicKeyJwk: bound.leasePublicKeyJwk,
          expiresAtUtc: bound.expiresAtUtc,
        });
        setWorkstationBinding(binding);
      }

      const lease = await clinicApi.issueOfflineLease(accessToken, {
        branchId: binding.branchId,
        deviceId: binding.deviceId,
        deviceCredential: binding.deviceCredential,
        ttlHours: 8,
      });

      const verified = await verifyOfflineLease(
        lease,
        {
          tenantId: principal.tenantId,
          branchId: binding.branchId,
          deviceId: binding.deviceId,
          actorId: principal.principalId,
        },
        binding.leasePublicKeyJwk,
      );
      if (!verified.valid) {
        setOfflineError(`Server lease failed ES256 signature verification (${verified.reason}).`);
        return;
      }

      const targetDb = new DpmsOfflineDatabase(
        resolveOfflineDbNamespace(principal.tenantId, binding),
      );
      await targetDb.leases.put(lease).catch(() => {});
      setOfflineLease(lease, true);
      setOfflineFeedback(
        `ES256 server-signed offline lease verified & bound to workstation ${binding.deviceId.slice(0, 8)}… (expires ${lease.expiresAtUtc}).`,
      );
    } catch (err) {
      setOfflineError(
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to issue server offline lease.',
      );
    }
  };

  const handleSaveOfflineDraft = async (e: FormEvent) => {
    e.preventDefault();
    setOfflineError(null);
    setOfflineFeedback(null);
    try {
      const entityId = draftPatientRef.trim() || 'encounter-draft-001';
      const existingDraftId = buildAuthorScopedDraftId(
        activeTenantId,
        'ENCOUNTER_DRAFT',
        entityId,
        activeActorId,
      );
      const existingDraft = await offlineStorage.getDraft(existingDraftId);
      const nextBaseVersion = existingDraft ? existingDraft.baseVersion : 0;

      const { command, draft, coalesced } = await saveLocalDraftAndEnqueue({
        storage: offlineStorage,
        isOnline,
        offlineLease: activeBinding ? offlineLease : null,
        trustedLeasePublicKeyJwk: activeBinding?.leasePublicKeyJwk ?? null,
        tenantId: activeTenantId,
        branchId: activeBranchId || 'branch-main',
        deviceId: activeDeviceId,
        authorId: activeActorId,
        entityType: 'ENCOUNTER_DRAFT',
        entityId,
        baseVersion: nextBaseVersion,
        operation: 'SAVE_UNSIGNED_ENCOUNTER_DRAFT',
        payload: {
          note: draftNoteText.trim() || 'Chairside observation',
          recordedDateAd: selectedAdDate,
        },
      });
      setDraftNoteText('');
      await refreshLocalQueue();
      setOfflineFeedback(
        draft.addendumToDraftId
          ? `Saved addendum draft locally (${command.mutationUuid.slice(0, 8)}…) without overwriting prior clinician's draft.`
          : coalesced
            ? `Updated pending queued draft locally (${command.mutationUuid.slice(0, 8)}…) without creating a duplicate conflicting command.`
            : `Saved locally to IndexedDB (0 ms) and queued idempotent command ${command.mutationUuid.slice(0, 8)}…`,
      );
    } catch (err) {
      setOfflineError(
        err instanceof OfflineCapabilityError ? `${err.code}: ${err.message}` : 'Failed to persist local draft.',
      );
    }
  };

  const handleReplaySyncQueue = async () => {
    setOfflineError(null);
    if (!isOnline || !accessToken || !principal?.tenantId) {
      setOfflineError('Online authenticated session is required to replay queued commands to the server.');
      return;
    }
    const res = await replayQueuedCommands({
      storage: offlineStorage,
      tenantId: activeTenantId,
      currentActorId: activeActorId,
      dispatch: (cmd) => clinicApi.replayOfflineCommand(accessToken, cmd, offlineLease),
    });
    await refreshLocalQueue();
    setOfflineFeedback(
      `Server replay complete: ${res.applied} applied, ${res.conflicts} conflicts, ${res.reviewRequired} review-required, ${res.authRequired} auth-required, ${res.blockedSkipped} blocked, ${res.retryable} retryable.`,
    );
  };

  let todayBs = 'Out of dataset range';
  let fiscalYearBs = 'N/A';
  try {
    todayBs = adToBs(todayAd);
    fiscalYearBs = getNepalFiscalYearBs(todayBs);
  } catch {
    // Explicit unsupported-date handling per FR-PLAT-04
  }

  const logoSrc = resolveApiUrl(branding?.signedLogoUrl ?? null);
  const queuedCount = commands.filter((c) => c.status === 'QUEUED').length;
  const quarantinedCount = drafts.filter((d) => d.syncState === 'QUARANTINED').length;
  const isOwnerMfa = Boolean(principal?.roles.includes('CLINIC_OWNER_ADMIN') && principal.mfaVerified);

  return (
    <div className="dpms-shell">
      <aside className="dpms-sidebar">
        <div className="dpms-brand">
          <div className="dpms-brand-identity">
            {logoSrc && (
              <img
                src={logoSrc}
                alt="Clinic logo"
                className="dpms-brand-logo"
                width={36}
                height={36}
              />
            )}
            <strong>DPMS Clinic</strong>
          </div>
          <span className="dpms-badge">V4.1 · R0 Shell</span>
        </div>

        <nav aria-label="Feature-gated clinic modules">
          <p className="dpms-nav-title">Enabled Modules</p>
          <ul>
            {NAV_MODULES.filter((m) => canUseFeature(m.flag, 'NEW_WORK')).map((m) => (
              <li key={m.flag}>
                <span>{m.label}</span>
                <small>{m.release}</small>
              </li>
            ))}
          </ul>
        </nav>

        {principal && (
          <div className="dpms-sidebar-footer">
            <p className="dpms-actor-meta">
              <strong>{principal.roles.join(', ')}</strong>
              <span>MFA: {principal.mfaVerified ? 'Verified' : 'Required'}</span>
            </p>
            <div className="dpms-btn-row">
              <button type="button" className="dpms-btn-ghost" onClick={handleSilentRefresh} disabled={busyAuth}>
                Refresh
              </button>
              <button type="button" className="dpms-btn-ghost" onClick={handleLogout} disabled={busyAuth}>
                Sign Out
              </button>
            </div>
          </div>
        )}
      </aside>

      <main className="dpms-main">
        <header className="dpms-header">
          <div>
            <h1>R0 Platform Foundation Workspace</h1>
            <p className="dpms-subtitle">
              Clinic Business Date (Asia/Kathmandu): <strong>{todayBs} BS</strong> ({todayAd} AD) ·
              Nepal FY <strong>{fiscalYearBs}</strong>
            </p>
          </div>
          <div className="dpms-status-pills" aria-live="polite">
            <span className={isOnline ? 'pill pill-ok' : 'pill pill-warn'}>
              {isOnline ? 'Online' : 'Offline Mode'}
            </span>
            <span className={hasValidOfflineLease(activeLeaseScope) ? 'pill pill-ok' : 'pill pill-muted'}>
              {hasValidOfflineLease(activeLeaseScope) ? 'Server Offline Lease Active' : 'No Offline Lease'}
            </span>
            <span className={queuedCount > 0 ? 'pill pill-warn' : 'pill pill-muted'}>
              Sync Queue: {queuedCount}
            </span>
            {quarantinedCount > 0 && (
              <span className="pill pill-warn">Quarantined: {quarantinedCount}</span>
            )}
          </div>
        </header>

        <section className="dpms-grid">
          {/* Staff Authentication & Mandatory Admin MFA (US-P0-005 / US-P0-011) */}
          <article className="dpms-card">
            <h2>Staff Sign-In & Mandatory Admin MFA</h2>
            {authStatus && (
              <p className="dpms-alert dpms-alert-ok" role="status" aria-live="polite">
                {authStatus}
              </p>
            )}
            {authError && (
              <p className="dpms-alert dpms-alert-error" role="alert">
                {authError}
              </p>
            )}

            {!principal ? (
              <form className="dpms-form" onSubmit={handleStaffLogin}>
                <div className="dpms-field">
                  <label htmlFor={tenantSlugId}>Clinic Slug</label>
                  <input
                    id={tenantSlugId}
                    type="text"
                    required
                    placeholder="kathmandu-dental"
                    value={tenantSlug}
                    onChange={(e) => setTenantSlug(e.target.value)}
                  />
                </div>
                <div className="dpms-field">
                  <label htmlFor={emailId}>Staff Email</label>
                  <input
                    id={emailId}
                    type="email"
                    required
                    autoComplete="username"
                    placeholder="owner@clinic.np"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                  />
                </div>
                <div className="dpms-field">
                  <label htmlFor={passwordId}>Password</label>
                  <input
                    id={passwordId}
                    type="password"
                    required
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                  />
                </div>
                {mfaChallengeNeeded && (
                  <div className="dpms-field">
                    <label htmlFor={totpId}>6-Digit Authenticator TOTP</label>
                    <input
                      id={totpId}
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="\d{6}"
                      maxLength={6}
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value)}
                    />
                  </div>
                )}
                <div className="dpms-btn-row">
                  <button type="submit" className="dpms-btn-primary" disabled={busyAuth || !isOnline}>
                    {busyAuth ? 'Signing In…' : 'Sign In'}
                  </button>
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    onClick={handleSilentRefresh}
                    disabled={busyAuth || !isOnline}
                  >
                    Restore Cookie Session
                  </button>
                </div>
              </form>
            ) : (
              <div className="dpms-stack">
                <dl>
                  <dt>Session ID</dt>
                  <dd>
                    <code>{principal.sessionId.slice(0, 12)}…</code>
                  </dd>
                  <dt>Roles</dt>
                  <dd>{principal.roles.join(', ')}</dd>
                  <dt>MFA Status</dt>
                  <dd>{principal.mfaVerified ? 'Verified' : 'Enrollment / Verification Required'}</dd>
                </dl>

                {mfaEnrollmentRequired && !enrollData && (
                  <button type="button" className="dpms-btn-primary" onClick={handleStartMfaEnroll}>
                    Enroll Mandatory TOTP MFA
                  </button>
                )}

                {enrollData && (
                  <form className="dpms-form" onSubmit={handleVerifyMfaEnroll}>
                    <p className="dpms-help">
                      Add secret <code>{enrollData.secretBase32}</code> in your authenticator app, then enter the 6-digit code:
                    </p>
                    <div className="dpms-field">
                      <label htmlFor={mfaVerifyId}>Verification Code</label>
                      <input
                        id={mfaVerifyId}
                        type="text"
                        inputMode="numeric"
                        autoComplete="one-time-code"
                        pattern="\d{6}"
                        maxLength={6}
                        required
                        value={enrollTotp}
                        onChange={(e) => setEnrollTotp(e.target.value)}
                      />
                    </div>
                    <button type="submit" className="dpms-btn-primary">
                      Activate MFA & Rotate Session
                    </button>
                  </form>
                )}

                {recoveryCodes && (
                  <div className="dpms-alert dpms-alert-ok">
                    <strong>Save these 8 one-time recovery codes now:</strong>
                    <div className="dpms-code-grid">
                      {recoveryCodes.map((c) => (
                        <code key={c}>{c}</code>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </article>

          {/* Per-Tenant Clinic Branding & Logo Assets (US-P0-013 / #117) */}
          <article className="dpms-card">
            <h2>Clinic Branding & Logo (US-P0-013)</h2>
            {brandingMessage && (
              <p className="dpms-alert dpms-alert-ok" role="status" aria-live="polite">
                {brandingMessage}
              </p>
            )}
            {brandingError && (
              <p className="dpms-alert dpms-alert-error" role="alert">
                {brandingError}
              </p>
            )}
            <div className="dpms-stack">
              {logoSrc ? (
                <div className="dpms-logo-preview">
                  <img src={logoSrc} alt="Active clinic brand logo" />
                  <small>
                    v{branding?.settingsVersion ?? 0} · {branding?.resolvedLogo?.mimeType} ·{' '}
                    {branding?.resolvedLogo?.width ?? 0}×{branding?.resolvedLogo?.height ?? 0}px
                  </small>
                </div>
              ) : (
                <p className="dpms-help">No clinic logo uploaded yet (PNG, JPEG, WebP up to 2 MB; SVG deferred).</p>
              )}

              {branding?.storageWarning && (
                <p className="dpms-alert dpms-alert-warn" role="status">
                  Storage Quota Alert: {branding.storageWarning} ({branding.storageUsedBytes} /{' '}
                  {branding.storageQuotaBytes} bytes)
                </p>
              )}

              <div className="dpms-field">
                <label htmlFor={logoFileId}>Upload Clinic Logo (Owner + MFA required)</label>
                <input
                  id={logoFileId}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  disabled={!isOwnerMfa || busyBranding || !isOnline}
                  onChange={(e) => void handleLogoFileChange(e.target.files?.[0] ?? null)}
                />
              </div>
              <div className="dpms-btn-row">
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  disabled={!isOwnerMfa || busyBranding || !logoSrc || !isOnline}
                  onClick={handleRemoveLogo}
                >
                  Reset Active Logo
                </button>
              </div>
            </div>
          </article>

          {/* Dual BS/AD Date Picker & Dataset Metadata (US-P0-010 / #17) */}
          <article className="dpms-card dpms-card-wide">
            <div className="dpms-card-head">
              <h2>Deterministic BS/AD Calendar ({BS_DATASET_METADATA.minBsDate} to {BS_DATASET_METADATA.maxBsDate})</h2>
              <button
                type="button"
                className="dpms-btn-secondary"
                onClick={() =>
                  setCalendarPrimaryMode(
                    calendarPrimaryMode === 'BS_PRIMARY_DUAL' ? 'AD_PRIMARY_DUAL' : 'BS_PRIMARY_DUAL',
                  )
                }
              >
                Mode: {calendarPrimaryMode}
              </button>
            </div>
            <BsAdDatePicker
              valueAd={selectedAdDate}
              onChangeAd={setSelectedAdDate}
              primaryMode={calendarPrimaryMode}
              label="Appointment / Recall Date"
            />
            <dl className="dpms-meta-inline">
              <dt>Dataset Version</dt>
              <dd>{BS_DATASET_METADATA.datasetVersion} ({BS_DATASET_METADATA.totalSupportedDays} days)</dd>
              <dt>Checksum</dt>
              <dd>
                <code>{BS_DATASET_METADATA.checksum}</code>
              </dd>
              <dt>Provenance</dt>
              <dd>{BS_DATASET_METADATA.provenance}</dd>
            </dl>
          </article>

          {/* Phase 1 (R1) Reception 5-Way Lookup, Express Walk-In & Household Controls (US-P1-001..005) */}
          <PatientReceptionCard
            key={principal?.tenantId ?? 'anonymous-reception'}
            tenantId={principal?.tenantId ?? null}
            branchId={activeBranchId}
            accessToken={accessToken}
            isOnline={isOnline}
            canRegister={Boolean(
              principal?.roles.some((r) =>
                ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST'].includes(r),
              ),
            )}
          />

          {/* Phase 1 (R1) Parallel Multi-Channel Notification Desk & 1-Click WhatsApp/Viber (US-P1-008..009) */}
          <NotificationOpsCard
            key={principal?.tenantId ?? 'anonymous-notif'}
            tenantId={principal?.tenantId ?? null}
            accessToken={accessToken}
            isOnline={isOnline}
            emailEngineEnabled={canUseFeature('FEAT_PARALLEL_EMAIL_ENGINE', 'NEW_WORK')}
            canDispatch={Boolean(
              principal?.roles.some((r) =>
                ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST'].includes(r),
              ),
            )}
          />

          {/* Phase 1 Wall QR Self-Check-In Staging Queue & Live Waiting Board (US-P1-006..007) */}
          <QrCheckinDeskCard
            key={principal?.tenantId ?? 'anonymous-qr'}
            tenantId={principal?.tenantId ?? null}
            branchId={activeBranchId}
            accessToken={accessToken}
            isOnline={isOnline}
            isOwnerMfa={isOwnerMfa}
            wallQrEnabled={canUseFeature('FEAT_WALL_QR_SELF_CHECKIN', 'NEW_WORK')}
            canApprove={Boolean(
              principal?.roles.some((r) => ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST'].includes(r)),
            )}
          />

          {/* Phase 1 24/7 Patient & Family Guardian Portal (US-P1-010..011) */}
          <PatientPortalCard
            key={principal?.tenantId ?? 'anonymous-portal'}
            tenantId={principal?.tenantId ?? null}
            accessToken={accessToken}
            isOnline={isOnline}
            portalEnabled={canUseFeature('FEAT_CLIENT_PATIENT_PORTAL', 'NEW_WORK')}
            canManageGrants={Boolean(
              principal?.roles.some((r) =>
                ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST'].includes(r),
              ),
            )}
          />

          {/* Offline Drafts & Idempotent Sync Queue (US-P0-011 / #18) */}
          <article className="dpms-card dpms-card-wide">
            <div className="dpms-card-head">
              <h2>Offline Drafts & Idempotent Sync Queue (FR-PLAT-05 / US-P0-011)</h2>
              <div className="dpms-btn-row">
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  disabled={!isOnline || !accessToken || !activeBranchId || (!activeBinding && !isOwnerMfa)}
                  onClick={() => void handleBindWorkstationAndLease()}
                >
                  {activeBinding
                    ? 'Request Server Offline Lease'
                    : workstationBindingExpired
                      ? 'Rebind Expired Workstation & Issue Lease'
                      : 'Bind Workstation & Issue Lease'}
                </button>
                <button
                  type="button"
                  className="dpms-btn-primary"
                  onClick={() => void handleReplaySyncQueue()}
                  disabled={!isOnline || !accessToken || queuedCount === 0}
                >
                  Replay Queued ({queuedCount})
                </button>
              </div>
            </div>
            {workstationBindingExpired && (
              <p className="dpms-alert dpms-alert-warn" role="status">
                Workstation binding expired — existing local drafts remain accessible for recovery, but Clinic Owner rebinding is required before issuing new offline leases.
              </p>
            )}
            {offlineFeedback && (
              <p className="dpms-alert dpms-alert-ok" role="status" aria-live="polite">
                {offlineFeedback}
              </p>
            )}
            {offlineError && (
              <p className="dpms-alert dpms-alert-error" role="alert">
                {offlineError}
              </p>
            )}

            <form className="dpms-field-row" onSubmit={handleSaveOfflineDraft}>
              <div className="dpms-field">
                <label htmlFor={draftEntityId}>Encounter Draft ID</label>
                <input
                  id={draftEntityId}
                  type="text"
                  value={draftPatientRef}
                  onChange={(e) => setDraftPatientRef(e.target.value)}
                />
              </div>
              <div className="dpms-field">
                <label htmlFor={draftNotesId}>Unsigned Chairside Note</label>
                <input
                  id={draftNotesId}
                  type="text"
                  placeholder="BP 120/80, Tooth 46 occlusal caries observed…"
                  value={draftNoteText}
                  onChange={(e) => setDraftNoteText(e.target.value)}
                />
              </div>
              <div className="dpms-field dpms-field-action">
                <button type="submit" className="dpms-btn-primary">
                  Save Local Draft
                </button>
              </div>
            </form>

            {drafts.length > 0 && (
              <div className="dpms-draft-list">
                {drafts.map((d) => (
                  <div key={d.draftId} className="dpms-draft-row">
                    <div>
                      <strong>{d.entityId}</strong> · <small>Author: {d.originalAuthorId}</small>
                    </div>
                    <span
                      className={
                        d.syncState === 'SYNCHRONIZED'
                          ? 'pill pill-ok'
                          : d.syncState === 'CONFLICT' || d.syncState === 'QUARANTINED'
                            ? 'pill pill-warn'
                            : 'pill pill-muted'
                      }
                    >
                      {d.syncState}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </article>

          {/* Nepal IRD Tax Profile & Rx Letterhead Print Alignment (US-P0-009 / #14) */}
          <TaxPrintAlignmentCard
            key={principal?.tenantId ?? 'anonymous'}
            tenantId={principal?.tenantId ?? null}
            accessToken={accessToken}
            canEdit={isOwnerMfa}
            isOnline={isOnline}
            initialSettings={tenantSettings}
            onSaved={setTenantSettings}
          />

          {/* Consumable Usage Meters: S3 Storage & Monthly SMS Credits (US-P0-004 / #6) */}
          <article className="dpms-card dpms-card-wide">
            <div className="dpms-card-head">
              <h2>Consumable Usage Meters (US-P0-004 · S3 Storage & Monthly SMS Credits)</h2>
              {accessToken && principal?.tenantId && (
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  disabled={!isOnline}
                  onClick={() => void loadLiveBranding(accessToken, principal.tenantId!)}
                >
                  Sync Live Entitlements & Meters
                </button>
              )}
            </div>
            <div className="dpms-field-row">
              <div className="dpms-meter-box">
                <div className="dpms-meter-head">
                  <strong>S3 Storage Quota</strong>
                  <span>
                    {usageSummary
                      ? `${usageSummary.storage.usedBytes.toLocaleString()} / ${usageSummary.storage.quotaGb} GB (${usageSummary.storage.utilizationPct}%)`
                      : `0 / ${entitlements?.storageQuotaGb ?? 25} GB`}
                  </span>
                </div>
                <progress
                  max={100}
                  value={Math.min(100, usageSummary?.storage.utilizationPct ?? 0)}
                />
                {usageSummary?.storage.warning && (
                  <small className="pill pill-warn">{usageSummary.storage.warning}</small>
                )}
              </div>
              <div className="dpms-meter-box">
                <div className="dpms-meter-head">
                  <strong>
                    Monthly SMS Credits ({usageSummary?.billingPeriod ?? todayAd.slice(0, 7)} · Asia/Kathmandu)
                  </strong>
                  <span>
                    {usageSummary
                      ? `${usageSummary.sms.usedSegments} / ${usageSummary.sms.monthlyQuota} (${usageSummary.sms.utilizationPct}%)`
                      : `0 / ${entitlements?.monthlySmsCredits ?? 1000}`}
                  </span>
                </div>
                <progress
                  max={100}
                  value={Math.min(100, usageSummary?.sms.utilizationPct ?? 0)}
                />
                <small className="dpms-help">
                  Critical OTP reserve: {usageSummary?.sms.criticalReserveSegments ?? 100} segments · Unmetered (0 SMS credits): Email, WhatsApp & Viber deep-links
                </small>
                {usageSummary?.sms.warning && (
                  <small className="pill pill-warn">{usageSummary.sms.warning}</small>
                )}
              </div>
            </div>
          </article>

          {/* Tenant Entitlements & Feature Flags (US-P0-002 / #4) */}
          <article className="dpms-card dpms-card-wide">
            <div className="dpms-card-head">
              <h2>
                Per-Tenant Feature-Flag Matrix ({FEATURE_FLAGS.length} Flags · License v
                {entitlements?.licenseVersion ?? 1} · {entitlements?.licenseStatus ?? 'ACTIVE'})
              </h2>
            </div>
            <div className="flag-list">
              {FEATURE_FLAGS.map((flag) => {
                const enabled = canUseFeature(flag, 'NEW_WORK');
                return (
                  <div key={flag} className={enabled ? 'flag-item flag-on' : 'flag-item flag-off'}>
                    <code>{flag}</code>
                    <span>{enabled ? 'ENABLED' : 'DISABLED'}</span>
                  </div>
                );
              })}
            </div>
          </article>
        </section>
      </main>
    </div>
  );
}
