import { FormEvent, useId, useState } from 'react';
import { adToBs, getClinicBusinessDateAd } from '@dpms/bs-calendar';
import {
  ApiClientError,
  PatientDetailDto,
  PatientDuplicateCandidateDto,
  PatientSearchHitDto,
  clinicApi,
} from '../api/client';
import {
  createEmptyPatientIntakeFormState,
  normalizePatientDetailShape,
} from './patientIntakeState';

interface PatientReceptionCardProps {
  tenantId: string | null;
  branchId: string;
  accessToken: string | null;
  isOnline: boolean;
  canRegister: boolean;
}

/**
 * Phase 1 (R1) Reception 5-Way Patient Lookup, 60-Second Express Walk-In Registration &
 * Household / Communication Authorization Controls (US-P1-001..005 / #22, #23, #25, #28, #29).
 */
export function PatientReceptionCard({
  tenantId,
  branchId,
  accessToken,
  isOnline,
  canRegister,
}: PatientReceptionCardProps) {
  const searchInputId = useId();
  const fullNameId = useId();
  const genderId = useId();
  const ageModeId = useId();
  const dobId = useId();
  const approxAgeId = useId();
  const phoneId = useId();
  const emailId = useId();
  const toleId = useId();
  const districtId = useId();
  const nationalIdFieldId = useId();
  const painScoreId = useId();
  const complaintId = useId();
  const overrideReasonId = useId();
  const relatedPatientFieldId = useId();

  const currentBsYear = Number(adToBs(getClinicBusinessDateAd(new Date())).slice(0, 4));

  // 5-Way Lookup State
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<PatientSearchHitDto[]>([]);
  const [searchKind, setSearchKind] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  // Express Walk-In Registration Form State (reset atomically after every successful registration)
  const [intake, setIntake] = useState(() => createEmptyPatientIntakeFormState());

  // Mandatory Duplicate Review State (FR-ID-02)
  const [duplicateCandidates, setDuplicateCandidates] = useState<PatientDuplicateCandidateDto[]>([]);
  const [registering, setRegistering] = useState(false);

  // Selected Patient Detail & Household Controls State (FR-ID-03)
  const [selectedPatient, setSelectedPatient] = useState<PatientDetailDto | null>(null);
  const [relatedPatientId, setRelatedPatientId] = useState('');
  const [relationshipType, setRelationshipType] = useState<
    'GUARDIAN' | 'PARENT' | 'CHILD' | 'SPOUSE' | 'DEPENDENT'
  >('GUARDIAN');
  const [allowReminders, setAllowReminders] = useState(true);
  const [allowReceipts, setAllowReceipts] = useState(true);
  const [allowClinicalDocs, setAllowClinicalDocs] = useState(false); // Explicitly opt-in per FR-ID-03!

  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const ready = Boolean(tenantId && accessToken && isOnline);
  const parsedApproxAge = /^\d{1,3}$/.test(intake.approxAge.trim())
    ? Number(intake.approxAge.trim())
    : null;
  const previewEstBsYear =
    intake.ageMode === 'APPROXIMATE' && parsedApproxAge !== null
      ? currentBsYear - parsedApproxAge
      : null;

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !ready || searchQuery.trim().length < 2) return;
    setError(null);
    setFeedback(null);
    setSearching(true);
    try {
      const res = await clinicApi.searchPatients(accessToken, { q: searchQuery.trim(), limit: 15 });
      setSearchResults(res.results);
      setSearchKind(res.queryKind);
      if (res.results.length === 0) {
        setFeedback(`No matching patient found for "${searchQuery.trim()}". Use Express Walk-In below to register.`);
      }
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Patient search failed.');
    } finally {
      setSearching(false);
    }
  };

  const handleOpenPatient = async (patientId: string) => {
    if (!accessToken || !ready) return;
    setError(null);
    try {
      const detail = normalizePatientDetailShape(
        await clinicApi.getPatientDetail(accessToken, patientId),
      );
      setSelectedPatient(detail);
      setDuplicateCandidates([]);
      setFeedback(`Loaded patient chart ${detail.opdId} (${detail.fullName}).`);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to load patient.');
    }
  };

  const submitRegistration = async (confirmNewOverride: boolean) => {
    if (!accessToken || !ready || !branchId) return;
    setError(null);
    setFeedback(null);
    setRegistering(true);
    try {
      const created = normalizePatientDetailShape(
        await clinicApi.registerPatient(
          accessToken,
          {
            branchId,
            fullName: intake.fullName.trim(),
            gender: intake.gender,
            dobAd: intake.ageMode === 'EXACT_DOB' ? intake.dobAd.trim() || null : null,
            estimatedAgeValue: intake.ageMode === 'APPROXIMATE' ? parsedApproxAge : null,
            estimatedAgeUnit: intake.ageMode === 'APPROXIMATE' ? 'YEARS' : null,
            phonePrimary: intake.noPhone ? null : intake.phonePrimary.trim() || null,
            email: intake.noEmail ? null : intake.email.trim() || null,
            noPhoneConfirmed: intake.noPhone,
            noEmailConfirmed: intake.noEmail,
            district: intake.district.trim() || null,
            tole: intake.tole.trim() || null,
            identifiers: intake.citizenshipNo.trim()
              ? [{ type: 'CITIZENSHIP', value: intake.citizenshipNo.trim() }]
              : undefined,
            medicalHistoryStatus: intake.medicalHistoryStatus,
            triageRedFlags: intake.redFlags,
            chiefComplaint: intake.chiefComplaint.trim() || null,
            painScore: intake.painScoreInput === '' ? null : Number(intake.painScoreInput),
            duplicateReviewDecision: confirmNewOverride ? 'CONFIRMED_NEW_PATIENT' : 'NONE',
            duplicateOverrideReason: confirmNewOverride ? intake.duplicateOverrideReason.trim() : null,
          },
          crypto.randomUUID(),
        ),
      );
      setSelectedPatient(created);
      setDuplicateCandidates([]);
      // Reset EVERY patient-specific intake field (including medical red flags, history status, DOB/age, gender & address)
      setIntake(createEmptyPatientIntakeFormState());
      setFeedback(
        `Registered permanent OPD Card ID ${created.opdId} for ${created.fullName} (${created.age.displayLabel}).`,
      );
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'DUPLICATE_CANDIDATES_FOUND') {
        const candidates = Array.isArray(err.details?.candidates)
          ? (err.details.candidates as PatientDuplicateCandidateDto[])
          : [];
        setDuplicateCandidates(candidates);
        setError(
          `Potential duplicate(s) detected (${candidates.length}). Open an existing chart below or enter a reason to confirm new registration.`,
        );
      } else {
        setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Registration failed.');
      }
    } finally {
      setRegistering(false);
    }
  };

  const handleVerifyContact = async (contactId: string) => {
    if (!accessToken || !selectedPatient) return;
    setError(null);
    try {
      await clinicApi.verifyPatientContact(accessToken, selectedPatient.patientId, contactId);
      const updated = normalizePatientDetailShape(
        await clinicApi.getPatientDetail(accessToken, selectedPatient.patientId),
      );
      setSelectedPatient(updated);
      setFeedback('Patient contact marked verified for clinical document routing.');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to verify contact.');
    }
  };

  const handleLinkRelationship = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !selectedPatient || !relatedPatientId.trim()) return;
    setError(null);
    setFeedback(null);
    const categories: Array<'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS'> = [];
    if (allowReminders) categories.push('APPOINTMENT_REMINDERS');
    if (allowReceipts) categories.push('BILLING_RECEIPTS');
    if (allowClinicalDocs) categories.push('CLINICAL_DOCUMENTS');

    try {
      await clinicApi.linkFamilyRelationship(accessToken, selectedPatient.patientId, {
        relatedPatientId: relatedPatientId.trim(),
        relationshipType,
        isFinancialResponsible: relationshipType === 'GUARDIAN' || relationshipType === 'PARENT',
        ...(categories.length > 0
          ? { communicationAuthorization: { allowedCategories: categories, allowedChannels: ['SMS', 'EMAIL'] } }
          : {}),
      });
      const updated = normalizePatientDetailShape(
        await clinicApi.getPatientDetail(accessToken, selectedPatient.patientId),
      );
      setSelectedPatient(updated);
      setRelatedPatientId('');
      setFeedback('Linked household relationship with explicit communication categories.');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to link family member.');
    }
  };

  const handleRevokeRelationship = async (relationshipId: string) => {
    if (!accessToken || !selectedPatient) return;
    setError(null);
    try {
      await clinicApi.revokeFamilyRelationship(
        accessToken,
        selectedPatient.patientId,
        relationshipId,
        'Revoked at reception desk',
      );
      const updated = normalizePatientDetailShape(
        await clinicApi.getPatientDetail(accessToken, selectedPatient.patientId),
      );
      setSelectedPatient(updated);
      setFeedback('Relationship and linked communication authorizations immediately revoked.');
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to revoke relationship.');
    }
  };

  return (
    <article className="dpms-card dpms-card-wide">
      <div className="dpms-card-head">
        <h2>Phase 1 Reception: 5-Way Phonetic Lookup, Express Walk-In & Household Controls</h2>
        <span className="pill pill-ok">R1 · FR-ID-01..03</span>
      </div>

      {!ready && (
        <p className="dpms-alert dpms-alert-warn" role="status">
          Sign in online to search returning patients, issue permanent OPD Card IDs, and manage household authorizations.
        </p>
      )}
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

      {/* 1. Unified 5-Way Patient Lookup Bar (US-P1-003) */}
      <form className="dpms-field-row" onSubmit={handleSearch}>
        <div className="dpms-field" style={{ flex: 2 }}>
          <label htmlFor={searchInputId}>
            5-Way Patient Search (Mobile/Email · OPD-2083-0001 · &ldquo;Hari Thapa 68 Koteshwor&rdquo; · Citizenship ID)
          </label>
          <input
            id={searchInputId}
            type="search"
            placeholder="e.g. 9841000001, OPD-2083-0001, or Srestha 68 Baneswor"
            value={searchQuery}
            disabled={!ready}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>
        <div className="dpms-field dpms-field-end">
          <button type="submit" className="dpms-btn-primary" disabled={!ready || searching || searchQuery.trim().length < 2}>
            {searching ? 'Searching…' : '5-Way Lookup'}
          </button>
        </div>
      </form>

      {searchResults.length > 0 && (
        <div className="dpms-draft-list" aria-label="Patient search results">
          <small className="dpms-help">
            Detected mode: <code>{searchKind}</code> · {searchResults.length} candidate(s) (never auto-merged)
          </small>
          {searchResults.map((hit) => (
            <div key={hit.patientId} className="dpms-draft-row">
              <div>
                <strong>{hit.opdId}</strong> · {hit.fullName} ({hit.gender}, {hit.age.displayLabel})
                {hit.address.tole ? ` · ${hit.address.tole}` : ''}
                {hit.phonePrimary ? ` · ${hit.phonePrimary}` : ' · No phone'}
                {hit.linkedVia && (
                  <small>
                    {' '}
                    · Linked ({hit.linkedVia.relationshipType}) via {hit.linkedVia.relatedOpdId} ({hit.linkedVia.relatedFullName})
                  </small>
                )}
              </div>
              <div className="dpms-btn-row">
                <span className="pill pill-muted">{hit.matchMethods.join(', ')}</span>
                <button type="button" className="dpms-btn-secondary" onClick={() => void handleOpenPatient(hit.patientId)}>
                  Open Chart
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 2. 60-Second Express Walk-In Registration (US-P1-001, US-P1-002, US-P1-004) */}
      <hr />
      <h3>60-Second Express Walk-In Registration</h3>
      <form
        className="dpms-stack"
        onSubmit={(e) => {
          e.preventDefault();
          void submitRegistration(false);
        }}
      >
        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={fullNameId}>Full Name (Display Preserved)</label>
            <input
              id={fullNameId}
              type="text"
              placeholder="Hari Bahadur Thapa"
              value={intake.fullName}
              disabled={!ready || !canRegister}
              onChange={(e) => setIntake((prev) => ({ ...prev, fullName: e.target.value }))}
              required
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={genderId}>Gender</label>
            <select
              id={genderId}
              value={intake.gender}
              disabled={!ready || !canRegister}
              onChange={(e) =>
                setIntake((prev) => ({
                  ...prev,
                  gender: e.target.value as 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED',
                }))
              }
            >
              <option value="UNDISCLOSED">Undisclosed</option>
              <option value="MALE">Male</option>
              <option value="FEMALE">Female</option>
              <option value="OTHER">Other</option>
            </select>
          </div>
          <div className="dpms-field">
            <label htmlFor={ageModeId}>Age Input Mode</label>
            <select
              id={ageModeId}
              value={intake.ageMode}
              disabled={!ready || !canRegister}
              onChange={(e) =>
                setIntake((prev) => ({
                  ...prev,
                  ageMode: e.target.value as 'APPROXIMATE' | 'EXACT_DOB',
                }))
              }
            >
              <option value="APPROXIMATE">Approximate Age (Auto-Ages Baisakh 1)</option>
              <option value="EXACT_DOB">Exact Date of Birth (AD)</option>
            </select>
          </div>
          {intake.ageMode === 'APPROXIMATE' ? (
            <div className="dpms-field">
              <label htmlFor={approxAgeId}>
                Approx Age (yrs){previewEstBsYear ? ` · Est. BS ${previewEstBsYear}` : ''}
              </label>
              <input
                id={approxAgeId}
                type="number"
                min={0}
                max={125}
                placeholder="e.g. 68"
                value={intake.approxAge}
                disabled={!ready || !canRegister}
                onChange={(e) => setIntake((prev) => ({ ...prev, approxAge: e.target.value }))}
                required
              />
            </div>
          ) : (
            <div className="dpms-field">
              <label htmlFor={dobId}>Exact DOB (YYYY-MM-DD AD)</label>
              <input
                id={dobId}
                type="date"
                value={intake.dobAd}
                disabled={!ready || !canRegister}
                onChange={(e) => setIntake((prev) => ({ ...prev, dobAd: e.target.value }))}
                required
              />
            </div>
          )}
        </div>

        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={phoneId}>
              Mobile Phone{' '}
              <label style={{ fontWeight: 'normal', marginLeft: 8 }}>
                <input
                  type="checkbox"
                  checked={intake.noPhone}
                  onChange={(e) => setIntake((prev) => ({ ...prev, noPhone: e.target.checked }))}
                />{' '}
                No Mobile Phone
              </label>
            </label>
            <input
              id={phoneId}
              type="tel"
              placeholder="9841XXXXXX (non-unique, shareable)"
              value={intake.phonePrimary}
              disabled={!ready || !canRegister || intake.noPhone}
              onChange={(e) => setIntake((prev) => ({ ...prev, phonePrimary: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={emailId}>
              Email{' '}
              <label style={{ fontWeight: 'normal', marginLeft: 8 }}>
                <input
                  type="checkbox"
                  checked={intake.noEmail}
                  onChange={(e) => setIntake((prev) => ({ ...prev, noEmail: e.target.checked }))}
                />{' '}
                No Email
              </label>
            </label>
            <input
              id={emailId}
              type="email"
              placeholder="family@example.com"
              value={intake.email}
              disabled={!ready || !canRegister || intake.noEmail}
              onChange={(e) => setIntake((prev) => ({ ...prev, email: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={districtId}>District</label>
            <input
              id={districtId}
              type="text"
              placeholder="Kathmandu"
              value={intake.district}
              disabled={!ready || !canRegister}
              onChange={(e) => setIntake((prev) => ({ ...prev, district: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={toleId}>Tole / Locality</label>
            <input
              id={toleId}
              type="text"
              placeholder="Koteshwor, Baneshwor…"
              value={intake.tole}
              disabled={!ready || !canRegister}
              onChange={(e) => setIntake((prev) => ({ ...prev, tole: e.target.value }))}
            />
          </div>
        </div>

        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={nationalIdFieldId}>Citizenship / National ID (Optional)</label>
            <input
              id={nationalIdFieldId}
              type="text"
              placeholder="27-01-75-01234"
              value={intake.citizenshipNo}
              disabled={!ready || !canRegister}
              onChange={(e) => setIntake((prev) => ({ ...prev, citizenshipNo: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={painScoreId}>Pain Score (Blank = Unknown, 0–10)</label>
            <input
              id={painScoreId}
              type="number"
              min={0}
              max={10}
              placeholder="Unknown"
              value={intake.painScoreInput}
              disabled={!ready || !canRegister}
              onChange={(e) => setIntake((prev) => ({ ...prev, painScoreInput: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={complaintId}>Chief Complaint</label>
            <input
              id={complaintId}
              type="text"
              placeholder="Lower right molar pain"
              value={intake.chiefComplaint}
              disabled={!ready || !canRegister}
              onChange={(e) => setIntake((prev) => ({ ...prev, chiefComplaint: e.target.value }))}
            />
          </div>
          <div className="dpms-field dpms-field-end">
            <button type="submit" className="dpms-btn-primary" disabled={!ready || !canRegister || !branchId || registering}>
              {registering ? 'Registering…' : 'Register & Issue OPD ID'}
            </button>
          </div>
        </div>

        <div className="dpms-btn-row" role="group" aria-label="Triage medical red flags">
          <label>
            Medical History:{' '}
            <select
              value={intake.medicalHistoryStatus}
              onChange={(e) =>
                setIntake((prev) => ({
                  ...prev,
                  medicalHistoryStatus: e.target.value as 'UNKNOWN' | 'RECORDED',
                }))
              }
            >
              <option value="UNKNOWN">UNKNOWN (Not Yet Verified)</option>
              <option value="RECORDED">RECORDED</option>
            </select>
          </label>
          {(
            [
              ['bp', 'Hypertension / BP'],
              ['diabetes', 'Diabetes'],
              ['bloodThinners', 'Blood Thinners'],
              ['allergies', 'Known Allergies'],
              ['pregnancy', 'Pregnancy'],
            ] as const
          ).map(([key, label]) => (
            <label key={key}>
              <input
                type="checkbox"
                checked={intake.redFlags[key]}
                onChange={(e) =>
                  setIntake((prev) => ({
                    ...prev,
                    redFlags: { ...prev.redFlags, [key]: e.target.checked },
                  }))
                }
              />{' '}
              {label}
            </label>
          ))}
        </div>
      </form>

      {/* Mandatory Duplicate Candidate Review Panel (FR-ID-02) */}
      {duplicateCandidates.length > 0 && (
        <div className="dpms-alert dpms-alert-warn" role="region" aria-label="Duplicate candidate review">
          <strong>Duplicate Review Required (FR-ID-02 — Never Auto-Merged):</strong>
          <div className="dpms-draft-list">
            {duplicateCandidates.map((c) => (
              <div key={c.patientId} className="dpms-draft-row">
                <div>
                  <strong>{c.opdId}</strong> · {c.fullName} ({c.age.displayLabel})
                  {c.tole ? ` · ${c.tole}` : ''} · Match: <code>{c.matchReasons.join(', ')}</code>
                </div>
                <button type="button" className="dpms-btn-secondary" onClick={() => void handleOpenPatient(c.patientId)}>
                  Open Existing Chart
                </button>
              </div>
            ))}
          </div>
          <div className="dpms-field-row" style={{ marginTop: 8 }}>
            <div className="dpms-field">
              <label htmlFor={overrideReasonId}>Or Confirm Different Person (Audited Reason)</label>
              <input
                id={overrideReasonId}
                type="text"
                placeholder="e.g. Same household phone — registering younger brother"
                value={intake.duplicateOverrideReason}
                onChange={(e) =>
                  setIntake((prev) => ({ ...prev, duplicateOverrideReason: e.target.value }))
                }
              />
            </div>
            <div className="dpms-field dpms-field-end">
              <button
                type="button"
                className="dpms-btn-primary"
                disabled={intake.duplicateOverrideReason.trim().length < 3 || registering}
                onClick={() => void submitRegistration(true)}
              >
                Confirm & Create New OPD ID
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3. Selected Patient Chart & Household / Communication Controls (US-P1-005 / FR-ID-03) */}
      {selectedPatient && (
        <div className="dpms-stack" style={{ marginTop: 12 }}>
          <hr />
          <div className="dpms-card-head">
            <h3>
              Active Chart: <code>{selectedPatient.opdId}</code> — {selectedPatient.fullName}
            </h3>
            <span className="pill pill-ok">
              {selectedPatient.age.displayLabel} · Dentition hint: {selectedPatient.age.dentitionBracket}
            </span>
          </div>
          <p className="dpms-help">
            Patient UUID: <code>{selectedPatient.patientId}</code> · Phone:{' '}
            {selectedPatient.phonePrimary || 'None (Confirmed)'} · Email:{' '}
            {selectedPatient.email || 'None'} · Medical History: {selectedPatient.medicalHistoryStatus}
          </p>

          {(selectedPatient.contacts ?? []).length > 0 && (
            <div className="dpms-draft-list">
              {(selectedPatient.contacts ?? []).map((c) => (
                <div key={c.id} className="dpms-draft-row">
                  <div>
                    <strong>{c.type}</strong>: {c.value}
                  </div>
                  {c.isVerified ? (
                    <span className="pill pill-ok">VERIFIED</span>
                  ) : (
                    <button
                      type="button"
                      className="dpms-btn-secondary"
                      onClick={() => void handleVerifyContact(c.id)}
                    >
                      Verify Contact (Required for Clinical Docs)
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          <form className="dpms-field-row" onSubmit={handleLinkRelationship}>
            <div className="dpms-field">
              <label htmlFor={relatedPatientFieldId}>Link Guardian / Family Member UUID</label>
              <input
                id={relatedPatientFieldId}
                type="text"
                placeholder="Guardian patient UUID"
                value={relatedPatientId}
                onChange={(e) => setRelatedPatientId(e.target.value)}
              />
            </div>
            <div className="dpms-field">
              <label>Relationship</label>
              <select
                value={relationshipType}
                onChange={(e) =>
                  setRelationshipType(
                    e.target.value as 'GUARDIAN' | 'PARENT' | 'CHILD' | 'SPOUSE' | 'DEPENDENT',
                  )
                }
              >
                <option value="GUARDIAN">Guardian</option>
                <option value="PARENT">Parent</option>
                <option value="CHILD">Child</option>
                <option value="SPOUSE">Spouse</option>
                <option value="DEPENDENT">Dependent</option>
              </select>
            </div>
            <div className="dpms-field">
              <label>Explicit Comm Authorization (FR-ID-03)</label>
              <div className="dpms-btn-row">
                <label>
                  <input type="checkbox" checked={allowReminders} onChange={(e) => setAllowReminders(e.target.checked)} />{' '}
                  Reminders
                </label>
                <label>
                  <input type="checkbox" checked={allowReceipts} onChange={(e) => setAllowReceipts(e.target.checked)} />{' '}
                  Receipts
                </label>
                <label>
                  <input type="checkbox" checked={allowClinicalDocs} onChange={(e) => setAllowClinicalDocs(e.target.checked)} />{' '}
                  Clinical Docs
                </label>
              </div>
            </div>
            <div className="dpms-field dpms-field-end">
              <button type="submit" className="dpms-btn-secondary" disabled={!ready || !relatedPatientId.trim()}>
                Link Family Member
              </button>
            </div>
          </form>

          {(selectedPatient.relationships ?? []).length > 0 && (
            <div className="dpms-draft-list">
              {(selectedPatient.relationships ?? []).map((r) => (
                <div key={r.relationshipId} className="dpms-draft-row">
                  <div>
                    <strong>{r.relationshipType}</strong>: {r.subjectOpdId} ({r.subjectFullName}) → {r.relatedOpdId} (
                    {r.relatedFullName})
                  </div>
                  {r.revokedAtUtc ? (
                    <span className="pill pill-muted">REVOKED</span>
                  ) : (
                    <button
                      type="button"
                      className="dpms-btn-secondary"
                      onClick={() => void handleRevokeRelationship(r.relationshipId)}
                    >
                      Revoke Link & Auth
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
