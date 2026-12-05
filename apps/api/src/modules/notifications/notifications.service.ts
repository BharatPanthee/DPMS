import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { evaluateEntitlement } from '@dpms/shared';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';
import { DatabaseService } from '../../common/db/database.service';
import { IdempotencyService } from '../../common/idempotency/idempotency.service';
import { OutboxService } from '../../common/outbox/outbox.service';
import { AuditService } from '../audit/audit.service';
import { CommunicationCategory, PatientsService } from '../patients/patients.service';
import { SmsPriorityClass, UsageMeterService } from '../usage/usage-meter.service';
import {
  EMAIL_PROVIDER_ADAPTER,
  EmailProviderAdapter,
  ProviderSendOutcome,
  SMS_PROVIDER_ADAPTER,
  SmsProviderAdapter,
} from './notification-providers';
import {
  NotificationLocale,
  NotificationTemplateKey,
  buildIcsCalendarFile,
  buildManualShareDeepLink,
  renderLocalizedNotification,
} from './notification-templates.util';

export type NotificationChannel = 'EMAIL' | 'SMS' | 'WHATSAPP_DEEPLINK' | 'VIBER_DEEPLINK';
export type NotificationPriorityClass = 'CRITICAL_OTP' | 'STANDARD';
export type NotificationDeliveryStatus =
  | 'QUEUED'
  | 'PROVIDER_ACCEPTED'
  | 'DELIVERED'
  | 'FAILED'
  | 'BOUNCED'
  | 'SUPPRESSED'
  | 'MANUAL_SHARE'
  | 'UNKNOWN_OUTCOME';

export type WebhookEventType = 'DELIVERED' | 'HARD_BOUNCE' | 'COMPLAINT' | 'FAILED';

export interface NotificationDeliveryDto {
  deliveryId: string;
  intentId: string;
  patientId: string;
  patientName?: string;
  branchId: string;
  category: CommunicationCategory;
  templateKey: NotificationTemplateKey;
  locale: NotificationLocale;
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

function normalizeBranchScope(actorBranchIds?: string[]): string[] | null {
  if (!actorBranchIds || actorBranchIds.length === 0) return null;
  return Array.from(new Set(actorBranchIds));
}

function assertBranchAllowed(actorBranchIds: string[] | undefined, targetBranchId: string): void {
  const scope = normalizeBranchScope(actorBranchIds);
  if (scope && !scope.includes(targetBranchId)) {
    throw new ForbiddenException({
      code: 'BRANCH_SCOPE_DENIED',
      message: 'Your role is not authorized to access notification records for this branch.',
    });
  }
}

function getWebhookSecret(): string {
  const configured = process.env.NOTIFICATION_WEBHOOK_SECRET?.trim();
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new ForbiddenException({
      code: 'WEBHOOK_SECRET_NOT_CONFIGURED',
      message: 'NOTIFICATION_WEBHOOK_SECRET must be configured in production.',
    });
  }
  return 'dpms-local-dev-webhook';
}

export function computeWebhookSignature(payloadString: string, secret?: string): string {
  const key = secret ?? getWebhookSecret();
  return createHmac('sha256', key).update(payloadString).digest('hex');
}

function verifyWebhookSignature(payloadString: string, providedSignature: string | undefined): void {
  if (!providedSignature || !providedSignature.trim()) {
    throw new UnauthorizedException({
      code: 'INVALID_WEBHOOK_SIGNATURE',
      message: 'Missing webhook signature header.',
    });
  }
  const normalized = providedSignature.trim().replace(/^sha256=/i, '');
  const expected = computeWebhookSignature(payloadString);
  const a = Buffer.from(normalized, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new UnauthorizedException({
      code: 'INVALID_WEBHOOK_SIGNATURE',
      message: 'Webhook HMAC signature verification failed.',
    });
  }
}

function mapSmsPriority(
  priorityClass: NotificationPriorityClass,
  templateKey: NotificationTemplateKey,
): SmsPriorityClass {
  if (priorityClass === 'CRITICAL_OTP' || templateKey === 'OTP_VERIFICATION') {
    return 'CRITICAL_OTP';
  }
  if (templateKey === 'RECALL_6M') {
    return 'PROMOTIONAL_RECALL';
  }
  return 'OPERATIONAL_CONFIRM';
}

@Injectable()
export class NotificationsService {
  constructor(
    private readonly db: DatabaseService,
    private readonly idempotency: IdempotencyService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly patients: PatientsService,
    private readonly usageMeter: UsageMeterService,
    private readonly entitlements: EntitlementCacheService,
    @Inject(EMAIL_PROVIDER_ADAPTER) private readonly emailAdapter: EmailProviderAdapter,
    @Inject(SMS_PROVIDER_ADAPTER) private readonly smsAdapter: SmsProviderAdapter,
  ) {}

  private async loadTenantName(tenantId: string): Promise<string> {
    return this.db.withPlatformTransaction(async (client) => {
      const res = await client.query('SELECT name FROM tenants WHERE id = $1', [tenantId]);
      return (res.rows[0]?.name as string | undefined) || 'DPMS Dental Clinic';
    });
  }

  private async evaluateEmailEntitlement(tenantId: string): Promise<{ allowed: boolean; reason?: string }> {
    const ent = await this.entitlements.getEntitlements(tenantId);
    const decision = evaluateEntitlement(ent, 'FEAT_PARALLEL_EMAIL_ENGINE', 'NEW_WORK');
    return {
      allowed: decision.allowed,
      reason: decision.reason || (decision.code ? `Feature disabled (${decision.code})` : undefined),
    };
  }

  /**
   * Enqueues a durable multi-channel notification intent atomically with independent
   * per-channel delivery rows, outbox event, and audit trail (FR-COM-01, US-P1-008, US-P1-009).
   */
  async enqueueNotificationIntent(params: {
    tenantId: string;
    patientId: string;
    sourceEventType: string;
    sourceEntityId?: string | null;
    category: CommunicationCategory;
    templateKey: NotificationTemplateKey;
    locale?: string | null;
    requestedChannels: NotificationChannel[];
    priorityClass?: NotificationPriorityClass;
    payloadJson?: Record<string, unknown>;
    icsUid?: string | null;
    icsSequence?: number | null;
    idempotencyKey: string;
    dispatchImmediately?: boolean;
    actorId: string | null;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    const uniqueChannels = Array.from(new Set(params.requestedChannels)).sort() as NotificationChannel[];
    if (uniqueChannels.length === 0) {
      throw new BadRequestException({
        code: 'CHANNELS_REQUIRED',
        message: 'At least one notification channel is required.',
      });
    }

    const locale: NotificationLocale = params.locale === 'ne' ? 'ne' : 'en';
    const priorityClass: NotificationPriorityClass = params.priorityClass ?? 'STANDARD';
    const payloadJson = params.payloadJson ?? {};
    const emailEnt = uniqueChannels.includes('EMAIL')
      ? await this.evaluateEmailEntitlement(params.tenantId)
      : { allowed: true };

    const canonicalFingerprintPayload = {
      patientId: params.patientId,
      sourceEventType: params.sourceEventType,
      sourceEntityId: params.sourceEntityId ?? null,
      category: params.category,
      templateKey: params.templateKey,
      locale,
      requestedChannels: uniqueChannels,
      priorityClass,
      payloadJson,
      icsUid: params.icsUid ?? null,
      icsSequence: params.icsSequence ?? null,
    };

    const result = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      return this.idempotency.execute(
        client,
        {
          tenantId: params.tenantId,
          principalId: params.actorId || '00000000-0000-0000-0000-000000000000',
          routeKey: 'POST:/api/v1/notifications/intents',
          idempotencyKey: params.idempotencyKey,
          requestPayload: canonicalFingerprintPayload,
        },
        async () => {
          const patientRes = await client.query(
            'SELECT id, branch_id, full_name_display FROM patients WHERE tenant_id = $1 AND id = $2',
            [params.tenantId, params.patientId],
          );
          if (patientRes.rowCount === 0) {
            throw new NotFoundException({
              code: 'PATIENT_NOT_FOUND',
              message: 'Patient not found in tenant.',
            });
          }
          const branchId = patientRes.rows[0].branch_id as string;
          assertBranchAllowed(params.actorBranchIds, branchId);

          const intentIns = await client.query(
            `INSERT INTO notification_intents (
               tenant_id, branch_id, patient_id, source_event_type, source_entity_id,
               category, template_key, locale, requested_channels, priority_class,
               payload_json, ics_uid, ics_sequence, idempotency_key, created_by_id
             ) VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8, $9::text[], $10,
               $11::jsonb, $12, $13, $14, $15
             )
             RETURNING id, created_at_utc`,
            [
              params.tenantId,
              branchId,
              params.patientId,
              params.sourceEventType,
              params.sourceEntityId ?? null,
              params.category,
              params.templateKey,
              locale,
              uniqueChannels,
              priorityClass,
              JSON.stringify(payloadJson),
              params.icsUid ?? null,
              params.icsSequence ?? null,
              params.idempotencyKey,
              params.actorId,
            ],
          );

          const intentId = intentIns.rows[0].id as string;
          const deliveries: Array<{
            deliveryId: string;
            channel: NotificationChannel;
            status: NotificationDeliveryStatus;
            suppressionReason: string | null;
          }> = [];

          for (const channel of uniqueChannels) {
            const isManualShare = channel === 'WHATSAPP_DEEPLINK' || channel === 'VIBER_DEEPLINK';
            const emailBlocked = channel === 'EMAIL' && !emailEnt.allowed;
            const initialStatus: NotificationDeliveryStatus = emailBlocked ? 'SUPPRESSED' : 'QUEUED';
            const suppressionReason = emailBlocked
              ? `ENTITLEMENT_DISABLED: ${emailEnt.reason || 'FEAT_PARALLEL_EMAIL_ENGINE is disabled.'}`
              : null;
            const maxAttempts = isManualShare ? 1 : 3;

            const delIns = await client.query(
              `INSERT INTO notification_channel_deliveries (
                 tenant_id, intent_id, channel, status, suppression_reason,
                 provider_name, max_attempts
               ) VALUES ($1, $2, $3::notification_channel_enum, $4::notification_delivery_status_enum, $5, $6, $7)
               RETURNING id`,
              [
                params.tenantId,
                intentId,
                channel,
                initialStatus,
                suppressionReason,
                emailBlocked ? this.emailAdapter.providerName : null,
                maxAttempts,
              ],
            );
            const deliveryId = delIns.rows[0].id as string;

            if (emailBlocked) {
              await client.query(
                `INSERT INTO notification_attempts (
                   tenant_id, delivery_id, attempt_no, provider_name, outcome, response_summary_json
                 ) VALUES ($1, $2, 1, $3, 'SUPPRESSED', $4::jsonb)`,
                [
                  params.tenantId,
                  deliveryId,
                  this.emailAdapter.providerName,
                  JSON.stringify({ reason: suppressionReason }),
                ],
              );
            }

            deliveries.push({
              deliveryId,
              channel,
              status: initialStatus,
              suppressionReason,
            });
          }

          await this.outbox.append(client, {
            tenantId: params.tenantId,
            aggregateType: 'notification_intent',
            aggregateId: intentId,
            aggregateVersion: 1,
            eventType: 'NOTIFICATION_INTENT_CREATED',
            payload: {
              intentId,
              patientId: params.patientId,
              branchId,
              category: params.category,
              templateKey: params.templateKey,
              requestedChannels: uniqueChannels,
            },
          });

          await this.audit.record(client, {
            tenantId: params.tenantId,
            branchId,
            actorId: params.actorId,
            actorRole: params.actorRole,
            requestId: params.requestId,
            entityType: 'notification_intent',
            entityId: intentId,
            operation: 'ENQUEUE_NOTIFICATION_INTENT',
            change: {
              patientId: params.patientId,
              category: params.category,
              templateKey: params.templateKey,
              locale,
              requestedChannels: uniqueChannels,
            },
          });

          return {
            statusCode: 201,
            body: {
              intentId,
              patientId: params.patientId,
              branchId,
              category: params.category,
              templateKey: params.templateKey,
              locale,
              requestedChannels: uniqueChannels,
              deliveries,
              createdAtUtc: new Date(intentIns.rows[0].created_at_utc).toISOString(),
            },
          };
        },
      );
    });

    if (params.dispatchImmediately && !result.replayed) {
      const dispatched = await this.dispatchIntentChannels({
        tenantId: params.tenantId,
        intentId: result.body.intentId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        actorBranchIds: params.actorBranchIds,
        requestId: params.requestId,
        ignoreBackoff: true,
      });
      return {
        ...result.body,
        replayed: false,
        dispatchedResults: dispatched.results,
      };
    }

    return {
      ...result.body,
      replayed: result.replayed,
    };
  }

  /**
   * Dispatches all currently `QUEUED` channels of an intent in parallel using `Promise.allSettled`.
   * Already-accepted/delivered/suppressed/manual channels are untouched (FR-COM-01).
   */
  async dispatchIntentChannels(params: {
    tenantId: string;
    intentId: string;
    actorId: string | null;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
    ignoreBackoff?: boolean;
  }) {
    const rows = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const intentRes = await client.query(
        'SELECT id, branch_id FROM notification_intents WHERE tenant_id = $1 AND id = $2',
        [params.tenantId, params.intentId],
      );
      if (intentRes.rowCount === 0) {
        throw new NotFoundException({
          code: 'NOTIFICATION_INTENT_NOT_FOUND',
          message: 'Notification intent not found.',
        });
      }
      assertBranchAllowed(params.actorBranchIds, intentRes.rows[0].branch_id as string);

      const delRes = await client.query(
        `SELECT id, channel, status
           FROM notification_channel_deliveries
          WHERE tenant_id = $1 AND intent_id = $2
          ORDER BY channel ASC`,
        [params.tenantId, params.intentId],
      );
      return delRes.rows as Array<{ id: string; channel: NotificationChannel; status: NotificationDeliveryStatus }>;
    });

    const settled = await Promise.allSettled(
      rows.map((row) =>
        this.dispatchDeliveryChannel({
          tenantId: params.tenantId,
          deliveryId: row.id,
          actorId: params.actorId,
          actorRole: params.actorRole,
          actorBranchIds: params.actorBranchIds,
          requestId: params.requestId,
          ignoreBackoff: params.ignoreBackoff,
        }),
      ),
    );

    const results = settled.map((entry, idx) => {
      if (entry.status === 'fulfilled') {
        return entry.value;
      }
      return {
        deliveryId: rows[idx].id,
        channel: rows[idx].channel,
        status: rows[idx].status,
        skipped: false,
        error: entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
      };
    });

    return {
      intentId: params.intentId,
      results,
    };
  }

  /**
   * Executes a single independent channel delivery (FR-COM-01, FR-COM-03, US-P1-008, US-P1-009).
   * - Never resends an already-accepted / delivered / manual / bounced / suppressed / unknown channel.
   * - Re-evaluates patient & guardian communication authorization IMMEDIATELY before send (AT-ID-03).
   * - Checks bounce/complaint suppression list before every send (AT-COM-01).
   * - Reserves/commits/releases/holds SMS credits atomically via UsageMeterService (FR-COM-03).
   */
  async dispatchDeliveryChannel(params: {
    tenantId: string;
    deliveryId: string;
    actorId: string | null;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
    ignoreBackoff?: boolean;
    forceRetry?: boolean;
  }) {
    // 1. Inspect and atomically claim this delivery row under FOR UPDATE with a non-bypassable in-flight lease
    const claimed = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        `SELECT d.id, d.intent_id, d.channel, d.status, d.attempt_count, d.max_attempts,
                d.claim_token, d.claimed_until_utc,
                d.next_retry_at_utc, d.provider_message_id, d.deep_link_url, d.billable_segments,
                d.suppression_reason, d.destination_normalized, d.recipient_patient_id,
                i.branch_id, i.patient_id, i.category, i.template_key, i.locale,
                i.priority_class, i.payload_json, i.ics_uid, i.ics_sequence,
                p.full_name_display AS patient_name,
                b.name AS branch_name, b.address_text AS branch_address
           FROM notification_channel_deliveries d
           JOIN notification_intents i ON i.tenant_id = d.tenant_id AND i.id = d.intent_id
           JOIN patients p ON p.tenant_id = i.tenant_id AND p.id = i.patient_id
           JOIN branches b ON b.tenant_id = i.tenant_id AND b.id = i.branch_id
          WHERE d.tenant_id = $1 AND d.id = $2
          FOR UPDATE OF d`,
        [params.tenantId, params.deliveryId],
      );

      if (res.rowCount === 0) {
        throw new NotFoundException({
          code: 'NOTIFICATION_DELIVERY_NOT_FOUND',
          message: 'Notification delivery record not found.',
        });
      }

      const row = res.rows[0];
      assertBranchAllowed(params.actorBranchIds, row.branch_id as string);

      const currentStatus = row.status as NotificationDeliveryStatus;
      let maxAttempts = Number(row.max_attempts);
      const currentAttemptCount = Number(row.attempt_count);

      // NON-BYPASSABLE in-flight claim check (never bypassed by ignoreBackoff or forceRetry)
      if (
        row.claim_token &&
        row.claimed_until_utc &&
        new Date(row.claimed_until_utc).getTime() > Date.now()
      ) {
        return {
          action: 'SKIP' as const,
          reason: 'IN_FLIGHT_ALREADY_CLAIMED',
          deliveryId: row.id as string,
          channel: row.channel as NotificationChannel,
          status: currentStatus,
          providerMessageId: (row.provider_message_id as string | null) ?? null,
          deepLinkUrl: (row.deep_link_url as string | null) ?? null,
          billableSegments: Number(row.billable_segments ?? 0),
          suppressionReason: (row.suppression_reason as string | null) ?? null,
        };
      }

      if (currentStatus !== 'QUEUED') {
        if (currentStatus === 'FAILED' && params.forceRetry) {
          maxAttempts = Math.min(5, Math.max(maxAttempts, currentAttemptCount + 1));
          await client.query(
            `UPDATE notification_channel_deliveries
                SET status = 'QUEUED', max_attempts = $3, next_retry_at_utc = NULL, updated_at_utc = now()
              WHERE tenant_id = $1 AND id = $2`,
            [params.tenantId, params.deliveryId, maxAttempts],
          );
        } else {
          return {
            action: 'SKIP' as const,
            reason: 'ALREADY_PROCESSED_OR_TERMINAL',
            deliveryId: row.id as string,
            channel: row.channel as NotificationChannel,
            status: currentStatus,
            providerMessageId: (row.provider_message_id as string | null) ?? null,
            deepLinkUrl: (row.deep_link_url as string | null) ?? null,
            billableSegments: Number(row.billable_segments ?? 0),
            suppressionReason: (row.suppression_reason as string | null) ?? null,
          };
        }
      }

      if (
        !params.ignoreBackoff &&
        row.next_retry_at_utc &&
        new Date(row.next_retry_at_utc).getTime() > Date.now()
      ) {
        return {
          action: 'SKIP' as const,
          reason: 'RETRY_BACKOFF_PENDING',
          deliveryId: row.id as string,
          channel: row.channel as NotificationChannel,
          status: 'QUEUED' as const,
          providerMessageId: null,
          deepLinkUrl: null,
          billableSegments: 0,
          suppressionReason: null,
        };
      }

      // Claim next attempt slot with an independent, non-bypassable claim token
      const nextAttemptCount = currentAttemptCount + 1;
      const claimToken = randomUUID();
      await client.query(
        `UPDATE notification_channel_deliveries
            SET attempt_count = $3,
                claim_token = $4,
                claimed_until_utc = now() + interval '5 minutes',
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.deliveryId, nextAttemptCount, claimToken],
      );

      // Load optional clinic settings (SMS sender ID, reply-to email)
      const settingsRes = await client.query(
        `SELECT settings_json
           FROM tenant_settings_versions
          WHERE tenant_id = $1
          ORDER BY settings_version DESC
          LIMIT 1`,
        [params.tenantId],
      );
      const settings = (settingsRes.rows[0]?.settings_json || {}) as Record<string, unknown>;

      return {
        action: 'DISPATCH' as const,
        claimToken,
        deliveryId: row.id as string,
        intentId: row.intent_id as string,
        branchId: row.branch_id as string,
        patientId: row.patient_id as string,
        patientName: row.patient_name as string,
        branchAddress: (row.branch_address as string | null) ?? null,
        channel: row.channel as NotificationChannel,
        category: row.category as CommunicationCategory,
        templateKey: row.template_key as NotificationTemplateKey,
        locale: (row.locale === 'ne' ? 'ne' : 'en') as NotificationLocale,
        priorityClass: (row.priority_class as NotificationPriorityClass) || 'STANDARD',
        payloadJson: (row.payload_json || {}) as Record<string, unknown>,
        icsUid: (row.ics_uid as string | null) ?? null,
        icsSequence: row.ics_sequence === null || row.ics_sequence === undefined ? null : Number(row.ics_sequence),
        attemptCount: nextAttemptCount,
        maxAttempts,
        smsSenderId: typeof settings.smsSenderId === 'string' && settings.smsSenderId.trim()
          ? settings.smsSenderId.trim().slice(0, 11)
          : 'DPMS',
        replyToEmail: typeof settings.replyToEmail === 'string' && settings.replyToEmail.includes('@')
          ? settings.replyToEmail.trim()
          : null,
      };
    });

    if (claimed.action === 'SKIP') {
      return {
        deliveryId: claimed.deliveryId,
        channel: claimed.channel,
        status: claimed.status,
        skipped: true,
        reason: claimed.reason,
        providerMessageId: claimed.providerMessageId,
        deepLinkUrl: claimed.deepLinkUrl,
        billableSegments: claimed.billableSegments,
        suppressionReason: claimed.suppressionReason,
      };
    }

    try {
    // 2. Live entitlement re-check for EMAIL channel (FR-PLAT-03)
    if (claimed.channel === 'EMAIL') {
      const emailEnt = await this.evaluateEmailEntitlement(params.tenantId);
      if (!emailEnt.allowed) {
        const reason = `ENTITLEMENT_DISABLED: ${emailEnt.reason || 'FEAT_PARALLEL_EMAIL_ENGINE is disabled.'}`;
        await this.markSuppressed(
          params.tenantId,
          claimed.deliveryId,
          claimed.claimToken,
          this.emailAdapter.providerName,
          reason,
          null,
          null,
        );
        return {
          deliveryId: claimed.deliveryId,
          channel: claimed.channel,
          status: 'SUPPRESSED' as const,
          skipped: false,
          suppressionReason: reason,
          billableSegments: 0,
          providerMessageId: null,
          deepLinkUrl: null,
        };
      }
    }

    // 3. Live communication authorization & contact verification check immediately before send (AT-ID-03 / FR-ID-03)
    const routingChannel = claimed.channel === 'EMAIL' ? 'EMAIL' : 'SMS';
    const routing = await this.patients.resolveCommunicationDestination({
      tenantId: params.tenantId,
      patientId: claimed.patientId,
      category: claimed.category,
      channel: routingChannel,
      actorBranchIds: params.actorBranchIds,
    });

    if (!routing.allowed) {
      await this.markSuppressed(
        params.tenantId,
        claimed.deliveryId,
        claimed.claimToken,
        'dpms_privacy_gate',
        routing.reason,
        null,
        null,
      );
      return {
        deliveryId: claimed.deliveryId,
        channel: claimed.channel,
        status: 'SUPPRESSED' as const,
        skipped: false,
        suppressionReason: routing.reason,
        billableSegments: 0,
        providerMessageId: null,
        deepLinkUrl: null,
      };
    }

    // 4. Bounce / complaint / opt-out suppression list check immediately before send (AT-COM-01)
    const activeSuppression = await this.findActiveSuppression(
      params.tenantId,
      claimed.channel,
      routing.destination,
    );
    if (activeSuppression) {
      const reason = `DESTINATION_SUPPRESSED (${activeSuppression.reasonCode})`;
      await this.markSuppressed(
        params.tenantId,
        claimed.deliveryId,
        claimed.claimToken,
        'dpms_suppression_list',
        reason,
        routing.recipientPatientId,
        routing.destination,
      );
      return {
        deliveryId: claimed.deliveryId,
        channel: claimed.channel,
        status: 'SUPPRESSED' as const,
        skipped: false,
        suppressionReason: reason,
        billableSegments: 0,
        providerMessageId: null,
        deepLinkUrl: null,
      };
    }

    // 5. Render localized EN/NE content with privacy-safe previews
    const clinicName = await this.loadTenantName(params.tenantId);
    const rendered = renderLocalizedNotification({
      templateKey: claimed.templateKey,
      locale: claimed.locale,
      clinicName,
      patientName: claimed.patientName,
      variables: claimed.payloadJson,
    });

    // 6. Execute channel-specific dispatch
    if (claimed.channel === 'WHATSAPP_DEEPLINK' || claimed.channel === 'VIBER_DEEPLINK') {
      const providerName = claimed.channel === 'WHATSAPP_DEEPLINK' ? 'whatsapp_deeplink' : 'viber_deeplink';
      let deepLinkUrl: string;
      try {
        deepLinkUrl = buildManualShareDeepLink(
          claimed.channel,
          routing.destination,
          rendered.manualShareText,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid destination phone for deep-link.';
        await this.db.withTenantTransaction(params.tenantId, async (client) => {
          const upd = await client.query(
            `UPDATE notification_channel_deliveries
                SET status = 'FAILED',
                    recipient_patient_id = $3,
                    destination_normalized = $4,
                    provider_name = $5,
                    billable_segments = 0,
                    claim_token = NULL,
                    claimed_until_utc = NULL,
                    next_retry_at_utc = NULL,
                    last_error = $6,
                    updated_at_utc = now()
              WHERE tenant_id = $1 AND id = $2 AND claim_token = $7
              RETURNING id`,
            [
              params.tenantId,
              claimed.deliveryId,
              routing.recipientPatientId,
              routing.destination,
              providerName,
              msg,
              claimed.claimToken,
            ],
          );
          if (upd.rowCount) {
            await this.appendAttempt(client, {
              tenantId: params.tenantId,
              deliveryId: claimed.deliveryId,
              providerName,
              outcome: 'PERMANENT_FAILURE',
              responseSummary: { errorCode: 'INVALID_DEEPLINK_PHONE', message: msg },
            });
          }
        });
        return {
          deliveryId: claimed.deliveryId,
          channel: claimed.channel,
          status: 'FAILED' as const,
          skipped: false,
          providerMessageId: null,
          deepLinkUrl: null,
          billableSegments: 0,
          suppressionReason: null,
        };
      }

      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const upd = await client.query(
          `UPDATE notification_channel_deliveries
              SET status = 'MANUAL_SHARE',
                  recipient_patient_id = $3,
                  destination_normalized = $4,
                  provider_name = $5,
                  billable_segments = 0,
                  deep_link_url = $6,
                  claim_token = NULL,
                  claimed_until_utc = NULL,
                  next_retry_at_utc = NULL,
                  last_error = NULL,
                  suppression_reason = NULL,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND claim_token = $7
            RETURNING id`,
          [
            params.tenantId,
            claimed.deliveryId,
            routing.recipientPatientId,
            routing.destination,
            providerName,
            deepLinkUrl,
            claimed.claimToken,
          ],
        );
        if (upd.rowCount) {
          await this.appendAttempt(client, {
            tenantId: params.tenantId,
            deliveryId: claimed.deliveryId,
            providerName,
            outcome: 'MANUAL_OFFERED',
            responseSummary: {
              channel: claimed.channel,
              status: 'MANUAL_SHARE',
              unmetered: true,
              routingSource: routing.source,
            },
          });
        }
      });

      return {
        deliveryId: claimed.deliveryId,
        channel: claimed.channel,
        status: 'MANUAL_SHARE' as const,
        skipped: false,
        providerMessageId: null,
        deepLinkUrl,
        billableSegments: 0,
        suppressionReason: null,
      };
    }

    if (claimed.channel === 'EMAIL') {
      const attachments: Array<{ filename: string; contentType: string; content: string }> = [];
      const startUtcIso = claimed.payloadJson.startUtcIso;
      const endUtcIso = claimed.payloadJson.endUtcIso;
      if (
        claimed.icsUid &&
        typeof startUtcIso === 'string' &&
        typeof endUtcIso === 'string' &&
        this.emailAdapter.capabilities().supportsIcsAttachments
      ) {
        const isCancelled = claimed.templateKey === 'APPOINTMENT_CANCELLED';
        const isConfirmed = claimed.templateKey === 'APPOINTMENT_CONFIRMED';
        attachments.push(
          buildIcsCalendarFile({
            uid: claimed.icsUid,
            sequence: claimed.icsSequence ?? 0,
            method: isCancelled ? 'CANCEL' : 'REQUEST',
            status: isCancelled ? 'CANCELLED' : isConfirmed ? 'CONFIRMED' : 'TENTATIVE',
            startUtcIso,
            endUtcIso,
            clinicName,
            branchAddress: claimed.branchAddress,
          }),
        );
      }

      let outcome: ProviderSendOutcome;
      try {
        outcome = await this.emailAdapter.sendEmail({
          tenantId: params.tenantId,
          deliveryId: claimed.deliveryId,
          toEmail: routing.destination,
          replyToEmail: claimed.replyToEmail,
          subject: rendered.subject,
          textBody: rendered.emailTextBody,
          attachments,
        });
      } catch (err) {
        outcome = {
          outcome: 'TRANSIENT_FAILURE',
          errorCode: 'PROVIDER_EXCEPTION',
          message: err instanceof Error ? err.message : 'Email provider threw an unexpected error.',
        };
      }

      return this.finalizeChannelOutcome({
        tenantId: params.tenantId,
        deliveryId: claimed.deliveryId,
        claimToken: claimed.claimToken,
        channel: 'EMAIL',
        providerName: this.emailAdapter.providerName,
        recipientPatientId: routing.recipientPatientId,
        destinationNormalized: routing.destination,
        attemptCount: claimed.attemptCount,
        maxAttempts: claimed.maxAttempts,
        outcome,
        billableSegments: 0,
        smsReservationId: null,
        billingPeriod: null,
        extraMeta: { attachmentCount: attachments.length, routingSource: routing.source },
      });
    }

    // Channel === 'SMS': reserve billable segments atomically before provider dispatch (FR-COM-03)
    const smsPriority = mapSmsPriority(claimed.priorityClass, claimed.templateKey);
    let reservation: Awaited<ReturnType<UsageMeterService['reserveSmsCredits']>>;
    try {
      reservation = await this.usageMeter.reserveSmsCredits({
        tenantId: params.tenantId,
        channel: 'SMS',
        messageBody: rendered.smsTextBody,
        priorityClass: smsPriority,
        idempotencyKey: `notif:${claimed.deliveryId}:attempt:${claimed.attemptCount}`,
        requestId: params.requestId,
      });
    } catch (err) {
      const errResp =
        err instanceof ForbiddenException
          ? (err.getResponse() as { code?: string; message?: string })
          : { code: 'SMS_RESERVATION_FAILED', message: err instanceof Error ? err.message : 'SMS quota error' };
      const reason = `${errResp.code || 'SMS_QUOTA_EXCEEDED'}: ${errResp.message || 'SMS credit reservation denied.'}`;
      await this.markSuppressed(
        params.tenantId,
        claimed.deliveryId,
        claimed.claimToken,
        this.smsAdapter.providerName,
        reason,
        routing.recipientPatientId,
        routing.destination,
      );
      return {
        deliveryId: claimed.deliveryId,
        channel: 'SMS' as const,
        status: 'SUPPRESSED' as const,
        skipped: false,
        suppressionReason: reason,
        billableSegments: 0,
        providerMessageId: null,
        deepLinkUrl: null,
      };
    }

    let smsOutcome: ProviderSendOutcome;
    try {
      smsOutcome = await this.smsAdapter.sendSms({
        tenantId: params.tenantId,
        deliveryId: claimed.deliveryId,
        toPhone: routing.destination,
        senderId: claimed.smsSenderId,
        messageBody: rendered.smsTextBody,
        isUnicode: reservation.encoding === 'UCS_2_UNICODE',
        billableSegments: reservation.billableSegments,
      });
    } catch (err) {
      smsOutcome = {
        outcome: 'TRANSIENT_FAILURE',
        errorCode: 'PROVIDER_EXCEPTION',
        message: err instanceof Error ? err.message : 'SMS provider threw an unexpected error.',
      };
    }

    return this.finalizeChannelOutcome({
      tenantId: params.tenantId,
      deliveryId: claimed.deliveryId,
      claimToken: claimed.claimToken,
      channel: 'SMS',
      providerName: this.smsAdapter.providerName,
      recipientPatientId: routing.recipientPatientId,
      destinationNormalized: routing.destination,
      attemptCount: claimed.attemptCount,
      maxAttempts: claimed.maxAttempts,
      outcome: smsOutcome,
      billableSegments: reservation.billableSegments,
      smsReservationId: reservation.reservationId,
      billingPeriod: reservation.billingPeriod,
      extraMeta: {
        encoding: reservation.encoding,
        senderId: claimed.smsSenderId,
        quotaWarning: reservation.warning,
        routingSource: routing.source,
      },
    });
    } catch (err) {
      await this.releaseClaimToken(params.tenantId, claimed.deliveryId, claimed.claimToken);
      throw err;
    }
  }

  /**
   * Reconciles a delivery stuck in `UNKNOWN_OUTCOME` (e.g., provider timeout) via provider status lookup
   * before retrying or releasing/committing held SMS credits (INTEGRATIONS.md §§2, 8).
   */
  async reconcileUnknownDelivery(params: {
    tenantId: string;
    deliveryId: string;
    actorId: string | null;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    const row = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        `SELECT d.id, d.channel, d.status, d.provider_name, d.provider_message_id,
                d.sms_reservation_id, d.billable_segments, i.branch_id
           FROM notification_channel_deliveries d
           JOIN notification_intents i ON i.tenant_id = d.tenant_id AND i.id = d.intent_id
          WHERE d.tenant_id = $1 AND d.id = $2`,
        [params.tenantId, params.deliveryId],
      );
      if (res.rowCount === 0) {
        throw new NotFoundException({
          code: 'NOTIFICATION_DELIVERY_NOT_FOUND',
          message: 'Notification delivery record not found.',
        });
      }
      assertBranchAllowed(params.actorBranchIds, res.rows[0].branch_id as string);
      return res.rows[0];
    });

    if (row.status !== 'UNKNOWN_OUTCOME') {
      return {
        deliveryId: row.id as string,
        channel: row.channel as NotificationChannel,
        status: row.status as NotificationDeliveryStatus,
        reconciled: false,
      };
    }

    const providerMsgId = row.provider_message_id as string | null;
    const channel = row.channel as NotificationChannel;
    const lookup =
      channel === 'SMS' && providerMsgId
        ? await this.smsAdapter.lookupStatus(providerMsgId)
        : channel === 'EMAIL' && providerMsgId && this.emailAdapter.lookupStatus
          ? await this.emailAdapter.lookupStatus(providerMsgId)
          : ({ status: 'FAILED', reason: 'MISSING_PROVIDER_MESSAGE_ID_OR_LOOKUP_UNSUPPORTED' } as const);

    if (lookup.status === 'PENDING') {
      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        await client.query(
          `UPDATE notification_channel_deliveries
              SET next_retry_at_utc = now() + interval '5 minutes', updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND status = 'UNKNOWN_OUTCOME'`,
          [params.tenantId, params.deliveryId],
        );
      });
      return {
        deliveryId: params.deliveryId,
        channel,
        status: 'UNKNOWN_OUTCOME' as const,
        reconciled: false,
      };
    }

    if (lookup.status === 'DELIVERED' || lookup.status === 'PROVIDER_ACCEPTED') {
      if (channel === 'SMS' && row.sms_reservation_id) {
        await this.usageMeter.commitSmsReservation({
          tenantId: params.tenantId,
          reservationId: row.sms_reservation_id as string,
          providerMessageRef: lookup.providerMessageId,
          actualBillableSegments: Number(row.billable_segments ?? 0),
        });
      }

      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        await client.query(
          `UPDATE notification_channel_deliveries
              SET status = $3::notification_delivery_status_enum,
                  provider_message_id = $4,
                  next_retry_at_utc = NULL,
                  last_error = NULL,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND status = 'UNKNOWN_OUTCOME'`,
          [params.tenantId, params.deliveryId, lookup.status, lookup.providerMessageId],
        );
        await this.appendAttempt(client, {
          tenantId: params.tenantId,
          deliveryId: params.deliveryId,
          providerName: (row.provider_name as string) || this.smsAdapter.providerName,
          outcome: lookup.status === 'DELIVERED' ? 'DELIVERED' : 'PROVIDER_ACCEPTED',
          providerMessageId: lookup.providerMessageId,
          responseSummary: { reconciledFromUnknown: true, lookupStatus: lookup.status },
        });
      });

      return {
        deliveryId: params.deliveryId,
        channel,
        status: lookup.status as NotificationDeliveryStatus,
        reconciled: true,
      };
    }

    // FAILED or NOT_FOUND -> release held SMS reservation cleanly
    const failureReason = 'reason' in lookup ? lookup.reason : 'PROVIDER_LOOKUP_FAILED';
    const failureStatus = lookup.status;
    if (channel === 'SMS' && row.sms_reservation_id) {
      await this.usageMeter.releaseSmsReservation(params.tenantId, row.sms_reservation_id as string);
    }

    await this.db.withTenantTransaction(params.tenantId, async (client) => {
      await client.query(
        `UPDATE notification_channel_deliveries
            SET status = 'FAILED',
                sms_reservation_id = NULL,
                billable_segments = 0,
                next_retry_at_utc = NULL,
                last_error = $3,
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2 AND status = 'UNKNOWN_OUTCOME'`,
        [params.tenantId, params.deliveryId, failureReason],
      );
      await this.appendAttempt(client, {
        tenantId: params.tenantId,
        deliveryId: params.deliveryId,
        providerName: (row.provider_name as string) || this.smsAdapter.providerName,
        outcome: 'PERMANENT_FAILURE',
        providerMessageId: providerMsgId,
        responseSummary: { reconciledFromUnknown: true, lookupStatus: failureStatus, reason: failureReason },
      });
    });

    return {
      deliveryId: params.deliveryId,
      channel,
      status: 'FAILED' as const,
      reconciled: true,
    };
  }

  /**
   * Processes authenticated, deduplicated provider delivery/bounce/complaint webhooks
   * (FR-COM-01, AT-COM-01, DATA-MODEL.md §2).
   */
  async processProviderWebhook(params: {
    providerName: string;
    tenantId: string;
    providerEventId: string;
    eventType: WebhookEventType;
    providerMessageId: string;
    reason?: string | null;
    payload: Record<string, unknown>;
    rawBody?: string;
    signature: string | undefined;
  }) {
    const canonicalBody = params.rawBody ?? JSON.stringify(params.payload);
    verifyWebhookSignature(canonicalBody, params.signature);

    const txResult = await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const dedup = await client.query(
        `INSERT INTO provider_webhook_events (
           tenant_id, provider_name, provider_event_id, event_type, provider_message_id, payload_json
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (tenant_id, provider_name, provider_event_id) DO NOTHING
         RETURNING id`,
        [
          params.tenantId,
          params.providerName,
          params.providerEventId,
          params.eventType,
          params.providerMessageId,
          JSON.stringify(params.payload),
        ],
      );

      if (dedup.rowCount === 0) {
        return {
          deduplicated: true,
          applied: false,
          deliveryId: null as string | null,
          suppressedDestination: null as string | null,
          commitReservation: null as { reservationId: string; billableSegments: number } | null,
          releaseReservationId: null as string | null,
        };
      }

      const delRes = await client.query(
        `SELECT id, channel, status, destination_normalized, sms_reservation_id, billable_segments
           FROM notification_channel_deliveries
          WHERE tenant_id = $1 AND provider_name = $2 AND provider_message_id = $3
          FOR UPDATE`,
        [params.tenantId, params.providerName, params.providerMessageId],
      );

      if (delRes.rowCount === 0) {
        return {
          deduplicated: false,
          applied: false,
          deliveryId: null as string | null,
          suppressedDestination: null as string | null,
          commitReservation: null as { reservationId: string; billableSegments: number } | null,
          releaseReservationId: null as string | null,
        };
      }

      const del = delRes.rows[0];
      const deliveryId = del.id as string;
      const channel = del.channel as NotificationChannel;
      const currentStatus = del.status as NotificationDeliveryStatus;
      const destination = del.destination_normalized as string | null;
      let suppressedDestination: string | null = null;
      let commitReservation: { reservationId: string; billableSegments: number } | null = null;
      let releaseReservationId: string | null = null;

      if (params.eventType === 'DELIVERED') {
        if (currentStatus !== 'BOUNCED') {
          await client.query(
            `UPDATE notification_channel_deliveries
                SET status = 'DELIVERED', next_retry_at_utc = NULL, last_error = NULL, updated_at_utc = now()
              WHERE tenant_id = $1 AND id = $2`,
            [params.tenantId, deliveryId],
          );
          if (channel === 'SMS' && currentStatus === 'UNKNOWN_OUTCOME' && del.sms_reservation_id) {
            commitReservation = {
              reservationId: del.sms_reservation_id as string,
              billableSegments: Number(del.billable_segments ?? 0),
            };
          }
        }
        await this.appendAttempt(client, {
          tenantId: params.tenantId,
          deliveryId,
          providerName: params.providerName,
          outcome: 'DELIVERED',
          providerMessageId: params.providerMessageId,
          responseSummary: { webhookEventId: params.providerEventId, eventType: params.eventType },
        });
      } else if (params.eventType === 'HARD_BOUNCE' || params.eventType === 'COMPLAINT') {
        await client.query(
          `UPDATE notification_channel_deliveries
              SET status = 'BOUNCED',
                  next_retry_at_utc = NULL,
                  last_error = $3,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, deliveryId, params.reason || params.eventType],
        );
        if (channel === 'SMS' && currentStatus === 'UNKNOWN_OUTCOME' && del.sms_reservation_id) {
          releaseReservationId = del.sms_reservation_id as string;
        }
        await this.appendAttempt(client, {
          tenantId: params.tenantId,
          deliveryId,
          providerName: params.providerName,
          outcome: 'BOUNCED',
          providerMessageId: params.providerMessageId,
          responseSummary: {
            webhookEventId: params.providerEventId,
            eventType: params.eventType,
            reason: params.reason || params.eventType,
          },
        });
        if (destination) {
          await client.query(
            `INSERT INTO notification_suppressions (
               tenant_id, channel, normalized_destination, reason_code, source_provider
             ) VALUES ($1, $2::notification_channel_enum, $3, $4, $5)
             ON CONFLICT (tenant_id, channel, normalized_destination)
             WHERE cleared_at_utc IS NULL DO NOTHING`,
            [params.tenantId, channel, destination, params.eventType, params.providerName],
          );
          suppressedDestination = destination;
        }
      } else {
        await client.query(
          `UPDATE notification_channel_deliveries
              SET status = 'FAILED',
                  next_retry_at_utc = NULL,
                  last_error = $3,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, deliveryId, params.reason || 'PROVIDER_FAILED'],
        );
        if (channel === 'SMS' && currentStatus === 'UNKNOWN_OUTCOME' && del.sms_reservation_id) {
          releaseReservationId = del.sms_reservation_id as string;
        }
        await this.appendAttempt(client, {
          tenantId: params.tenantId,
          deliveryId,
          providerName: params.providerName,
          outcome: 'PERMANENT_FAILURE',
          providerMessageId: params.providerMessageId,
          responseSummary: {
            webhookEventId: params.providerEventId,
            eventType: params.eventType,
            reason: params.reason || 'PROVIDER_FAILED',
          },
        });
      }

      return {
        deduplicated: false,
        applied: true,
        deliveryId,
        suppressedDestination,
        commitReservation,
        releaseReservationId,
      };
    });

    if (txResult.commitReservation) {
      await this.usageMeter.commitSmsReservation({
        tenantId: params.tenantId,
        reservationId: txResult.commitReservation.reservationId,
        providerMessageRef: params.providerMessageId,
        actualBillableSegments: txResult.commitReservation.billableSegments,
      });
    } else if (txResult.releaseReservationId) {
      await this.usageMeter.releaseSmsReservation(params.tenantId, txResult.releaseReservationId);
    }

    return {
      deduplicated: txResult.deduplicated,
      applied: txResult.applied,
      deliveryId: txResult.deliveryId,
      suppressedDestination: txResult.suppressedDestination,
    };
  }

  /**
   * Clears an active bounce/complaint suppression once the clinic corrects or re-verifies the destination.
   */
  async clearSuppression(params: {
    tenantId: string;
    suppressionId: string;
    reason: string;
    actorId: string;
    actorRole: string;
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const upd = await client.query(
        `UPDATE notification_suppressions
            SET cleared_at_utc = now(), cleared_by_id = $3
          WHERE tenant_id = $1 AND id = $2 AND cleared_at_utc IS NULL
          RETURNING id, channel, normalized_destination, reason_code, cleared_at_utc`,
        [params.tenantId, params.suppressionId, params.actorId],
      );
      if (upd.rowCount === 0) {
        throw new NotFoundException({
          code: 'SUPPRESSION_NOT_FOUND',
          message: 'Active notification suppression not found.',
        });
      }
      const row = upd.rows[0];
      await this.audit.record(client, {
        tenantId: params.tenantId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'notification_suppression',
        entityId: row.id as string,
        operation: 'CLEAR_NOTIFICATION_SUPPRESSION',
        change: {
          channel: row.channel,
          normalizedDestination: row.normalized_destination,
          reason: params.reason.trim(),
        },
      });
      return {
        suppressionId: row.id as string,
        channel: row.channel as NotificationChannel,
        normalizedDestination: row.normalized_destination as string,
        clearedAtUtc: new Date(row.cleared_at_utc).toISOString(),
      };
    });
  }

  async listDeliveries(params: {
    tenantId: string;
    actorBranchIds?: string[];
    patientId?: string;
    status?: NotificationDeliveryStatus;
    channel?: NotificationChannel;
    limit?: number;
  }): Promise<{ deliveries: NotificationDeliveryDto[] }> {
    const branchScope = normalizeBranchScope(params.actorBranchIds);
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        `SELECT d.id, d.intent_id, i.patient_id, p.full_name_display AS patient_name, i.branch_id,
                i.category, i.template_key, i.locale, d.channel, d.status,
                d.recipient_patient_id, d.destination_normalized, d.suppression_reason,
                d.provider_name, d.provider_message_id, d.billable_segments,
                d.attempt_count, d.max_attempts, d.next_retry_at_utc, d.last_error,
                d.deep_link_url, d.created_at_utc, d.updated_at_utc
           FROM notification_channel_deliveries d
           JOIN notification_intents i ON i.tenant_id = d.tenant_id AND i.id = d.intent_id
           JOIN patients p ON p.tenant_id = i.tenant_id AND p.id = i.patient_id
          WHERE d.tenant_id = $1
            AND ($2::uuid[] IS NULL OR i.branch_id = ANY($2::uuid[]))
            AND ($3::uuid IS NULL OR i.patient_id = $3::uuid)
            AND ($4::text IS NULL OR d.status::text = $4::text)
            AND ($5::text IS NULL OR d.channel::text = $5::text)
          ORDER BY d.created_at_utc DESC, d.channel ASC
          LIMIT $6`,
        [
          params.tenantId,
          branchScope,
          params.patientId ?? null,
          params.status ?? null,
          params.channel ?? null,
          limit,
        ],
      );

      return {
        deliveries: res.rows.map((r) => ({
          deliveryId: r.id as string,
          intentId: r.intent_id as string,
          patientId: r.patient_id as string,
          patientName: r.patient_name as string,
          branchId: r.branch_id as string,
          category: r.category as CommunicationCategory,
          templateKey: r.template_key as NotificationTemplateKey,
          locale: (r.locale === 'ne' ? 'ne' : 'en') as NotificationLocale,
          channel: r.channel as NotificationChannel,
          status: r.status as NotificationDeliveryStatus,
          recipientPatientId: (r.recipient_patient_id as string | null) ?? null,
          destinationNormalized: (r.destination_normalized as string | null) ?? null,
          suppressionReason: (r.suppression_reason as string | null) ?? null,
          providerName: (r.provider_name as string | null) ?? null,
          providerMessageId: (r.provider_message_id as string | null) ?? null,
          billableSegments: Number(r.billable_segments ?? 0),
          attemptCount: Number(r.attempt_count ?? 0),
          maxAttempts: Number(r.max_attempts ?? 3),
          nextRetryAtUtc: r.next_retry_at_utc ? new Date(r.next_retry_at_utc).toISOString() : null,
          lastError: (r.last_error as string | null) ?? null,
          deepLinkUrl: (r.deep_link_url as string | null) ?? null,
          createdAtUtc: new Date(r.created_at_utc).toISOString(),
          updatedAtUtc: new Date(r.updated_at_utc).toISOString(),
        })),
      };
    });
  }

  async listSuppressions(tenantId: string, activeOnly = true) {
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, channel, normalized_destination, reason_code, source_provider,
                suppressed_at_utc, cleared_at_utc
           FROM notification_suppressions
          WHERE tenant_id = $1
            AND ($2::boolean = FALSE OR cleared_at_utc IS NULL)
          ORDER BY suppressed_at_utc DESC
          LIMIT 100`,
        [tenantId, activeOnly],
      );
      return {
        suppressions: res.rows.map((r) => ({
          suppressionId: r.id as string,
          channel: r.channel as NotificationChannel,
          normalizedDestination: r.normalized_destination as string,
          reasonCode: r.reason_code as string,
          sourceProvider: r.source_provider as string,
          suppressedAtUtc: new Date(r.suppressed_at_utc).toISOString(),
          clearedAtUtc: r.cleared_at_utc ? new Date(r.cleared_at_utc).toISOString() : null,
        })),
      };
    });
  }

  private async findActiveSuppression(
    tenantId: string,
    channel: NotificationChannel,
    normalizedDestination: string,
  ): Promise<{ id: string; reasonCode: string } | null> {
    const channelsToCheck =
      channel === 'WHATSAPP_DEEPLINK' || channel === 'VIBER_DEEPLINK' ? [channel, 'SMS'] : [channel];
    return this.db.withTenantTransaction(tenantId, async (client) => {
      const res = await client.query(
        `SELECT id, reason_code
           FROM notification_suppressions
          WHERE tenant_id = $1
            AND channel::text = ANY($2::text[])
            AND normalized_destination = $3
            AND cleared_at_utc IS NULL
          LIMIT 1`,
        [tenantId, channelsToCheck, normalizedDestination],
      );
      if (res.rowCount === 0) return null;
      return {
        id: res.rows[0].id as string,
        reasonCode: res.rows[0].reason_code as string,
      };
    });
  }

  private async releaseClaimToken(
    tenantId: string,
    deliveryId: string,
    claimToken: string,
  ): Promise<void> {
    await this.db
      .withTenantTransaction(tenantId, async (client) => {
        await client.query(
          `UPDATE notification_channel_deliveries
              SET claim_token = NULL, claimed_until_utc = NULL, updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND claim_token = $3`,
          [tenantId, deliveryId, claimToken],
        );
      })
      .catch(() => {});
  }

  private async markSuppressed(
    tenantId: string,
    deliveryId: string,
    claimToken: string,
    providerName: string,
    reason: string,
    recipientPatientId: string | null,
    destinationNormalized: string | null,
  ): Promise<void> {
    await this.db.withTenantTransaction(tenantId, async (client) => {
      const upd = await client.query(
        `UPDATE notification_channel_deliveries
            SET status = 'SUPPRESSED',
                recipient_patient_id = COALESCE($3, recipient_patient_id),
                destination_normalized = COALESCE($4, destination_normalized),
                suppression_reason = $5,
                provider_name = $6,
                billable_segments = 0,
                claim_token = NULL,
                claimed_until_utc = NULL,
                next_retry_at_utc = NULL,
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2 AND claim_token = $7
          RETURNING id`,
        [tenantId, deliveryId, recipientPatientId, destinationNormalized, reason, providerName, claimToken],
      );
      if (upd.rowCount) {
        await this.appendAttempt(client, {
          tenantId,
          deliveryId,
          providerName,
          outcome: 'SUPPRESSED',
          responseSummary: { reason },
        });
      }
    });
  }

  private async finalizeChannelOutcome(params: {
    tenantId: string;
    deliveryId: string;
    claimToken: string;
    channel: 'EMAIL' | 'SMS';
    providerName: string;
    recipientPatientId: string;
    destinationNormalized: string;
    attemptCount: number;
    maxAttempts: number;
    outcome: ProviderSendOutcome;
    billableSegments: number;
    smsReservationId: string | null;
    billingPeriod: string | null;
    extraMeta: Record<string, unknown>;
  }) {
    const { outcome } = params;

    if (outcome.outcome === 'PROVIDER_ACCEPTED') {
      if (params.channel === 'SMS' && params.smsReservationId) {
        await this.usageMeter.commitSmsReservation({
          tenantId: params.tenantId,
          reservationId: params.smsReservationId,
          providerMessageRef: outcome.providerMessageId,
          actualBillableSegments: params.billableSegments,
          billingPeriod: params.billingPeriod ?? undefined,
        });
      }

      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const upd = await client.query(
          `UPDATE notification_channel_deliveries
              SET status = 'PROVIDER_ACCEPTED',
                  recipient_patient_id = $3,
                  destination_normalized = $4,
                  provider_name = $5,
                  provider_message_id = $6,
                  sms_reservation_id = $7,
                  billable_segments = $8,
                  claim_token = NULL,
                  claimed_until_utc = NULL,
                  next_retry_at_utc = NULL,
                  last_error = NULL,
                  suppression_reason = NULL,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND claim_token = $9
            RETURNING id`,
          [
            params.tenantId,
            params.deliveryId,
            params.recipientPatientId,
            params.destinationNormalized,
            params.providerName,
            outcome.providerMessageId,
            params.smsReservationId,
            params.billableSegments,
            params.claimToken,
          ],
        );
        if (upd.rowCount) {
          await this.appendAttempt(client, {
            tenantId: params.tenantId,
            deliveryId: params.deliveryId,
            providerName: params.providerName,
            outcome: 'PROVIDER_ACCEPTED',
            providerMessageId: outcome.providerMessageId,
            responseSummary: { ...params.extraMeta, ...(outcome.rawMeta || {}) },
          });
        }
      });

      return {
        deliveryId: params.deliveryId,
        channel: params.channel,
        status: 'PROVIDER_ACCEPTED' as const,
        skipped: false,
        providerMessageId: outcome.providerMessageId,
        deepLinkUrl: null,
        billableSegments: params.billableSegments,
        suppressionReason: null,
      };
    }

    if (outcome.outcome === 'TIMEOUT_UNKNOWN') {
      // Hold SMS reservation until reconciliation resolves outcome (INTEGRATIONS.md §§2, 8)
      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const upd = await client.query(
          `UPDATE notification_channel_deliveries
              SET status = 'UNKNOWN_OUTCOME',
                  recipient_patient_id = $3,
                  destination_normalized = $4,
                  provider_name = $5,
                  provider_message_id = $6,
                  sms_reservation_id = $7,
                  billable_segments = $8,
                  claim_token = NULL,
                  claimed_until_utc = NULL,
                  next_retry_at_utc = now() + interval '2 minutes',
                  last_error = $9,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND claim_token = $10
            RETURNING id`,
          [
            params.tenantId,
            params.deliveryId,
            params.recipientPatientId,
            params.destinationNormalized,
            params.providerName,
            outcome.providerMessageId ?? null,
            params.smsReservationId,
            params.billableSegments,
            outcome.message,
            params.claimToken,
          ],
        );
        if (upd.rowCount) {
          await this.appendAttempt(client, {
            tenantId: params.tenantId,
            deliveryId: params.deliveryId,
            providerName: params.providerName,
            outcome: 'TIMEOUT_UNKNOWN',
            providerMessageId: outcome.providerMessageId ?? null,
            responseSummary: { ...params.extraMeta, message: outcome.message, reservationHeld: Boolean(params.smsReservationId) },
          });
        }
      });

      return {
        deliveryId: params.deliveryId,
        channel: params.channel,
        status: 'UNKNOWN_OUTCOME' as const,
        skipped: false,
        providerMessageId: outcome.providerMessageId ?? null,
        deepLinkUrl: null,
        billableSegments: params.billableSegments,
        suppressionReason: null,
      };
    }

    // All remaining outcomes (TRANSIENT_FAILURE, PERMANENT_FAILURE, BOUNCED): release SMS reservation immediately!
    if (params.channel === 'SMS' && params.smsReservationId) {
      await this.usageMeter.releaseSmsReservation(
        params.tenantId,
        params.smsReservationId,
        params.billingPeriod ?? undefined,
      );
    }

    if (outcome.outcome === 'BOUNCED') {
      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const upd = await client.query(
          `UPDATE notification_channel_deliveries
              SET status = 'BOUNCED',
                  recipient_patient_id = $3,
                  destination_normalized = $4,
                  provider_name = $5,
                  sms_reservation_id = NULL,
                  billable_segments = 0,
                  claim_token = NULL,
                  claimed_until_utc = NULL,
                  next_retry_at_utc = NULL,
                  last_error = $6,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2 AND claim_token = $7
            RETURNING id`,
          [
            params.tenantId,
            params.deliveryId,
            params.recipientPatientId,
            params.destinationNormalized,
            params.providerName,
            outcome.message,
            params.claimToken,
          ],
        );
        if (upd.rowCount) {
          await client.query(
            `INSERT INTO notification_suppressions (
               tenant_id, channel, normalized_destination, reason_code, source_provider
             ) VALUES ($1, $2::notification_channel_enum, $3, $4, $5)
             ON CONFLICT (tenant_id, channel, normalized_destination)
             WHERE cleared_at_utc IS NULL DO NOTHING`,
            [
              params.tenantId,
              params.channel,
              params.destinationNormalized,
              outcome.bounceReason,
              params.providerName,
            ],
          );
          await this.appendAttempt(client, {
            tenantId: params.tenantId,
            deliveryId: params.deliveryId,
            providerName: params.providerName,
            outcome: 'BOUNCED',
            responseSummary: { ...params.extraMeta, bounceReason: outcome.bounceReason, message: outcome.message },
          });
        }
      });

      return {
        deliveryId: params.deliveryId,
        channel: params.channel,
        status: 'BOUNCED' as const,
        skipped: false,
        providerMessageId: null,
        deepLinkUrl: null,
        billableSegments: 0,
        suppressionReason: null,
      };
    }

    const canRetry = outcome.outcome === 'TRANSIENT_FAILURE' && params.attemptCount < params.maxAttempts;
    const finalStatus: NotificationDeliveryStatus = canRetry ? 'QUEUED' : 'FAILED';
    const backoffSeconds = canRetry ? 30 * Math.pow(2, Math.max(0, params.attemptCount - 1)) : 0;

    await this.db.withTenantTransaction(params.tenantId, async (client) => {
      const upd = await client.query(
        `UPDATE notification_channel_deliveries
            SET status = $3::notification_delivery_status_enum,
                recipient_patient_id = $4,
                destination_normalized = $5,
                provider_name = $6,
                sms_reservation_id = NULL,
                billable_segments = 0,
                claim_token = NULL,
                claimed_until_utc = NULL,
                next_retry_at_utc = CASE WHEN $7 > 0 THEN now() + make_interval(secs => $7) ELSE NULL END,
                last_error = $8,
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2 AND claim_token = $9
          RETURNING id`,
        [
          params.tenantId,
          params.deliveryId,
          finalStatus,
          params.recipientPatientId,
          params.destinationNormalized,
          params.providerName,
          backoffSeconds,
          `${outcome.errorCode}: ${outcome.message}`,
          params.claimToken,
        ],
      );
      if (upd.rowCount) {
        await this.appendAttempt(client, {
          tenantId: params.tenantId,
          deliveryId: params.deliveryId,
          providerName: params.providerName,
          outcome: outcome.outcome === 'TRANSIENT_FAILURE' ? 'TRANSIENT_FAILURE' : 'PERMANENT_FAILURE',
          responseSummary: {
            ...params.extraMeta,
            errorCode: outcome.errorCode,
            message: outcome.message,
            willRetry: canRetry,
            backoffSeconds,
          },
        });
      }
    });

    return {
      deliveryId: params.deliveryId,
      channel: params.channel,
      status: finalStatus,
      skipped: false,
      providerMessageId: null,
      deepLinkUrl: null,
      billableSegments: 0,
      suppressionReason: null,
    };
  }

  private async appendAttempt(
    client: import('pg').PoolClient,
    params: {
      tenantId: string;
      deliveryId: string;
      providerName: string;
      outcome:
        | 'PROVIDER_ACCEPTED'
        | 'DELIVERED'
        | 'TRANSIENT_FAILURE'
        | 'PERMANENT_FAILURE'
        | 'BOUNCED'
        | 'TIMEOUT_UNKNOWN'
        | 'SUPPRESSED'
        | 'MANUAL_OFFERED';
      providerMessageId?: string | null;
      responseSummary: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.query(
      `INSERT INTO notification_attempts (
         tenant_id, delivery_id, attempt_no, provider_name, outcome, provider_message_id, response_summary_json
       )
       VALUES (
         $1,
         $2,
         COALESCE((SELECT MAX(attempt_no) FROM notification_attempts WHERE tenant_id = $1 AND delivery_id = $2), 0) + 1,
         $3,
         $4::notification_attempt_outcome_enum,
         $5,
         $6::jsonb
       )`,
      [
        params.tenantId,
        params.deliveryId,
        params.providerName,
        params.outcome,
        params.providerMessageId ?? null,
        JSON.stringify(params.responseSummary),
      ],
    );
  }
}
