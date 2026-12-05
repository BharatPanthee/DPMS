/**
 * Pure state-transition engine for `TaxPrintAlignmentCard` (US-P0-009 / #14).
 *
 * Guarantees:
 *  - Switching tenants or logging out (`tenantId` change or `initialSettings === null`)
 *    ALWAYS clears `isDirty`, `staleServerNotice`, `loadedVersion`, and field values so
 *    dirty edits from Tenant A can NEVER leak into or overwrite Tenant B.
 *  - Within the SAME tenant, dirty edits are preserved across background server refreshes
 *    and surfaced via `staleServerNotice = true`.
 */

export interface TaxSettingsSnapshot {
  settingsVersion: number;
  settings: {
    smsSenderId?: string;
    replyToEmail?: string;
  };
  taxProfile: {
    legalName: string;
    taxIdentifier: string | null;
    taxMode: 'PAN_EXEMPT' | 'VAT_13_PCT';
  };
  printLayout: {
    receiptPaperSize: '80MM_THERMAL' | 'A5_HALF_SHEET';
    rxPrintMode: 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY';
    letterheadTopMarginMm: number;
    letterheadBottomMarginMm: number;
  };
}

export interface TaxFormFields {
  legalName: string;
  taxIdentifier: string;
  taxMode: 'PAN_EXEMPT' | 'VAT_13_PCT';
  receiptPaperSize: '80MM_THERMAL' | 'A5_HALF_SHEET';
  rxPrintMode: 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY';
  topMarginMm: number;
  bottomMarginMm: number;
  smsSenderId: string;
  replyToEmail: string;
}

export interface TaxFormSyncState {
  tenantId: string | null;
  fields: TaxFormFields;
  isDirty: boolean;
  loadedVersion: number | null;
  staleServerNotice: boolean;
}

export function createEmptyTaxFormFields(): TaxFormFields {
  return {
    legalName: '',
    taxIdentifier: '',
    taxMode: 'PAN_EXEMPT',
    receiptPaperSize: '80MM_THERMAL',
    rxPrintMode: 'FULL_BRANDED_HEADER',
    topMarginMm: 38,
    bottomMarginMm: 22,
    smsSenderId: '',
    replyToEmail: '',
  };
}

export function fieldsFromServerSettings(s: TaxSettingsSnapshot): TaxFormFields {
  return {
    legalName: s.taxProfile.legalName || '',
    taxIdentifier: s.taxProfile.taxIdentifier || '',
    taxMode: s.taxProfile.taxMode,
    receiptPaperSize: s.printLayout.receiptPaperSize,
    rxPrintMode: s.printLayout.rxPrintMode,
    topMarginMm: s.printLayout.letterheadTopMarginMm,
    bottomMarginMm: s.printLayout.letterheadBottomMarginMm,
    smsSenderId: s.settings.smsSenderId || '',
    replyToEmail: s.settings.replyToEmail || '',
  };
}

export function createInitialTaxFormState(
  tenantId: string | null,
  initialSettings: TaxSettingsSnapshot | null,
): TaxFormSyncState {
  if (!tenantId || !initialSettings) {
    return {
      tenantId,
      fields: createEmptyTaxFormFields(),
      isDirty: false,
      loadedVersion: null,
      staleServerNotice: false,
    };
  }
  return {
    tenantId,
    fields: fieldsFromServerSettings(initialSettings),
    isDirty: false,
    loadedVersion: initialSettings.settingsVersion,
    staleServerNotice: false,
  };
}

export function editTaxFormFields(
  state: TaxFormSyncState,
  patch: Partial<TaxFormFields>,
): TaxFormSyncState {
  return {
    ...state,
    fields: { ...state.fields, ...patch },
    isDirty: true,
  };
}

export function syncTaxFormWithServer(
  prev: TaxFormSyncState,
  nextTenantId: string | null,
  nextSettings: TaxSettingsSnapshot | null,
): TaxFormSyncState {
  // Tenant switch or logout/clear -> hard reset dirty state & fields immediately
  if (nextTenantId !== prev.tenantId || !nextTenantId || !nextSettings) {
    return createInitialTaxFormState(nextTenantId, nextSettings);
  }

  // Same tenant, clean form -> hydrate directly from authoritative server settings
  if (!prev.isDirty) {
    return {
      tenantId: nextTenantId,
      fields: fieldsFromServerSettings(nextSettings),
      isDirty: false,
      loadedVersion: nextSettings.settingsVersion,
      staleServerNotice: false,
    };
  }

  // Same tenant, dirty form -> preserve local edits and flag if server version advanced
  return {
    ...prev,
    staleServerNotice: prev.loadedVersion !== nextSettings.settingsVersion,
  };
}
