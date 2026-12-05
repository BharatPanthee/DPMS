import { FormEvent, useCallback, useEffect, useState } from 'react';
import { getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { ApiClientError, clinicApi } from '../api/client';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

interface RosterManagementPageProps {
  accessToken: string | null;
  branchId: string;
  isOnline: boolean;
}

export function RosterManagementPage({ accessToken, branchId, isOnline }: RosterManagementPageProps) {
  const [chairData, setChairData] = useState<Awaited<ReturnType<typeof clinicApi.listChairs>> | null>(null);
  const [doctors, setDoctors] = useState<Array<{ doctorId: string; fullName: string; email: string }>>([]);
  const [shifts, setShifts] = useState<Awaited<ReturnType<typeof clinicApi.listShifts>>['shifts']>([]);
  const [contracts, setContracts] = useState<Awaited<ReturnType<typeof clinicApi.listSpecialistContracts>>['contracts']>(
    [],
  );
  const [impactedAppts, setImpactedAppts] = useState<
    Array<{ appointmentId: string; opdId: string; patientName: string; startAtUtc: string }>
  >([]);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Chair form
  const [chairLabel, setChairLabel] = useState('');
  const [cleanupBufferMinutes, setCleanupBufferMinutes] = useState(10);

  // Shift form
  const [shiftDoctorId, setShiftDoctorId] = useState('');
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [shiftStart, setShiftStart] = useState('09:00');
  const [shiftEnd, setShiftEnd] = useState('17:00');
  const [breakStart, setBreakStart] = useState('13:00');
  const [breakEnd, setBreakEnd] = useState('13:45');

  // Block form
  const [blockType, setBlockType] = useState<'DOCTOR_LEAVE' | 'CLINIC_HOLIDAY' | 'CHAIR_MAINTENANCE'>('DOCTOR_LEAVE');
  const [blockDateAd, setBlockDateAd] = useState(() => getClinicBusinessDateAd(new Date()));
  const [blockReason, setBlockReason] = useState('');

  // Specialist contract form
  const [specialty, setSpecialty] = useState('Orthodontist');
  const [scheduleSummary, setScheduleSummary] = useState('Tuesdays & Fridays 14:00–18:00');

  const loadAll = useCallback(async () => {
    if (!accessToken || !branchId || !isOnline) return;
    setErrorMsg(null);
    try {
      const [c, d, s, ct] = await Promise.all([
        clinicApi.listChairs(accessToken, branchId),
        clinicApi.listDoctors(accessToken, branchId),
        clinicApi.listShifts(accessToken, branchId),
        clinicApi.listSpecialistContracts(accessToken, branchId),
      ]);
      setChairData(c);
      setDoctors(d.doctors);
      setShifts(s.shifts);
      setContracts(ct.contracts);
      if (!shiftDoctorId && d.doctors[0]) setShiftDoctorId(d.doctors[0].doctorId);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load roster data.');
    }
  }, [accessToken, branchId, isOnline, shiftDoctorId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleCreateChair = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId || !chairLabel.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    try {
      const res = await clinicApi.createChair(accessToken, {
        branchId,
        chairLabel: chairLabel.trim(),
        cleanupBufferMinutes,
      });
      setChairLabel('');
      setStatusMsg(`Added dental chair "${res.chairLabel}".`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to create chair.');
    } finally {
      setBusy(false);
    }
  };

  const handleToggleChair = async (chairId: string, currentlyActive: boolean) => {
    if (!accessToken) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await clinicApi.updateChair(accessToken, chairId, { isActive: !currentlyActive });
      setStatusMsg(currentlyActive ? 'Chair deactivated.' : 'Chair reactivated.');
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to update chair.');
    } finally {
      setBusy(false);
    }
  };

  const handleSaveShift = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId || !shiftDoctorId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await clinicApi.upsertShift(accessToken, {
        branchId,
        staffAccountId: shiftDoctorId,
        dayOfWeek,
        startTimeLocal: shiftStart,
        endTimeLocal: shiftEnd,
        breakStartLocal: breakStart || null,
        breakEndLocal: breakEnd || null,
      });
      setStatusMsg(`Saved ${WEEKDAYS[dayOfWeek]} shift template.`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to save shift.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateBlock = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId || !blockReason.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await clinicApi.createAvailabilityBlock(accessToken, {
        branchId,
        staffAccountId: blockType === 'DOCTOR_LEAVE' ? shiftDoctorId || null : null,
        dentalChairId: blockType === 'CHAIR_MAINTENANCE' ? chairData?.chairs[0]?.chairId ?? null : null,
        blockType,
        startAtUtc: new Date(`${blockDateAd}T00:00:00+05:45`).toISOString(),
        endAtUtc: new Date(`${blockDateAd}T23:59:59+05:45`).toISOString(),
        reason: blockReason.trim(),
      });
      setImpactedAppts(res.impactedAppointments);
      setBlockReason('');
      setStatusMsg(
        `Saved ${blockType} on ${res.bsDateFormatted} BS. Impacted appointments: ${res.impactedAppointments.length}.`,
      );
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to save block.');
    } finally {
      setBusy(false);
    }
  };

  const handleAttendance = async (action: 'CHECK_IN' | 'CHECK_OUT') => {
    if (!accessToken || !branchId) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await clinicApi.logStaffAttendance(accessToken, { branchId, action });
      setStatusMsg(`Logged staff ${res.action} for ${res.bsDateFormatted} BS.`);
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Attendance log failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleCreateContract = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !branchId || !shiftDoctorId || !specialty.trim()) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await clinicApi.createSpecialistContract(accessToken, {
        branchId,
        staffAccountId: shiftDoctorId,
        specialty: specialty.trim(),
        effectiveFromAd: getClinicBusinessDateAd(new Date()),
        scheduleSummary: scheduleSummary.trim(),
      });
      setStatusMsg(`Recorded visiting specialist contract (${specialty}).`);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to save contract.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="dpms-grid">
      {(statusMsg || errorMsg) && (
        <article className="dpms-card dpms-card-wide">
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
        </article>
      )}

      {/* Physical Dental Chairs */}
      <article className="dpms-card">
        <div className="dpms-card-head">
          <h2>Physical Dental Chairs (US-P2-001)</h2>
          <span className="pill">
            {chairData?.activeDentalChairs ?? 0} / {chairData?.maxDentalChairs ?? 0} Active
          </span>
        </div>
        <form className="dpms-form" onSubmit={handleCreateChair}>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              required
              placeholder="e.g. Chair 1 — Operatory A"
              value={chairLabel}
              onChange={(e) => setChairLabel(e.target.value)}
            />
            <input
              type="number"
              min={0}
              max={60}
              value={cleanupBufferMinutes}
              onChange={(e) => setCleanupBufferMinutes(Number(e.target.value))}
              style={{ width: 80 }}
              title="Cleanup buffer (minutes)"
            />
            <button type="submit" className="dpms-btn-primary" disabled={busy || !isOnline}>
              Add Chair
            </button>
          </div>
        </form>
        <div style={{ display: 'grid', gap: 8, marginTop: 12 }}>
          {(chairData?.chairs ?? []).map((c) => (
            <div key={c.chairId} className="dpms-kv">
              <span>
                <strong>{c.chairLabel}</strong> ({c.cleanupBufferMinutes}m cleanup)
              </span>
              <button
                type="button"
                className="dpms-btn-secondary"
                disabled={busy}
                onClick={() => void handleToggleChair(c.chairId, c.isActive)}
              >
                {c.isActive ? 'Deactivate' : 'Reactivate'}
              </button>
            </div>
          ))}
        </div>
      </article>

      {/* Daily Staff Attendance */}
      <article className="dpms-card">
        <h2>Daily Staff Attendance &amp; Visiting Contracts</h2>
        <div className="dpms-btn-row" style={{ marginBottom: 14 }}>
          <button
            type="button"
            className="dpms-btn-primary"
            disabled={busy || !isOnline}
            onClick={() => void handleAttendance('CHECK_IN')}
          >
            Clock In (Check-In)
          </button>
          <button
            type="button"
            className="dpms-btn-secondary"
            disabled={busy || !isOnline}
            onClick={() => void handleAttendance('CHECK_OUT')}
          >
            Clock Out (Check-Out)
          </button>
        </div>

        <h3 style={{ fontSize: 14, margin: '8px 0' }}>Visiting Specialist Contracts</h3>
        <form className="dpms-form" onSubmit={handleCreateContract}>
          <div className="dpms-field">
            <label>Doctor / Specialist</label>
            <select value={shiftDoctorId} onChange={(e) => setShiftDoctorId(e.target.value)}>
              {doctors.map((d) => (
                <option key={d.doctorId} value={d.doctorId}>
                  {d.fullName}
                </option>
              ))}
            </select>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              required
              placeholder="Specialty (e.g. Endodontist)"
              value={specialty}
              onChange={(e) => setSpecialty(e.target.value)}
            />
            <input
              type="text"
              placeholder="Schedule summary"
              value={scheduleSummary}
              onChange={(e) => setScheduleSummary(e.target.value)}
            />
          </div>
          <button type="submit" className="dpms-btn-secondary" disabled={busy || !isOnline}>
            Save Specialist Contract
          </button>
        </form>
        {contracts.length > 0 && (
          <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
            {contracts.map((ct) => (
              <div key={ct.contractId} className="dpms-kv">
                <span>
                  <strong>{ct.doctorName}</strong> · {ct.specialty}
                </span>
                <span>{ct.scheduleSummary || ct.effectiveFromAd}</span>
              </div>
            ))}
          </div>
        )}
      </article>

      {/* Weekly Shift Templates */}
      <article className="dpms-card">
        <h2>Doctor Shift Templates &amp; Breaks (US-P2-002)</h2>
        <form className="dpms-form" onSubmit={handleSaveShift}>
          <div className="dpms-field">
            <label>Doctor &amp; Day of Week</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <select value={shiftDoctorId} onChange={(e) => setShiftDoctorId(e.target.value)}>
                {doctors.map((d) => (
                  <option key={d.doctorId} value={d.doctorId}>
                    {d.fullName}
                  </option>
                ))}
              </select>
              <select value={dayOfWeek} onChange={(e) => setDayOfWeek(Number(e.target.value))}>
                {WEEKDAYS.map((w, idx) => (
                  <option key={w} value={idx}>
                    {w}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <input type="time" value={shiftStart} onChange={(e) => setShiftStart(e.target.value)} />
            <input type="time" value={shiftEnd} onChange={(e) => setShiftEnd(e.target.value)} />
            <input type="time" value={breakStart} onChange={(e) => setBreakStart(e.target.value)} title="Break start" />
            <input type="time" value={breakEnd} onChange={(e) => setBreakEnd(e.target.value)} title="Break end" />
          </div>
          <button type="submit" className="dpms-btn-primary" disabled={busy || !isOnline}>
            Save Shift Template
          </button>
        </form>
        <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
          {shifts.map((s) => (
            <div key={s.shiftId} className="dpms-kv">
              <span>
                <strong>{s.doctorName}</strong> · {WEEKDAYS[s.dayOfWeek]}
              </span>
              <span>
                {s.startTimeLocal}–{s.endTimeLocal}
                {s.breakStartLocal ? ` (Break ${s.breakStartLocal}–${s.breakEndLocal})` : ''}
              </span>
            </div>
          ))}
        </div>
      </article>

      {/* Leaves, Holidays & Chair Maintenance */}
      <article className="dpms-card">
        <h2>Leaves, Clinic Holidays &amp; Chair Maintenance</h2>
        <form className="dpms-form" onSubmit={handleCreateBlock}>
          <div style={{ display: 'flex', gap: 8 }}>
            <select
              value={blockType}
              onChange={(e) =>
                setBlockType(e.target.value as 'DOCTOR_LEAVE' | 'CLINIC_HOLIDAY' | 'CHAIR_MAINTENANCE')
              }
            >
              <option value="DOCTOR_LEAVE">Doctor Leave</option>
              <option value="CLINIC_HOLIDAY">Clinic Holiday (Nepal BS)</option>
              <option value="CHAIR_MAINTENANCE">Chair Maintenance</option>
            </select>
            <input type="date" value={blockDateAd} onChange={(e) => setBlockDateAd(e.target.value)} />
          </div>
          <input
            type="text"
            required
            placeholder="Reason (e.g. Dashain Holiday / Conference / Compressor repair)"
            value={blockReason}
            onChange={(e) => setBlockReason(e.target.value)}
          />
          <button type="submit" className="dpms-btn-secondary" disabled={busy || !isOnline}>
            Record Block &amp; Check Impacted Appointments
          </button>
        </form>

        {impactedAppts.length > 0 && (
          <div className="dpms-alert dpms-alert-error" style={{ marginTop: 10 }}>
            <strong>Impacted Appointments Requiring Follow-Up ({impactedAppts.length}):</strong>
            <ul style={{ margin: '6px 0 0 18px' }}>
              {impactedAppts.map((a) => (
                <li key={a.appointmentId}>
                  {a.patientName} ({a.opdId}) — {new Date(a.startAtUtc).toLocaleString()}
                </li>
              ))}
            </ul>
          </div>
        )}
      </article>
    </section>
  );
}
