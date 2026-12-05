import { FormEvent, useEffect, useId, useState } from 'react';
import { ApiClientError, clinicApi, resolveApiUrl } from '../api/client';

export interface PublicPatientPortalPageProps {
  initialSlug: string;
  onNavigate: (path: string) => void;
}

export function PublicPatientPortalPage({ initialSlug, onNavigate }: PublicPatientPortalPageProps) {
  const slugId = useId();
  const contactId = useId();
  const otpId = useId();
  const newEmailId = useId();
  const emailOtpId = useId();

  const [portalSlug, setPortalSlug] = useState(initialSlug || 'everest-dental');
  const [otpChannel, setOtpChannel] = useState<'SMS' | 'EMAIL'>('SMS');
  const [otpContact, setOtpContact] = useState('');
  const [otpRequested, setOtpRequested] = useState(false);
  const [otpCode, setOtpCode] = useState('');

  const [portalToken, setPortalToken] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<
    Array<{
      patientId: string;
      opdId: string;
      fullName: string;
      ageLabel: string;
      grantBasis: string;
      allowedScopes: string[];
    }>
  >([]);
  const [selectedPatientId, setSelectedPatientId] = useState<string | null>(null);
  const [overview, setOverview] = useState<{
    patient: {
      patientId: string;
      opdId: string;
      fullName: string;
      ageLabel: string;
      primaryPhone: string | null;
      primaryEmail: string | null;
      canEditOwnEmail: boolean;
    };
    grantedScopes: string[];
    arrivals: Array<{ arrivalId: string; businessDateAd: string; tokenDisplay: string; stage: string }>;
    sharedDocuments: Array<{ recordId: string; recordType: string; title: string; printCount: number }>;
  } | null>(null);

  const [newEmail, setNewEmail] = useState('');
  const [emailChangeOtpSent, setEmailChangeOtpSent] = useState(false);
  const [emailChangeOtp, setEmailChangeOtp] = useState('');

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (initialSlug) {
      setPortalSlug(initialSlug);
    }
  }, [initialSlug]);

  const loadProfileOverview = async (token: string, patientId: string) => {
    setBusy(true);
    setError(null);
    try {
      const ov = await clinicApi.getPortalPatientOverview(token, patientId);
      setSelectedPatientId(patientId);
      setOverview(ov);
      setEmailChangeOtpSent(false);
      setEmailChangeOtp('');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load profile.');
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
      setOtpRequested(true);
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
      setOtpCode('');
      setFeedback(`Signed in (${profRes.profiles.length} authorized household profile(s)).`);
      if (profRes.profiles[0]) {
        await loadProfileOverview(auth.accessToken, profRes.profiles[0].patientId);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'OTP verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async (recordId: string) => {
    if (!portalToken || !overview) return;
    setBusy(true);
    setError(null);
    try {
      const dl = await clinicApi.downloadPortalDocument(portalToken, overview.patient.patientId, recordId);
      setFeedback(`Issued "${dl.title}" — ${dl.watermarkLabel} (download #${dl.printCount}).`);
      if (dl.signedUrl) {
        const resolved = resolveApiUrl(dl.signedUrl);
        if (resolved) {
          window.open(resolved, '_blank', 'noopener,noreferrer');
        }
      }
      await loadProfileOverview(portalToken, overview.patient.patientId);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Download denied.');
    } finally {
      setBusy(false);
    }
  };

  const handleRequestEmailUpdate = async (e: FormEvent) => {
    e.preventDefault();
    if (!portalToken || !overview) return;
    setBusy(true);
    setError(null);
    try {
      await clinicApi.requestPortalEmailChange(portalToken, {
        patientId: overview.patient.patientId,
        newEmail: newEmail.trim(),
      });
      setEmailChangeOtpSent(true);
      setFeedback('Sent a 6-digit verification code to your new email (and notified your previous email).');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Could not request email update.');
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmEmailUpdate = async (e: FormEvent) => {
    e.preventDefault();
    if (!portalToken || !overview) return;
    setBusy(true);
    setError(null);
    try {
      const res = await clinicApi.confirmPortalEmailChange(portalToken, {
        patientId: overview.patient.patientId,
        newEmail: newEmail.trim(),
        otpCode: emailChangeOtp.trim(),
      });
      setFeedback(`Verified primary email updated to ${res.email}.`);
      setNewEmail('');
      setEmailChangeOtp('');
      setEmailChangeOtpSent(false);
      await loadProfileOverview(portalToken, overview.patient.patientId);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Email verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = () => {
    setPortalToken(null);
    setProfiles([]);
    setSelectedPatientId(null);
    setOverview(null);
    setOtpRequested(false);
    setFeedback('Signed out of Patient Portal.');
  };

  return (
    <div className="dpms-public-shell">
      <header className="dpms-public-topbar">
        <div className="dpms-brand-identity">
          <strong>24/7 Patient &amp; Family Guardian Portal</strong>
          <span className="pill pill-ok">{portalSlug}</span>
        </div>
        <div className="dpms-btn-row">
          {portalToken && (
            <button type="button" className="dpms-btn-secondary" onClick={handleSignOut}>
              Sign Out of Portal
            </button>
          )}
          <button type="button" className="dpms-btn-secondary" onClick={() => onNavigate('/reception')}>
            Clinic Staff Workspace →
          </button>
        </div>
      </header>

      <main className="dpms-public-container dpms-public-wide">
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

        {!portalToken ? (
          <article className="dpms-card">
            <h1 className="dpms-page-h1">Passwordless Patient &amp; Guardian Sign-In</h1>
            <p className="dpms-help" style={{ marginBottom: 14 }}>
              Sign in with your clinic-verified mobile number or email to view explicitly granted household profiles,
              IRD receipts, prescriptions, and clinician-shared X-rays.
            </p>

            <form className="dpms-form" onSubmit={handleRequestOtp}>
              <div className="dpms-field">
                <label htmlFor={slugId}>Clinic Code / Slug</label>
                <input
                  id={slugId}
                  type="text"
                  required
                  value={portalSlug}
                  onChange={(e) => setPortalSlug(e.target.value)}
                />
              </div>

              <div className="dpms-field-row">
                <div className="dpms-field">
                  <label htmlFor={contactId}>Verified Mobile or Email</label>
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
                      id={contactId}
                      type="text"
                      required
                      placeholder="9841777888 or patient@example.np"
                      value={otpContact}
                      onChange={(e) => setOtpContact(e.target.value)}
                    />
                  </div>
                </div>
                <div className="dpms-field dpms-field-action">
                  <button type="submit" className="dpms-btn-primary" disabled={busy}>
                    Send 6-Digit OTP
                  </button>
                </div>
              </div>
            </form>

            {otpRequested && (
              <form className="dpms-form" style={{ marginTop: 16 }} onSubmit={handleVerifyOtp}>
                <div className="dpms-field-row">
                  <div className="dpms-field">
                    <label htmlFor={otpId}>Enter 6-Digit Verification Code (5-Min Expiry)</label>
                    <input
                      id={otpId}
                      type="text"
                      inputMode="numeric"
                      pattern="\d{6}"
                      maxLength={6}
                      required
                      placeholder="123456"
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value)}
                    />
                  </div>
                  <div className="dpms-field dpms-field-action">
                    <button type="submit" className="dpms-btn-primary" disabled={busy}>
                      Verify &amp; Open My Records
                    </button>
                  </div>
                </div>
              </form>
            )}
          </article>
        ) : (
          <div className="dpms-stack">
            <article className="dpms-card">
              <div className="dpms-card-head">
                <h2>Authorized Household Profiles ({profiles.length})</h2>
                <small className="dpms-help">Explicit clinic-granted access only (never auto-merged by shared phone)</small>
              </div>
              <div className="dpms-btn-row">
                {profiles.map((p) => (
                  <button
                    key={p.patientId}
                    type="button"
                    className={selectedPatientId === p.patientId ? 'dpms-btn-primary' : 'dpms-btn-secondary'}
                    onClick={() => void loadProfileOverview(portalToken, p.patientId)}
                  >
                    {p.fullName} ({p.opdId} · {p.grantBasis})
                  </button>
                ))}
              </div>
            </article>

            {overview && (
              <>
                <article className="dpms-card">
                  <div className="dpms-card-head">
                    <h2>
                      {overview.patient.fullName} · <code>{overview.patient.opdId}</code>
                    </h2>
                    <span className="pill pill-muted">{overview.patient.ageLabel}</span>
                  </div>
                  <dl>
                    <dt>Primary Mobile</dt>
                    <dd>{overview.patient.primaryPhone || 'None on file'}</dd>
                    <dt>Verified Email</dt>
                    <dd>{overview.patient.primaryEmail || 'None on file'}</dd>
                    <dt>Granted Scopes</dt>
                    <dd>{overview.grantedScopes.join(', ')}</dd>
                  </dl>
                </article>

                <article className="dpms-card">
                  <h2>Shared Receipts, Prescriptions &amp; Clinician-Shared X-Rays</h2>
                  {overview.sharedDocuments.length === 0 ? (
                    <p className="dpms-help">No documents or shared X-rays have been published for this profile yet.</p>
                  ) : (
                    <div className="dpms-draft-list">
                      {overview.sharedDocuments.map((doc) => (
                        <div key={doc.recordId} className="dpms-draft-row">
                          <div>
                            <strong>{doc.title}</strong> · <code>{doc.recordType}</code> · Downloads: {doc.printCount}
                          </div>
                          <button
                            type="button"
                            className="dpms-btn-primary"
                            disabled={busy}
                            onClick={() => void handleDownload(doc.recordId)}
                          >
                            Download ({doc.printCount === 0 ? 'ORIGINAL' : 'COPY OF ORIGINAL'})
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </article>

                <article className="dpms-card">
                  <h2>Recent Clinic Arrivals &amp; Tokens</h2>
                  {overview.arrivals.length === 0 ? (
                    <p className="dpms-help">No recent arrival tokens recorded.</p>
                  ) : (
                    <div className="dpms-draft-list">
                      {overview.arrivals.map((a) => (
                        <div key={a.arrivalId} className="dpms-draft-row">
                          <div>
                            <strong>{a.tokenDisplay}</strong> · {a.businessDateAd}
                          </div>
                          <span className="pill pill-ok">{a.stage}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </article>

                {overview.patient.canEditOwnEmail && (
                  <article className="dpms-card">
                    <h2>Self-Service Verified Email Update</h2>
                    <form className="dpms-field-row" onSubmit={handleRequestEmailUpdate}>
                      <div className="dpms-field">
                        <label htmlFor={newEmailId}>New Email Address</label>
                        <input
                          id={newEmailId}
                          type="email"
                          required
                          placeholder="ramesh.new@example.np"
                          value={newEmail}
                          onChange={(e) => setNewEmail(e.target.value)}
                        />
                      </div>
                      <div className="dpms-field dpms-field-action">
                        <button type="submit" className="dpms-btn-secondary" disabled={busy}>
                          Send Verification OTP
                        </button>
                      </div>
                    </form>

                    {emailChangeOtpSent && (
                      <form className="dpms-field-row" style={{ marginTop: 10 }} onSubmit={handleConfirmEmailUpdate}>
                        <div className="dpms-field">
                          <label htmlFor={emailOtpId}>6-Digit Email OTP</label>
                          <input
                            id={emailOtpId}
                            type="text"
                            inputMode="numeric"
                            pattern="\d{6}"
                            maxLength={6}
                            required
                            value={emailChangeOtp}
                            onChange={(e) => setEmailChangeOtp(e.target.value)}
                          />
                        </div>
                        <div className="dpms-field dpms-field-action">
                          <button type="submit" className="dpms-btn-primary" disabled={busy}>
                            Confirm Email Update
                          </button>
                        </div>
                      </form>
                    )}
                  </article>
                )}
              </>
            )}
          </div>
        )}
      </main>
    </div>
  );
}
