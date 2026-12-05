import { FormEvent, useId, useState } from 'react';
import { ApiClientError, clinicApi } from '../api/client';

export interface PatientPortalCardProps {
  tenantId: string | null;
  accessToken: string | null;
  isOnline: boolean;
  portalEnabled: boolean;
  canManageGrants: boolean;
}

const ALL_SCOPES = [
  'PROFILE_VIEW',
  'APPOINTMENTS',
  'FINANCE_RECEIPTS',
  'CLINICAL_DOCUMENTS',
  'SHARED_IMAGING',
] as const;

type PortalScope = (typeof ALL_SCOPES)[number];

export function PatientPortalCard({
  tenantId,
  accessToken,
  isOnline,
  portalEnabled,
  canManageGrants,
}: PatientPortalCardProps) {
  const patientIdInput = useId();
  const contactInput = useId();
  const evidenceInput = useId();
  const slugInput = useId();
  const otpContactInput = useId();
  const otpCodeInput = useId();

  // Staff grant issuance state
  const [patientId, setPatientId] = useState('');
  const [primaryChannel, setPrimaryChannel] = useState<'SMS' | 'EMAIL'>('SMS');
  const [contactValue, setContactValue] = useState('');
  const [grantBasis, setGrantBasis] = useState<'SELF' | 'GUARDIAN' | 'DELEGATE'>('SELF');
  const [evidenceReference, setEvidenceReference] = useState('Citizenship ID verified at reception desk');
  const [selectedScopes, setSelectedScopes] = useState<Record<PortalScope, boolean>>({
    PROFILE_VIEW: true,
    APPOINTMENTS: true,
    FINANCE_RECEIPTS: true,
    CLINICAL_DOCUMENTS: false,
    SHARED_IMAGING: false,
  });

  // Patient Portal OTP self-service session state (isolated from staff JWT)
  const [portalSlug, setPortalSlug] = useState('');
  const [otpChannel, setOtpChannel] = useState<'SMS' | 'EMAIL'>('SMS');
  const [otpContact, setOtpContact] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [portalToken, setPortalToken] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<
    Array<{ patientId: string; opdId: string; fullName: string; ageLabel: string; grantBasis: string; allowedScopes: string[] }>
  >([]);
  const [activeOverview, setActiveOverview] = useState<{
    patient: { patientId: string; opdId: string; fullName: string; ageLabel: string; primaryEmail: string | null };
    grantedScopes: string[];
    arrivals: Array<{ arrivalId: string; businessDateAd: string; tokenDisplay: string; stage: string }>;
    sharedDocuments: Array<{ recordId: string; recordType: string; title: string; printCount: number }>;
  } | null>(null);

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleScope = (scope: PortalScope) => {
    setSelectedScopes((prev) => ({ ...prev, [scope]: !prev[scope] }));
  };

  const handleIssueGrant = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !tenantId) return;
    const allowedScopes = ALL_SCOPES.filter((s) => selectedScopes[s]);
    if (allowedScopes.length === 0) {
      setError('Select at least one explicit portal scope.');
      return;
    }
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await clinicApi.grantPortalAccess(accessToken, {
        patientId: patientId.trim(),
        primaryChannel,
        contactValue: contactValue.trim(),
        grantBasis,
        allowedScopes,
        evidenceReference: evidenceReference.trim(),
      });
      setFeedback(
        `Issued explicit ${res.grantBasis} portal grant (${res.grantId.slice(0, 8)}) — 0 clinic staff seats consumed.`,
      );
      setPatientId('');
      setContactValue('');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to issue portal grant.');
    } finally {
      setBusy(false);
    }
  };

  const handleRequestOtp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await clinicApi.requestPortalOtp(portalSlug.trim(), {
        channel: otpChannel,
        contactValue: otpContact.trim(),
        locale: 'en',
      });
      setFeedback(res.message);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'OTP request failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const auth = await clinicApi.verifyPortalOtp(portalSlug.trim(), {
        channel: otpChannel,
        contactValue: otpContact.trim(),
        otpCode: otpCode.trim(),
      });
      setPortalToken(auth.accessToken);
      const profRes = await clinicApi.listPortalProfiles(auth.accessToken);
      setProfiles(profRes.profiles);
      setActiveOverview(null);
      setOtpCode('');
      setFeedback(`Portal signed in (${auth.role}) · ${profRes.profiles.length} explicitly granted profile(s).`);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'OTP verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSelectProfile = async (targetPatientId: string) => {
    if (!portalToken) return;
    setBusy(true);
    setError(null);
    try {
      const ov = await clinicApi.getPortalPatientOverview(portalToken, targetPatientId);
      setActiveOverview(ov);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load profile overview.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadDoc = async (targetPatientId: string, recordId: string) => {
    if (!portalToken) return;
    setBusy(true);
    setError(null);
    try {
      const dl = await clinicApi.downloadPortalDocument(portalToken, targetPatientId, recordId);
      setFeedback(
        `Issued ${dl.title} — ${dl.watermarkLabel} (print_count=${dl.printCount})${dl.signedUrl ? ' · signed URL ready' : ''}.`,
      );
      const ov = await clinicApi.getPortalPatientOverview(portalToken, targetPatientId);
      setActiveOverview(ov);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Document download denied.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="dpms-card dpms-card-wide">
      <div className="dpms-card-head">
        <h2>24/7 Patient &amp; Family Guardian Portal (FR-ID-04 / US-P1-010 &amp; US-P1-011)</h2>
        <span className={portalEnabled ? 'pill pill-ok' : 'pill pill-muted'}>
          Portal Add-On: {portalEnabled ? 'ENABLED' : 'ADD-ON OFF'}
        </span>
      </div>

      <p className="dpms-help">
        Staff-assisted identity linkage with explicit scoped grants (0 staff seats consumed), passwordless 6-digit OTP
        login (no account enumeration, 5-min expiry, 5-attempt limit), household profile switcher, and audited
        ORIGINAL / COPY OF ORIGINAL document downloads.
      </p>

      {feedback && (
        <p className="dpms-alert dpms-alert-ok" role="status" aria-live="polite">
          {feedback}
        </p>
      )}
      {error && (
        <p className="dpms-alert dpms-alert-error" role="alert">
          {error}
        </p>
      )}

      {/* Staff Portal Grant Issuance */}
      <form className="dpms-stack" onSubmit={handleIssueGrant}>
        <h3>Staff Portal Access Grant Issuance</h3>
        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={patientIdInput}>Patient UUID</label>
            <input
              id={patientIdInput}
              type="text"
              required
              value={patientId}
              onChange={(e) => setPatientId(e.target.value)}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={contactInput}>Verified Portal Contact</label>
            <div className="dpms-btn-row">
              <select
                aria-label="Portal Channel"
                value={primaryChannel}
                onChange={(e) => setPrimaryChannel(e.target.value as 'SMS' | 'EMAIL')}
              >
                <option value="SMS">SMS</option>
                <option value="EMAIL">Email</option>
              </select>
              <input
                id={contactInput}
                type="text"
                required
                placeholder="9841223344 or email@clinic.np"
                value={contactValue}
                onChange={(e) => setContactValue(e.target.value)}
              />
            </div>
          </div>
          <div className="dpms-field">
            <label htmlFor={evidenceInput}>Identity Verification Evidence</label>
            <input
              id={evidenceInput}
              type="text"
              required
              value={evidenceReference}
              onChange={(e) => setEvidenceReference(e.target.value)}
            />
          </div>
        </div>
        <div className="dpms-field-row">
          <div className="dpms-field">
            <select
              aria-label="Grant Basis"
              value={grantBasis}
              onChange={(e) => setGrantBasis(e.target.value as 'SELF' | 'GUARDIAN' | 'DELEGATE')}
            >
              <option value="SELF">SELF (Patient Own Account)</option>
              <option value="GUARDIAN">GUARDIAN (Dependent)</option>
              <option value="DELEGATE">DELEGATE (Authorized Adult)</option>
            </select>
          </div>
          <div className="dpms-btn-row">
            {ALL_SCOPES.map((sc) => (
              <label key={sc}>
                <input type="checkbox" checked={selectedScopes[sc]} onChange={() => toggleScope(sc)} /> {sc}
              </label>
            ))}
          </div>
          <button
            type="submit"
            className="dpms-btn-primary"
            disabled={!accessToken || !portalEnabled || !canManageGrants || !isOnline || busy}
          >
            Issue Scoped Portal Grant
          </button>
        </div>
      </form>

      {/* Patient OTP Login & Household Switcher */}
      <div className="dpms-stack">
        <h3>Patient Portal OTP Sign-In &amp; Household Switcher</h3>
        <form className="dpms-field-row" onSubmit={handleRequestOtp}>
          <div className="dpms-field">
            <label htmlFor={slugInput}>Clinic Slug</label>
            <input
              id={slugInput}
              type="text"
              required
              placeholder="kathmandu-dental"
              value={portalSlug}
              onChange={(e) => setPortalSlug(e.target.value)}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={otpContactInput}>Portal Mobile / Email</label>
            <div className="dpms-btn-row">
              <select
                aria-label="OTP Channel"
                value={otpChannel}
                onChange={(e) => setOtpChannel(e.target.value as 'SMS' | 'EMAIL')}
              >
                <option value="SMS">SMS OTP</option>
                <option value="EMAIL">Email OTP</option>
              </select>
              <input
                id={otpContactInput}
                type="text"
                required
                value={otpContact}
                onChange={(e) => setOtpContact(e.target.value)}
              />
            </div>
          </div>
          <div className="dpms-field dpms-field-action">
            <button type="submit" className="dpms-btn-secondary" disabled={!isOnline || busy}>
              Send 6-Digit OTP
            </button>
          </div>
        </form>

        <form className="dpms-field-row" onSubmit={handleVerifyOtp}>
          <div className="dpms-field">
            <label htmlFor={otpCodeInput}>6-Digit Verification Code</label>
            <input
              id={otpCodeInput}
              type="text"
              inputMode="numeric"
              maxLength={6}
              required
              value={otpCode}
              onChange={(e) => setOtpCode(e.target.value)}
            />
          </div>
          <div className="dpms-field dpms-field-action">
            <button type="submit" className="dpms-btn-primary" disabled={!isOnline || busy}>
              Verify OTP &amp; Open Portal
            </button>
          </div>
        </form>

        {profiles.length > 0 && (
          <div className="dpms-btn-row">
            {profiles.map((p) => (
              <button
                key={p.patientId}
                type="button"
                className="dpms-btn-secondary"
                onClick={() => void handleSelectProfile(p.patientId)}
              >
                {p.fullName} ({p.opdId} · {p.grantBasis})
              </button>
            ))}
          </div>
        )}

        {activeOverview && (
          <div className="dpms-draft-list">
            <div className="dpms-draft-row">
              <div>
                <strong>{activeOverview.patient.fullName}</strong> ({activeOverview.patient.opdId} ·{' '}
                {activeOverview.patient.ageLabel})
                <div>
                  <small>Granted Scopes: {activeOverview.grantedScopes.join(', ')}</small>
                </div>
              </div>
            </div>
            {activeOverview.sharedDocuments.map((doc) => (
              <div key={doc.recordId} className="dpms-draft-row">
                <div>
                  <strong>{doc.title}</strong> · <code>{doc.recordType}</code> · Downloads: {doc.printCount}
                </div>
                <button
                  type="button"
                  className="dpms-btn-secondary"
                  disabled={busy}
                  onClick={() => void handleDownloadDoc(activeOverview.patient.patientId, doc.recordId)}
                >
                  Download ({doc.printCount === 0 ? 'ORIGINAL' : 'COPY OF ORIGINAL'})
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </article>
  );
}
