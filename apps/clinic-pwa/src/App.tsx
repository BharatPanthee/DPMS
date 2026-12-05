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
import { PlatformTenantSetupPage } from './pages/PlatformTenantSetupPage';
import { PublicConfirmPage } from './pages/PublicConfirmPage';
import { PublicPatientPortalPage } from './pages/PublicPatientPortalPage';
import { PublicQrCheckinPage } from './pages/PublicQrCheckinPage';
import { RosterManagementPage } from './pages/RosterManagementPage';
import { SchedulingCalendarPage } from './pages/SchedulingCalendarPage';
import { WorkflowBoardPage } from './pages/WorkflowBoardPage';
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

type StaffPageId =
  | 'reception'
  | 'calendar'
  | 'workflow-board'
  | 'roster'
  | 'qr-desk'
  | 'notifications'
  | 'portal-admin'
  | 'offline-sync'
  | 'settings'
  | 'licensing';

const STAFF_PAGES: ReadonlyArray<{
  id: StaffPageId;
  path: string;
  label: string;
  subtitle: string;
  badge: string;
  requiredFlag?: FeatureFlagKey;
}> = [
  {
    id: 'reception',
    path: '/reception',
    label: 'Reception & 5-Way Lookup',
    subtitle: 'Permanent OPD IDs, 5-way Nepali phonetic lookup, 60s walk-in registration & household links',
    badge: 'R1',
    requiredFlag: 'FEAT_CORE_PMS_5WAY_LOOKUP',
  },
  {
    id: 'calendar',
    path: '/calendar',
    label: 'BS/AD Calendar & Confirm',
    subtitle: 'Dual-resource Doctor + Chair calendar, immediate gap finder, 2-way confirmation & waitlist recovery',
    badge: 'P2',
  },
  {
    id: 'workflow-board',
    path: '/workflow-board',
    label: '5-Stage Workflow Board',
    subtitle: 'Real-time ARRIVED → TRIAGE → WAITING → IN_CHAIR → CHECKOUT queue & Red Emergency priority pinning',
    badge: 'P2',
  },
  {
    id: 'roster',
    path: '/roster',
    label: 'Chairs, Roster & Leaves',
    subtitle: 'Quota-capped dental chairs, weekly doctor shifts, breaks, holidays, attendance & specialist contracts',
    badge: 'P2',
  },
  {
    id: 'qr-desk',
    path: '/qr-desk',
    label: 'Wall QR & Waiting Board',
    subtitle: 'Branch Wall QR standee, quarantined reception staging queue & live token waiting board',
    badge: 'R2',
    requiredFlag: 'FEAT_WALL_QR_SELF_CHECKIN',
  },
  {
    id: 'notifications',
    path: '/notifications',
    label: 'Parallel Notifications',
    subtitle: 'Event-driven Email (.ics), metered Nepal SMS & 1-click WhatsApp/Viber manual share deep-links',
    badge: 'R1',
  },
  {
    id: 'portal-admin',
    path: '/portal-admin',
    label: 'Patient Portal Admin',
    subtitle: 'Staff-issued scoped SELF/GUARDIAN grants & quota-metered patient receipts/shared X-rays',
    badge: 'R2',
    requiredFlag: 'FEAT_CLIENT_PATIENT_PORTAL',
  },
  {
    id: 'offline-sync',
    path: '/offline-sync',
    label: 'Chairside Offline & Sync',
    subtitle: 'ES256 server-signed workstation offline leases, Dexie chairside drafts & idempotent replay',
    badge: 'R0',
  },
  {
    id: 'settings',
    path: '/settings',
    label: 'Branding, Tax & Calendar',
    subtitle: 'Clinic logo assets, Nepal IRD PAN/VAT & Rx letterhead margins, and BS/AD Panchanga calendar',
    badge: 'R0',
  },
  {
    id: 'licensing',
    path: '/licensing',
    label: 'Usage Meters & Flags',
    subtitle: 'Consumable S3 storage & monthly SMS credit meters, critical OTP reserve & 11-flag matrix',
    badge: 'R0',
  },
];

const UPCOMING_MODULES: ReadonlyArray<{ label: string; flag: FeatureFlagKey; release: string }> = [
  { label: 'RVG Sensor Bridge', flag: 'FEAT_RVG_FOLDER_BRIDGE', release: 'R2 · P3' },
  { label: 'External Lab Portal', flag: 'FEAT_EXTERNAL_LAB_PORTAL', release: 'R3 · P5' },
  { label: 'FIFO Inventory & PO/GRN', flag: 'FEAT_FIFO_INVENTORY_PO_GRN', release: 'R3 · P5' },
  { label: 'Specialist Commissions', flag: 'FEAT_SPECIALIST_COMMISSIONS', release: 'R3 · P5' },
  { label: 'Dynamic QR Gateways', flag: 'FEAT_DYNAMIC_QR_WEBHOOKS', release: 'R2 · P4' },
  { label: 'Multi-Branch Roll-Up', flag: 'FEAT_MULTI_BRANCH_ROLLUP', release: 'R3 · P5' },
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

  // Client-side multi-page URL router (works cleanly with Service Worker /index.html fallback)
  const [pathname, setPathname] = useState<string>(() =>
    typeof window !== 'undefined' ? window.location.pathname || '/' : '/',
  );

  const navigate = useCallback((nextPath: string) => {
    if (typeof window === 'undefined') return;
    const normalized = nextPath.startsWith('/') ? nextPath : `/${nextPath}`;
    if (window.location.pathname === normalized) return;
    const apply = () => {
      window.history.pushState({}, '', normalized);
      setPathname(normalized);
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    };
    const docWithVt = document as Document & { startViewTransition?: (cb: () => void) => void };
    if (typeof docWithVt.startViewTransition === 'function') {
      docWithVt.startViewTransition(apply);
    } else {
      apply();
    }
  }, []);

  useEffect(() => {
    const onPop = () => setPathname(window.location.pathname || '/');
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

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
      if (pathname === '/' || pathname === '/login') {
        navigate('/reception');
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.code === 'MFA_CHALLENGE_REQUIRED' || err.code === 'MFA_REQUIRED') {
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
      if (pathname === '/' || pathname === '/login') {
        navigate('/reception');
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

  // =========================================================================
  // 0. Dedicated SaaS Platform Super-Admin Tenant Setup Console (/platform)
  // =========================================================================
  if (pathname === '/platform' || pathname.startsWith('/platform/')) {
    return <PlatformTenantSetupPage onNavigate={navigate} />;
  }

  // =========================================================================
  // 1. Standalone Public Smartphone QR Self-Check-In Route (/qr-checkin/:code)
  // =========================================================================
  if (pathname === '/qr-checkin' || pathname.startsWith('/qr-checkin/')) {
    const publicCode = decodeURIComponent(pathname.replace(/^\/qr-checkin\/?/, ''));
    return <PublicQrCheckinPage initialPublicCode={publicCode} onNavigate={navigate} />;
  }

  // =========================================================================
  // 2. Standalone 24/7 Patient & Family Guardian Portal Route (/portal/:slug)
  // =========================================================================
  if (pathname === '/portal' || pathname.startsWith('/portal/')) {
    const slugFromUrl = decodeURIComponent(pathname.replace(/^\/portal\/?/, ''));
    return (
      <PublicPatientPortalPage
        initialSlug={slugFromUrl || tenantSlug.trim() || 'everest-dental'}
        onNavigate={navigate}
      />
    );
  }

  // =========================================================================
  // 2b. Standalone 1-Tap Appointment Confirmation & Waitlist Claim (/confirm/:token, /waitlist-claim/:token)
  // =========================================================================
  if (pathname.startsWith('/confirm/')) {
    const token = decodeURIComponent(pathname.replace(/^\/confirm\//, ''));
    return <PublicConfirmPage mode="confirm" token={token} onNavigate={navigate} />;
  }
  if (pathname.startsWith('/waitlist-claim/')) {
    const token = decodeURIComponent(pathname.replace(/^\/waitlist-claim\//, ''));
    return <PublicConfirmPage mode="waitlist-claim" token={token} onNavigate={navigate} />;
  }

  // =========================================================================
  // 3. Dedicated Staff Sign-In & Mandatory MFA Screen (when signed out)
  // =========================================================================
  if (!principal || pathname === '/login') {
    return (
      <div className="dpms-login-shell">
        <div className="dpms-login-box">
          <div style={{ textAlign: 'center' }}>
            <span className="pill pill-ok">DPMS Nepal Edition · V4.1</span>
            <h1 style={{ margin: '10px 0 4px', fontSize: 24, color: 'var(--dpms-primary)' }}>
              Clinic Staff Sign-In
            </h1>
            <p className="dpms-subtitle">
              Business Date (Asia/Kathmandu): <strong>{todayBs} BS</strong> ({todayAd} AD) · FY{' '}
              <strong>{fiscalYearBs}</strong>
            </p>
          </div>

          <article className="dpms-card">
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

            <form className="dpms-form" onSubmit={handleStaffLogin}>
              <div className="dpms-field">
                <label htmlFor={tenantSlugId}>Clinic Slug</label>
                <input
                  id={tenantSlugId}
                  type="text"
                  required
                  placeholder="everest-dental"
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
                  placeholder="owner@everestdental.np"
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
              <div className="dpms-btn-row" style={{ marginTop: 4 }}>
                <button type="submit" className="dpms-btn-primary" disabled={busyAuth || !isOnline}>
                  {busyAuth ? 'Signing In…' : 'Sign In to Clinic Workspace'}
                </button>
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  onClick={handleSilentRefresh}
                  disabled={busyAuth || !isOnline}
                >
                  Restore Session
                </button>
              </div>
            </form>
          </article>

          <article className="dpms-card">
            <h2 style={{ marginBottom: 8 }}>Other Portals &amp; Tenant Setup</h2>
            <p className="dpms-help" style={{ marginBottom: 10 }}>
              Open the standalone SaaS Tenant Setup Console, mobile lobby QR check-in, or 24/7 Patient Portal:
            </p>
            <div className="dpms-btn-row">
              <button type="button" className="dpms-btn-secondary" onClick={() => navigate('/platform')}>
                SaaS Tenant Setup (/platform) ↗
              </button>
              <button type="button" className="dpms-btn-secondary" onClick={() => navigate('/qr-checkin')}>
                Lobby QR Check-In ↗
              </button>
              <button
                type="button"
                className="dpms-btn-secondary"
                onClick={() => navigate(`/portal/${tenantSlug.trim() || 'everest-dental'}`)}
              >
                24/7 Patient Portal ↗
              </button>
            </div>
          </article>
        </div>
      </div>
    );
  }

  // =========================================================================
  // 4. Authenticated Multi-Page Clinic Staff Workspace
  // =========================================================================
  const activePageMeta =
    STAFF_PAGES.find((p) => pathname === p.path || pathname.startsWith(`${p.path}/`)) ?? STAFF_PAGES[0];
  const activePage = activePageMeta.id;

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
          <span className="dpms-badge">V4.1 · Phase 1</span>
        </div>

        <nav aria-label="Clinic workspace pages">
          <p className="dpms-nav-title">Workspace Pages</p>
          <ul>
            {STAFF_PAGES.map((page) => {
              const isCurrent = page.id === activePage;
              const flagOff = page.requiredFlag ? !canUseFeature(page.requiredFlag, 'NEW_WORK') : false;
              return (
                <li key={page.id}>
                  <button
                    type="button"
                    aria-current={isCurrent ? 'page' : undefined}
                    className={isCurrent ? 'dpms-nav-btn dpms-nav-btn-active' : 'dpms-nav-btn'}
                    onClick={() => navigate(page.path)}
                  >
                    <span>{page.label}</span>
                    <small>{flagOff ? 'OFF' : page.badge}</small>
                  </button>
                </li>
              );
            })}
          </ul>

          <p className="dpms-nav-title">Standalone Portals</p>
          <ul>
            <li>
              <button type="button" className="dpms-nav-btn" onClick={() => navigate('/platform')}>
                <span>SaaS Tenant Setup ↗</span>
                <small>Admin</small>
              </button>
            </li>
            <li>
              <button type="button" className="dpms-nav-btn" onClick={() => navigate('/qr-checkin')}>
                <span>Lobby QR Check-In ↗</span>
                <small>Public</small>
              </button>
            </li>
            <li>
              <button
                type="button"
                className="dpms-nav-btn"
                onClick={() => navigate(`/portal/${tenantSlug.trim() || 'everest-dental'}`)}
              >
                <span>24/7 Patient Portal ↗</span>
                <small>OTP</small>
              </button>
            </li>
          </ul>

          {UPCOMING_MODULES.some((m) => canUseFeature(m.flag, 'NEW_WORK')) && (
            <>
              <p className="dpms-nav-title">Enabled Phase 2–5 Flags</p>
              <ul>
                {UPCOMING_MODULES.filter((m) => canUseFeature(m.flag, 'NEW_WORK')).map((m) => (
                  <li key={m.flag} style={{ opacity: 0.78, fontSize: 12, padding: '4px 8px' }}>
                    <span>{m.label}</span> · <small>{m.release}</small>
                  </li>
                ))}
              </ul>
            </>
          )}
        </nav>

        <div className="dpms-sidebar-footer">
          <p className="dpms-actor-meta">
            <strong>{principal.roles.join(', ')}</strong>
            <span>
              MFA: {principal.mfaVerified ? 'Verified' : 'Required'} · Session{' '}
              <code>{principal.sessionId.slice(0, 8)}</code>
            </span>
          </p>
          <div className="dpms-btn-row">
            <button type="button" className="dpms-btn-ghost" onClick={handleSilentRefresh} disabled={busyAuth}>
              Refresh
            </button>
            <button
              type="button"
              className="dpms-btn-ghost"
              onClick={async () => {
                await handleLogout();
                navigate('/login');
              }}
              disabled={busyAuth}
            >
              Sign Out
            </button>
          </div>
        </div>
      </aside>

      <main className="dpms-main">
        <header className="dpms-header">
          <div>
            <h1>{activePageMeta.label}</h1>
            <p className="dpms-subtitle">
              {activePageMeta.subtitle} · <strong>{todayBs} BS</strong> ({todayAd} AD · FY {fiscalYearBs})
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
            {quarantinedCount > 0 && <span className="pill pill-warn">Quarantined: {quarantinedCount}</span>}
          </div>
        </header>

        {/* Mandatory Admin MFA Enrollment Banner (shown on any page if Owner has not enrolled yet) */}
        {(mfaEnrollmentRequired || enrollData || recoveryCodes) && (
          <article className="dpms-card" style={{ marginBottom: 16 }}>
            <h2>Mandatory Administrator TOTP MFA Setup</h2>
            {mfaEnrollmentRequired && !enrollData && (
              <button type="button" className="dpms-btn-primary" onClick={handleStartMfaEnroll}>
                Enroll Mandatory TOTP MFA
              </button>
            )}
            {enrollData && (
              <form className="dpms-form" onSubmit={handleVerifyMfaEnroll}>
                <p className="dpms-help">
                  Add secret <code>{enrollData.secretBase32}</code> in your authenticator app, then enter the 6-digit
                  code:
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
                  Activate MFA &amp; Rotate Session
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
          </article>
        )}

        {/* ================================================================= */}
        {/* PAGE 1: Reception & 5-Way Lookup (/reception)                     */}
        {/* ================================================================= */}
        {activePage === 'reception' && (
          <section className="dpms-grid">
            <PatientReceptionCard
              key={`reception:${principal.tenantId ?? 'anon'}`}
              tenantId={principal.tenantId}
              branchId={activeBranchId}
              accessToken={accessToken}
              isOnline={isOnline}
              canRegister={principal.roles.some((r) =>
                ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST'].includes(r),
              )}
            />
          </section>
        )}

        {/* ================================================================= */}
        {/* PAGE 1b: Dual-Resource BS/AD Calendar & 2-Way Confirmation (/calendar) */}
        {/* ================================================================= */}
        {activePage === 'calendar' && (
          <SchedulingCalendarPage
            key={`calendar:${principal.tenantId ?? 'anon'}`}
            accessToken={accessToken}
            branchId={activeBranchId}
            isOnline={isOnline}
            calendarPrimaryMode={calendarPrimaryMode}
            twoWayConfirmEnabled={canUseFeature('FEAT_2WAY_VISIT_CONFIRM', 'NEW_WORK')}
            onNavigate={navigate}
          />
        )}

        {/* ================================================================= */}
        {/* PAGE 1c: Real-Time 5-Stage Workflow Board (/workflow-board)       */}
        {/* ================================================================= */}
        {activePage === 'workflow-board' && (
          <WorkflowBoardPage
            key={`workflow:${principal.tenantId ?? 'anon'}`}
            accessToken={accessToken}
            branchId={activeBranchId}
            isOnline={isOnline}
          />
        )}

        {/* ================================================================= */}
        {/* PAGE 1d: Physical Dental Chairs, Roster & Leaves (/roster)        */}
        {/* ================================================================= */}
        {activePage === 'roster' && (
          <RosterManagementPage
            key={`roster:${principal.tenantId ?? 'anon'}`}
            accessToken={accessToken}
            branchId={activeBranchId}
            isOnline={isOnline}
          />
        )}

        {/* ================================================================= */}
        {/* PAGE 2: Wall QR Staging & Waiting Board (/qr-desk)                */}
        {/* ================================================================= */}
        {activePage === 'qr-desk' && (
          <section className="dpms-grid">
            <QrCheckinDeskCard
              key={`qr:${principal.tenantId ?? 'anon'}`}
              tenantId={principal.tenantId}
              branchId={activeBranchId}
              accessToken={accessToken}
              isOnline={isOnline}
              isOwnerMfa={isOwnerMfa}
              wallQrEnabled={canUseFeature('FEAT_WALL_QR_SELF_CHECKIN', 'NEW_WORK')}
              canApprove={principal.roles.some((r) => ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST'].includes(r))}
              onOpenPublicQr={(code) => navigate(`/qr-checkin/${encodeURIComponent(code)}`)}
            />
          </section>
        )}

        {/* ================================================================= */}
        {/* PAGE 3: Parallel Multi-Channel Notification Desk (/notifications) */}
        {/* ================================================================= */}
        {activePage === 'notifications' && (
          <section className="dpms-grid">
            <NotificationOpsCard
              key={`notif:${principal.tenantId ?? 'anon'}`}
              tenantId={principal.tenantId}
              accessToken={accessToken}
              isOnline={isOnline}
              emailEngineEnabled={canUseFeature('FEAT_PARALLEL_EMAIL_ENGINE', 'NEW_WORK')}
              canDispatch={principal.roles.some((r) =>
                ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST'].includes(r),
              )}
            />
          </section>
        )}

        {/* ================================================================= */}
        {/* PAGE 4: Patient Portal Admin (/portal-admin)                      */}
        {/* ================================================================= */}
        {activePage === 'portal-admin' && (
          <section className="dpms-grid">
            <div className="dpms-card-wide">
              <PatientPortalCard
                key={`portal:${principal.tenantId ?? 'anon'}`}
                tenantId={principal.tenantId}
                tenantSlug={tenantSlug.trim() || 'everest-dental'}
                accessToken={accessToken}
                isOnline={isOnline}
                portalEnabled={canUseFeature('FEAT_CLIENT_PATIENT_PORTAL', 'NEW_WORK')}
                canManageGrants={principal.roles.some((r) =>
                  ['CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST'].includes(r),
                )}
                onOpenStandalonePortal={(slug) => navigate(`/portal/${encodeURIComponent(slug)}`)}
              />
            </div>
          </section>
        )}

        {/* ================================================================= */}
        {/* PAGE 5: Chairside Offline Drafts & Workstation Lease (/offline-sync) */}
        {/* ================================================================= */}
        {activePage === 'offline-sync' && (
          <section className="dpms-grid">
            <article className="dpms-card dpms-card-wide">
              <div className="dpms-card-head">
                <h2>Offline Drafts &amp; Idempotent Sync Queue (FR-PLAT-05 / US-P0-011)</h2>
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
                  Workstation binding expired — existing local drafts remain accessible for recovery, but Clinic Owner
                  rebinding is required before issuing new offline leases.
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
          </section>
        )}

        {/* ================================================================= */}
        {/* PAGE 6: Clinic Branding, IRD Tax & Dual Calendar (/settings)      */}
        {/* ================================================================= */}
        {activePage === 'settings' && (
          <section className="dpms-grid">
            <article className="dpms-card dpms-card-wide">
              <h2>Clinic Branding &amp; Logo (US-P0-013)</h2>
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

                <div className="dpms-field-row">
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
                  <div className="dpms-field dpms-field-action">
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
              </div>
            </article>

            <TaxPrintAlignmentCard
              key={`tax:${principal.tenantId ?? 'anon'}`}
              tenantId={principal.tenantId}
              accessToken={accessToken}
              canEdit={isOwnerMfa}
              isOnline={isOnline}
              initialSettings={tenantSettings}
              onSaved={setTenantSettings}
            />

            <article className="dpms-card dpms-card-wide">
              <div className="dpms-card-head">
                <h2>
                  Deterministic BS/AD Calendar ({BS_DATASET_METADATA.minBsDate} to {BS_DATASET_METADATA.maxBsDate})
                </h2>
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
                <dd>
                  {BS_DATASET_METADATA.datasetVersion} ({BS_DATASET_METADATA.totalSupportedDays} days)
                </dd>
                <dt>Checksum</dt>
                <dd>
                  <code>{BS_DATASET_METADATA.checksum}</code>
                </dd>
                <dt>Provenance</dt>
                <dd>{BS_DATASET_METADATA.provenance}</dd>
              </dl>
            </article>
          </section>
        )}

        {/* ================================================================= */}
        {/* PAGE 7: Usage Meters & Feature-Flag Matrix (/licensing)           */}
        {/* ================================================================= */}
        {activePage === 'licensing' && (
          <section className="dpms-grid">
            <article className="dpms-card dpms-card-wide">
              <div className="dpms-card-head">
                <h2>Consumable Usage Meters (US-P0-004 · S3 Storage &amp; Monthly SMS Credits)</h2>
                {accessToken && principal.tenantId && (
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    disabled={!isOnline}
                    onClick={() => void loadLiveBranding(accessToken, principal.tenantId!)}
                  >
                    Sync Live Entitlements &amp; Meters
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
                  <progress max={100} value={Math.min(100, usageSummary?.storage.utilizationPct ?? 0)} />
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
                  <progress max={100} value={Math.min(100, usageSummary?.sms.utilizationPct ?? 0)} />
                  <small className="dpms-help">
                    Critical OTP reserve: {usageSummary?.sms.criticalReserveSegments ?? 100} segments · Unmetered (0 SMS
                    credits): Email, WhatsApp &amp; Viber deep-links
                  </small>
                  {usageSummary?.sms.warning && <small className="pill pill-warn">{usageSummary.sms.warning}</small>}
                </div>
              </div>
            </article>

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
        )}
      </main>
    </div>
  );
}
