import type { AppRole, TenantEntitlements } from '@dpms/shared';
import type { OfflineLeasePublicJwk, OfflineLeaseRecord, SyncCommandRecord } from '../offline/db';
import type { ServerSyncOutcome } from '../offline/syncQueue';

const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000/api/v1').replace(/\/+$/, '');

export interface ApiPrincipal {
  principalId: string;
  accountType: 'staff' | 'platform';
  tenantId: string | null;
  membershipId: string | null;
  sessionId: string;
  branchIds: string[];
  roles: AppRole[];
  mfaVerified: boolean;
}

export interface AuthSessionResponse {
  accessToken: string;
  expiresInSeconds: number;
  mfaVerified: boolean;
  mfaEnrollmentRequired: boolean;
  principal: ApiPrincipal;
}

export interface TenantBrandingState {
  settingsVersion: number;
  settings: {
    calendarPrimaryMode?: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL';
    opdPrefix?: string;
  };
  branding: {
    primaryColorHex: string;
  };
  resolvedLogo: {
    objectKey: string;
    mimeType: string;
    bytes: number;
    width: number;
    height: number;
    qualityWarning: 'LOW_RESOLUTION_FOR_PRINT' | null;
  } | null;
  signedLogoUrl: string | null;
  signedLogoExpiresAtUtc: string | null;
  storageUsedBytes: number;
  storageQuotaBytes: number;
  storageWarning: 'QUOTA_80_PERCENT' | 'QUOTA_95_PERCENT' | null;
}

export interface TenantUsageState {
  tenantId: string;
  billingPeriod: string;
  billingTimezone: 'Asia/Kathmandu';
  storage: {
    usedBytes: number;
    reservedBytes: number;
    quotaBytes: number;
    quotaGb: number;
    utilizationPct: number;
    warning: 'QUOTA_80_PERCENT' | 'QUOTA_95_PERCENT' | null;
  };
  sms: {
    usedSegments: number;
    reservedSegments: number;
    monthlyQuota: number;
    criticalReserveSegments: number;
    utilizationPct: number;
    warning: 'QUOTA_80_PERCENT' | 'QUOTA_95_PERCENT' | null;
  };
  unmeteredChannels: ReadonlyArray<'EMAIL' | 'WHATSAPP_DEEPLINK' | 'VIBER_DEEPLINK'>;
}

export interface TenantSettingsState {
  settingsVersion: number;
  settings: {
    opdPrefix?: string;
    calendarPrimaryMode?: 'BS_PRIMARY_DUAL' | 'AD_PRIMARY_DUAL';
    smsSenderId?: string;
    replyToEmail?: string;
    confirmReminderLeadHours?: number;
    unconfirmedAtRiskCutoffHours?: number;
  };
  taxProfile: {
    legalName: string;
    taxIdentifier: string | null;
    taxMode: 'PAN_EXEMPT' | 'VAT_13_PCT';
    taxProfileStatus: string;
    effectiveFromBsDate: string;
    effectiveFromAdDate: string;
    cbmsReportingStatus: 'NOT_REQUIRED' | 'SANDBOX' | 'PENDING_IRD_APPROVAL';
  };
  printLayout: {
    receiptPaperSize: '80MM_THERMAL' | 'A5_HALF_SHEET';
    rxPrintMode: 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY';
    rxPaperSize: 'A4' | 'A5';
    letterheadTopMarginMm: number;
    letterheadBottomMarginMm: number;
    cssVariables: {
      '--rx-top-margin-mm': string;
      '--rx-bottom-margin-mm': string;
    };
    source: 'BRANCH_OVERRIDE' | 'TENANT_DEFAULT';
  };
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

async function requestJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    accessToken?: string | null;
    csrf?: boolean;
    idempotencyKey?: string;
    workstationCredential?: string;
  } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (options.accessToken) {
    headers['Authorization'] = `Bearer ${options.accessToken}`;
  }
  if (options.csrf) {
    headers['X-DPMS-CSRF'] = '1';
  }
  if (options.idempotencyKey) {
    headers['X-Idempotency-Key'] = options.idempotencyKey;
  }
  if (options.workstationCredential) {
    headers['X-Workstation-Credential'] = options.workstationCredential;
  }

  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: options.method || 'GET',
    credentials: 'include',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const code = payload?.code || payload?.error?.code || 'REQUEST_FAILED';
    const message = payload?.message || payload?.error?.message || `HTTP ${res.status}`;
    const retryAfter = payload?.retryAfterSeconds ?? Number(res.headers.get('Retry-After') || 0);
    throw new ApiClientError(res.status, code, message, retryAfter > 0 ? retryAfter : undefined);
  }
  return (payload?.data ?? payload) as T;
}

export function resolveApiUrl(url: string | null): string | null {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  const origin = new URL(API_BASE_URL).origin;
  return `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
}

export const clinicApi = {
  loginStaff(input: {
    tenantSlug: string;
    email: string;
    password: string;
    totpCode?: string;
    recoveryCode?: string;
  }) {
    return requestJson<AuthSessionResponse>('/auth/staff/login', {
      method: 'POST',
      body: input,
    });
  },

  refreshSession() {
    return requestJson<AuthSessionResponse>('/auth/refresh', {
      method: 'POST',
      csrf: true,
    });
  },

  logoutSession(accessToken: string) {
    return requestJson<{ loggedOut: boolean }>('/auth/logout', {
      method: 'POST',
      accessToken,
      csrf: true,
    });
  },

  enrollMfa(accessToken: string) {
    return requestJson<{ secretBase32: string; otpauthUri: string }>('/auth/mfa/enroll', {
      method: 'POST',
      accessToken,
    });
  },

  verifyMfa(accessToken: string, totpCode: string) {
    return requestJson<{
      accessToken: string;
      expiresInSeconds: number;
      mfaVerified: boolean;
      recoveryCodes: string[];
      principal: ApiPrincipal;
    }>('/auth/mfa/verify', {
      method: 'POST',
      accessToken,
      body: { totpCode },
    });
  },

  fetchBranding(accessToken: string, branchId?: string) {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    return requestJson<TenantBrandingState>(`/tenant/branding${qs}`, {
      method: 'GET',
      accessToken,
    });
  },

  uploadBrandingLogo(
    accessToken: string,
    input: { base64Content: string; primaryColorHex?: string; branchId?: string; idempotencyKey: string },
  ) {
    return requestJson<TenantBrandingState & { qualityWarning: 'LOW_RESOLUTION_FOR_PRINT' | null }>(
      '/tenant/branding/logo',
      {
        method: 'POST',
        accessToken,
        idempotencyKey: input.idempotencyKey,
        body: {
          base64Content: input.base64Content,
          primaryColorHex: input.primaryColorHex,
          branchId: input.branchId,
        },
      },
    );
  },

  removeBrandingLogo(accessToken: string, branchId?: string) {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    return requestJson<{ settingsVersion: number }>(`/tenant/branding/logo${qs}`, {
      method: 'DELETE',
      accessToken,
    });
  },

  fetchEntitlements(accessToken: string) {
    return requestJson<TenantEntitlements>('/tenant/entitlements', {
      method: 'GET',
      accessToken,
    });
  },

  fetchUsage(accessToken: string) {
    return requestJson<TenantUsageState>('/tenant/usage', {
      method: 'GET',
      accessToken,
    });
  },

  fetchSettings(accessToken: string, branchId?: string) {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    return requestJson<TenantSettingsState>(`/tenant/settings${qs}`, {
      method: 'GET',
      accessToken,
    });
  },

  updateTaxProfile(
    accessToken: string,
    input: {
      legalName: string;
      taxIdentifier?: string | null;
      taxMode: 'PAN_EXEMPT' | 'VAT_13_PCT';
      effectiveFromBsDate?: string;
    },
  ) {
    return requestJson<{ settingsVersion: number; taxProfile: TenantSettingsState['taxProfile'] }>(
      '/tenant/tax-profile',
      {
        method: 'PATCH',
        accessToken,
        body: input,
      },
    );
  },

  updateSettings(
    accessToken: string,
    input: {
      receiptPaperSize?: '80MM_THERMAL' | 'A5_HALF_SHEET';
      rxPrintMode?: 'FULL_BRANDED_HEADER' | 'PREPRINTED_LETTERHEAD_OVERLAY';
      rxPaperSize?: 'A4' | 'A5';
      letterheadTopMarginMm?: number;
      letterheadBottomMarginMm?: number;
      smsSenderId?: string;
      replyToEmail?: string;
      confirmReminderLeadHours?: number;
      unconfirmedAtRiskCutoffHours?: number;
    },
  ) {
    return requestJson<{ settingsVersion: number }>('/tenant/settings', {
      method: 'PATCH',
      accessToken,
      body: input,
    });
  },

  fetchLeasePublicKey(accessToken: string) {
    return requestJson<{ publicKeyJwk: OfflineLeasePublicJwk }>('/offline/lease-public-key', {
      method: 'GET',
      accessToken,
    });
  },

  bindWorkstationDevice(
    accessToken: string,
    input: { branchId: string; deviceName: string; chairId?: string | null },
  ) {
    return requestJson<{
      deviceId: string;
      branchId: string;
      deviceName: string;
      expiresAtUtc: string;
      deviceCredential: string;
      leasePublicKeyJwk: OfflineLeasePublicJwk;
    }>('/offline/devices', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  issueOfflineLease(
    accessToken: string,
    input: { branchId: string; deviceId: string; deviceCredential: string; ttlHours?: number },
  ) {
    return requestJson<OfflineLeaseRecord>('/offline/leases', {
      method: 'POST',
      accessToken,
      workstationCredential: input.deviceCredential,
      body: {
        branchId: input.branchId,
        deviceId: input.deviceId,
        ttlHours: input.ttlHours,
      },
    });
  },

  async replayOfflineCommand(
    accessToken: string,
    command: SyncCommandRecord,
    fallbackLease: OfflineLeaseRecord | null,
  ): Promise<ServerSyncOutcome> {
    const leaseId = command.leaseId || fallbackLease?.leaseId;
    const serverSignature = command.leaseSignature || fallbackLease?.serverSignature;
    if (!leaseId || !serverSignature) {
      return {
        status: 'AUTH_REQUIRED',
        reason: 'OFFLINE_LEASE_REQUIRED: A valid server-signed offline lease is required to replay this command.',
      };
    }

    try {
      const ack = await requestJson<{
        status: 'APPLIED' | 'ALREADY_APPLIED' | 'CONFLICT' | 'REVIEW_REQUIRED';
        serverVersion?: number;
        reason?: string;
      }>('/offline/commands/replay', {
        method: 'POST',
        accessToken,
        idempotencyKey: command.mutationUuid,
        body: {
          mutationUuid: command.mutationUuid,
          branchId: command.branchId,
          deviceId: command.deviceId,
          originalAuthorId: command.originalAuthorId,
          entityType: command.entityType,
          entityId: command.entityId,
          baseVersion: command.baseVersion,
          operation: command.operation,
          schemaVersion: command.schemaVersion,
          payloadJson: command.payloadJson,
          observedAtLocalIso: command.observedAtLocalIso,
          lease: {
            leaseId,
            serverSignature,
          },
        },
      });
      if (ack.status === 'APPLIED' || ack.status === 'ALREADY_APPLIED') {
        return { status: ack.status, serverVersion: ack.serverVersion };
      }
      if (ack.status === 'REVIEW_REQUIRED') {
        return { status: 'REVIEW_REQUIRED', reason: ack.reason || 'Clinician review required.' };
      }
      return {
        status: 'CONFLICT',
        reason: ack.reason || 'Server conflict detected.',
        serverVersion: ack.serverVersion,
      };
    } catch (err) {
      if (err instanceof ApiClientError) {
        if (err.status === 401) {
          return { status: 'AUTH_REQUIRED', reason: `${err.code}: ${err.message}` };
        }
        if (err.status === 409 || err.status === 400) {
          return { status: 'CONFLICT', reason: `${err.code}: ${err.message}` };
        }
        if (err.status === 403) {
          return { status: 'REVIEW_REQUIRED', reason: `${err.code}: ${err.message}` };
        }
      }
      return {
        status: 'RETRYABLE',
        reason: err instanceof Error ? err.message : 'Network error during offline replay.',
      };
    }
  },
};
