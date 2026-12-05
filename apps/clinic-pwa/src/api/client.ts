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
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds?: number,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
    this.details = details;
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
    throw new ApiClientError(
      res.status,
      code,
      message,
      retryAfter > 0 ? retryAfter : undefined,
      payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined,
    );
  }
  return (payload?.data ?? payload) as T;
}

export function resolveApiUrl(url: string | null): string | null {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  const origin = new URL(API_BASE_URL).origin;
  return `${origin}${url.startsWith('/') ? '' : '/'}${url}`;
}

export interface PatientAgeSummaryDto {
  displayAgeYears: number;
  precision: 'EXACT' | 'ESTIMATED';
  displayLabel: string;
  estimatedBirthYearBs: number | null;
  currentBsYear: number;
  dentitionBracket: 'PRIMARY' | 'MIXED' | 'PERMANENT';
}

export interface PatientDuplicateCandidateDto {
  patientId: string;
  opdId: string;
  fullName: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
  age: PatientAgeSummaryDto;
  phonePrimary: string | null;
  email: string | null;
  tole: string | null;
  score: number;
  matchReasons: string[];
}

export interface PatientSearchHitDto {
  patientId: string;
  opdId: string;
  branchId: string;
  fullName: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
  age: PatientAgeSummaryDto;
  phonePrimary: string | null;
  email: string | null;
  noPhoneConfirmed: boolean;
  noEmailConfirmed: boolean;
  address: {
    province: string | null;
    district: string | null;
    municipality: string | null;
    wardNo: number | null;
    tole: string | null;
  };
  medicalHistoryStatus: 'UNKNOWN' | 'RECORDED';
  triageRedFlags: Record<string, unknown>;
  initialPainScore: number | null;
  lastVisitDateAd: string | null;
  score: number;
  matchMethods: string[];
  linkedVia?: {
    relationshipType: string;
    relatedPatientId: string;
    relatedOpdId: string;
    relatedFullName: string;
  };
}

export interface PatientDetailDto {
  patientId: string;
  opdId: string;
  branchId: string;
  fullName: string;
  gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
  dobAd: string | null;
  isAgeEstimated: boolean;
  age: PatientAgeSummaryDto;
  phonePrimary: string | null;
  email: string | null;
  noPhoneConfirmed: boolean;
  noEmailConfirmed: boolean;
  address: {
    province: string | null;
    district: string | null;
    municipality: string | null;
    wardNo: number | null;
    tole: string | null;
  };
  medicalHistoryStatus: 'UNKNOWN' | 'RECORDED';
  triageRedFlags: Record<string, unknown>;
  initialChiefComplaint: string | null;
  initialPainScore: number | null;
  contacts: Array<{
    id: string;
    type: string;
    value: string;
    isPrimary: boolean;
    isVerified: boolean;
  }>;
  identifiers: Array<{
    id: string;
    type: 'NATIONAL_ID' | 'CITIZENSHIP' | 'STUDENT_ID' | 'PASSPORT';
    value: string;
  }>;
  relationships: Array<{
    relationshipId: string;
    subjectPatientId: string;
    subjectOpdId: string;
    subjectFullName: string;
    relatedPatientId: string;
    relatedOpdId: string;
    relatedFullName: string;
    relationshipType: string;
    isFinancialResponsible: boolean;
    revokedAtUtc: string | null;
    revokedReason: string | null;
  }>;
  communicationAuthorizations: Array<{
    authorizationId: string;
    recipientPatientId: string;
    recipientOpdId: string;
    recipientFullName: string;
    relationshipId: string | null;
    allowedCategories: Array<'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS'>;
    allowedChannels: Array<'SMS' | 'EMAIL'>;
    revokedAtUtc: string | null;
  }>;
}

export type NotificationChannel = 'EMAIL' | 'SMS' | 'WHATSAPP_DEEPLINK' | 'VIBER_DEEPLINK';
export type NotificationDeliveryStatus =
  | 'QUEUED'
  | 'PROVIDER_ACCEPTED'
  | 'DELIVERED'
  | 'FAILED'
  | 'BOUNCED'
  | 'SUPPRESSED'
  | 'MANUAL_SHARE'
  | 'UNKNOWN_OUTCOME';
export type NotificationTemplateKey =
  | 'APPOINTMENT_ACK'
  | 'APPOINTMENT_CONFIRMED'
  | 'APPOINTMENT_CANCELLED'
  | 'REMINDER_T24H'
  | 'CONSENT_SIGNED'
  | 'RX_ISSUED'
  | 'RECEIPT_ISSUED'
  | 'RECALL_6M'
  | 'OTP_VERIFICATION';

export interface NotificationDeliveryDto {
  deliveryId: string;
  intentId: string;
  patientId: string;
  patientName?: string;
  branchId: string;
  category: 'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS';
  templateKey: NotificationTemplateKey;
  locale: 'en' | 'ne';
  channel: NotificationChannel;
  status: NotificationDeliveryStatus;
  recipientPatientId: string | null;
  destinationNormalized: string | null;
  suppressionReason: string | null;
  providerName: string | null;
  providerMessageId: string | null;
  billableSegments: number;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAtUtc: string | null;
  lastError: string | null;
  deepLinkUrl: string | null;
  createdAtUtc: string;
  updatedAtUtc: string;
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

  searchPatients(
    accessToken: string,
    params: { q?: string; approxAge?: number; tole?: string; nationalId?: string; limit?: number },
  ) {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (typeof params.approxAge === 'number') qs.set('approxAge', String(params.approxAge));
    if (params.tole) qs.set('tole', params.tole);
    if (params.nationalId) qs.set('nationalId', params.nationalId);
    if (params.limit) qs.set('limit', String(params.limit));
    return requestJson<{ queryKind: string; results: PatientSearchHitDto[] }>(
      `/patients/search?${qs.toString()}`,
      { method: 'GET', accessToken },
    );
  },

  checkPatientDuplicates(
    accessToken: string,
    input: {
      fullName?: string;
      dobAd?: string | null;
      estimatedAgeValue?: number | null;
      estimatedAgeUnit?: 'YEARS' | 'MONTHS' | null;
      phonePrimary?: string | null;
      email?: string | null;
      tole?: string | null;
    },
  ) {
    return requestJson<{ candidates: PatientDuplicateCandidateDto[] }>('/patients/duplicate-check', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  registerPatient(
    accessToken: string,
    input: {
      branchId: string;
      fullName: string;
      gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
      dobAd?: string | null;
      estimatedAgeValue?: number | null;
      estimatedAgeUnit?: 'YEARS' | 'MONTHS' | null;
      phonePrimary?: string | null;
      email?: string | null;
      noPhoneConfirmed?: boolean;
      noEmailConfirmed?: boolean;
      province?: string | null;
      district?: string | null;
      municipality?: string | null;
      wardNo?: number | null;
      tole?: string | null;
      identifiers?: Array<{ type: 'NATIONAL_ID' | 'CITIZENSHIP' | 'STUDENT_ID' | 'PASSPORT'; value: string }>;
      medicalHistoryStatus?: 'UNKNOWN' | 'RECORDED';
      triageRedFlags?: {
        bp?: boolean;
        diabetes?: boolean;
        bloodThinners?: boolean;
        allergies?: boolean;
        pregnancy?: boolean;
      };
      chiefComplaint?: string | null;
      painScore?: number | null;
      duplicateReviewDecision?: 'NONE' | 'CONFIRMED_NEW_PATIENT';
      duplicateOverrideReason?: string | null;
    },
    idempotencyKey: string,
  ) {
    return requestJson<PatientDetailDto>('/patients', {
      method: 'POST',
      accessToken,
      idempotencyKey,
      body: input,
    });
  },

  getPatientDetail(accessToken: string, patientId: string) {
    return requestJson<PatientDetailDto>(`/patients/${encodeURIComponent(patientId)}`, {
      method: 'GET',
      accessToken,
    });
  },

  verifyPatientContact(accessToken: string, patientId: string, contactId: string) {
    return requestJson<{ contactId: string; isVerified: boolean; verifiedAtUtc: string }>(
      `/patients/${encodeURIComponent(patientId)}/contacts/${encodeURIComponent(contactId)}/verify`,
      { method: 'POST', accessToken },
    );
  },

  linkFamilyRelationship(
    accessToken: string,
    subjectPatientId: string,
    input: {
      relatedPatientId: string;
      relationshipType: 'PARENT' | 'CHILD' | 'SPOUSE' | 'GUARDIAN' | 'DEPENDENT' | 'SIBLING' | 'OTHER';
      isFinancialResponsible?: boolean;
      communicationAuthorization?: {
        allowedCategories: Array<'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS'>;
        allowedChannels?: Array<'SMS' | 'EMAIL'>;
      };
    },
  ) {
    return requestJson<{ relationshipId: string; authorizationId: string | null }>(
      `/patients/${encodeURIComponent(subjectPatientId)}/relationships`,
      { method: 'POST', accessToken, body: input },
    );
  },

  revokeFamilyRelationship(
    accessToken: string,
    patientId: string,
    relationshipId: string,
    reason: string,
  ) {
    return requestJson<{ relationshipId: string; revoked: boolean }>(
      `/patients/${encodeURIComponent(patientId)}/relationships/${encodeURIComponent(relationshipId)}/revoke`,
      { method: 'POST', accessToken, body: { reason } },
    );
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

  enqueueNotificationIntent(
    accessToken: string,
    input: {
      patientId: string;
      sourceEventType?: string;
      category: 'APPOINTMENT_REMINDERS' | 'BILLING_RECEIPTS' | 'CLINICAL_DOCUMENTS';
      templateKey: NotificationTemplateKey;
      locale: 'en' | 'ne';
      requestedChannels: NotificationChannel[];
      priorityClass?: 'CRITICAL_OTP' | 'STANDARD';
      payloadJson?: Record<string, unknown>;
      icsUid?: string | null;
      icsSequence?: number | null;
      dispatchImmediately?: boolean;
      idempotencyKey: string;
    },
  ) {
    const { idempotencyKey, ...body } = input;
    return requestJson<{
      intentId: string;
      replayed: boolean;
      deliveries: Array<{
        deliveryId: string;
        channel: NotificationChannel;
        status: NotificationDeliveryStatus;
        suppressionReason: string | null;
      }>;
      dispatchedResults?: Array<{
        deliveryId: string;
        channel: NotificationChannel;
        status: NotificationDeliveryStatus;
        deepLinkUrl?: string | null;
        suppressionReason?: string | null;
        billableSegments?: number;
      }>;
    }>('/notifications/intents', {
      method: 'POST',
      accessToken,
      idempotencyKey,
      body,
    });
  },

  listNotificationDeliveries(
    accessToken: string,
    filters?: { patientId?: string; status?: NotificationDeliveryStatus; channel?: NotificationChannel; limit?: number },
  ) {
    const params = new URLSearchParams();
    if (filters?.patientId) params.set('patientId', filters.patientId);
    if (filters?.status) params.set('status', filters.status);
    if (filters?.channel) params.set('channel', filters.channel);
    if (filters?.limit) params.set('limit', String(filters.limit));
    const qs = params.toString();
    return requestJson<{ deliveries: NotificationDeliveryDto[] }>(
      `/notifications/deliveries${qs ? `?${qs}` : ''}`,
      {
        method: 'GET',
        accessToken,
      },
    );
  },

  retryNotificationDelivery(accessToken: string, deliveryId: string, forceRetry = true) {
    return requestJson<{
      deliveryId: string;
      channel: NotificationChannel;
      status: NotificationDeliveryStatus;
      deepLinkUrl: string | null;
      suppressionReason: string | null;
    }>(`/notifications/deliveries/${encodeURIComponent(deliveryId)}/dispatch`, {
      method: 'POST',
      accessToken,
      body: { ignoreBackoff: true, forceRetry },
    });
  },

  reconcileNotificationDelivery(accessToken: string, deliveryId: string) {
    return requestJson<{
      deliveryId: string;
      channel: NotificationChannel;
      status: NotificationDeliveryStatus;
      reconciled: boolean;
    }>(`/notifications/deliveries/${encodeURIComponent(deliveryId)}/reconcile`, {
      method: 'POST',
      accessToken,
    });
  },

  // Wall QR Self-Check-In Standee, Staging Queue & Live Waiting Board (US-P1-006 / US-P1-007)
  rotateQrStandee(
    accessToken: string,
    input: { branchId: string; standeeTitle?: string; publicBaseUrl?: string },
  ) {
    return requestJson<{
      standeeId: string;
      publicCode: string;
      branchId: string;
      branchName: string;
      clinicName: string;
      standeeTitle: string;
      intakeUrl: string;
      printableHtml: string;
    }>('/qr-checkins/standee/rotate', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  fetchQrStandee(accessToken: string, branchId: string) {
    return requestJson<{
      standee: {
        standeeId: string;
        publicCode: string;
        branchId: string;
        branchName: string;
        clinicName: string;
        standeeTitle: string;
        intakeUrl: string;
        printableHtml: string;
      } | null;
    }>(`/qr-checkins/standee?branchId=${encodeURIComponent(branchId)}`, {
      method: 'GET',
      accessToken,
    });
  },

  fetchPublicQrStandee(publicCode: string) {
    return requestJson<{
      publicCode: string;
      clinicName: string;
      branchName: string;
      standeeTitle: string;
      requiresLogin: boolean;
    }>(`/public/qr/${encodeURIComponent(publicCode)}`, {
      method: 'GET',
    });
  },

  submitPublicQrCheckin(
    publicCode: string,
    input: {
      locale: 'en' | 'ne';
      fullName: string;
      gender: 'MALE' | 'FEMALE' | 'OTHER' | 'UNDISCLOSED';
      estimatedAgeValue: number;
      estimatedAgeUnit: 'YEARS' | 'MONTHS';
      phone?: string;
      email?: string;
      tole?: string;
      chiefComplaint?: string;
      painScore?: number | null;
    },
  ) {
    return requestJson<{
      stagingId: string;
      status: 'PENDING_REVIEW';
      confirmationMessage: string;
    }>(`/public/qr/${encodeURIComponent(publicCode)}/submit`, {
      method: 'POST',
      body: input,
    });
  },

  listQrStagingQueue(accessToken: string, branchId?: string) {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    return requestJson<{
      unreadCount: number;
      items: Array<{
        stagingId: string;
        branchId: string;
        status: string;
        locale: 'en' | 'ne';
        fullName: string;
        gender: string;
        estimatedAgeValue: number | null;
        phone: string | null;
        email: string | null;
        tole: string | null;
        chiefComplaint: string | null;
        painScore: number | null;
        duplicateCandidates: Array<{
          patientId: string;
          opdId: string;
          fullName: string;
          score: number;
          matchReasons: string[];
        }>;
      }>;
    }>(`/qr-checkins/staging${qs}`, {
      method: 'GET',
      accessToken,
    });
  },

  approveQrStaging(
    accessToken: string,
    stagingId: string,
    input: { action: 'APPROVE_NEW' | 'MATCH_EXISTING'; existingPatientId?: string; reason?: string },
  ) {
    return requestJson<{
      stagingId: string;
      status: string;
      patientId: string;
      arrivalId: string;
      tokenNumber: number;
      tokenDisplay: string;
      stage: string;
      priorityFlag: boolean;
      alreadyApproved: boolean;
    }>(`/qr-checkins/staging/${encodeURIComponent(stagingId)}/approve`, {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  rejectQrStaging(accessToken: string, stagingId: string, reason: string) {
    return requestJson<{ stagingId: string; status: string }>(
      `/qr-checkins/staging/${encodeURIComponent(stagingId)}/reject`,
      {
        method: 'POST',
        accessToken,
        body: { reason },
      },
    );
  },

  listWaitingBoard(accessToken: string, branchId?: string) {
    const qs = branchId ? `?branchId=${encodeURIComponent(branchId)}` : '';
    return requestJson<{
      businessDateAd: string;
      arrivals: Array<{
        arrivalId: string;
        branchId: string;
        patientId: string;
        opdId: string;
        patientName: string;
        tokenNumber: number;
        tokenDisplay: string;
        stage: string;
        priorityFlag: boolean;
        priorityReason: string | null;
        painScore: number | null;
      }>;
    }>(`/qr-checkins/arrivals${qs}`, {
      method: 'GET',
      accessToken,
    });
  },

  transitionArrivalStage(accessToken: string, arrivalId: string, nextStage: string) {
    return requestJson<{ arrivalId: string; stage: string }>(
      `/qr-checkins/arrivals/${encodeURIComponent(arrivalId)}/stage`,
      {
        method: 'PATCH',
        accessToken,
        body: { nextStage },
      },
    );
  },

  // Patient Portal Staff Grants & Patient OTP Self-Service (US-P1-010 / US-P1-011)
  grantPortalAccess(
    accessToken: string,
    input: {
      patientId: string;
      primaryChannel: 'SMS' | 'EMAIL';
      contactValue: string;
      grantBasis: 'SELF' | 'GUARDIAN' | 'DELEGATE';
      allowedScopes: Array<'PROFILE_VIEW' | 'APPOINTMENTS' | 'FINANCE_RECEIPTS' | 'CLINICAL_DOCUMENTS' | 'SHARED_IMAGING'>;
      evidenceReference: string;
    },
  ) {
    return requestJson<{
      grantId: string;
      portalAccountId: string;
      patientId: string;
      grantBasis: string;
      allowedScopes: string[];
    }>('/portal/staff/grants', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  uploadPatientAsset(
    accessToken: string,
    input: {
      patientId: string;
      mimeType: 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/webp';
      base64Content: string;
    },
  ) {
    return requestJson<{
      assetId: string;
      patientId: string;
      branchId: string;
      mimeType: string;
      sizeBytes: number;
      sha256Hex: string;
      storageUsedBytes: number;
    }>('/portal/staff/assets', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  publishSharedRecord(
    accessToken: string,
    input: {
      patientId: string;
      recordType: 'CONSENT_PDF' | 'RX_PDF' | 'IRD_RECEIPT_PDF' | 'SHARED_IMAGE';
      title: string;
      sharedWithPatient: boolean;
      assetId?: string | null;
    },
  ) {
    return requestJson<{
      recordId: string;
      patientId: string;
      recordType: string;
      title: string;
      sharedWithPatient: boolean;
    }>('/portal/staff/shared-records', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  requestPortalEmailChange(
    portalAccessToken: string,
    input: { patientId: string; newEmail: string; locale?: 'en' | 'ne' },
  ) {
    return requestJson<{ challengeSent: boolean; expiresInSeconds: number }>('/portal/me/contact-change/request', {
      method: 'POST',
      accessToken: portalAccessToken,
      body: input,
    });
  },

  confirmPortalEmailChange(
    portalAccessToken: string,
    input: { patientId: string; newEmail: string; otpCode: string },
  ) {
    return requestJson<{ patientId: string; email: string; verified: boolean; grantsUnchanged: boolean }>(
      '/portal/me/contact-change/confirm',
      {
        method: 'POST',
        accessToken: portalAccessToken,
        body: input,
      },
    );
  },

  requestPortalOtp(
    tenantSlug: string,
    input: { channel: 'SMS' | 'EMAIL'; contactValue: string; locale: 'en' | 'ne' },
  ) {
    return requestJson<{ accepted: boolean; expiresInSeconds: number; message: string }>(
      `/public/portal/${encodeURIComponent(tenantSlug)}/otp/request`,
      {
        method: 'POST',
        body: input,
      },
    );
  },

  verifyPortalOtp(
    tenantSlug: string,
    input: { channel: 'SMS' | 'EMAIL'; contactValue: string; otpCode: string },
  ) {
    return requestJson<{
      accessToken: string;
      expiresInSeconds: number;
      portalAccountId: string;
      role: 'PATIENT_PORTAL';
    }>(`/public/portal/${encodeURIComponent(tenantSlug)}/otp/verify`, {
      method: 'POST',
      body: input,
    });
  },

  listPortalProfiles(portalAccessToken: string) {
    return requestJson<{
      profiles: Array<{
        patientId: string;
        opdId: string;
        fullName: string;
        gender: string;
        ageLabel: string;
        grantBasis: string;
        allowedScopes: string[];
      }>;
    }>('/portal/me/profiles', {
      method: 'GET',
      accessToken: portalAccessToken,
    });
  },

  getPortalPatientOverview(portalAccessToken: string, patientId: string) {
    return requestJson<{
      patient: {
        patientId: string;
        opdId: string;
        fullName: string;
        ageLabel: string;
        primaryPhone: string | null;
        primaryEmail: string | null;
        canEditOwnEmail: boolean;
      };
      grantedScopes: string[];
      moduleAvailability: {
        arrivalsAndCheckins: boolean;
        sharedDocumentsAndImaging: boolean;
        schedulingCalendar: boolean;
        treatmentPlansAndInstallments: boolean;
      };
      arrivals: Array<{ arrivalId: string; businessDateAd: string; tokenDisplay: string; stage: string }>;
      sharedDocuments: Array<{
        recordId: string;
        recordType: string;
        title: string;
        printCount: number;
      }>;
    }>(`/portal/patients/${encodeURIComponent(patientId)}/overview`, {
      method: 'GET',
      accessToken: portalAccessToken,
    });
  },

  downloadPortalDocument(portalAccessToken: string, patientId: string, recordId: string) {
    return requestJson<{
      issuanceId: string;
      title: string;
      printCount: number;
      watermarkLabel: 'ORIGINAL' | 'COPY OF ORIGINAL';
      signedUrl: string | null;
      signedUrlExpiresInSeconds: number | null;
    }>(`/portal/patients/${encodeURIComponent(patientId)}/documents/${encodeURIComponent(recordId)}/download`, {
      method: 'POST',
      accessToken: portalAccessToken,
    });
  },

  // =========================================================================
  // SaaS Platform Super-Admin Control Plane (US-P0-001..004)
  // =========================================================================
  loginPlatform(input: { email: string; password: string; totpCode?: string; recoveryCode?: string }) {
    return requestJson<AuthSessionResponse>('/auth/platform/login', {
      method: 'POST',
      body: input,
    });
  },

  listPlatformTenants(accessToken: string) {
    return requestJson<{
      tenants: Array<{
        tenantId: string;
        slug: string;
        name: string;
        createdAtUtc: string;
        planTier: string;
        licenseStatus: string;
        licenseVersion: number;
        maxActiveUsers: number;
        maxBranches: number;
        maxDentalChairs: number;
        storageQuotaGb: number;
        monthlySmsCredits: number;
        featureFlags: Record<string, boolean>;
      }>;
    }>('/platform/tenants', {
      method: 'GET',
      accessToken,
    });
  },

  provisionPlatformTenant(
    accessToken: string,
    input: {
      slug: string;
      name: string;
      legalName: string;
      initialBranchName: string;
      initialBranchCode: string;
      planTier: 'CLINIC_STARTER' | 'POLYCLINIC_PRO' | 'ENTERPRISE_CUSTOM';
      maxActiveUsers: number;
      maxBranches: number;
      maxDentalChairs: number;
      storageQuotaGb: number;
      monthlySmsCredits: number;
      featureFlags: Record<string, boolean>;
      initialOwner?: { fullName: string; email: string; password: string };
    },
  ) {
    return requestJson<{
      tenantId: string;
      slug: string;
      legalEntityId: string;
      initialBranchId: string;
      ownerAccountId: string | null;
      ownerEmail: string | null;
    }>('/platform/tenants', {
      method: 'POST',
      accessToken,
      body: input,
    });
  },

  getPlatformTenantLicense(accessToken: string, tenantId: string) {
    return requestJson<TenantEntitlements>(`/platform/tenants/${encodeURIComponent(tenantId)}/license`, {
      method: 'GET',
      accessToken,
    });
  },

  getPlatformTenantUsage(accessToken: string, tenantId: string) {
    return requestJson<TenantUsageState>(`/platform/tenants/${encodeURIComponent(tenantId)}/usage`, {
      method: 'GET',
      accessToken,
    });
  },

  updatePlatformTenantLicense(
    accessToken: string,
    tenantId: string,
    input: {
      licenseStatus?: string;
      maxActiveUsers?: number;
      maxBranches?: number;
      maxDentalChairs?: number;
      storageQuotaGb?: number;
      monthlySmsCredits?: number;
      featureFlags?: Record<string, boolean>;
      reason: string;
    },
  ) {
    return requestJson<{
      tenantId: string;
      licenseVersion: number;
      licenseStatus: string;
      maxActiveUsers: number;
      maxBranches: number;
      maxDentalChairs: number;
      storageQuotaGb: number;
      monthlySmsCredits: number;
      featureFlags: Record<string, boolean>;
    }>(`/platform/tenants/${encodeURIComponent(tenantId)}/license`, {
      method: 'PATCH',
      accessToken,
      body: input,
    });
  },
};
