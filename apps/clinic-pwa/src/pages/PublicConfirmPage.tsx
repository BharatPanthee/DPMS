import { useEffect, useState } from 'react';
import { ApiClientError, clinicApi } from '../api/client';

interface PublicConfirmPageProps {
  mode: 'confirm' | 'waitlist-claim';
  token: string;
  onNavigate: (path: string) => void;
}

export function PublicConfirmPage({ mode, token, onNavigate }: PublicConfirmPageProps) {
  const [details, setDetails] = useState<Awaited<ReturnType<typeof clinicApi.inspectPublicConfirmToken>> | null>(null);
  const [rescheduleReason, setRescheduleReason] = useState('');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (mode !== 'confirm' || !token) return;
    let active = true;
    setErrorMsg(null);
    void clinicApi
      .inspectPublicConfirmToken(token)
      .then((res) => {
        if (active) setDetails(res);
      })
      .catch((err) => {
        if (active) {
          setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Invalid or expired link.');
        }
      });
    return () => {
      active = false;
    };
  }, [mode, token]);

  const handleConfirmAction = async (action: 'CONFIRM' | 'RESCHEDULE') => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await clinicApi.actOnPublicConfirmToken({
        token,
        action,
        reason: action === 'RESCHEDULE' ? rescheduleReason.trim() || 'Patient requested reschedule' : undefined,
      });
      setStatusMsg(
        action === 'CONFIRM'
          ? res.alreadyConfirmed
            ? 'Your appointment was already confirmed. We look forward to seeing you!'
            : 'Thank you! Your appointment is now CONFIRMED.'
          : 'Your reschedule request has been sent to our front desk. We will contact you shortly.',
      );
      const refreshed = await clinicApi.inspectPublicConfirmToken(token);
      setDetails(refreshed);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleClaimWaitlistSlot = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await clinicApi.claimPublicWaitlistOffer(token);
      setStatusMsg(
        `Confirmed! You claimed the earlier slot on ${res.bsDateFormatted} BS (${new Date(
          res.startAtUtc,
        ).toLocaleString()}).`,
      );
    } catch (err) {
      setErrorMsg(
        err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Unable to claim this slot.',
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dpms-login-shell">
      <div className="dpms-login-box">
        <div style={{ textAlign: 'center' }}>
          <span className="pill pill-ok">DPMS Patient Visit Confirmation</span>
          <h1 style={{ margin: '10px 0 4px', fontSize: 22, color: 'var(--dpms-primary)' }}>
            {mode === 'confirm' ? 'Confirm Your Dental Visit' : 'Claim Earlier Dental Slot'}
          </h1>
          <p className="dpms-subtitle">
            {mode === 'confirm'
              ? 'Viewing this page does not change your booking until you tap a button below.'
              : 'First-click-wins: tap below to atomically claim this released slot.'}
          </p>
        </div>

        <article className="dpms-card">
          {statusMsg && (
            <p className="dpms-alert dpms-alert-ok" role="status">
              {statusMsg}
            </p>
          )}
          {errorMsg && (
            <p className="dpms-alert dpms-alert-error" role="alert">
              {errorMsg}
            </p>
          )}

          {mode === 'confirm' && details && (
            <div style={{ display: 'grid', gap: 10 }}>
              <div className="dpms-kv">
                <span>Branch</span>
                <strong>{details.branchName}</strong>
              </div>
              <div className="dpms-kv">
                <span>Doctor</span>
                <strong>Dr. {details.doctorName}</strong>
              </div>
              <div className="dpms-kv">
                <span>Procedure</span>
                <strong>{details.procedureLabel}</strong>
              </div>
              <div className="dpms-kv">
                <span>Date &amp; Time</span>
                <strong>
                  {details.bsDateFormatted} BS · {new Date(details.startAtUtc).toLocaleString()}
                </strong>
              </div>
              <div className="dpms-kv">
                <span>Status</span>
                <span className="pill">{details.confirmStatus}</span>
              </div>

              {details.canAct && (
                <>
                  <div className="dpms-btn-row" style={{ marginTop: 8 }}>
                    <button
                      type="button"
                      className="dpms-btn-primary"
                      disabled={busy}
                      onClick={() => void handleConfirmAction('CONFIRM')}
                    >
                      Confirm Attendance
                    </button>
                  </div>
                  <div className="dpms-field" style={{ marginTop: 8 }}>
                    <label>Need another time? (Optional note)</label>
                    <input
                      type="text"
                      placeholder="e.g. Prefer tomorrow afternoon"
                      value={rescheduleReason}
                      onChange={(e) => setRescheduleReason(e.target.value)}
                    />
                  </div>
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    disabled={busy}
                    onClick={() => void handleConfirmAction('RESCHEDULE')}
                  >
                    Request Reschedule
                  </button>
                </>
              )}
            </div>
          )}

          {mode === 'waitlist-claim' && (
            <div style={{ display: 'grid', gap: 12 }}>
              <p className="dpms-subtitle">
                An earlier appointment slot just opened up. Confirm below to lock it immediately.
              </p>
              <button
                type="button"
                className="dpms-btn-primary"
                disabled={busy || Boolean(statusMsg)}
                onClick={() => void handleClaimWaitlistSlot()}
              >
                {busy ? 'Claiming Slot…' : 'Confirm & Claim Slot'}
              </button>
            </div>
          )}

          <div style={{ marginTop: 14, textAlign: 'center' }}>
            <button type="button" className="dpms-btn-secondary" onClick={() => onNavigate('/login')}>
              Staff Sign-In
            </button>
          </div>
        </article>
      </div>
    </div>
  );
}
