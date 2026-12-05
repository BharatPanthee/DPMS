import { FormEvent, useCallback, useEffect, useState } from 'react';
import { ApiClientError, PatientSearchHitDto, clinicApi } from '../api/client';

const WORKFLOW_STAGES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'ARRIVED', label: '1. Arrived' },
  { id: 'TRIAGE', label: '2. Triage' },
  { id: 'WAITING', label: '3. Waiting' },
  { id: 'IN_CHAIR', label: '4. In Chair' },
  { id: 'READY_FOR_CHECKOUT', label: '5. Ready for Checkout' },
];

interface WorkflowBoardPageProps {
  accessToken: string | null;
  branchId: string;
  isOnline: boolean;
}

export function WorkflowBoardPage({ accessToken, branchId, isOnline }: WorkflowBoardPageProps) {
  const [board, setBoard] = useState<Awaited<ReturnType<typeof clinicApi.fetchWorkflowBoard>> | null>(null);
  const [doctors, setDoctors] = useState<Array<{ doctorId: string; fullName: string }>>([]);
  const [chairs, setChairs] = useState<Array<{ chairId: string; chairLabel: string }>>([]);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Check-in form state
  const [patientQuery, setPatientQuery] = useState('');
  const [patientHits, setPatientHits] = useState<PatientSearchHitDto[]>([]);
  const [selectedPatient, setSelectedPatient] = useState<PatientSearchHitDto | null>(null);
  const [assignedDoctorId, setAssignedDoctorId] = useState('');
  const [assignedChairId, setAssignedChairId] = useState('');
  const [painScoreInput, setPainScoreInput] = useState('');
  const [chiefComplaint, setChiefComplaint] = useState('');
  const [bypassTriage, setBypassTriage] = useState(false);
  const [emergencyOverride, setEmergencyOverride] = useState(false);
  const [emergencyReason, setEmergencyReason] = useState('');

  const loadBoard = useCallback(async () => {
    if (!accessToken || !branchId || !isOnline) return;
    setErrorMsg(null);
    try {
      const [b, d, c] = await Promise.all([
        clinicApi.fetchWorkflowBoard(accessToken, branchId),
        clinicApi.listDoctors(accessToken, branchId),
        clinicApi.listChairs(accessToken, branchId),
      ]);
      setBoard(b);
      setDoctors(d.doctors);
      setChairs(c.chairs.filter((ch) => ch.isActive));
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load workflow board.');
    }
  }, [accessToken, branchId, isOnline]);

  useEffect(() => {
    void loadBoard();
  }, [loadBoard]);

  const handleSearchPatient = async () => {
    if (!accessToken || !patientQuery.trim()) return;
    try {
      const res = await clinicApi.searchPatients(accessToken, { q: patientQuery.trim(), limit: 6 });
      setPatientHits(res.results);
      if (res.results[0]) setSelectedPatient(res.results[0]);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Lookup failed.');
    }
  };

  const handleCheckIn = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId || !selectedPatient) {
      setErrorMsg('Search and select a patient to check in.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const parsedPain = painScoreInput.trim() === '' ? null : Number(painScoreInput);
      const res = await clinicApi.checkInWorkflowArrival(accessToken, {
        branchId,
        patientId: selectedPatient.patientId,
        assignedDoctorId: assignedDoctorId || null,
        assignedChairId: assignedChairId || null,
        painScore: parsedPain,
        chiefComplaint: chiefComplaint.trim() || null,
        bypassTriage,
        emergencyOverride,
        emergencyReason: emergencyReason.trim() || null,
      });
      setStatusMsg(
        `Checked in ${selectedPatient.fullName} as ${res.tokenDisplay} (${res.stage})${
          res.priorityFlag ? ' · RED EMERGENCY PRIORITY PINNED' : ''
        }.`,
      );
      setPainScoreInput('');
      setChiefComplaint('');
      setEmergencyOverride(false);
      setEmergencyReason('');
      await loadBoard();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Check-in failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleTransition = async (
    arrivalId: string,
    nextStage: string,
    override?: { emergencyOverride?: boolean; emergencyReason?: string },
  ) => {
    if (!accessToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await clinicApi.transitionWorkflowStage(accessToken, arrivalId, {
        nextStage,
        assignedDoctorId: assignedDoctorId || undefined,
        assignedChairId: assignedChairId || undefined,
        ...override,
      });
      setStatusMsg(
        `Moved patient to ${res.stage}.${
          res.overrunConflictAlert ? ' Overrun conflict alert raised for active chair.' : ''
        }`,
      );
      await loadBoard();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Stage transition failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dpms-grid">
      <article className="dpms-card dpms-card-wide">
        <div className="dpms-card-head">
          <div>
            <h2>Real-Time 5-Stage Patient Workflow Board (FR-SCH-05)</h2>
            <p className="dpms-subtitle">
              {board ? (
                <>
                  Business Date: <strong>{board.businessDateBs} BS</strong> ({board.businessDateAd} AD) ·{' '}
                  {board.arrivals.length} active arrival(s)
                </>
              ) : (
                'Loading live queue…'
              )}
            </p>
          </div>
          <button type="button" className="dpms-btn-secondary" onClick={() => void loadBoard()} disabled={busy}>
            Refresh Board
          </button>
        </div>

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

        {/* 5-Stage Kanban Columns */}
        <div
          style={{
            display: 'grid',
            gap: 10,
            gridTemplateColumns: 'repeat(auto-fit, minmax(215px, 1fr))',
            marginTop: 12,
          }}
        >
          {WORKFLOW_STAGES.map((stage) => {
            const stageArrivals = (board?.arrivals ?? []).filter((a) => a.stage === stage.id);
            return (
              <div
                key={stage.id}
                style={{
                  border: '1px solid var(--dpms-border)',
                  borderRadius: 10,
                  padding: 10,
                  background: 'var(--dpms-surface)',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong>{stage.label}</strong>
                  <span className="pill">{stageArrivals.length}</span>
                </div>
                <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
                  {stageArrivals.length === 0 ? (
                    <p className="dpms-subtitle">No patients</p>
                  ) : (
                    stageArrivals.map((a) => (
                      <div
                        key={a.arrivalId}
                        style={{
                          border: a.priorityFlag ? '2px solid #dc2626' : '1px solid var(--dpms-border)',
                          borderRadius: 8,
                          padding: 10,
                          background: a.priorityFlag ? '#fef2f2' : '#ffffff',
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 4 }}>
                          <strong>{a.tokenDisplay}</strong>
                          {a.priorityFlag && (
                            <span className="pill" style={{ background: '#dc2626', color: '#fff' }}>
                              EMERGENCY
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 13, marginTop: 4 }}>
                          <strong>{a.patientName}</strong> ({a.opdId})
                        </div>
                        <div className="dpms-subtitle">
                          Pain: {a.painScore === null ? 'Unknown' : `${a.painScore}/10`} · Wait: {a.waitMinutes}m
                          {a.prolongedWait && ' ⚠️ >20m'}
                        </div>
                        {a.chiefComplaint && <div className="dpms-subtitle">CC: {a.chiefComplaint}</div>}
                        {a.priorityReason && (
                          <div className="dpms-subtitle" style={{ color: '#b91c1c' }}>
                            Priority: {a.priorityReason}
                          </div>
                        )}
                        {a.overrunConflictAlert && (
                          <div className="dpms-subtitle" style={{ color: '#b45309', fontWeight: 600 }}>
                            ⚠️ Chair overrun conflict alert
                          </div>
                        )}
                        <div className="dpms-btn-row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                          {stage.id === 'ARRIVED' && (
                            <>
                              <button
                                type="button"
                                className="dpms-btn-secondary"
                                disabled={busy}
                                onClick={() => void handleTransition(a.arrivalId, 'TRIAGE')}
                              >
                                → Triage
                              </button>
                              <button
                                type="button"
                                className="dpms-btn-primary"
                                disabled={busy}
                                onClick={() => void handleTransition(a.arrivalId, 'WAITING')}
                              >
                                → Waiting (Bypass)
                              </button>
                            </>
                          )}
                          {stage.id === 'TRIAGE' && (
                            <button
                              type="button"
                              className="dpms-btn-primary"
                              disabled={busy}
                              onClick={() => void handleTransition(a.arrivalId, 'WAITING')}
                            >
                              → Waiting
                            </button>
                          )}
                          {stage.id === 'WAITING' && (
                            <button
                              type="button"
                              className="dpms-btn-primary"
                              disabled={busy}
                              onClick={() => void handleTransition(a.arrivalId, 'IN_CHAIR')}
                            >
                              → In Chair
                            </button>
                          )}
                          {stage.id === 'IN_CHAIR' && (
                            <button
                              type="button"
                              className="dpms-btn-primary"
                              disabled={busy}
                              onClick={() => void handleTransition(a.arrivalId, 'READY_FOR_CHECKOUT')}
                            >
                              → Checkout Ready
                            </button>
                          )}
                          {stage.id === 'READY_FOR_CHECKOUT' && (
                            <button
                              type="button"
                              className="dpms-btn-primary"
                              disabled={busy}
                              onClick={() => void handleTransition(a.arrivalId, 'CHECKED_OUT')}
                            >
                              ✓ Check Out
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </article>

      {/* Check-In with Pain Score & Emergency Priority Override */}
      <article className="dpms-card dpms-card-wide">
        <h2>Check-In Arrival &amp; Emergency Priority Override (US-P2-010)</h2>
        <div className="dpms-field" style={{ marginBottom: 8 }}>
          <label>Find Patient (Name / OPD ID / Phone)</label>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              placeholder="Search patient…"
              value={patientQuery}
              onChange={(e) => setPatientQuery(e.target.value)}
            />
            <button type="button" className="dpms-btn-secondary" onClick={() => void handleSearchPatient()}>
              Search
            </button>
          </div>
        </div>
        {patientHits.length > 0 && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
            {patientHits.map((p) => (
              <button
                key={p.patientId}
                type="button"
                className={selectedPatient?.patientId === p.patientId ? 'dpms-btn-primary' : 'dpms-btn-secondary'}
                onClick={() => setSelectedPatient(p)}
              >
                {p.fullName} ({p.opdId})
              </button>
            ))}
          </div>
        )}

        <form className="dpms-form" onSubmit={handleCheckIn}>
          <div style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}>
            <div className="dpms-field">
              <label>Pain Score (0–10, blank = Unknown; ≥8 auto-pins Emergency)</label>
              <input
                type="number"
                min={0}
                max={10}
                placeholder="Leave blank if Unknown"
                value={painScoreInput}
                onChange={(e) => setPainScoreInput(e.target.value)}
              />
            </div>
            <div className="dpms-field">
              <label>Chief Complaint</label>
              <input
                type="text"
                placeholder="e.g. Severe lower molar pain"
                value={chiefComplaint}
                onChange={(e) => setChiefComplaint(e.target.value)}
              />
            </div>
            <div className="dpms-field">
              <label>Assigned Doctor (Optional)</label>
              <select value={assignedDoctorId} onChange={(e) => setAssignedDoctorId(e.target.value)}>
                <option value="">Unassigned</option>
                {doctors.map((d) => (
                  <option key={d.doctorId} value={d.doctorId}>
                    {d.fullName}
                  </option>
                ))}
              </select>
            </div>
            <div className="dpms-field">
              <label>Assigned Chair (Optional)</label>
              <select value={assignedChairId} onChange={(e) => setAssignedChairId(e.target.value)}>
                <option value="">Unassigned</option>
                {chairs.map((c) => (
                  <option key={c.chairId} value={c.chairId}>
                    {c.chairLabel}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 6 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={bypassTriage} onChange={(e) => setBypassTriage(e.target.checked)} />
              Routine visit: bypass Triage directly to WAITING
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <input
                type="checkbox"
                checked={emergencyOverride}
                onChange={(e) => setEmergencyOverride(e.target.checked)}
              />
              Manual Red Emergency Priority Override
            </label>
          </div>

          {emergencyOverride && (
            <div className="dpms-field">
              <label>Mandatory Audit Reason for Emergency Override</label>
              <input
                type="text"
                required
                placeholder="e.g. Acute post-extraction bleeding / trauma"
                value={emergencyReason}
                onChange={(e) => setEmergencyReason(e.target.value)}
              />
            </div>
          )}

          <div className="dpms-btn-row">
            <button type="submit" className="dpms-btn-primary" disabled={busy || !isOnline || !selectedPatient}>
              Check In to Workflow Board
            </button>
          </div>
        </form>
      </article>
    </section>
  );
}
