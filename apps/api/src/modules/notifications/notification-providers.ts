import { randomUUID } from 'node:crypto';

/**
 * DPMS V4.1 Pluggable Email & Nepal SMS Provider Adapters
 * (US-P1-008 #35, US-P1-009 #36 / FR-COM-01, FR-COM-03 / INTEGRATIONS.md §§2, 8).
 *
 * P1 Fix (Honest Live Transport):
 * - Sandbox mode (`NOTIFICATION_PROVIDER_MODE=sandbox`) is permitted ONLY in non-production environments.
 * - `SesSandboxEmailAdapter` explicitly REJECTS live/production mode (never fabricates `PROVIDER_ACCEPTED`).
 * - `NepalSmsGatewayAdapter` executes real HTTP `fetch` requests against Sparrow SMS / Aakash SMS in live mode
 *   and never fabricates `DELIVERED` in `lookupStatus` when no status API endpoint is configured.
 */

export const EMAIL_PROVIDER_ADAPTER = Symbol('EMAIL_PROVIDER_ADAPTER');
export const SMS_PROVIDER_ADAPTER = Symbol('SMS_PROVIDER_ADAPTER');

export type ProviderMode = 'sandbox' | 'live';

export type ProviderSendOutcome =
  | { outcome: 'PROVIDER_ACCEPTED'; providerMessageId: string; rawMeta?: Record<string, unknown> }
  | { outcome: 'TRANSIENT_FAILURE'; errorCode: string; message: string }
  | { outcome: 'PERMANENT_FAILURE'; errorCode: string; message: string }
  | { outcome: 'BOUNCED'; bounceReason: 'HARD_BOUNCE' | 'COMPLAINT'; message: string }
  | { outcome: 'TIMEOUT_UNKNOWN'; providerMessageId?: string; message: string };

export type ProviderLookupOutcome =
  | { status: 'DELIVERED' | 'PROVIDER_ACCEPTED'; providerMessageId: string }
  | { status: 'FAILED' | 'NOT_FOUND'; reason: string }
  | { status: 'PENDING' };

export interface EmailSendRequest {
  tenantId: string;
  deliveryId: string;
  toEmail: string;
  replyToEmail?: string | null;
  subject: string;
  textBody: string;
  attachments?: Array<{ filename: string; contentType: string; content: string }>;
}

export interface EmailProviderAdapter {
  readonly providerName: string;
  capabilities(): {
    supportsIcsAttachments: boolean;
    supportsDeliveryWebhooks: boolean;
    supportsStatusLookup: boolean;
  };
  sendEmail(req: EmailSendRequest): Promise<ProviderSendOutcome>;
  lookupStatus?(providerMessageId: string): Promise<ProviderLookupOutcome>;
}

export interface SmsSendRequest {
  tenantId: string;
  deliveryId: string;
  toPhone: string;
  senderId: string;
  messageBody: string;
  isUnicode: boolean;
  billableSegments: number;
}

export interface SmsProviderAdapter {
  readonly providerName: string;
  capabilities(): {
    supportsUnicode: boolean;
    supportsCustomSenderId: boolean;
    supportsDeliveryWebhooks: boolean;
    supportsStatusLookup: boolean;
  };
  sendSms(req: SmsSendRequest): Promise<ProviderSendOutcome>;
  lookupStatus(providerMessageId: string): Promise<ProviderLookupOutcome>;
}

function resolveProviderMode(env: NodeJS.ProcessEnv): ProviderMode {
  if (env.NOTIFICATION_PROVIDER_MODE === 'live') return 'live';
  if (env.NODE_ENV === 'production') return 'live';
  return 'sandbox';
}

/**
 * Sandbox AWS SES-compatible Email Adapter for local development and automated testing ONLY.
 * Explicitly rejects `NOTIFICATION_PROVIDER_MODE=live` and `NODE_ENV=production` so it can NEVER
 * fabricate `PROVIDER_ACCEPTED` without actually transmitting email.
 */
export class SesSandboxEmailAdapter implements EmailProviderAdapter {
  readonly providerName = 'aws_ses';
  private readonly mode: ProviderMode;

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {
    this.mode = resolveProviderMode(env);
    if (this.mode === 'live') {
      throw new Error(
        'LIVE_EMAIL_TRANSPORT_UNAVAILABLE: SesSandboxEmailAdapter cannot run in live/production mode; configure a real SESv2/SMTP EmailProviderAdapter.',
      );
    }
  }

  capabilities() {
    return {
      supportsIcsAttachments: true,
      supportsDeliveryWebhooks: true,
      supportsStatusLookup: false,
    };
  }

  async sendEmail(req: EmailSendRequest): Promise<ProviderSendOutcome> {
    if (this.mode === 'live' || this.env.NODE_ENV === 'production' || this.env.NOTIFICATION_PROVIDER_MODE === 'live') {
      throw new Error(
        'LIVE_EMAIL_TRANSPORT_UNAVAILABLE: Sandbox email adapter refuses to fabricate success in live/production mode.',
      );
    }
    if (!req.toEmail || !req.toEmail.includes('@')) {
      return { outcome: 'PERMANENT_FAILURE', errorCode: 'INVALID_EMAIL', message: 'Invalid recipient email.' };
    }
    return {
      outcome: 'PROVIDER_ACCEPTED',
      providerMessageId: `ses-sandbox-${randomUUID()}`,
      rawMeta: {
        mode: 'sandbox',
        attachmentCount: req.attachments?.length ?? 0,
      },
    };
  }
}

/**
 * Nepal SMS Gateway Adapter supporting Sparrow SMS & Aakash SMS.
 * - In `sandbox` mode (non-production only): returns deterministic sandbox responses without external HTTP calls.
 * - In `live` mode: executes real HTTP POST requests against the configured Sparrow / Aakash REST endpoint
 *   with timeout/error mapping and NEVER fabricates `PROVIDER_ACCEPTED` or `DELIVERED`.
 */
export class NepalSmsGatewayAdapter implements SmsProviderAdapter {
  readonly providerName: 'sparrow_sms' | 'aakash_sms';
  private readonly mode: ProviderMode;
  private readonly fetchFn: typeof fetch;
  private readonly apiEndpoint: string;
  private readonly statusEndpoint: string | null;
  private readonly authToken: string;

  constructor(
    provider: 'sparrow_sms' | 'aakash_sms' = 'sparrow_sms',
    private readonly env: NodeJS.ProcessEnv = process.env,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.providerName = provider;
    this.mode = resolveProviderMode(env);
    this.fetchFn = fetchImpl;
    this.authToken =
      provider === 'sparrow_sms'
        ? (env.SPARROW_SMS_TOKEN || '').trim()
        : (env.AAKASH_SMS_AUTH_TOKEN || '').trim();
    this.apiEndpoint =
      provider === 'sparrow_sms'
        ? (env.SPARROW_SMS_API_URL || 'https://api.sparrowsms.com/v2/sms/').trim()
        : (env.AAKASH_SMS_API_URL || 'https://sms.aakashsms.com/sms/v3/send').trim();
    this.statusEndpoint =
      provider === 'sparrow_sms'
        ? (env.SPARROW_SMS_STATUS_URL || '').trim() || null
        : (env.AAKASH_SMS_STATUS_URL || '').trim() || null;

    if (this.mode === 'live' && !this.authToken) {
      throw new Error(`Missing live credentials for Nepal SMS provider ${provider} in live/production mode.`);
    }
  }

  capabilities() {
    return {
      supportsUnicode: true,
      supportsCustomSenderId: true,
      supportsDeliveryWebhooks: true,
      supportsStatusLookup: this.mode === 'sandbox' || Boolean(this.statusEndpoint),
    };
  }

  async sendSms(req: SmsSendRequest): Promise<ProviderSendOutcome> {
    if (!/^\d{7,15}$/.test(req.toPhone)) {
      return { outcome: 'PERMANENT_FAILURE', errorCode: 'INVALID_PHONE', message: 'Invalid destination mobile.' };
    }

    const effectiveMode = resolveProviderMode(this.env);
    if (effectiveMode === 'sandbox' && this.mode === 'sandbox') {
      return {
        outcome: 'PROVIDER_ACCEPTED',
        providerMessageId: `${this.providerName}-sandbox-${randomUUID()}`,
        rawMeta: {
          mode: 'sandbox',
          senderId: req.senderId,
          isUnicode: req.isUnicode,
          billableSegments: req.billableSegments,
        },
      };
    }

    if (!this.authToken) {
      return {
        outcome: 'PERMANENT_FAILURE',
        errorCode: 'SMS_CREDENTIALS_MISSING',
        message: `Live credentials are missing for ${this.providerName}.`,
      };
    }

    const bodyObj =
      this.providerName === 'sparrow_sms'
        ? {
            token: this.authToken,
            from: req.senderId,
            to: req.toPhone,
            text: req.messageBody,
          }
        : {
            auth_token: this.authToken,
            to: req.toPhone,
            text: req.messageBody,
          };

    try {
      const resp = await this.fetchFn(this.apiEndpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(10_000),
      });

      const rawText = await resp.text().catch(() => '');
      let parsed: Record<string, unknown> = {};
      try {
        parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
      } catch {
        parsed = { raw: rawText.slice(0, 200) };
      }

      if (resp.status === 429 || resp.status >= 500) {
        return {
          outcome: 'TRANSIENT_FAILURE',
          errorCode: `HTTP_${resp.status}`,
          message: `${this.providerName} returned transient HTTP ${resp.status}.`,
        };
      }

      if (!resp.ok) {
        return {
          outcome: 'PERMANENT_FAILURE',
          errorCode: `HTTP_${resp.status}`,
          message: `${this.providerName} rejected request with HTTP ${resp.status}.`,
        };
      }

      if (parsed.error === true) {
        return {
          outcome: 'PERMANENT_FAILURE',
          errorCode: 'PROVIDER_ERROR',
          message: typeof parsed.message === 'string' ? parsed.message : `${this.providerName} returned error=true.`,
        };
      }

      const providerMsgId =
        (typeof parsed.id === 'string' && parsed.id) ||
        (typeof parsed.message_id === 'string' && parsed.message_id) ||
        (typeof parsed.response_code === 'number' && parsed.response_code === 200
          ? `${this.providerName}-${req.deliveryId}`
          : null);

      if (!providerMsgId) {
        return {
          outcome: 'TIMEOUT_UNKNOWN',
          message: `${this.providerName} returned HTTP ${resp.status} without a verifiable message ID.`,
        };
      }

      return {
        outcome: 'PROVIDER_ACCEPTED',
        providerMessageId: providerMsgId,
        rawMeta: {
          mode: 'live',
          httpStatus: resp.status,
          senderId: req.senderId,
          isUnicode: req.isUnicode,
          billableSegments: req.billableSegments,
        },
      };
    } catch (err) {
      return {
        outcome: 'TIMEOUT_UNKNOWN',
        message: err instanceof Error ? `Network/timeout error contacting ${this.providerName}: ${err.message}` : 'Network timeout.',
      };
    }
  }

  async lookupStatus(providerMessageId: string): Promise<ProviderLookupOutcome> {
    const effectiveMode = resolveProviderMode(this.env);
    if (effectiveMode === 'sandbox' && this.mode === 'sandbox') {
      return { status: 'DELIVERED', providerMessageId };
    }

    if (!this.statusEndpoint || !this.authToken) {
      // Never fabricate DELIVERED in live mode when provider status lookup is not configured
      return { status: 'PENDING' };
    }

    try {
      const url = new URL(this.statusEndpoint);
      url.searchParams.set('message_id', providerMessageId);
      const resp = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.authToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!resp.ok) {
        return { status: 'PENDING' };
      }
      const data = (await resp.json().catch(() => ({}))) as { status?: string; reason?: string };
      const st = String(data.status || '').toUpperCase();
      if (st === 'DELIVERED') return { status: 'DELIVERED', providerMessageId };
      if (st === 'ACCEPTED' || st === 'SENT' || st === 'PROVIDER_ACCEPTED') {
        return { status: 'PROVIDER_ACCEPTED', providerMessageId };
      }
      if (st === 'FAILED' || st === 'REJECTED' || st === 'NOT_FOUND') {
        return { status: st === 'NOT_FOUND' ? 'NOT_FOUND' : 'FAILED', reason: data.reason || st };
      }
      return { status: 'PENDING' };
    } catch {
      return { status: 'PENDING' };
    }
  }
}

export function loadDefaultEmailAdapter(env: NodeJS.ProcessEnv = process.env): EmailProviderAdapter {
  return new SesSandboxEmailAdapter(env);
}

export function loadDefaultSmsAdapter(env: NodeJS.ProcessEnv = process.env): SmsProviderAdapter {
  const provider = env.NEPAL_SMS_PROVIDER === 'aakash_sms' ? 'aakash_sms' : 'sparrow_sms';
  return new NepalSmsGatewayAdapter(provider, env);
}
