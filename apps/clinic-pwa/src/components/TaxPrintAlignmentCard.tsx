import { FormEvent, useEffect, useId, useState } from 'react';
import { ApiClientError, TenantSettingsState, clinicApi } from '../api/client';
import {
  createInitialTaxFormState,
  editTaxFormFields,
  syncTaxFormWithServer,
} from './taxFormState';

interface TaxPrintAlignmentCardProps {
  tenantId: string | null;
  accessToken: string | null;
  canEdit: boolean;
  isOnline: boolean;
  initialSettings: TenantSettingsState | null;
  onSaved: (next: TenantSettingsState) => void;
}

/**
 * Nepal IRD PAN/VAT Tax Profile & Pre-Printed Rx Letterhead Alignment Card (US-P0-009 / #14).
 * - Synchronizes cleanly whenever authoritative tenant settings load from the server while protecting
 *   dirty unsaved user edits within the SAME tenant.
 * - Immediately resets dirty flags and form values on logout or tenant switch so dirty edits from
 *   Tenant A can NEVER leak into Tenant B.
 * - Disables submission until real server settings have loaded.
 */
export function TaxPrintAlignmentCard({
  tenantId,
  accessToken,
  canEdit,
  isOnline,
  initialSettings,
  onSaved,
}: TaxPrintAlignmentCardProps) {
  const legalNameId = useId();
  const panId = useId();
  const taxModeId = useId();
  const receiptSizeId = useId();
  const rxModeId = useId();
  const topMmId = useId();
  const bottomMmId = useId();
  const senderId = useId();
  const replyEmailId = useId();

  const [formState, setFormState] = useState(() =>
    createInitialTaxFormState(tenantId, initialSettings),
  );
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setFormState((prev) => {
      const tenantChangedOrCleared = prev.tenantId !== tenantId || !tenantId || !initialSettings;
      if (tenantChangedOrCleared) {
        setFeedback(null);
        setError(null);
      }
      return syncTaxFormWithServer(prev, tenantId, initialSettings);
    });
  }, [tenantId, initialSettings]);

  const { fields, staleServerNotice } = formState;
  const settingsReady = Boolean(tenantId && initialSettings !== null);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !canEdit || !settingsReady || !tenantId) return;
    setError(null);
    setFeedback(null);
    setSaving(true);
    try {
      await clinicApi.updateTaxProfile(accessToken, {
        legalName: fields.legalName.trim(),
        taxIdentifier: fields.taxIdentifier.trim() || null,
        taxMode: fields.taxMode,
      });
      await clinicApi.updateSettings(accessToken, {
        receiptPaperSize: fields.receiptPaperSize,
        rxPrintMode: fields.rxPrintMode,
        letterheadTopMarginMm: Number(fields.topMarginMm),
        letterheadBottomMarginMm: Number(fields.bottomMarginMm),
        smsSenderId: fields.smsSenderId.trim() || undefined,
        replyToEmail: fields.replyToEmail.trim() || undefined,
      });
      const latest = await clinicApi.fetchSettings(accessToken);
      onSaved(latest);
      setFormState(createInitialTaxFormState(tenantId, latest));
      setFeedback(
        `Saved IRD tax & print config (settings v${latest.settingsVersion}, tax status: ${latest.taxProfile.taxProfileStatus}).`,
      );
    } catch (err) {
      setError(err instanceof ApiClientError ? `${err.code}: ${err.message}` : 'Failed to save tax & print config.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <article className="dpms-card dpms-card-wide">
      <div className="dpms-card-head">
        <h2>Nepal IRD Tax Profile, Receipt Size & Rx Letterhead Margins (US-P0-009)</h2>
        <div className="dpms-btn-row">
          {staleServerNotice && initialSettings && tenantId && (
            <button
              type="button"
              className="dpms-btn-secondary"
              onClick={() => setFormState(createInitialTaxFormState(tenantId, initialSettings))}
            >
              Reload Server Values (v{initialSettings.settingsVersion})
            </button>
          )}
          <button type="button" className="dpms-btn-secondary" onClick={() => window.print()}>
            Print Alignment Test Page
          </button>
        </div>
      </div>

      {!settingsReady && (
        <p className="dpms-alert dpms-alert-warn" role="status">
          Sign in as Clinic Owner (with MFA) to load authoritative tenant tax & print settings before editing.
        </p>
      )}
      {staleServerNotice && (
        <p className="dpms-alert dpms-alert-warn" role="status">
          Newer tenant settings loaded from server; your unsaved edits were preserved. Click “Reload Server Values” to discard local edits.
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

      <form className="dpms-stack" onSubmit={handleSave}>
        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={legalNameId}>Legal Entity Name</label>
            <input
              id={legalNameId}
              type="text"
              placeholder="Loaded from tenant legal entity…"
              value={fields.legalName}
              disabled={!settingsReady}
              onChange={(e) => setFormState((prev) => editTaxFormFields(prev, { legalName: e.target.value }))}
              required
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={panId}>Nepal PAN / VAT Number (9 digits)</label>
            <input
              id={panId}
              type="text"
              inputMode="numeric"
              pattern="\d{9}"
              maxLength={9}
              placeholder="301234567"
              value={fields.taxIdentifier}
              disabled={!settingsReady}
              onChange={(e) => setFormState((prev) => editTaxFormFields(prev, { taxIdentifier: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={taxModeId}>Tax Mode (D01/D02 Gated)</label>
            <select
              id={taxModeId}
              value={fields.taxMode}
              disabled={!settingsReady}
              onChange={(e) =>
                setFormState((prev) =>
                  editTaxFormFields(prev, { taxMode: e.target.value as 'PAN_EXEMPT' | 'VAT_13_PCT' }),
                )
              }
            >
              <option value="PAN_EXEMPT">PAN_EXEMPT (Healthcare / Non-VAT)</option>
              <option value="VAT_13_PCT">VAT_13_PCT (13% Nepal VAT)</option>
            </select>
          </div>
        </div>

        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={receiptSizeId}>Receipt Paper Size</label>
            <select
              id={receiptSizeId}
              value={fields.receiptPaperSize}
              disabled={!settingsReady}
              onChange={(e) =>
                setFormState((prev) =>
                  editTaxFormFields(prev, {
                    receiptPaperSize: e.target.value as '80MM_THERMAL' | 'A5_HALF_SHEET',
                  }),
                )
              }
            >
              <option value="80MM_THERMAL">80mm Thermal POS</option>
              <option value="A5_HALF_SHEET">A5 Half-Sheet Laser/Inkjet</option>
            </select>
          </div>
          <div className="dpms-field">
            <label htmlFor={rxModeId}>Rx Print Mode</label>
            <select
              id={rxModeId}
              value={fields.rxPrintMode}
              disabled={!settingsReady}
              onChange={(e) =>
                setFormState((prev) =>
                  editTaxFormFields(prev, {
                    rxPrintMode: e.target.value as 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY',
                  }),
                )
              }
            >
              <option value="FULL_BRANDED_HEADER">Full Branded Header</option>
              <option value="PREPRINTED_LETTERHEAD_OVERLAY">Pre-Printed Letterhead Overlay</option>
            </select>
          </div>
          <div className="dpms-field">
            <label htmlFor={topMmId}>Top Letterhead Margin (mm)</label>
            <input
              id={topMmId}
              type="number"
              min={0}
              max={100}
              value={fields.topMarginMm}
              disabled={!settingsReady}
              onChange={(e) => setFormState((prev) => editTaxFormFields(prev, { topMarginMm: Number(e.target.value) }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={bottomMmId}>Bottom Letterhead Margin (mm)</label>
            <input
              id={bottomMmId}
              type="number"
              min={0}
              max={100}
              value={fields.bottomMarginMm}
              disabled={!settingsReady}
              onChange={(e) =>
                setFormState((prev) => editTaxFormFields(prev, { bottomMarginMm: Number(e.target.value) }))
              }
            />
          </div>
        </div>

        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={senderId}>SMS Sender ID (Nepal Telecom)</label>
            <input
              id={senderId}
              type="text"
              maxLength={32}
              placeholder="SMILECARE"
              value={fields.smsSenderId}
              disabled={!settingsReady}
              onChange={(e) => setFormState((prev) => editTaxFormFields(prev, { smsSenderId: e.target.value }))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={replyEmailId}>Clinic Reply-To Email</label>
            <input
              id={replyEmailId}
              type="email"
              placeholder="care@clinic.np"
              value={fields.replyToEmail}
              disabled={!settingsReady}
              onChange={(e) => setFormState((prev) => editTaxFormFields(prev, { replyToEmail: e.target.value }))}
            />
          </div>
          <div className="dpms-field dpms-field-end">
            <button
              type="submit"
              className="dpms-btn-primary"
              disabled={!canEdit || !isOnline || !settingsReady || saving}
            >
              {saving ? 'Saving…' : 'Save Tax & Print Config'}
            </button>
          </div>
        </div>
      </form>

      {/* Pre-printed A4/A5 Rx Letterhead Visual Margin Preview */}
      <div
        className="dpms-letterhead-preview"
        style={{
          ['--rx-top-margin-mm' as string]: `${fields.topMarginMm}mm`,
          ['--rx-bottom-margin-mm' as string]: `${fields.bottomMarginMm}mm`,
        }}
      >
        <div className="dpms-letterhead-band">
          Reserved Top Margin: <strong>{fields.topMarginMm} mm</strong> ({fields.rxPrintMode})
        </div>
        <div className="dpms-letterhead-body">
          <strong>{fields.legalName || 'Clinic Legal Entity (Not Loaded)'}</strong> ·{' '}
          {fields.taxMode === 'VAT_13_PCT' ? `VAT 13% (${fields.taxIdentifier || 'Pending 9-digit VAT'})` : `PAN Exempt (${fields.taxIdentifier || 'Optional PAN'})`}
          <p>Rx Body Overlay Calibration Zone · Receipt mode: {fields.receiptPaperSize}</p>
        </div>
        <div className="dpms-letterhead-band">
          Reserved Bottom Margin: <strong>{fields.bottomMarginMm} mm</strong>
        </div>
      </div>
    </article>
  );
}
