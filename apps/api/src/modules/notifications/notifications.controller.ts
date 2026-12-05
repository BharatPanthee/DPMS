import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import {
  AuthenticatedRequest,
  RequireAuth,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import {
  NotificationChannel,
  NotificationDeliveryStatus,
  NotificationsService,
  WebhookEventType,
} from './notifications.service';
import { NotificationTemplateKey } from './notification-templates.util';

const uuidParamSchema = z.string().uuid();

const channelEnum = z.enum(['EMAIL', 'SMS', 'WHATSAPP_DEEPLINK', 'VIBER_DEEPLINK']);
const statusEnum = z.enum([
  'QUEUED',
  'PROVIDER_ACCEPTED',
  'DELIVERED',
  'FAILED',
  'BOUNCED',
  'SUPPRESSED',
  'MANUAL_SHARE',
  'UNKNOWN_OUTCOME',
]);
const categoryEnum = z.enum(['APPOINTMENT_REMINDERS', 'BILLING_RECEIPTS', 'CLINICAL_DOCUMENTS']);
const templateKeyEnum = z.enum([
  'APPOINTMENT_ACK',
  'APPOINTMENT_CONFIRMED',
  'APPOINTMENT_CANCELLED',
  'REMINDER_T24H',
  'CONSENT_SIGNED',
  'RX_ISSUED',
  'RECEIPT_ISSUED',
  'RECALL_6M',
  'OTP_VERIFICATION',
]);

const enqueueIntentSchema = z.object({
  patientId: z.string().uuid(),
  sourceEventType: z.string().min(2).max(64).default('MANUAL_DESK_NOTIFICATION'),
  sourceEntityId: z.string().max(128).nullable().optional(),
  category: categoryEnum,
  templateKey: templateKeyEnum,
  locale: z.enum(['en', 'ne']).optional(),
  requestedChannels: z.array(channelEnum).min(1).max(4),
  priorityClass: z.enum(['CRITICAL_OTP', 'STANDARD']).optional(),
  payloadJson: z.record(z.unknown()).optional(),
  icsUid: z.string().max(160).nullable().optional(),
  icsSequence: z.number().int().min(0).max(10000).nullable().optional(),
  dispatchImmediately: z.boolean().optional(),
});

const dispatchOptionsSchema = z
  .object({
    ignoreBackoff: z.boolean().optional(),
    forceRetry: z.boolean().optional(),
  })
  .optional();

const clearSuppressionSchema = z.object({
  reason: z.string().min(3).max(300),
});

const webhookPayloadSchema = z.object({
  tenantId: z.string().uuid(),
  providerEventId: z.string().min(2).max(160),
  eventType: z.enum(['DELIVERED', 'HARD_BOUNCE', 'COMPLAINT', 'FAILED']),
  providerMessageId: z.string().min(2).max(160),
  reason: z.string().max(300).nullable().optional(),
});

function assertUuidParam(value: string, label: string): string {
  const res = uuidParamSchema.safeParse(value);
  if (!res.success) {
    throw new BadRequestException({
      code: 'VALIDATION_ERROR',
      message: `${label} must be a valid UUID.`,
    });
  }
  return res.data;
}

function assertTenantContext(req: AuthenticatedRequest): {
  tenantId: string;
  actorId: string;
  actorRole: string;
  actorBranchIds: string[] | undefined;
  requestId: string;
} {
  if (!req.principal?.tenantId) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required for clinic notification operations.',
    });
  }
  return {
    tenantId: req.principal.tenantId,
    actorId: req.principal.principalId,
    actorRole: req.principal.roles[0] ?? 'RECEPTIONIST',
    actorBranchIds: req.principal.branchIds,
    requestId: req.id || `req-${Date.now()}`,
  };
}

@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post('intents')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async enqueueIntent(
    @Req() req: AuthenticatedRequest,
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @Body() rawBody: unknown,
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length < 4) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'X-Idempotency-Key header (>= 4 chars) is required for notification enqueue.',
      });
    }
    const parsed = enqueueIntentSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid notification intent payload.',
        details: parsed.error.flatten(),
      });
    }

    const ctx = assertTenantContext(req);
    return this.notificationsService.enqueueNotificationIntent({
      tenantId: ctx.tenantId,
      patientId: parsed.data.patientId,
      sourceEventType: parsed.data.sourceEventType,
      sourceEntityId: parsed.data.sourceEntityId ?? null,
      category: parsed.data.category,
      templateKey: parsed.data.templateKey as NotificationTemplateKey,
      locale: parsed.data.locale ?? 'en',
      requestedChannels: parsed.data.requestedChannels as NotificationChannel[],
      priorityClass: parsed.data.priorityClass,
      payloadJson: parsed.data.payloadJson,
      icsUid: parsed.data.icsUid ?? null,
      icsSequence: parsed.data.icsSequence ?? null,
      idempotencyKey: idempotencyKey.trim(),
      dispatchImmediately: parsed.data.dispatchImmediately ?? true,
      actorId: ctx.actorId,
      actorRole: ctx.actorRole,
      actorBranchIds: ctx.actorBranchIds,
      requestId: ctx.requestId,
    });
  }

  @Post('intents/:intentId/dispatch')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async dispatchIntent(
    @Req() req: AuthenticatedRequest,
    @Param('intentId') intentId: string,
    @Body() rawBody: unknown,
  ) {
    const validIntentId = assertUuidParam(intentId, 'intentId');
    const parsed = dispatchOptionsSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid dispatch options.',
      });
    }
    const ctx = assertTenantContext(req);
    return this.notificationsService.dispatchIntentChannels({
      tenantId: ctx.tenantId,
      intentId: validIntentId,
      actorId: ctx.actorId,
      actorRole: ctx.actorRole,
      actorBranchIds: ctx.actorBranchIds,
      requestId: ctx.requestId,
      ignoreBackoff: parsed.data?.ignoreBackoff ?? true,
    });
  }

  @Post('deliveries/:deliveryId/dispatch')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async dispatchSingleDelivery(
    @Req() req: AuthenticatedRequest,
    @Param('deliveryId') deliveryId: string,
    @Body() rawBody: unknown,
  ) {
    const validDeliveryId = assertUuidParam(deliveryId, 'deliveryId');
    const parsed = dispatchOptionsSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid dispatch options.',
      });
    }
    const ctx = assertTenantContext(req);
    return this.notificationsService.dispatchDeliveryChannel({
      tenantId: ctx.tenantId,
      deliveryId: validDeliveryId,
      actorId: ctx.actorId,
      actorRole: ctx.actorRole,
      actorBranchIds: ctx.actorBranchIds,
      requestId: ctx.requestId,
      ignoreBackoff: parsed.data?.ignoreBackoff ?? true,
      forceRetry: parsed.data?.forceRetry ?? false,
    });
  }

  @Post('deliveries/:deliveryId/reconcile')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async reconcileUnknownDelivery(
    @Req() req: AuthenticatedRequest,
    @Param('deliveryId') deliveryId: string,
  ) {
    const validDeliveryId = assertUuidParam(deliveryId, 'deliveryId');
    const ctx = assertTenantContext(req);
    return this.notificationsService.reconcileUnknownDelivery({
      tenantId: ctx.tenantId,
      deliveryId: validDeliveryId,
      actorId: ctx.actorId,
      actorRole: ctx.actorRole,
      actorBranchIds: ctx.actorBranchIds,
      requestId: ctx.requestId,
    });
  }

  @Get('deliveries')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async listDeliveries(
    @Req() req: AuthenticatedRequest,
    @Query('patientId') patientId?: string,
    @Query('status') status?: string,
    @Query('channel') channel?: string,
    @Query('limit') limitStr?: string,
  ) {
    const ctx = assertTenantContext(req);
    const validPatientId = patientId ? assertUuidParam(patientId, 'patientId') : undefined;
    let validStatus: NotificationDeliveryStatus | undefined;
    if (status) {
      const s = statusEnum.safeParse(status);
      if (!s.success) {
        throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid delivery status filter.' });
      }
      validStatus = s.data;
    }
    let validChannel: NotificationChannel | undefined;
    if (channel) {
      const c = channelEnum.safeParse(channel);
      if (!c.success) {
        throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid channel filter.' });
      }
      validChannel = c.data;
    }
    const parsedLimit = limitStr ? Number(limitStr) : 50;
    const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(Math.trunc(parsedLimit), 1), 100) : 50;

    return this.notificationsService.listDeliveries({
      tenantId: ctx.tenantId,
      actorBranchIds: ctx.actorBranchIds,
      patientId: validPatientId,
      status: validStatus,
      channel: validChannel,
      limit,
    });
  }

  @Get('suppressions')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async listSuppressions(
    @Req() req: AuthenticatedRequest,
    @Query('activeOnly') activeOnly?: string,
  ) {
    const ctx = assertTenantContext(req);
    return this.notificationsService.listSuppressions(ctx.tenantId, activeOnly !== 'false');
  }

  @Post('suppressions/:suppressionId/clear')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN')
  async clearSuppression(
    @Req() req: AuthenticatedRequest,
    @Param('suppressionId') suppressionId: string,
    @Body() rawBody: unknown,
  ) {
    const validId = assertUuidParam(suppressionId, 'suppressionId');
    const parsed = clearSuppressionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'A clear reason (>= 3 characters) is required.',
      });
    }
    const ctx = assertTenantContext(req);
    return this.notificationsService.clearSuppression({
      tenantId: ctx.tenantId,
      suppressionId: validId,
      reason: parsed.data.reason,
      actorId: ctx.actorId,
      actorRole: ctx.actorRole,
      requestId: ctx.requestId,
    });
  }

  /**
   * Authenticated provider delivery/bounce/complaint webhook endpoint (FR-COM-01 / AT-COM-01).
   * Authenticates via HMAC-SHA256 `X-Webhook-Signature` rather than clinic staff JWT.
   */
  @Post('webhooks/:provider')
  async receiveWebhook(
    @Param('provider') provider: string,
    @Headers('x-webhook-signature') signature: string | undefined,
    @Req() req: AuthenticatedRequest & { rawBody?: Buffer | string },
    @Body() rawBodyObj: unknown,
  ) {
    if (!/^[a-z0-9_-]{2,48}$/i.test(provider)) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid webhook provider identifier.',
      });
    }
    const parsed = webhookPayloadSchema.safeParse(rawBodyObj);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid provider webhook payload.',
        details: parsed.error.flatten(),
      });
    }
    const rawBodyStr =
      typeof req.rawBody === 'string'
        ? req.rawBody
        : Buffer.isBuffer(req.rawBody)
          ? req.rawBody.toString('utf8')
          : JSON.stringify(rawBodyObj);

    return this.notificationsService.processProviderWebhook({
      providerName: provider.toLowerCase(),
      tenantId: parsed.data.tenantId,
      providerEventId: parsed.data.providerEventId,
      eventType: parsed.data.eventType as WebhookEventType,
      providerMessageId: parsed.data.providerMessageId,
      reason: parsed.data.reason ?? null,
      payload: rawBodyObj as Record<string, unknown>,
      rawBody: rawBodyStr,
      signature,
    });
  }
}
