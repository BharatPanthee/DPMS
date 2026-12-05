import { FormEvent, useId, useState } from 'react';
import { ApiClientError, clinicApi } from '../api/client';

export interface PatientPortalCardProps {
  tenantId: string | null;
  tenantSlug?: string;
  accessToken: string | null;
  isOnline: boolean;
  portalEnabled: boolean;
  canManageGrants: boolean;
  onOpenStandalonePortal?: (slug: string) => void;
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
  tenantSlug,
  accessToken,
  isOnline,
  portalEnabled,
  canManageGrants,
  onOpenStandalonePortal,
}: PatientPortalCardProps) {
  const patientIdInput = useId();
  const contactInput = useId();
  const evidenceInput = useId();
  const assetPatientInput = useId();
  const recordTitleInput = useId();
  const assetFileInput = useId();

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

  // Staff Shared Document & Quota-Metered Asset Upload state
  const [sharePatientId, setSharePatientId] = useState('');
  const [recordType, setRecordType] = useState<'IRD_RECEIPT_PDF' | 'RX_PDF' | 'CONSENT_PDF' | 'SHARED_IMAGE'>(
    'IRD_RECEIPT_PDF',
  );
  const [recordTitle, setRecordTitle] = useState('');
  const [sharedWithPatient, setSharedWithPatient] = useState(true);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);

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

  const handlePublishSharedRecord = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !tenantId) return;
    setBusy(true);
    setError(null);
    setFeedback(null);
    try {
      let assetId: string | null = null;
      let bytesNote = '';
      if (selectedFile) {
        const buf = await selectedFile.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 1) {
          binary += String.fromCharCode(bytes[i]);
        }
        const b64 = btoa(binary);
        const uploaded = await clinicApi.uploadPatientAsset(accessToken, {
          patientId: sharePatientId.trim(),
          mimeType: (selectedFile.type || 'application/pdf') as
            | 'application/pdf'
            | 'image/png'
            | 'image/jpeg'
            | 'image/webp',
          base64Content: b64,
        });
        assetId = uploaded.assetId;
        bytesNote = ` · metered ${uploaded.sizeBytes.toLocaleString()} bytes`;
      }

      const pub = await clinicApi.publishSharedRecord(accessToken, {
        patientId: sharePatientId.trim(),
        recordType,
        title: recordTitle.trim(),
        sharedWithPatient,
        assetId,
      });
      setFeedback(
        `Published "${pub.title}" (${pub.recordType} · sharedWithPatient=${String(pub.sharedWithPatient)}${bytesNote}).`,
      );
      setRecordTitle('');
      setSelectedFile(null);
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to publish shared record.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="dpms-stack">
      <article className="dpms-card dpms-card-wide">
        <div className="dpms-card-head">
          <h2>Staff Portal Access Grant Issuance (FR-ID-04 / US-P1-010)</h2>
          <div className="dpms-btn-row">
            <span className={portalEnabled ? 'pill pill-ok' : 'pill pill-muted'}>
              Portal Add-On: {portalEnabled ? 'ENABLED' : 'ADD-ON OFF'}
            </span>
            {onOpenStandalonePortal && (
              <button
                type="button"
                className="dpms-btn-secondary"
                onClick={() => onOpenStandalonePortal(tenantSlug || 'everest-dental')}
              >
                Open Patient-Facing Portal ↗
              </button>
            )}
          </div>
        </div>

        <p className="dpms-help" style={{ marginBottom: 12 }}>
          Issue explicit, revocable <code>SELF</code>, <code>GUARDIAN</code>, or <code>DELEGATE</code> portal grants
          (0 clinic staff seats consumed). Shared household phones never merge accounts automatically.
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

        <form className="dpms-stack" onSubmit={handleIssueGrant}>
          <div className="dpms-field-row">
            <div className="dpms-field">
              <label htmlFor={patientIdInput}>Patient UUID</label>
              <input
                id={patientIdInput}
                type="text"
                required
                placeholder="0f0db461-..."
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
      </article>

      <article className="dpms-card dpms-card-wide">
        <div className="dpms-card-head">
          <h2>Publish Patient Receipt, Rx PDF, or Clinician-Shared X-Ray (US-P1-011)</h2>
        </div>
        <p className="dpms-help" style={{ marginBottom: 12 }}>
          Uploads reserve and debit tenant <code>STORAGE_BYTES</code> quota atomically under server-owned keys, and
          receipt downloads enforce <code>ORIGINAL</code> / <code>COPY OF ORIGINAL</code> watermarking.
        </p>

        <form className="dpms-stack" onSubmit={handlePublishSharedRecord}>
          <div className="dpms-field-row">
            <div className="dpms-field">
              <label htmlFor={assetPatientInput}>Patient UUID</label>
              <input
                id={assetPatientInput}
                type="text"
                required
                placeholder="0f0db461-..."
                value={sharePatientId}
                onChange={(e) => setSharePatientId(e.target.value)}
              />
            </div>
            <div className="dpms-field">
              <label>Record Type</label>
              <select
                value={recordType}
                onChange={(e) =>
                  setRecordType(e.target.value as 'IRD_RECEIPT_PDF' | 'RX_PDF' | 'CONSENT_PDF' | 'SHARED_IMAGE')
                }
              >
                <option value="IRD_RECEIPT_PDF">IRD Receipt PDF</option>
                <option value="RX_PDF">Prescription PDF</option>
                <option value="CONSENT_PDF">Signed Consent PDF</option>
                <option value="SHARED_IMAGE">Clinician-Shared X-Ray / Image</option>
              </select>
            </div>
            <div className="dpms-field">
              <label htmlFor={recordTitleInput}>Document Title</label>
              <input
                id={recordTitleInput}
                type="text"
                required
                placeholder="IRD Receipt #2083-001"
                value={recordTitle}
                onChange={(e) => setRecordTitle(e.target.value)}
              />
            </div>
          </div>

          <div className="dpms-field-row">
            <div className="dpms-field">
              <label htmlFor={assetFileInput}>Optional File Attachment (PDF, PNG, JPEG, WebP)</label>
              <input
                id={assetFileInput}
                type="file"
                accept="application/pdf,image/png,image/jpeg,image/webp"
                onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              />
            </div>
            <div className="dpms-field">
              <label>
                <input
                  type="checkbox"
                  checked={sharedWithPatient}
                  onChange={(e) => setSharedWithPatient(e.target.checked)}
                />{' '}
                Shared with Patient in Portal
              </label>
            </div>
            <div className="dpms-field dpms-field-action">
              <button
                type="submit"
                className="dpms-btn-primary"
                disabled={!accessToken || !portalEnabled || !canManageGrants || !isOnline || busy}
              >
                Upload &amp; Publish Record
              </button>
            </div>
          </div>
        </form>
      </article>
    </div>
  );
}
