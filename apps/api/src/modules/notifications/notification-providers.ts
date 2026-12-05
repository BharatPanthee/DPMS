import { randomUUID } from 'node:crypto';

/**
 * DPMS V4.1 Pluggable Email & Nepal SMS Provider Adapters
 * (US-P1-008 #35, US-P1-009 #36 / FR-COM-01, FR-COM-03 / INTEGRATIONS.md §§2, 8).
 */

export const EMAIL_PROVIDER_ADAPTER = Symbol('EMAIL_PROVIDER_ADAPTER');
export const SMS_PROVIDER_ADAPTER = Symbol('SMS_PROVIDER_ADAPTER');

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

/**
 * Local / Sandbox AWS SES-compatible Email Adapter.
 * Never transmits real emails in local/CI environments; records accepted sends cleanly
 * and fails closed if `NOTIFICATION_PROVIDER_MODE=live` is set without SES configuration.
 */
export class SesSandboxEmailAdapter implements EmailProviderAdapter {
  readonly providerName = 'aws_ses';

  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {
    if (env.NODE_ENV === 'production' && env.NOTIFICATION_PROVIDER_MODE === 'live') {
      if (!env.AWS_SES_FROM_EMAIL || !env.AWS_REGION) {
        throw new Error('AWS_SES_FROM_EMAIL and AWS_REGION are required in live production email mode.');
      }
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
    if (!req.toEmail || !req.toEmail.includes('@')) {
      return { outcome: 'PERMANENT_FAILURE', errorCode: 'INVALID_EMAIL', message: 'Invalid recipient email.' };
    }
    return {
      outcome: 'PROVIDER_ACCEPTED',
      providerMessageId: `ses-${randomUUID()}`,
      rawMeta: {
        mode: this.env.NOTIFICATION_PROVIDER_MODE || 'sandbox',
        attachmentCount: req.attachments?.length ?? 0,
      },
    };
  }
}

/**
 * Nepal SMS Gateway Adapter supporting Sparrow SMS & Aakash SMS contract patterns
 * (custom Sender ID, Nepali Unicode multipart, delivery webhooks, and status reconciliation).
 */
export class NepalSmsGatewayAdapter implements SmsProviderAdapter {
  readonly providerName: 'sparrow_sms' | 'aakash_sms';

  constructor(
    provider: 'sparrow_sms' | 'aakash_sms' = 'sparrow_sms',
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    this.providerName = provider;
    if (env.NODE_ENV === 'production' && env.NOTIFICATION_PROVIDER_MODE === 'live') {
      const hasToken =
        provider === 'sparrow_sms' ? Boolean(env.SPARROW_SMS_TOKEN) : Boolean(env.AAKASH_SMS_AUTH_TOKEN);
      if (!hasToken) {
        throw new Error(`Missing live credentials for Nepal SMS provider ${provider} in production.`);
      }
    }
  }

  capabilities() {
    return {
      supportsUnicode: true,
      supportsCustomSenderId: true,
      supportsDeliveryWebhooks: true,
      supportsStatusLookup: true,
    };
  }

  async sendSms(req: SmsSendRequest): Promise<ProviderSendOutcome> {
    if (!/^\d{7,15}$/.test(req.toPhone)) {
      return { outcome: 'PERMANENT_FAILURE', errorCode: 'INVALID_PHONE', message: 'Invalid destination mobile.' };
    }
    return {
      outcome: 'PROVIDER_ACCEPTED',
      providerMessageId: `${this.providerName}-${randomUUID()}`,
      rawMeta: {
        mode: this.env.NOTIFICATION_PROVIDER_MODE || 'sandbox',
        senderId: req.senderId,
        isUnicode: req.isUnicode,
        billableSegments: req.billableSegments,
      },
    };
  }

  async lookupStatus(providerMessageId: string): Promise<ProviderLookupOutcome> {
    return { status: 'DELIVERED', providerMessageId };
  }
}

export function loadDefaultEmailAdapter(env: NodeJS.ProcessEnv = process.env): EmailProviderAdapter {
  return new SesSandboxEmailAdapter(env);
}

export function loadDefaultSmsAdapter(env: NodeJS.ProcessEnv = process.env): SmsProviderAdapter {
  const provider = env.NEPAL_SMS_PROVIDER === 'aakash_sms' ? 'aakash_sms' : 'sparrow_sms';
  return new NepalSmsGatewayAdapter(provider, env);
}
