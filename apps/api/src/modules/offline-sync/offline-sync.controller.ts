import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  NotFoundException,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { z } from 'zod';
import {
  AuthenticatedRequest,
  RequireAuth,
  RequireFeature,
  RequireMfa,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import { OfflineSyncService } from './offline-sync.service';

const bindDeviceSchema = z.object({
  branchId: z.string().uuid(),
  chairId: z.string().uuid().nullable().optional(),
  deviceName: z.string().min(2).max(120),
});

const issueLeaseSchema = z.object({
  branchId: z.string().uuid(),
  deviceId: z.string().uuid(),
  deviceCredential: z.string().min(16).max(256).optional(),
  ttlHours: z.number().int().min(1).max(8).optional(),
});

const replayCommandSchema = z.object({
  mutationUuid: z.string().min(8).max(128),
  branchId: z.string().uuid(),
  deviceId: z.string().uuid(),
  originalAuthorId: z.string().uuid(),
  entityType: z.enum(['ENCOUNTER_DRAFT', 'VITALS_DRAFT', 'CHART_DRAFT', 'PROFORMA_DRAFT']),
  entityId: z.string().min(1).max(128),
  baseVersion: z.number().int().min(0),
  operation: z.string().min(2).max(96),
  schemaVersion: z.number().int().min(1),
  payloadJson: z.string().min(2).max(65_536),
  observedAtLocalIso: z.string().min(10).max(64),
  lease: z.object({
    leaseId: z.string().uuid(),
    serverSignature: z.string().min(32).max(256),
  }),
});

@Controller('offline')
@RequireAuth()
export class OfflineSyncController {
  constructor(private readonly offlineSync: OfflineSyncService) {}

  @Get('lease-public-key')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  getLeasePublicKey(@Req() req: AuthenticatedRequest) {
    const requestId = req.id || 'req-unknown';
    return {
      data: { publicKeyJwk: this.offlineSync.getLeasePublicKeyJwk() },
      meta: { request_id: requestId },
      error: null,
    };
  }

  @Post('devices')
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireMfa()
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async bindDevice(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    const actorId = req.principal?.principalId;
    if (!tenantId || !actorId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const parsed = bindDeviceSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid workstation binding payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.offlineSync.bindWorkstationDevice({
      tenantId,
      boundById: actorId,
      ...parsed.data,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post('leases')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async issueLease(
    @Headers('x-workstation-credential') headerCredential: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId || !p.membershipId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Staff membership context missing.' });
    }
    const parsed = issueLeaseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid offline lease request.',
        details: parsed.error.flatten(),
      });
    }
    const deviceCredential = headerCredential?.trim() || parsed.data.deviceCredential?.trim() || '';
    const requestId = req.id || 'req-unknown';
    const data = await this.offlineSync.issueOfflineLease({
      tenantId: p.tenantId,
      actorId: p.principalId,
      membershipId: p.membershipId,
      actorRole: p.roles[0] || 'STAFF',
      branchId: parsed.data.branchId,
      deviceId: parsed.data.deviceId,
      deviceCredential,
      ttlHours: parsed.data.ttlHours,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post('commands/replay')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async replayCommand(
    @Headers('x-idempotency-key') idempotencyKey: string | undefined,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    if (!idempotencyKey || !idempotencyKey.trim()) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'X-Idempotency-Key header is required for offline command replay.',
      });
    }
    const parsed = replayCommandSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid offline command envelope.',
        details: parsed.error.flatten(),
      });
    }
    const { lease, ...command } = parsed.data;
    const requestId = req.id || 'req-unknown';
    const data = await this.offlineSync.replayOfflineCommand({
      tenantId: p.tenantId,
      currentActorId: p.principalId,
      actorRole: p.roles[0] || 'STAFF',
      idempotencyKey: idempotencyKey.trim(),
      lease,
      command,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Get('drafts')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async getDraft(
    @Query('entityType') entityType: string | undefined,
    @Query('entityId') entityId: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    if (!entityType || !entityId) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'entityType and entityId query parameters are required.',
      });
    }
    const draft = await this.offlineSync.getPersistedDraft(tenantId, entityType, entityId);
    if (!draft) {
      throw new NotFoundException({ code: 'DRAFT_NOT_FOUND', message: 'Offline draft not found.' });
    }
    const requestId = req.id || 'req-unknown';
    return { data: draft, meta: { request_id: requestId }, error: null };
  }
}
