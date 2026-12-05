import { FormEvent, useCallback, useEffect, useState } from 'react';
import { getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { ApiClientError, PatientSearchHitDto, clinicApi } from '../api/client';
import { BsAdDatePicker } from '../components/BsAdDatePicker';

const PROCEDURE_PRESETS: ReadonlyArray<{ code: string; label: string; minutes: number }> = [
  { code: 'CONSULTATION', label: 'Consultation / Exam', minutes: 15 },
  { code: 'SCALING', label: 'Scaling & Polishing', minutes: 30 },
  { code: 'FILLING', label: 'Composite Filling', minutes: 45 },
  { code: 'EXTRACTION', label: 'Tooth Extraction', minutes: 30 },
  { code: 'RCT', label: 'Root Canal Treatment (RCT)', minutes: 60 },
  { code: 'CROWN_PREP', label: 'Crown Preparation', minutes: 45 },
  { code: 'ORTHO_FOLLOWUP', label: 'Orthodontic Follow-Up', minutes: 20 },
];

interface SchedulingCalendarPageProps {
  accessToken: string | null;
  branchId: string;
  isOnline: boolean;
  calendarPrimaryMode: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL';
  twoWayConfirmEnabled: boolean;
  onNavigate: (path: string) => void;
}

export function SchedulingCalendarPage({
  accessToken,
  branchId,
  isOnline,
  calendarPrimaryMode,
  twoWayConfirmEnabled,
  onNavigate,
}: SchedulingCalendarPageProps) {
  const [dateAd, setDateAd] = useState<string>(() => getClinicBusinessDateAd(new Date()));
  const [calendar, setCalendar] = useState<Awaited<ReturnType<typeof clinicApi.fetchCalendar>> | null>(null);
  const [doctors, setDoctors] = useState<Array<{ doctorId: string; fullName: string; email: string }>>([]);
  const [waitlist, setWaitlist] = useState<Awaited<ReturnType<typeof clinicApi.listWaitlist>>['entries']>([]);
  const [gaps, setGaps] = useState<Awaited<ReturnType<typeof clinicApi.findImmediateGaps>> | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Patient search for booking & waitlist
  const [patientQuery, setPatientQuery] = useState('');
  const [patientHits, setPatientHits] = useState<PatientSearchHitDto[]>([]);
  const [selectedPatient, setSelectedPatient] = useState<PatientSearchHitDto | null>(null);

  // Booking form state
  const [doctorId, setDoctorId] = useState('');
  const [chairId, setChairId] = useState('');
  const [procedureCode, setProcedureCode] = useState('CONSULTATION');
  const [durationMinutes, setDurationMinutes] = useState(15);
  const [startTimeLocal, setStartTimeLocal] = useState('10:00');
  const [initialStatus, setInitialStatus] = useState<
    'ACKNOWLEDGED_PENDING' | 'SLOT_REQUESTED' | 'CONFIRMED_BY_PATIENT'
  >('ACKNOWLEDGED_PENDING');
  const [occurrenceCount, setOccurrenceCount] = useState(1);
  const [seriesCalendar, setSeriesCalendar] = useState<'BS' | 'AD'>(
    calendarPrimaryMode === 'BS_PRIMARY_DUAL' ? 'BS' : 'AD',
  );
  const [intervalType, setIntervalType] = useState<'WEEKLY' | 'MONTHLY'>('MONTHLY');
  const [conflictPolicy, setConflictPolicy] = useState<'ALL_OR_NONE' | 'ACCEPT_PARTIAL'>('ALL_OR_NONE');

  // Generated public confirmation / waitlist links for instant demo & sharing
  const [lastConfirmPath, setLastConfirmPath] = useState<string | null>(null);
  const [lastBlastOffers, setLastBlastOffers] = useState<
    Array<{ offerId: string; patientId: string; claimPath: string }>
  >([]);

  const loadData = useCallback(async () => {
    if (!accessToken || !branchId || !isOnline) return;
    setErrorMsg(null);
    try {
      const [cal, docRes, wlRes] = await Promise.all([
        clinicApi.fetchCalendar(accessToken, branchId, dateAd),
        clinicApi.listDoctors(accessToken, branchId),
        clinicApi.listWaitlist(accessToken, branchId),
      ]);
      setCalendar(cal);
      setDoctors(docRes.doctors);
      setWaitlist(wlRes.entries);
      if (!doctorId && docRes.doctors[0]) setDoctorId(docRes.doctors[0].doctorId);
      if (!chairId && cal.chairs[0]) setChairId(cal.chairs[0].chairId);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load calendar.');
    }
  }, [accessToken, branchId, dateAd, isOnline, doctorId, chairId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleSearchPatients = async () => {
    if (!accessToken || !patientQuery.trim()) return;
    try {
      const res = await clinicApi.searchPatients(accessToken, { q: patientQuery.trim(), limit: 8 });
      setPatientHits(res.results);
      if (res.results[0] && !selectedPatient) setSelectedPatient(res.results[0]);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? err.message : 'Patient lookup failed.');
    }
  };

  const handleProcedureChange = (code: string) => {
    setProcedureCode(code);
    const preset = PROCEDURE_PRESETS.find((p) => p.code === code);
    if (preset) setDurationMinutes(preset.minutes);
  };

  const handleBookAppointment = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId || !selectedPatient || !doctorId || !chairId) {
      setErrorMsg('Select a patient, doctor, and dental chair before booking.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const startAtUtc = new Date(`${dateAd}T${startTimeLocal}:00+05:45`).toISOString();
      const preset = PROCEDURE_PRESETS.find((p) => p.code === procedureCode);
      const res = await clinicApi.bookAppointment(accessToken, {
        branchId,
        patientId: selectedPatient.patientId,
        doctorId,
        dentalChairId: chairId,
        procedureCode,
        procedureLabel: preset?.label ?? procedureCode,
        durationMinutes,
        startAtUtc,
        initialStatus,
        occurrenceCount,
        seriesCalendar,
        intervalType,
        conflictPolicy,
      });
      const firstToken = res.appointments[0]?.confirmToken;
      setLastConfirmPath(firstToken ? `/confirm/${firstToken}` : null);
      setStatusMsg(
        `Booked ${res.bookedCount} appointment(s) (${res.appointments[0]?.bsDateFormatted ?? dateAd}).${
          res.skippedConflicts.length > 0 ? ` Skipped ${res.skippedConflicts.length} conflicting slot(s).` : ''
        }`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Booking failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleFindGaps = async () => {
    if (!accessToken || !branchId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await clinicApi.findImmediateGaps(accessToken, branchId, 15);
      setGaps(res);
      setStatusMsg(`Found ${res.gaps.length} immediate chair/doctor gap(s) for today.`);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Gap finder failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAcknowledge = async (appointmentId: string) => {
    if (!accessToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await clinicApi.acknowledgeAppointment(accessToken, appointmentId);
      setLastConfirmPath(res.confirmPath);
      setStatusMsg(`Slot request acknowledged. Patient 1-tap confirmation link ready: ${res.confirmPath}`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Acknowledge failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleVerbalConfirm = async (appointmentId: string) => {
    if (!accessToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await clinicApi.logVerbalConfirm(accessToken, appointmentId);
      setStatusMsg('Logged verbal phone confirmation (CONFIRMED_BY_PATIENT).');
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Verbal confirm failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleEvaluateLeadTimes = async () => {
    if (!accessToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await clinicApi.evaluateConfirmationLeadTimes(accessToken);
      setStatusMsg(
        `Lead-time sweep complete: queued ${res.t24RemindersQueuedAppointmentIds.length} T-24h reminder(s) for delivery, flagged ${res.t4AtRiskAppointmentIds.length} UNCONFIRMED_AT_RISK (never auto-cancelled).`,
      );
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Lead-time evaluation failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleReleaseToWaitlist = async (appointmentId: string) => {
    if (!accessToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await clinicApi.releaseAppointmentToWaitlist(
        accessToken,
        appointmentId,
        'Unconfirmed at T-4h after phone follow-up',
      );
      setStatusMsg('Released slot to waitlist and created RESCHEDULE_FOLLOWUP entry for original patient.');
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Release failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAddToWaitlist = async () => {
    if (!accessToken || !branchId || !selectedPatient) {
      setErrorMsg('Search and select a patient first to add to the short-notice waitlist.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const preset = PROCEDURE_PRESETS.find((p) => p.code === procedureCode);
      await clinicApi.addWaitlist(accessToken, {
        branchId,
        patientId: selectedPatient.patientId,
        procedureLabel: preset?.label ?? procedureCode,
        desiredDurationMinutes: durationMinutes,
      });
      setStatusMsg(`Added ${selectedPatient.fullName} to short-notice waitlist.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to add to waitlist.');
    } finally {
      setBusy(false);
    }
  };

  const handleBlastWaitlist = async (appointmentId: string) => {
    if (!accessToken || waitlist.length === 0) {
      setErrorMsg('No active waitlist entries available to blast.');
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    try {
      const ids = waitlist.slice(0, 5).map((w) => w.waitlistEntryId);
      const res = await clinicApi.blastWaitlistOffers(accessToken, appointmentId, ids);
      setLastBlastOffers(res.offers.map((o) => ({ offerId: o.offerId, patientId: o.patientId, claimPath: o.claimPath })));
      setStatusMsg(`Queued ${res.offersQueued} atomic single-winner slot recovery offer(s) for delivery.`);
      await loadData();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Waitlist blast failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dpms-grid">
      <article className="dpms-card dpms-card-wide">
        <div className="dpms-card-head">
          <div>
            <h2>Dual-Resource BS/AD Calendar &amp; 2-Way Confirmation (FR-SCH-01..04)</h2>
            <p className="dpms-subtitle">
              Atomic Doctor + Dental Chair booking ·{' '}
              {calendar ? (
                <>
                  <strong>{calendar.dateBs} BS</strong> ({calendar.dateAd} AD)
                </>
              ) : (
                'Loading schedule…'
              )}
            </p>
          </div>
          <div className="dpms-btn-row">
            <button type="button" className="dpms-btn-secondary" onClick={handleFindGaps} disabled={busy || !isOnline}>
              Find Immediate Gap
            </button>
            {twoWayConfirmEnabled && (
              <button
                type="button"
                className="dpms-btn-secondary"
                onClick={handleEvaluateLeadTimes}
                disabled={busy || !isOnline}
              >
                Evaluate T-24h / T-4h
              </button>
            )}
            <button type="button" className="dpms-btn-secondary" onClick={() => void loadData()} disabled={busy}>
              Refresh
            </button>
          </div>
        </div>

        <BsAdDatePicker valueAd={dateAd} primaryMode={calendarPrimaryMode} onChangeAd={setDateAd} />

        {statusMsg && (
          <p className="dpms-alert dpms-alert-ok" role="status" style={{ marginTop: 10 }}>
            {statusMsg}
          </p>
        )}
        {errorMsg && (
          <p className="dpms-alert dpms-alert-error" role="alert" style={{ marginTop: 10 }}>
            {errorMsg}
          </p>
        )}

        {lastConfirmPath && (
          <div className="dpms-alert dpms-alert-ok" style={{ marginTop: 8 }}>
            <strong>1-Tap Patient Confirmation Link:</strong> <code>{lastConfirmPath}</code>{' '}
            <button
              type="button"
              className="dpms-btn-secondary"
              style={{ marginLeft: 8 }}
              onClick={() => onNavigate(lastConfirmPath)}
            >
              Open Confirmation Page
            </button>
          </div>
        )}

        {lastBlastOffers.length > 0 && (
          <div className="dpms-alert dpms-alert-ok" style={{ marginTop: 8 }}>
            <strong>Waitlist Slot Recovery Links (First-Click-Wins):</strong>
            <ul style={{ margin: '6px 0 0 18px' }}>
              {lastBlastOffers.map((o) => (
                <li key={o.offerId}>
                  <code>{o.claimPath}</code>{' '}
                  <button
                    type="button"
                    className="dpms-btn-secondary"
                    style={{ marginLeft: 6 }}
                    onClick={() => onNavigate(o.claimPath)}
                  >
                    Open Claim Link
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {gaps && (
          <div style={{ marginTop: 12 }}>
            <h3 style={{ margin: '0 0 6px', fontSize: 15 }}>Immediate Chair &amp; Doctor Gaps</h3>
            {gaps.gaps.length === 0 ? (
              <p className="dpms-subtitle">No open doctor + chair windows found for the remainder of today.</p>
            ) : (
              <div className="dpms-kv-grid">
                {gaps.gaps.map((g, idx) => (
                  <div key={`${g.doctorId}-${g.chairId}-${idx}`} className="dpms-kv">
                    <span>
                      {g.chairLabel} · {g.doctorName}
                    </span>
                    <strong>
                      {g.freeMinutes} min free (
                      {new Date(g.freeFromUtc).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}–
                      {new Date(g.freeUntilUtc).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})
                    </strong>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </article>

      {/* Dual-Resource Chair Columns */}
      <article className="dpms-card dpms-card-wide">
        <div className="dpms-card-head">
          <h2>Chair Columns ({calendar?.chairs.length ?? 0} Active Chairs)</h2>
        </div>
        {!calendar || calendar.chairs.length === 0 ? (
          <p className="dpms-subtitle">
            No active dental chairs configured yet. Go to <strong>Roster &amp; Chairs</strong> to add chairs.
          </p>
        ) : (
          <div
            style={{
              display: 'grid',
              gap: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
            }}
          >
            {calendar.chairs.map((chair) => {
              const chairAppts = calendar.appointments.filter((a) => a.dentalChairId === chair.chairId);
              return (
                <div
                  key={chair.chairId}
                  style={{
                    border: '1px solid var(--dpms-border)',
                    borderRadius: 10,
                    padding: 12,
                    background: 'var(--dpms-surface)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{chair.chairLabel}</strong>
                    <span className="pill">{chair.cleanupBufferMinutes}m cleanup</span>
                  </div>
                  {chairAppts.length === 0 ? (
                    <p className="dpms-subtitle" style={{ marginTop: 8 }}>
                      No appointments on {calendar.dateBs} BS.
                    </p>
                  ) : (
                    <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                      {chairAppts.map((appt) => (
                        <div
                          key={appt.appointmentId}
                          style={{
                            border: '1px solid var(--dpms-border)',
                            borderRadius: 8,
                            padding: 10,
                            background:
                              appt.confirmStatus === 'UNCONFIRMED_AT_RISK'
                                ? '#fff5f5'
                                : appt.confirmStatus === 'CONFIRMED_BY_PATIENT'
                                  ? '#f0fdf4'
                                  : '#ffffff',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                            <strong>
                              {new Date(appt.startAtUtc).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}{' '}
                              ({appt.durationMinutes}m)
                            </strong>
                            <span className="pill">{appt.confirmStatus}</span>
                          </div>
                          <div style={{ fontSize: 13, marginTop: 4 }}>
                            <strong>{appt.patientName}</strong> ({appt.opdId})
                          </div>
                          <div className="dpms-subtitle">
                            Dr. {appt.doctorName} · {appt.procedureLabel} · Attendance: {appt.attendanceStatus}
                          </div>
                          <div className="dpms-btn-row" style={{ marginTop: 8, flexWrap: 'wrap' }}>
                            {appt.confirmStatus === 'SLOT_REQUESTED' && (
                              <button
                                type="button"
                                className="dpms-btn-primary"
                                disabled={busy}
                                onClick={() => void handleAcknowledge(appt.appointmentId)}
                              >
                                Acknowledge
                              </button>
                            )}
                            {['ACKNOWLEDGED_PENDING', 'UNCONFIRMED_AT_RISK'].includes(appt.confirmStatus) && (
                              <button
                                type="button"
                                className="dpms-btn-secondary"
                                disabled={busy}
                                onClick={() => void handleVerbalConfirm(appt.appointmentId)}
                              >
                                Verbal Confirm
                              </button>
                            )}
                            {['ACKNOWLEDGED_PENDING', 'UNCONFIRMED_AT_RISK'].includes(appt.confirmStatus) && (
                              <button
                                type="button"
                                className="dpms-btn-secondary"
                                disabled={busy}
                                onClick={() => void handleReleaseToWaitlist(appt.appointmentId)}
                              >
                                Release to Waitlist
                              </button>
                            )}
                            {appt.confirmStatus === 'RELEASED_TO_WAITLIST' && (
                              <button
                                type="button"
                                className="dpms-btn-primary"
                                disabled={busy || waitlist.length === 0}
                                onClick={() => void handleBlastWaitlist(appt.appointmentId)}
                              >
                                Blast Waitlist ({waitlist.length})
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </article>

      {/* Book Appointment + Recurring BS/AD Series */}
      <article className="dpms-card">
        <h2>Book Dual-Resource Appointment</h2>
        <div className="dpms-field" style={{ marginBottom: 8 }}>
          <label>Find Patient (Name / OPD ID / Phone)</label>
          <div style={{ display: 'flex', gap: 6 }}>
            <input
              type="text"
              placeholder="e.g. Aarav or 9841..."
              value={patientQuery}
              onChange={(e) => setPatientQuery(e.target.value)}
            />
            <button type="button" className="dpms-btn-secondary" onClick={() => void handleSearchPatients()}>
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

        <form className="dpms-form" onSubmit={handleBookAppointment}>
          <div className="dpms-field">
            <label>Doctor</label>
            <select value={doctorId} onChange={(e) => setDoctorId(e.target.value)} required>
              <option value="">Select Doctor…</option>
              {doctors.map((d) => (
                <option key={d.doctorId} value={d.doctorId}>
                  {d.fullName}
                </option>
              ))}
            </select>
          </div>
          <div className="dpms-field">
            <label>Dental Chair</label>
            <select value={chairId} onChange={(e) => setChairId(e.target.value)} required>
              <option value="">Select Chair…</option>
              {(calendar?.chairs ?? []).map((c) => (
                <option key={c.chairId} value={c.chairId}>
                  {c.chairLabel}
                </option>
              ))}
            </select>
          </div>
          <div className="dpms-field">
            <label>Procedure &amp; Duration (minutes)</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <select value={procedureCode} onChange={(e) => handleProcedureChange(e.target.value)}>
                {PROCEDURE_PRESETS.map((p) => (
                  <option key={p.code} value={p.code}>
                    {p.label} ({p.minutes}m)
                  </option>
                ))}
              </select>
              <input
                type="number"
                min={5}
                max={360}
                value={durationMinutes}
                onChange={(e) => setDurationMinutes(Number(e.target.value))}
                style={{ width: 90 }}
              />
            </div>
          </div>
          <div className="dpms-field">
            <label>Start Time (NPT) &amp; Initial Status</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input type="time" value={startTimeLocal} onChange={(e) => setStartTimeLocal(e.target.value)} required />
              <select
                value={initialStatus}
                onChange={(e) =>
                  setInitialStatus(
                    e.target.value as 'ACKNOWLEDGED_PENDING' | 'SLOT_REQUESTED' | 'CONFIRMED_BY_PATIENT',
                  )
                }
              >
                <option value="ACKNOWLEDGED_PENDING">Acknowledged Pending (holds chair)</option>
                <option value="CONFIRMED_BY_PATIENT">Confirmed by Patient (holds chair)</option>
                <option value="SLOT_REQUESTED">Online Slot Request (does NOT hold chair)</option>
              </select>
            </div>
          </div>
          <div className="dpms-field">
            <label>Recurring Series (BS or AD)</label>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <input
                type="number"
                min={1}
                max={12}
                value={occurrenceCount}
                onChange={(e) => setOccurrenceCount(Number(e.target.value))}
                style={{ width: 70 }}
                title="Occurrences"
              />
              <select value={seriesCalendar} onChange={(e) => setSeriesCalendar(e.target.value as 'BS' | 'AD')}>
                <option value="BS">BS Calendar</option>
                <option value="AD">AD Calendar</option>
              </select>
              <select value={intervalType} onChange={(e) => setIntervalType(e.target.value as 'WEEKLY' | 'MONTHLY')}>
                <option value="MONTHLY">Monthly</option>
                <option value="WEEKLY">Weekly</option>
              </select>
              <select
                value={conflictPolicy}
                onChange={(e) => setConflictPolicy(e.target.value as 'ALL_OR_NONE' | 'ACCEPT_PARTIAL')}
              >
                <option value="ALL_OR_NONE">All-or-None</option>
                <option value="ACCEPT_PARTIAL">Accept Partial</option>
              </select>
            </div>
          </div>
          <div className="dpms-btn-row">
            <button type="submit" className="dpms-btn-primary" disabled={busy || !isOnline || !selectedPatient}>
              Book Appointment
            </button>
            <button
              type="button"
              className="dpms-btn-secondary"
              disabled={busy || !isOnline || !selectedPatient}
              onClick={() => void handleAddToWaitlist()}
            >
              Add Patient to Waitlist
            </button>
          </div>
        </form>
      </article>

      {/* Short-Notice Waitlist */}
      <article className="dpms-card">
        <h2>Short-Notice Waitlist ({waitlist.length})</h2>
        <p className="dpms-subtitle">
          Patients waiting for earlier cancellations or released T-4h unconfirmed slots.
        </p>
        {waitlist.length === 0 ? (
          <p className="dpms-subtitle">No active waitlist entries.</p>
        ) : (
          <div style={{ display: 'grid', gap: 8, marginTop: 8 }}>
            {waitlist.map((w) => (
              <div key={w.waitlistEntryId} className="dpms-kv">
                <span>
                  <strong>{w.patientName}</strong> ({w.opdId}) · {w.procedureLabel} ({w.desiredDurationMinutes}m)
                </span>
                <span className="pill">{w.entrySource}</span>
              </div>
            ))}
          </div>
        )}
      </article>
    </section>
  );
}
