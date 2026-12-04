import { FormEvent, useEffect, useId, useState } from 'react';
import { ApiClientError, TenantSettingsState, clinicApi } from '../api/client';

interface TaxPrintAlignmentCardProps {
  accessToken: string | null;
  canEdit: boolean;
  isOnline: boolean;
  initialSettings: TenantSettingsState | null;
  onSaved: (next: TenantSettingsState) => void;
}

/**
 * Nepal IRD PAN/VAT Tax Profile & Pre-Printed Rx Letterhead Alignment Card (US-P0-009 / #14).
 * - Synchronizes cleanly whenever authoritative tenant settings load from the server while protecting
 *   dirty unsaved user edits from silent overwrite.
 * - Disables submission until real server settings have loaded so placeholder defaults can never
 *   overwrite a tenant's legal name, PAN/VAT identifier, or tax mode.
 */
export function TaxPrintAlignmentCard({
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

  const [legalName, setLegalName] = useState(initialSettings?.taxProfile.legalName ?? '');
  const [taxIdentifier, setTaxIdentifier] = useState(initialSettings?.taxProfile.taxIdentifier ?? '');
  const [taxMode, setTaxMode] = useState<'PAN_EXEMPT' | 'VAT_13_PCT'>(
    initialSettings?.taxProfile.taxMode ?? 'PAN_EXEMPT',
  );
  const [receiptPaperSize, setReceiptPaperSize] = useState<'80MM_THERMAL' | 'A5_HALF_SHEET'>(
    initialSettings?.printLayout.receiptPaperSize ?? '80MM_THERMAL',
  );
  const [rxPrintMode, setRxPrintMode] = useState<'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY'>(
    initialSettings?.printLayout.rxPrintMode ?? 'FULL_BRANDED_HEADER',
  );
  const [topMarginMm, setTopMarginMm] = useState(initialSettings?.printLayout.letterheadTopMarginMm ?? 38);
  const [bottomMarginMm, setBottomMarginMm] = useState(
    initialSettings?.printLayout.letterheadBottomMarginMm ?? 22,
  );
  const [smsSenderId, setSmsSenderId] = useState(initialSettings?.settings.smsSenderId ?? '');
  const [replyToEmail, setReplyToEmail] = useState(initialSettings?.settings.replyToEmail ?? '');

  const [isDirty, setIsDirty] = useState(false);
  const [loadedVersion, setLoadedVersion] = useState<number | null>(
    initialSettings ? initialSettings.settingsVersion : null,
  );
  const [staleServerNotice, setStaleServerNotice] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const applyServerSettings = (s: TenantSettingsState) => {
    setLegalName(s.taxProfile.legalName || '');
    setTaxIdentifier(s.taxProfile.taxIdentifier || '');
    setTaxMode(s.taxProfile.taxMode);
    setReceiptPaperSize(s.printLayout.receiptPaperSize);
    setRxPrintMode(s.printLayout.rxPrintMode);
    setTopMarginMm(s.printLayout.letterheadTopMarginMm);
    setBottomMarginMm(s.printLayout.letterheadBottomMarginMm);
    setSmsSenderId(s.settings.smsSenderId || '');
    setReplyToEmail(s.settings.replyToEmail || '');
    setLoadedVersion(s.settingsVersion);
    setIsDirty(false);
    setStaleServerNotice(false);
  };

  useEffect(() => {
    if (!initialSettings) {
      setLoadedVersion(null);
      return;
    }
    if (!isDirty) {
      applyServerSettings(initialSettings);
    } else if (loadedVersion !== initialSettings.settingsVersion) {
      setStaleServerNotice(true);
    }
  }, [initialSettings, isDirty, loadedVersion]);

  const markDirty = <T,>(setter: (v: T) => void) => (value: T) => {
    setter(value);
    setIsDirty(true);
  };

  const settingsReady = initialSettings !== null;

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (!accessToken || !canEdit || !settingsReady) return;
    setError(null);
    setFeedback(null);
    setSaving(true);
    try {
      await clinicApi.updateTaxProfile(accessToken, {
        legalName: legalName.trim(),
        taxIdentifier: taxIdentifier.trim() || null,
        taxMode,
      });
      await clinicApi.updateSettings(accessToken, {
        receiptPaperSize,
        rxPrintMode,
        letterheadTopMarginMm: Number(topMarginMm),
        letterheadBottomMarginMm: Number(bottomMarginMm),
        smsSenderId: smsSenderId.trim() || undefined,
        replyToEmail: replyToEmail.trim() || undefined,
      });
      const latest = await clinicApi.fetchSettings(accessToken);
      onSaved(latest);
      applyServerSettings(latest);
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
          {staleServerNotice && initialSettings && (
            <button
              type="button"
              className="dpms-btn-secondary"
              onClick={() => applyServerSettings(initialSettings)}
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
              value={legalName}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setLegalName)(e.target.value)}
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
              value={taxIdentifier}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setTaxIdentifier)(e.target.value)}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={taxModeId}>Tax Mode (D01/D02 Gated)</label>
            <select
              id={taxModeId}
              value={taxMode}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setTaxMode)(e.target.value as 'PAN_EXEMPT' | 'VAT_13_PCT')}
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
              value={receiptPaperSize}
              disabled={!settingsReady}
              onChange={(e) =>
                markDirty(setReceiptPaperSize)(e.target.value as '80MM_THERMAL' | 'A5_HALF_SHEET')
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
              value={rxPrintMode}
              disabled={!settingsReady}
              onChange={(e) =>
                markDirty(setRxPrintMode)(
                  e.target.value as 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY',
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
              value={topMarginMm}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setTopMarginMm)(Number(e.target.value))}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={bottomMmId}>Bottom Letterhead Margin (mm)</label>
            <input
              id={bottomMmId}
              type="number"
              min={0}
              max={100}
              value={bottomMarginMm}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setBottomMarginMm)(Number(e.target.value))}
            />
          </div>
        </div>

        <div className="dpms-field-row">
          <div className="dpms-field">
            <label htmlFor={senderId}>SMS Sender ID (3–11 chars)</label>
            <input
              id={senderId}
              type="text"
              maxLength={11}
              value={smsSenderId}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setSmsSenderId)(e.target.value)}
            />
          </div>
          <div className="dpms-field">
            <label htmlFor={replyEmailId}>Clinic Reply-To Email</label>
            <input
              id={replyEmailId}
              type="email"
              placeholder="care@clinic.np"
              value={replyToEmail}
              disabled={!settingsReady}
              onChange={(e) => markDirty(setReplyToEmail)(e.target.value)}
            />
          </div>
          <div className="dpms-field dpms-field-action">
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

      <div
        className="dpms-alignment-preview"
        style={
          {
            '--rx-top-margin-mm': `${topMarginMm}mm`,
            '--rx-bottom-margin-mm': `${bottomMarginMm}mm`,
          } as React.CSSProperties
        }
      >
        <div className="dpms-align-band">
          Reserved Top Letterhead Zone ({topMarginMm} mm · {rxPrintMode})
        </div>
        <div className="dpms-align-body">
          <strong>Alignment Calibration Preview ({receiptPaperSize})</strong>
          <span>
            {legalName || 'Not loaded'} · PAN/VAT: {taxIdentifier || 'Not set'} · Mode: {taxMode} (
            {initialSettings?.taxProfile.taxProfileStatus || 'PENDING_D01_D02_APPROVAL'})
          </span>
        </div>
        <div className="dpms-align-band">Reserved Bottom Footer Zone ({bottomMarginMm} mm)</div>
      </div>
    </article>
  );
}
