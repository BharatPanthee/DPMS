import { FormEvent, useCallback, useEffect, useId, useState } from 'react';
import { ApiClientError, clinicApi } from '../api/client';

export interface QrCheckinDeskCardProps {
  tenantId: string | null;
  branchId: string | null;
  accessToken: string | null;
  isOnline: boolean;
  isOwnerMfa: boolean;
  wallQrEnabled: boolean;
  canApprove: boolean;
  onOpenPublicQr?: (publicCode: string) => void;
}

export function QrCheckinDeskCard({
  tenantId,
  branchId,
  accessToken,
  isOnline,
  isOwnerMfa,
  wallQrEnabled,
  canApprove,
  onOpenPublicQr,
}: QrCheckinDeskCardProps) {
  const standeeTitleId = useId();
  const [standeeTitle, setStandeeTitle] = useState('Waiting Room Self Check-In');
  const [standee, setStandee] = useState<{
    publicCode: string;
    intakeUrl: string;
    printableHtml: string;
  } | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [stagingItems, setStagingItems] = useState<
    Array<{
      stagingId: string;
      fullName: string;
      phone: string | null;
      estimatedAgeValue: number | null;
      chiefComplaint: string | null;
      painScore: number | null;
      duplicateCandidates: Array<{
        patientId: string;
        opdId: string;
        fullName: string;
        score: number;
        matchReasons: string[];
      }>;
    }>
  >([]);
  const [arrivals, setArrivals] = useState<
    Array<{
      arrivalId: string;
      opdId: string;
      patientName: string;
      tokenDisplay: string;
      stage: string;
      priorityFlag: boolean;
    }>
  >([]);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refreshQueue = useCallback(async () => {
    if (!accessToken || !tenantId || !branchId) return;
    setBusy(true);
    setError(null);
    try {
      const [standeeRes, stagingRes, boardRes] = await Promise.all([
        clinicApi.fetchQrStandee(accessToken, branchId),
        clinicApi.listQrStagingQueue(accessToken, branchId),
        clinicApi.listWaitingBoard(accessToken, branchId),
      ]);
      setStandee(standeeRes.standee);
      setUnreadCount(stagingRes.unreadCount);
      setStagingItems(stagingRes.items);
      setArrivals(boardRes.arrivals);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load Wall QR queue.');
    } finally {
      setBusy(false);
    }
  }, [accessToken, tenantId, branchId]);

  useEffect(() => {
    if (accessToken && tenantId && branchId && wallQrEnabled && isOnline) {
      void refreshQueue();
    }
  }, [accessToken, tenantId, branchId, wallQrEnabled, isOnline, refreshQueue]);

  const handleRotateStandee = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      const created = await clinicApi.rotateQrStandee(accessToken, {
        branchId,
        standeeTitle: standeeTitle.trim() || undefined,
      });
      setStandee(created);
      setFeedback(`Rotated Wall QR Standee (${created.publicCode}) for ${created.branchName}.`);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to rotate standee.');
    } finally {
      setBusy(false);
    }
  };

  const handlePrintStandee = () => {
    if (!standee?.printableHtml) return;
    const win = window.open('', '_blank', 'noopener,noreferrer');
    if (win) {
      win.document.open();
      win.document.write(standee.printableHtml);
      win.document.close();
      win.print();
    }
  };

  const handleApprove = async (
    stagingId: string,
    action: 'APPROVE_NEW' | 'MATCH_EXISTING',
    existingPatientId?: string,
  ) => {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      const res = await clinicApi.approveQrStaging(accessToken, stagingId, {
        action,
        existingPatientId,
      });
      setFeedback(`Approved staging entry -> Waiting Token ${res.tokenDisplay} (${res.stage}).`);
      await refreshQueue();
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Approval failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async (stagingId: string) => {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      await clinicApi.rejectQrStaging(accessToken, stagingId, 'Discarded at reception review');
      setFeedback('Rejected staging submission with audit evidence retained.');
      await refreshQueue();
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Rejection failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAdvanceStage = async (arrivalId: string, nextStage: string) => {
    if (!accessToken) return;
    setBusy(true);
    setError(null);
    try {
      await clinicApi.transitionArrivalStage(accessToken, arrivalId, nextStage);
      await refreshQueue();
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Stage update failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className="dpms-card dpms-card-wide">
      <div className="dpms-card-head">
        <h2>
          Wall QR Self-Check-In Staging &amp; Live Waiting Board (US-P1-006 &amp; US-P1-007)
          {unreadCount > 0 && <span className="pill pill-warn"> {unreadCount} Pending</span>}
        </h2>
        <div className="dpms-btn-row">
          <span className={wallQrEnabled ? 'pill pill-ok' : 'pill pill-muted'}>
            Wall QR: {wallQrEnabled ? 'ENABLED' : 'ADD-ON OFF'}
          </span>
          <button
            type="button"
            className="dpms-btn-secondary"
            disabled={!accessToken || !branchId || !isOnline || busy}
            onClick={() => void refreshQueue()}
          >
            Refresh Queue &amp; Board
          </button>
        </div>
      </div>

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

      <form className="dpms-field-row" onSubmit={handleRotateStandee}>
        <div className="dpms-field">
          <label htmlFor={standeeTitleId}>Branch Wall QR Standee Title (Owner + MFA)</label>
          <input
            id={standeeTitleId}
            type="text"
            value={standeeTitle}
            onChange={(e) => setStandeeTitle(e.target.value)}
          />
        </div>
        <div className="dpms-field dpms-field-action">
          <div className="dpms-btn-row">
            <button
              type="submit"
              className="dpms-btn-primary"
              disabled={!isOwnerMfa || !wallQrEnabled || !branchId || !isOnline || busy}
            >
              Generate / Rotate Wall QR
            </button>
            <button
              type="button"
              className="dpms-btn-secondary"
              disabled={!standee}
              onClick={handlePrintStandee}
            >
              Print Bilingual Standee PDF
            </button>
            {standee && onOpenPublicQr && (
              <button
                type="button"
                className="dpms-btn-secondary"
                onClick={() => onOpenPublicQr(standee.publicCode)}
              >
                Open Mobile Check-In Page ↗
              </button>
            )}
          </div>
        </div>
      </form>

      {standee && (
        <p className="dpms-help">
          Active Opaque Standee Link: <code>{standee.intakeUrl}</code> (writes only to <code>staging_qr_checkins</code>)
        </p>
      )}

      {stagingItems.length > 0 && (
        <div className="dpms-stack">
          <h3>Pending Reception Approval Queue ({stagingItems.length})</h3>
          <div className="dpms-draft-list">
            {stagingItems.map((item) => (
              <div key={item.stagingId} className="dpms-draft-row">
                <div>
                  <strong>{item.fullName}</strong>
                  {item.estimatedAgeValue !== null && <> · ~{item.estimatedAgeValue} yrs</>}
                  {item.phone && <> · {item.phone}</>}
                  {item.painScore !== null && <> · Pain {item.painScore}/10</>}
                  {item.chiefComplaint && <div><small>Complaint: {item.chiefComplaint}</small></div>}
                  {item.duplicateCandidates.length > 0 && (
                    <div>
                      <small>
                        Potential 5-Way Matches:{' '}
                        {item.duplicateCandidates
                          .slice(0, 2)
                          .map((c) => `${c.fullName} (${c.opdId}, score ${c.score})`)
                          .join(' | ')}
                      </small>
                    </div>
                  )}
                </div>
                <div className="dpms-btn-row">
                  {item.duplicateCandidates[0] && (
                    <button
                      type="button"
                      className="dpms-btn-secondary"
                      disabled={!canApprove || busy}
                      onClick={() =>
                        void handleApprove(item.stagingId, 'MATCH_EXISTING', item.duplicateCandidates[0].patientId)
                      }
                    >
                      Match {item.duplicateCandidates[0].opdId}
                    </button>
                  )}
                  <button
                    type="button"
                    className="dpms-btn-primary"
                    disabled={!canApprove || busy}
                    onClick={() => void handleApprove(item.stagingId, 'APPROVE_NEW')}
                  >
                    Approve as New
                  </button>
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    disabled={!canApprove || busy}
                    onClick={() => void handleReject(item.stagingId)}
                  >
                    Reject
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {arrivals.length > 0 && (
        <div className="dpms-stack">
          <h3>Live Waiting Board ({arrivals.length})</h3>
          <div className="dpms-draft-list">
            {arrivals.map((a) => (
              <div key={a.arrivalId} className="dpms-draft-row">
                <div>
                  <strong>{a.tokenDisplay}</strong> · {a.patientName} ({a.opdId})
                  {a.priorityFlag && <span className="pill pill-warn"> PRIORITY</span>}
                </div>
                <div className="dpms-btn-row">
                  <span className="pill pill-muted">{a.stage}</span>
                  {a.stage === 'ARRIVED' && (
                    <button
                      type="button"
                      className="dpms-btn-secondary"
                      disabled={busy}
                      onClick={() => void handleAdvanceStage(a.arrivalId, 'WAITING')}
                    >
                      Move to Waiting
                    </button>
                  )}
                  {a.stage === 'WAITING' && (
                    <button
                      type="button"
                      className="dpms-btn-secondary"
                      disabled={busy}
                      onClick={() => void handleAdvanceStage(a.arrivalId, 'IN_CHAIR')}
                    >
                      Seat In Chair
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </article>
  );
}
