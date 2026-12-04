/**
 * DPMS V4.1 Shared Domain Contracts, Entitlements, RBAC, FDI Domain & Money Primitives.
 * Authoritative source: docs/v4.1/FRD.md, FINANCIAL-MODEL.md, SECURITY-AND-OFFLINE.md
 */

export const FEATURE_FLAGS = [
  'FEAT_CORE_PMS_5WAY_LOOKUP',
  'FEAT_2WAY_VISIT_CONFIRM',
  'FEAT_PARALLEL_EMAIL_ENGINE',
  'FEAT_WALL_QR_SELF_CHECKIN',
  'FEAT_CLIENT_PATIENT_PORTAL',
  'FEAT_RVG_FOLDER_BRIDGE',
  'FEAT_EXTERNAL_LAB_PORTAL',
  'FEAT_SPECIALIST_COMMISSIONS',
  'FEAT_FIFO_INVENTORY_PO_GRN',
  'FEAT_DYNAMIC_QR_WEBHOOKS',
  'FEAT_MULTI_BRANCH_ROLLUP',
] as const;

export type FeatureFlagKey = (typeof FEATURE_FLAGS)[number];

export const LICENSE_STATUSES = [
  'ACTIVE',
  'GRACE',
  'RESTRICTED',
  'SUSPENDED_SECURITY',
  'CLOSED',
] as const;

export type LicenseStatus = (typeof LICENSE_STATUSES)[number];

/**
 * FR-PLAT-03: Feature access separates new work, in-progress completion,
 * historical read/export, and inbound financial reconciliation.
 */
export const ENTITLEMENT_ACTION_CLASSES = [
  'NEW_WORK',
  'IN_PROGRESS_COMPLETION',
  'HISTORICAL_READ_EXPORT',
  'INBOUND_RECONCILIATION',
] as const;

export type EntitlementActionClass = (typeof ENTITLEMENT_ACTION_CLASSES)[number];

export const STAFF_ROLES = [
  'CLINIC_OWNER_ADMIN',
  'DENTIST_SPECIALIST',
  'HYGIENIST',
  'RECEPTIONIST',
] as const;

export type StaffRole = (typeof STAFF_ROLES)[number];

export const ALL_ROLES = [
  'SAAS_SUPER_ADMIN',
  ...STAFF_ROLES,
  'PATIENT_PORTAL',
  'EXTERNAL_LAB_PARTNER',
] as const;

export type AppRole = (typeof ALL_ROLES)[number];

export interface TenantEntitlements {
  tenantId: string;
  licenseStatus: LicenseStatus;
  licenseVersion: number;
  maxActiveUsers: number;
  roleSeatLimits: Partial<Record<StaffRole, number>> | null;
  maxBranches: number;
  maxDentalChairs: number;
  maxExternalLabPartners: number;
  storageQuotaGb: number;
  monthlySmsCredits: number;
  featureFlags: Partial<Record<FeatureFlagKey, boolean>>;
}

export interface EntitlementDecision {
  allowed: boolean;
  code?: 'LICENSE_MISSING' | 'LICENSE_SUSPENDED_SECURITY' | 'LICENSE_RESTRICTED' | 'FEATURE_DISABLED';
  reason?: string;
}

/**
 * Deterministic entitlement evaluation per FR-PLAT-03:
 * - SUSPENDED_SECURITY prioritizes immediate access revocation over commercial continuity.
 * - CLOSED permits only authorized historical read/export (within retention policy).
 * - RESTRICTED blocks NEW_WORK while preserving in-progress completion, historical read, and inbound reconciliation.
 * - ACTIVE / GRACE allow full operations for enabled flags; disabled optional add-ons still allow
 *   HISTORICAL_READ_EXPORT and INBOUND_RECONCILIATION so disabling an add-on never strands history or late callbacks.
 */
export function evaluateEntitlement(
  entitlements: TenantEntitlements | null | undefined,
  requiredFlag: FeatureFlagKey,
  actionClass: EntitlementActionClass = 'NEW_WORK',
): EntitlementDecision {
  if (!entitlements) {
    return {
      allowed: false,
      code: 'LICENSE_MISSING',
      reason: 'Tenant license record is missing; access denied by default.',
    };
  }

  if (entitlements.licenseStatus === 'SUSPENDED_SECURITY') {
    return {
      allowed: false,
      code: 'LICENSE_SUSPENDED_SECURITY',
      reason: 'Tenant is suspended for security review; access revoked.',
    };
  }

  if (entitlements.licenseStatus === 'CLOSED') {
    if (actionClass === 'HISTORICAL_READ_EXPORT') {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: 'LICENSE_RESTRICTED',
      reason: 'Tenant is closed; only authorized historical read/export is permitted.',
    };
  }

  if (entitlements.licenseStatus === 'RESTRICTED' && actionClass === 'NEW_WORK') {
    return {
      allowed: false,
      code: 'LICENSE_RESTRICTED',
      reason: 'Tenant license is in RESTRICTED continuity mode; new work is blocked.',
    };
  }

  const flagEnabled = Boolean(entitlements.featureFlags[requiredFlag]);
  if (!flagEnabled) {
    if (
      actionClass === 'HISTORICAL_READ_EXPORT' ||
      actionClass === 'INBOUND_RECONCILIATION' ||
      actionClass === 'IN_PROGRESS_COMPLETION'
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: 'FEATURE_DISABLED',
      reason: `Feature ${requiredFlag} is not enabled for this clinic subscription.`,
    };
  }

  return { allowed: true };
}

/**
 * FR-CLI-03: Valid 52-tooth FDI domain (32 permanent + 20 primary).
 * Rejects invalid interval values such as 19, 20, 29, 49, 59.
 */
export const FDI_PERMANENT_TEETH: readonly number[] = [
  11, 12, 13, 14, 15, 16, 17, 18,
  21, 22, 23, 24, 25, 26, 27, 28,
  31, 32, 33, 34, 35, 36, 37, 38,
  41, 42, 43, 44, 45, 46, 47, 48,
] as const;

export const FDI_PRIMARY_TEETH: readonly number[] = [
  51, 52, 53, 54, 55,
  61, 62, 63, 64, 65,
  71, 72, 73, 74, 75,
  81, 82, 83, 84, 85,
] as const;

const FDI_VALID_SET = new Set<number>([...FDI_PERMANENT_TEETH, ...FDI_PRIMARY_TEETH]);

export function isValidFdiTooth(code: number): boolean {
  return Number.isInteger(code) && FDI_VALID_SET.has(code);
}

/**
 * FINANCIAL-MODEL.md §1: Integer paisa arithmetic at API boundary (1 NPR = 100 paisa).
 */
export function roundHalfUpPaisa(valueInPaisa: number): number {
  if (!Number.isFinite(valueInPaisa)) {
    throw new RangeError('Amount must be finite');
  }
  return valueInPaisa >= 0
    ? Math.floor(valueInPaisa + 0.5)
    : -Math.floor(-valueInPaisa + 0.5);
}

export function nprToPaisa(npr: string): number {
  const trimmed = npr.trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(trimmed)) {
    throw new RangeError(`Invalid NPR decimal string: "${npr}"`);
  }
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [whole, frac = ''] = unsigned.split('.');
  const paisa = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return negative ? -paisa : paisa;
}

export function paisaToNpr(paisa: number): string {
  if (!Number.isSafeInteger(paisa)) {
    throw new RangeError(`Paisa must be a safe integer, got ${paisa}`);
  }
  const negative = paisa < 0;
  const abs = Math.abs(paisa);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    request_id: string;
    details?: Record<string, unknown>;
  };
}
