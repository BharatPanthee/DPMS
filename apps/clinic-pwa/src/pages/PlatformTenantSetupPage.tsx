import { FormEvent, useCallback, useId, useState } from 'react';
import { FEATURE_FLAGS, LICENSE_STATUSES, TenantEntitlements } from '@dpms/shared';
import { ApiClientError, TenantUsageState, clinicApi } from '../api/client';

export interface PlatformTenantSetupPageProps {
  onNavigate: (path: string) => void;
}

interface TenantSummaryRow {
  tenantId: string;
  slug: string;
  name: string;
  createdAtUtc: string;
  planTier: string;
  licenseStatus: string;
  licenseVersion: number;
  maxActiveUsers: number;
  maxBranches: number;
  maxDentalChairs: number;
  storageQuotaGb: number;
  monthlySmsCredits: number;
  featureFlags: Record<string, boolean>;
}

const DEFAULT_PROVISION_FLAGS: Record<string, boolean> = Object.fromEntries(
  FEATURE_FLAGS.map((flag) => [
    flag,
    flag === 'FEAT_CORE_PMS_5WAY_LOOKUP' || flag === 'FEAT_PARALLEL_EMAIL_ENGINE',
  ]),
);

export function PlatformTenantSetupPage({ onNavigate }: PlatformTenantSetupPageProps) {
  const emailId = useId();
  const passwordId = useId();
  const totpId = useId();
  const clinicNameId = useId();
  const slugId = useId();
  const legalNameId = useId();
  const branchNameId = useId();
  const branchCodeId = useId();
  const ownerNameId = useId();
  const ownerEmailId = useId();
  const ownerPassId = useId();
  const reasonId = useId();
  const enrollTotpId = useId();

  // Platform Super-Admin session state (isolated from Clinic Staff store)
  const [platformToken, setPlatformToken] = useState<string | null>(null);
  const [platformEmail, setPlatformEmail] = useState('');
  const [platformPassword, setPlatformPassword] = useState('');
  const [platformTotp, setPlatformTotp] = useState('');
  const [mfaPrompted, setMfaPrompted] = useState(false);
  const [mfaVerified, setMfaVerified] = useState(false);
  const [mfaEnrollmentRequired, setMfaEnrollmentRequired] = useState(false);
  const [enrollData, setEnrollData] = useState<{ secretBase32: string; otpauthUri: string } | null>(null);
  const [enrollTotp, setEnrollTotp] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);
  const [adminIdentity, setAdminIdentity] = useState<string | null>(null);

  // Tenant directory & selected tenant live editor
  const [tenants, setTenants] = useState<TenantSummaryRow[]>([]);
  const [selectedTenant, setSelectedTenant] = useState<TenantSummaryRow | null>(null);
  const [selectedLicense, setSelectedLicense] = useState<TenantEntitlements | null>(null);
  const [selectedUsage, setSelectedUsage] = useState<TenantUsageState | null>(null);

  // New tenant provisioning form
  const [clinicName, setClinicName] = useState('');
  const [slug, setSlug] = useState('');
  const [legalName, setLegalName] = useState('');
  const [branchName, setBranchName] = useState('Main Branch');
  const [branchCode, setBranchCode] = useState('MAIN');
  const [planTier, setPlanTier] = useState<'CLINIC_STARTER' | 'POLYCLINIC_PRO' | 'ENTERPRISE_CUSTOM'>(
    'POLYCLINIC_PRO',
  );
  const [maxActiveUsers, setMaxActiveUsers] = useState('10');
  const [maxBranches, setMaxBranches] = useState('2');
  const [maxDentalChairs, setMaxDentalChairs] = useState('4');
  const [storageQuotaGb, setStorageQuotaGb] = useState('25');
  const [monthlySmsCredits, setMonthlySmsCredits] = useState('1000');
  const [provisionFlags, setProvisionFlags] = useState<Record<string, boolean>>(DEFAULT_PROVISION_FLAGS);
  const [includeOwner, setIncludeOwner] = useState(true);
  const [ownerFullName, setOwnerFullName] = useState('');
  const [ownerEmail, setOwnerEmail] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');

  // Edit existing tenant license form
  const [editStatus, setEditStatus] = useState<string>('ACTIVE');
  const [editMaxUsers, setEditMaxUsers] = useState('10');
  const [editMaxBranches, setEditMaxBranches] = useState('2');
  const [editMaxChairs, setEditMaxChairs] = useState('4');
  const [editStorageGb, setEditStorageGb] = useState('25');
  const [editSmsCredits, setEditSmsCredits] = useState('1000');
  const [editFlags, setEditFlags] = useState<Record<string, boolean>>({});
  const [editReason, setEditReason] = useState('');

  const [busy, setBusy] = useState(false);
  const [logoutFailed, setLogoutFailed] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDirectory = useCallback(async (token: string) => {
    const res = await clinicApi.listPlatformTenants(token);
    setTenants(res.tenants);
    return res.tenants;
  }, []);

  const loadTenantDetails = async (token: string, row: TenantSummaryRow) => {
    setBusy(true);
    setError(null);
    try {
      const [lic, usage] = await Promise.all([
        clinicApi.getPlatformTenantLicense(token, row.tenantId),
        clinicApi.getPlatformTenantUsage(token, row.tenantId),
      ]);
      setSelectedTenant(row);
      setSelectedLicense(lic);
      setSelectedUsage(usage);
      setEditStatus(lic.licenseStatus);
      setEditMaxUsers(String(lic.maxActiveUsers));
      setEditMaxBranches(String(lic.maxBranches));
      setEditMaxChairs(String(lic.maxDentalChairs));
      setEditStorageGb(String(lic.storageQuotaGb));
      setEditSmsCredits(String(lic.monthlySmsCredits));
      setEditFlags({ ...lic.featureFlags });
      setEditReason('');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load tenant license.');
    } finally {
      setBusy(false);
    }
  };

  const handlePlatformLogin = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await clinicApi.loginPlatform({
        email: platformEmail.trim(),
        password: platformPassword,
        totpCode: platformTotp.trim() || undefined,
      });
      setPlatformToken(res.accessToken);
      setAdminIdentity(`${res.principal.roles.join(', ')} · MFA ${res.mfaVerified ? 'Verified' : 'Enrollment Required'}`);
      setPlatformPassword('');
      setPlatformTotp('');
      setMfaPrompted(false);
      setEnrollData(null);
      setEnrollTotp('');
      setRecoveryCodes(null);

      if (res.mfaEnrollmentRequired || !res.mfaVerified) {
        setMfaVerified(false);
        setMfaEnrollmentRequired(true);
        setFeedback('Password verified. Enroll and verify mandatory TOTP MFA to unlock Control Plane controls.');
        return;
      }

      setMfaVerified(true);
      setMfaEnrollmentRequired(false);
      const list = await loadDirectory(res.accessToken);
      setFeedback(`Signed in to DPMS SaaS Control Plane (${list.length} provisioned clinic(s)).`);
      if (list[0]) {
        await loadTenantDetails(res.accessToken, list[0]);
      }
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.code === 'MFA_CHALLENGE_REQUIRED' || err.code === 'MFA_REQUIRED') {
          setMfaPrompted(true);
          setError('Enter your 6-digit Super-Admin authenticator TOTP code to continue.');
        } else {
          setError(`${err.code}: ${err.message}`);
        }
      } else {
        setError('Unable to reach DPMS Platform API.');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleStartPlatformMfaEnroll = async () => {
    if (!platformToken) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const data = await clinicApi.enrollMfa(platformToken);
      setEnrollData(data);
      setFeedback('Add the Base32 secret to your authenticator app, then submit the 6-digit code below.');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to start MFA enrollment.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyPlatformMfaEnroll = async (e: FormEvent) => {
    e.preventDefault();
    if (!platformToken) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await clinicApi.verifyMfa(platformToken, enrollTotp.trim());
      setPlatformToken(res.accessToken);
      setMfaVerified(true);
      setMfaEnrollmentRequired(false);
      setEnrollData(null);
      setEnrollTotp('');
      setRecoveryCodes(res.recoveryCodes);
      setAdminIdentity(`${res.principal.roles.join(', ')} · MFA Verified`);
      const list = await loadDirectory(res.accessToken);
      setFeedback(`Super-Admin MFA activated & session rotated (${list.length} provisioned clinic(s)).`);
      if (list[0]) {
        await loadTenantDetails(res.accessToken, list[0]);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'MFA verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const clearLocalPlatformSession = () => {
    setPlatformToken(null);
    setAdminIdentity(null);
    setMfaVerified(false);
    setMfaEnrollmentRequired(false);
    setMfaPrompted(false);
    setLogoutFailed(false);
    setEnrollData(null);
    setEnrollTotp('');
    setRecoveryCodes(null);
    setTenants([]);
    setSelectedTenant(null);
    setSelectedLicense(null);
    setSelectedUsage(null);
  };

  const handlePlatformSignOut = async () => {
    if (!platformToken) {
      clearLocalPlatformSession();
      return;
    }
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      await clinicApi.logoutSession(platformToken);
      clearLocalPlatformSession();
      setFeedback('Signed out of Platform Control Plane and revoked server session.');
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 401) {
        clearLocalPlatformSession();
        setFeedback('Server session was already expired or revoked; cleared local state.');
        return;
      }
      setLogoutFailed(true);
      setError(
        err instanceof ApiClientError
          ? `Sign-out failed (${err.code}: ${err.message}). Your server session and refresh cookie may still be active — retry sign-out.`
          : 'Sign-out request failed. Your server session and refresh cookie may still be active — retry sign-out.',
      );
    } finally {
      setBusy(false);
    }
  };

  const handleProvisionTenant = async (e: FormEvent) => {
    e.preventDefault();
    if (!platformToken) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await clinicApi.provisionPlatformTenant(platformToken, {
        slug: slug.trim().toLowerCase(),
        name: clinicName.trim(),
        legalName: legalName.trim() || clinicName.trim(),
        initialBranchName: branchName.trim() || 'Main Branch',
        initialBranchCode: branchCode.trim().toUpperCase() || 'MAIN',
        planTier,
        maxActiveUsers: Number(maxActiveUsers),
        maxBranches: Number(maxBranches),
        maxDentalChairs: Number(maxDentalChairs),
        storageQuotaGb: Number(storageQuotaGb),
        monthlySmsCredits: Number(monthlySmsCredits),
        featureFlags: provisionFlags,
        initialOwner: includeOwner
          ? {
              fullName: ownerFullName.trim(),
              email: ownerEmail.trim().toLowerCase(),
              password: ownerPassword,
            }
          : undefined,
      });
      const updatedList = await loadDirectory(platformToken);
      const newlyCreated = updatedList.find((t) => t.tenantId === res.tenantId);
      if (newlyCreated) {
        await loadTenantDetails(platformToken, newlyCreated);
      }
      setFeedback(
        `Provisioned clinic "${res.slug}" (${res.tenantId.slice(0, 8)})${res.ownerEmail ? ` with Clinic Owner ${res.ownerEmail}` : ''}.`,
      );
      setClinicName('');
      setSlug('');
      setLegalName('');
      setOwnerFullName('');
      setOwnerEmail('');
      setOwnerPassword('');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Tenant provisioning failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateLicense = async (e: FormEvent) => {
    e.preventDefault();
    if (!platformToken || !selectedTenant) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await clinicApi.updatePlatformTenantLicense(platformToken, selectedTenant.tenantId, {
        licenseStatus: editStatus,
        maxActiveUsers: Number(editMaxUsers),
        maxBranches: Number(editMaxBranches),
        maxDentalChairs: Number(editMaxChairs),
        storageQuotaGb: Number(editStorageGb),
        monthlySmsCredits: Number(editSmsCredits),
        featureFlags: editFlags,
        reason: editReason.trim(),
      });
      const updatedList = await loadDirectory(platformToken);
      const refreshed = updatedList.find((t) => t.tenantId === selectedTenant.tenantId);
      if (refreshed) {
        await loadTenantDetails(platformToken, refreshed);
      }
      const seatsNow = refreshed?.maxActiveUsers ?? Number(editMaxUsers);
      const statusNow = refreshed?.licenseStatus ?? editStatus;
      setFeedback(
        `Updated "${selectedTenant.slug}" to License v${res.licenseVersion} (${statusNow} · ${seatsNow} seats) & refreshed Redis cache.`,
      );
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'License update failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dpms-public-shell">
      <header className="dpms-public-topbar" style={{ background: '#0f172a', color: '#fff', borderBottomColor: '#1e293b' }}>
        <div className="dpms-brand-identity">
          <strong>DPMS SaaS Control Plane — Tenant Setup &amp; Licensing</strong>
          <span className="dpms-badge">SAAS_SUPER_ADMIN · MFA</span>
        </div>
        <div className="dpms-btn-row">
          {adminIdentity && <span className="pill pill-ok">{adminIdentity}</span>}
          {platformToken && (
            <button
              type="button"
              className="dpms-btn-ghost"
              disabled={busy}
              onClick={() => void handlePlatformSignOut()}
            >
              Sign Out
            </button>
          )}
          <button type="button" className="dpms-btn-ghost" onClick={() => onNavigate('/login')}>
            Clinic Staff Login →
          </button>
        </div>
      </header>

      <main className="dpms-public-container" style={{ maxWidth: 1120 }}>
        {feedback && (
          <p className="dpms-alert dpms-alert-ok" role="status" aria-live="polite">
            {feedback}
          </p>
        )}
        {error && (
          <div className="dpms-alert dpms-alert-error" role="alert">
            <span>{error}</span>
            {logoutFailed && platformToken && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  disabled={busy}
                  onClick={() => void handlePlatformSignOut()}
                >
                  {busy ? 'Retrying Sign Out…' : 'Retry Sign Out'}
                </button>
              </div>
            )}
          </div>
        )}

        {!platformToken ? (
          <div style={{ maxWidth: 460, margin: '28px auto' }}>
            <article className="dpms-card">
              <h1 className="dpms-page-h1">Platform Super-Admin Sign-In</h1>
              <p className="dpms-help" style={{ marginBottom: 14 }}>
                Provision new dental clinic tenants, bootstrap initial Clinic Owners, and manage live seat quotas &amp;
                feature flags (FR-PLAT-01 / FR-PLAT-03).
              </p>
              <form className="dpms-form" onSubmit={handlePlatformLogin}>
                <div className="dpms-field">
                  <label htmlFor={emailId}>Super-Admin Email</label>
                  <input
                    id={emailId}
                    type="email"
                    required
                    placeholder="superadmin@dpms.np"
                    value={platformEmail}
                    onChange={(e) => setPlatformEmail(e.target.value)}
                  />
                </div>
                <div className="dpms-field">
                  <label htmlFor={passwordId}>Password</label>
                  <input
                    id={passwordId}
                    type="password"
                    required
                    value={platformPassword}
                    onChange={(e) => setPlatformPassword(e.target.value)}
                  />
                </div>
                {mfaPrompted && (
                  <div className="dpms-field">
                    <label htmlFor={totpId}>6-Digit Authenticator TOTP</label>
                    <input
                      id={totpId}
                      type="text"
                      inputMode="numeric"
                      pattern="\d{6}"
                      maxLength={6}
                      required
                      value={platformTotp}
                      onChange={(e) => setPlatformTotp(e.target.value)}
                    />
                  </div>
                )}
                <button type="submit" className="dpms-btn-primary" disabled={busy}>
                  {busy ? 'Authenticating…' : 'Sign In to Control Plane'}
                </button>
              </form>
            </article>
          </div>
        ) : mfaEnrollmentRequired || !mfaVerified ? (
          <div style={{ maxWidth: 520, margin: '28px auto' }}>
            <article className="dpms-card">
              <h1 className="dpms-page-h1">Mandatory Super-Admin TOTP MFA Enrollment</h1>
              <p className="dpms-help" style={{ marginBottom: 14 }}>
                Platform Control Plane actions require verified TOTP MFA. Enroll your authenticator app to rotate into
                an MFA-verified session.
              </p>
              {!enrollData ? (
                <button
                  type="button"
                  className="dpms-btn-primary"
                  disabled={busy}
                  onClick={() => void handleStartPlatformMfaEnroll()}
                >
                  {busy ? 'Generating Secret…' : 'Enroll Mandatory TOTP MFA'}
                </button>
              ) : (
                <form className="dpms-form" onSubmit={handleVerifyPlatformMfaEnroll}>
                  <p className="dpms-help">
                    Add secret <code>{enrollData.secretBase32}</code> in your authenticator app, then enter the 6-digit
                    code:
                  </p>
                  <div className="dpms-field">
                    <label htmlFor={enrollTotpId}>6-Digit Verification Code</label>
                    <input
                      id={enrollTotpId}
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
                  <button type="submit" className="dpms-btn-primary" disabled={busy}>
                    {busy ? 'Activating…' : 'Activate MFA & Rotate Session'}
                  </button>
                </form>
              )}
            </article>
          </div>
        ) : (
          <div className="dpms-stack">
            {recoveryCodes && (
              <div className="dpms-alert dpms-alert-ok">
                <strong>Save these 8 one-time Super-Admin recovery codes now:</strong>
                <div className="dpms-code-grid">
                  {recoveryCodes.map((c) => (
                    <code key={c}>{c}</code>
                  ))}
                </div>
              </div>
            )}

            {/* 1. Provision New Clinic Tenant Form (US-P0-001) */}
            <article className="dpms-card">
              <div className="dpms-card-head">
                <h2>Provision New Clinic Tenant (US-P0-001)</h2>
                <span className="pill pill-muted">Creates Tenant + License + Legal Entity + Branch + Owner</span>
              </div>
              <form className="dpms-stack" onSubmit={handleProvisionTenant}>
                <div className="dpms-field-row">
                  <div className="dpms-field">
                    <label htmlFor={clinicNameId}>Clinic Display Name *</label>
                    <input
                      id={clinicNameId}
                      type="text"
                      required
                      placeholder="Pokhara Smile Dental Clinic"
                      value={clinicName}
                      onChange={(e) => {
                        const val = e.target.value;
                        setClinicName(val);
                        if (!slug) {
                          setSlug(
                            val
                              .toLowerCase()
                              .replace(/[^a-z0-9]+/g, '-')
                              .replace(/^-|-$/g, '')
                              .slice(0, 48),
                          );
                        }
                      }}
                    />
                  </div>
                  <div className="dpms-field">
                    <label htmlFor={slugId}>URL Slug (lowercase) *</label>
                    <input
                      id={slugId}
                      type="text"
                      required
                      pattern="[a-z0-9\-]{3,64}"
                      placeholder="pokhara-smile"
                      value={slug}
                      onChange={(e) => setSlug(e.target.value.toLowerCase())}
                    />
                  </div>
                  <div className="dpms-field">
                    <label htmlFor={legalNameId}>Legal Entity Name (IRD) *</label>
                    <input
                      id={legalNameId}
                      type="text"
                      required
                      placeholder="Pokhara Smile Dental Pvt. Ltd."
                      value={legalName}
                      onChange={(e) => setLegalName(e.target.value)}
                    />
                  </div>
                </div>

                <div className="dpms-field-row">
                  <div className="dpms-field">
                    <label htmlFor={branchNameId}>Initial Branch Name</label>
                    <input
                      id={branchNameId}
                      type="text"
                      required
                      value={branchName}
                      onChange={(e) => setBranchName(e.target.value)}
                    />
                  </div>
                  <div className="dpms-field">
                    <label htmlFor={branchCodeId}>Branch Code</label>
                    <input
                      id={branchCodeId}
                      type="text"
                      required
                      value={branchCode}
                      onChange={(e) => setBranchCode(e.target.value.toUpperCase())}
                    />
                  </div>
                  <div className="dpms-field">
                    <label>Plan Tier</label>
                    <select
                      value={planTier}
                      onChange={(e) =>
                        setPlanTier(e.target.value as 'CLINIC_STARTER' | 'POLYCLINIC_PRO' | 'ENTERPRISE_CUSTOM')
                      }
                    >
                      <option value="CLINIC_STARTER">CLINIC_STARTER</option>
                      <option value="POLYCLINIC_PRO">POLYCLINIC_PRO</option>
                      <option value="ENTERPRISE_CUSTOM">ENTERPRISE_CUSTOM</option>
                    </select>
                  </div>
                </div>

                <div className="dpms-field-row">
                  <div className="dpms-field">
                    <label>Max Active Staff Seats</label>
                    <input
                      type="number"
                      min={1}
                      max={250}
                      required
                      value={maxActiveUsers}
                      onChange={(e) => setMaxActiveUsers(e.target.value)}
                    />
                  </div>
                  <div className="dpms-field">
                    <label>Max Branches</label>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      required
                      value={maxBranches}
                      onChange={(e) => setMaxBranches(e.target.value)}
                    />
                  </div>
                  <div className="dpms-field">
                    <label>Max Dental Chairs</label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      required
                      value={maxDentalChairs}
                      onChange={(e) => setMaxDentalChairs(e.target.value)}
                    />
                  </div>
                  <div className="dpms-field">
                    <label>S3 Storage Quota (GB)</label>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      required
                      value={storageQuotaGb}
                      onChange={(e) => setStorageQuotaGb(e.target.value)}
                    />
                  </div>
                  <div className="dpms-field">
                    <label>Monthly SMS Credits</label>
                    <input
                      type="number"
                      min={0}
                      max={1000000}
                      required
                      value={monthlySmsCredits}
                      onChange={(e) => setMonthlySmsCredits(e.target.value)}
                    />
                  </div>
                </div>

                <div>
                  <p className="dpms-help" style={{ marginBottom: 6 }}>
                    <strong>Initial Feature Flags ({FEATURE_FLAGS.length}):</strong>
                  </p>
                  <div className="flag-list">
                    {FEATURE_FLAGS.map((flag) => (
                      <label key={flag} className={provisionFlags[flag] ? 'flag-item flag-on' : 'flag-item flag-off'}>
                        <span>
                          <input
                            type="checkbox"
                            checked={Boolean(provisionFlags[flag])}
                            disabled={flag === 'FEAT_CORE_PMS_5WAY_LOOKUP'}
                            onChange={(e) =>
                              setProvisionFlags((prev) => ({ ...prev, [flag]: e.target.checked }))
                            }
                          />{' '}
                          <code>{flag}</code>
                        </span>
                      </label>
                    ))}
                  </div>
                </div>

                <label style={{ fontSize: 13, fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={includeOwner}
                    onChange={(e) => setIncludeOwner(e.target.checked)}
                  />{' '}
                  Bootstrap Initial Clinic Owner Admin Account (login-ready; mandatory TOTP MFA on first sign-in)
                </label>

                {includeOwner && (
                  <div className="dpms-field-row">
                    <div className="dpms-field">
                      <label htmlFor={ownerNameId}>Owner Full Name *</label>
                      <input
                        id={ownerNameId}
                        type="text"
                        required
                        placeholder="Dr. Suman Gurung"
                        value={ownerFullName}
                        onChange={(e) => setOwnerFullName(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field">
                      <label htmlFor={ownerEmailId}>Owner Email *</label>
                      <input
                        id={ownerEmailId}
                        type="email"
                        required
                        placeholder="owner@pokharasmile.np"
                        value={ownerEmail}
                        onChange={(e) => setOwnerEmail(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field">
                      <label htmlFor={ownerPassId}>Temporary Password (≥ 10 chars) *</label>
                      <input
                        id={ownerPassId}
                        type="password"
                        minLength={10}
                        required
                        value={ownerPassword}
                        onChange={(e) => setOwnerPassword(e.target.value)}
                      />
                    </div>
                  </div>
                )}

                <div className="dpms-btn-row">
                  <button type="submit" className="dpms-btn-primary" disabled={busy}>
                    {busy ? 'Provisioning…' : 'Provision Clinic Tenant'}
                  </button>
                </div>
              </form>
            </article>

            {/* 2. Provisioned Clinics Directory */}
            <article className="dpms-card">
              <div className="dpms-card-head">
                <h2>Provisioned Clinics Directory ({tenants.length})</h2>
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  disabled={busy}
                  onClick={() => void loadDirectory(platformToken)}
                >
                  Refresh Directory
                </button>
              </div>
              <div className="dpms-draft-list">
                {tenants.map((t) => (
                  <div key={t.tenantId} className="dpms-draft-row">
                    <div>
                      <strong>{t.name}</strong> · <code>{t.slug}</code> ·{' '}
                      <small>
                        {t.planTier} · v{t.licenseVersion} · {t.maxActiveUsers} seats · {t.maxBranches} branches ·{' '}
                        {t.maxDentalChairs} chairs · {t.storageQuotaGb} GB · {t.monthlySmsCredits} SMS
                      </small>
                    </div>
                    <div className="dpms-btn-row">
                      <span className={t.licenseStatus === 'ACTIVE' ? 'pill pill-ok' : 'pill pill-warn'}>
                        {t.licenseStatus}
                      </span>
                      <button
                        type="button"
                        className={selectedTenant?.tenantId === t.tenantId ? 'dpms-btn-primary' : 'dpms-btn-secondary'}
                        disabled={busy}
                        onClick={() => void loadTenantDetails(platformToken, t)}
                      >
                        Manage License &amp; Usage
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </article>

            {/* 3. Live Tenant License, Quota & Feature-Flag Editor (US-P0-002..004) */}
            {selectedTenant && selectedLicense && (
              <article className="dpms-card">
                <div className="dpms-card-head">
                  <h2>
                    Live License &amp; Usage: {selectedTenant.name} (<code>{selectedTenant.slug}</code> · v
                    {selectedLicense.licenseVersion})
                  </h2>
                  <span className="pill pill-ok">{selectedLicense.licenseStatus}</span>
                </div>

                {selectedUsage && (
                  <div className="dpms-field-row" style={{ marginBottom: 14 }}>
                    <div className="dpms-meter-box">
                      <div className="dpms-meter-head">
                        <strong>S3 Storage Used</strong>
                        <span>
                          {selectedUsage.storage.usedBytes.toLocaleString()} / {selectedUsage.storage.quotaGb} GB (
                          {selectedUsage.storage.utilizationPct}%)
                        </span>
                      </div>
                      <progress max={100} value={Math.min(100, selectedUsage.storage.utilizationPct)} />
                    </div>
                    <div className="dpms-meter-box">
                      <div className="dpms-meter-head">
                        <strong>Monthly SMS ({selectedUsage.billingPeriod})</strong>
                        <span>
                          {selectedUsage.sms.usedSegments} / {selectedUsage.sms.monthlyQuota} (
                          {selectedUsage.sms.utilizationPct}%)
                        </span>
                      </div>
                      <progress max={100} value={Math.min(100, selectedUsage.sms.utilizationPct)} />
                    </div>
                  </div>
                )}

                <form className="dpms-stack" onSubmit={handleUpdateLicense}>
                  <div className="dpms-field-row">
                    <div className="dpms-field">
                      <label>License Status</label>
                      <select value={editStatus} onChange={(e) => setEditStatus(e.target.value)}>
                        {LICENSE_STATUSES.map((st) => (
                          <option key={st} value={st}>
                            {st}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="dpms-field">
                      <label>Max Active Staff Seats</label>
                      <input
                        type="number"
                        min={1}
                        max={250}
                        value={editMaxUsers}
                        onChange={(e) => setEditMaxUsers(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field">
                      <label>Max Branches</label>
                      <input
                        type="number"
                        min={1}
                        max={50}
                        value={editMaxBranches}
                        onChange={(e) => setEditMaxBranches(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field">
                      <label>Max Chairs</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        value={editMaxChairs}
                        onChange={(e) => setEditMaxChairs(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field">
                      <label>Storage Quota (GB)</label>
                      <input
                        type="number"
                        min={1}
                        max={10000}
                        value={editStorageGb}
                        onChange={(e) => setEditStorageGb(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field">
                      <label>Monthly SMS Credits</label>
                      <input
                        type="number"
                        min={0}
                        max={1000000}
                        value={editSmsCredits}
                        onChange={(e) => setEditSmsCredits(e.target.value)}
                      />
                    </div>
                  </div>

                  <div className="flag-list">
                    {FEATURE_FLAGS.map((flag) => (
                      <label key={flag} className={editFlags[flag] ? 'flag-item flag-on' : 'flag-item flag-off'}>
                        <span>
                          <input
                            type="checkbox"
                            checked={Boolean(editFlags[flag])}
                            onChange={(e) => setEditFlags((prev) => ({ ...prev, [flag]: e.target.checked }))}
                          />{' '}
                          <code>{flag}</code>
                        </span>
                      </label>
                    ))}
                  </div>

                  <div className="dpms-field-row">
                    <div className="dpms-field">
                      <label htmlFor={reasonId}>Immutable Audit Reason *</label>
                      <input
                        id={reasonId}
                        type="text"
                        required
                        minLength={3}
                        placeholder="Upgraded clinic from 5 to 15 seats and enabled Wall QR add-on"
                        value={editReason}
                        onChange={(e) => setEditReason(e.target.value)}
                      />
                    </div>
                    <div className="dpms-field dpms-field-action">
                      <button type="submit" className="dpms-btn-primary" disabled={busy}>
                        Save Live License &amp; Refresh Redis
                      </button>
                    </div>
                  </div>
                </form>
              </article>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
