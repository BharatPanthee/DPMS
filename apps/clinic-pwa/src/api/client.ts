import type { AppRole } from '@dpms/shared';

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
};
