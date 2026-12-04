import { useId, useState } from 'react';
import {
  BS_DATASET_METADATA,
  BS_MONTH_NAMES_EN,
  BS_MONTH_NAMES_NE,
  UnsupportedBsDateError,
  adToBs,
  addMonthsWithClamp,
  bsToAd,
  formatDualDate,
  getNepalFiscalYearBs,
  isBaisakhFirst,
} from '@dpms/bs-calendar';

export interface BsAdDatePickerProps {
  valueAd: string;
  onChangeAd: (nextAd: string) => void;
  primaryMode: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL';
  label?: string;
}

/**
 * Dual Bikram Sambat (BS) <-> Gregorian (AD) Date Input & Display Control (US-P0-010 / FR-PLAT-04).
 * Uses date-only YYYY-MM-DD strings (never midnight UTC) and surfaces explicit UnsupportedBsDateError feedback.
 */
export function BsAdDatePicker({
  valueAd,
  onChangeAd,
  primaryMode,
  label = 'Clinic Date',
}: BsAdDatePickerProps) {
  const bsInputId = useId();
  const adInputId = useId();

  let initialBs = '';
  try {
    initialBs = adToBs(valueAd);
  } catch {
    initialBs = '';
  }

  const [bsDraft, setBsDraft] = useState(initialBs);
  const [error, setError] = useState<string | null>(null);

  const handleAdChange = (nextAd: string) => {
    setError(null);
    if (!nextAd) return;
    try {
      const convertedBs = adToBs(nextAd);
      setBsDraft(convertedBs);
      onChangeAd(nextAd);
    } catch (err) {
      setError(err instanceof UnsupportedBsDateError ? err.message : 'Unsupported Gregorian date.');
    }
  };

  const handleBsChange = (nextBs: string) => {
    setBsDraft(nextBs);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextBs.trim())) {
      setError('Enter BS date as YYYY-MM-DD (e.g. 2083-04-01).');
      return;
    }
    try {
      const convertedAd = bsToAd(nextBs.trim());
      setError(null);
      onChangeAd(convertedAd);
    } catch (err) {
      setError(err instanceof UnsupportedBsDateError ? err.message : 'Invalid BS date.');
    }
  };

  let dualSummary: ReturnType<typeof formatDualDate> | null = null;
  let fiscalYear = 'N/A';
  let baisakhFirst = false;
  let recallBs: ReturnType<typeof addMonthsWithClamp> | null = null;
  let recallAd: ReturnType<typeof addMonthsWithClamp> | null = null;

  try {
    dualSummary = formatDualDate(valueAd, primaryMode);
    fiscalYear = getNepalFiscalYearBs(dualSummary.bsDate);
    baisakhFirst = isBaisakhFirst(dualSummary.bsDate);
    recallBs = addMonthsWithClamp(dualSummary.bsDate, 6, 'BS');
    recallAd = addMonthsWithClamp(valueAd, 6, 'AD');
  } catch {
    // Out of range handled by error state
  }

  const bsMonthIndex = dualSummary ? Number(dualSummary.bsDate.slice(5, 7)) - 1 : -1;

  const bsField = (
    <div className="dpms-field">
      <label htmlFor={bsInputId}>
        {label} (BS · YYYY-MM-DD)
        {primaryMode === 'BS_PRIMARY_DUAL' && <span className="dpms-tag">Primary</span>}
      </label>
      <input
        id={bsInputId}
        type="text"
        inputMode="numeric"
        placeholder="2083-04-01"
        value={bsDraft}
        onChange={(e) => handleBsChange(e.target.value)}
        aria-invalid={Boolean(error)}
      />
      <small className="dpms-help">
        Range: {BS_DATASET_METADATA.minBsDate} to {BS_DATASET_METADATA.maxBsDate}
        {bsMonthIndex >= 0
          ? ` · ${BS_MONTH_NAMES_EN[bsMonthIndex]} (${BS_MONTH_NAMES_NE[bsMonthIndex]})`
          : ''}
      </small>
    </div>
  );

  const adField = (
    <div className="dpms-field">
      <label htmlFor={adInputId}>
        {label} (AD · Gregorian)
        {primaryMode === 'AD_PRIMARY_DUAL' && <span className="dpms-tag">Primary</span>}
      </label>
      <input
        id={adInputId}
        type="date"
        min={BS_DATASET_METADATA.minAdDate}
        max={BS_DATASET_METADATA.maxAdDate}
        value={valueAd}
        onChange={(e) => handleAdChange(e.target.value)}
      />
      <small className="dpms-help">
        Range: {BS_DATASET_METADATA.minAdDate} to {BS_DATASET_METADATA.maxAdDate}
      </small>
    </div>
  );

  return (
    <div className="dpms-date-picker">
      <div className="dpms-field-row">
        {primaryMode === 'BS_PRIMARY_DUAL' ? (
          <>
            {bsField}
            {adField}
          </>
        ) : (
          <>
            {adField}
            {bsField}
          </>
        )}
      </div>

      {error && (
        <p className="dpms-alert dpms-alert-error" role="alert">
          {error}
        </p>
      )}

      {dualSummary && (
        <div className="dpms-date-meta">
          <div>
            <strong>Display:</strong> {dualSummary.primary} · <span>{dualSummary.secondary}</span>
          </div>
          <div>
            <strong>Nepal FY:</strong> {fiscalYear}
            {baisakhFirst && <span className="dpms-tag">Baisakh 1 Rollover</span>}
          </div>
          {recallBs && recallAd && (
            <div>
              <strong>6-Month Recall:</strong> {recallBs.resultDate} BS
              {recallBs.clamped ? ' (clamped)' : ''} · {recallAd.resultDate} AD
              {recallAd.clamped ? ' (clamped)' : ''}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
