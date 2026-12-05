import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Param,
  Patch,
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
import { ArrivalStage, QrCheckinService, StagingCheckinStatus } from './qr-checkin.service';

const uuidSchema = z.string().uuid();

const rotateStandeeSchema = z.object({
  branchId: z.string().uuid(),
  standeeTitle: z.string().min(2).max(160).optional(),
  publicBaseUrl: z.string().url().optional(),
});

const publicSubmitSchema = z.object({
  locale: z.enum(['en', 'ne']).optional(),
  fullName: z.string().min(2).max(180),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER', 'UNDISCLOSED']).optional(),
  dobAd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  estimatedAgeValue: z.number().int().min(0).max(130).nullable().optional(),
  estimatedAgeUnit: z.enum(['YEARS', 'MONTHS']).nullable().optional(),
  phone: z.string().max(32).nullable().optional(),
  email: z.string().max(160).nullable().optional(),
  tole: z.string().max(120).nullable().optional(),
  medicalHistoryStatus: z.enum(['UNKNOWN', 'RECORDED']).optional(),
  triageRedFlags: z
    .object({
      bp: z.boolean().optional(),
      diabetes: z.boolean().optional(),
      bloodThinners: z.boolean().optional(),
      allergies: z.boolean().optional(),
      pregnancy: z.boolean().optional(),
      notes: z.string().max(500).optional(),
    })
    .optional(),
  chiefComplaint: z.string().max(1000).nullable().optional(),
  painScore: z.number().int().min(0).max(10).nullable().optional(),
});

const approveStagingSchema = z.object({
  action: z.enum(['APPROVE_NEW', 'MATCH_EXISTING']),
  existingPatientId: z.string().uuid().nullable().optional(),
  reason: z.string().max(300).nullable().optional(),
  priorityFlag: z.boolean().optional(),
  priorityReason: z.string().max(300).nullable().optional(),
});

const rejectStagingSchema = z.object({
  reason: z.string().min(3).max(300),
});

const transitionStageSchema = z.object({
  nextStage: z.enum([
    'ARRIVED',
    'TRIAGE',
    'WAITING',
    'IN_CHAIR',
    'READY_FOR_CHECKOUT',
    'CHECKED_OUT',
    'LEFT_WITHOUT_BEING_SEEN',
    'CANCELLED',
  ]),
  priorityFlag: z.boolean().optional(),
  priorityReason: z.string().max(300).nullable().optional(),
});

function assertUuid(val: string, label: string): string {
  const res = uuidSchema.safeParse(val);
  if (!res.success) {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: `${label} must be a valid UUID.` });
  }
  return res.data;
}

function assertStaffCtx(req: AuthenticatedRequest) {
  if (!req.principal?.tenantId) {
    throw new ForbiddenException({
      code: 'TENANT_CONTEXT_REQUIRED',
      message: 'Tenant context is required.',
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

function extractClientIp(req: AuthenticatedRequest & { ip?: string }): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || '127.0.0.1';
}

@Controller()
export class QrCheckinController {
  constructor(private readonly qrCheckinService: QrCheckinService) {}

  // =========================================================================
  // Public Smartphone Wall QR Endpoints (No Login Required; Rate-Limited)
  // =========================================================================
  @Get('public/qr/:publicCode')
  async getPublicStandee(@Param('publicCode') publicCode: string) {
    if (!/^[a-zA-Z0-9_-]{8,48}$/.test(publicCode)) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid standee code.' });
    }
    return this.qrCheckinService.getPublicStandeeInfo(publicCode);
  }

  @Post('public/qr/:publicCode/submit')
  async submitPublicCheckin(
    @Param('publicCode') publicCode: string,
    @Req() req: AuthenticatedRequest & { ip?: string },
    @Body() rawBody: unknown,
  ) {
    if (!/^[a-zA-Z0-9_-]{8,48}$/.test(publicCode)) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid standee code.' });
    }
    const parsed = publicSubmitSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid check-in submission.',
        details: parsed.error.flatten(),
      });
    }
    return this.qrCheckinService.submitPublicCheckin({
      publicCode,
      ...parsed.data,
      ipAddress: extractClientIp(req),
    });
  }

  // =========================================================================
  // Authenticated Clinic Staff Wall QR Standee, Staging Queue & Waiting Board
  // =========================================================================
  @Post('qr-checkins/standee/rotate')
  @RequireAuth()
  @RequireMfa()
  @RequireRoles('CLINIC_OWNER_ADMIN')
  @RequireFeature('FEAT_WALL_QR_SELF_CHECKIN', 'NEW_WORK')
  async rotateStandee(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = rotateStandeeSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid standee configuration.',
        details: parsed.error.flatten(),
      });
    }
    const ctx = assertStaffCtx(req);
    return this.qrCheckinService.generateOrRotateStandee({
      ...ctx,
      branchId: parsed.data.branchId,
      standeeTitle: parsed.data.standeeTitle,
      publicBaseUrl: parsed.data.publicBaseUrl,
    });
  }

  @Get('qr-checkins/standee')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async getStandee(@Req() req: AuthenticatedRequest, @Query('branchId') branchId: string | undefined) {
    const ctx = assertStaffCtx(req);
    if (!branchId) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'branchId query parameter is required.' });
    }
    return this.qrCheckinService.getActiveStandeeForBranch(
      ctx.tenantId,
      assertUuid(branchId, 'branchId'),
      ctx.actorBranchIds,
    );
  }

  @Get('qr-checkins/staging')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async listStaging(
    @Req() req: AuthenticatedRequest,
    @Query('branchId') branchId?: string,
    @Query('status') status?: string,
  ) {
    const ctx = assertStaffCtx(req);
    const validBranch = branchId ? assertUuid(branchId, 'branchId') : undefined;
    const validStatus = status
      ? (z
          .enum(['PENDING_REVIEW', 'APPROVED_NEW', 'APPROVED_MATCHED', 'REJECTED', 'EXPIRED'])
          .safeParse(status).data as StagingCheckinStatus | undefined)
      : undefined;
    if (status && !validStatus) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid staging status filter.' });
    }
    return this.qrCheckinService.listStagingQueue({
      tenantId: ctx.tenantId,
      branchId: validBranch,
      status: validStatus,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('qr-checkins/staging/:stagingId/approve')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async approveStaging(
    @Req() req: AuthenticatedRequest,
    @Param('stagingId') stagingId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = approveStagingSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid approval payload.',
        details: parsed.error.flatten(),
      });
    }
    const ctx = assertStaffCtx(req);
    return this.qrCheckinService.approveStagingCheckin({
      ...ctx,
      stagingId: assertUuid(stagingId, 'stagingId'),
      action: parsed.data.action,
      existingPatientId: parsed.data.existingPatientId ?? null,
      reason: parsed.data.reason ?? null,
      priorityFlag: parsed.data.priorityFlag,
      priorityReason: parsed.data.priorityReason ?? null,
    });
  }

  @Post('qr-checkins/staging/:stagingId/reject')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async rejectStaging(
    @Req() req: AuthenticatedRequest,
    @Param('stagingId') stagingId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = rejectStagingSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Rejection reason (>= 3 chars) required.' });
    }
    const ctx = assertStaffCtx(req);
    return this.qrCheckinService.rejectStagingCheckin({
      ...ctx,
      stagingId: assertUuid(stagingId, 'stagingId'),
      reason: parsed.data.reason,
    });
  }

  @Get('qr-checkins/arrivals')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async listWaitingBoard(
    @Req() req: AuthenticatedRequest,
    @Query('branchId') branchId?: string,
    @Query('businessDateAd') businessDateAd?: string,
  ) {
    const ctx = assertStaffCtx(req);
    if (businessDateAd && !/^\d{4}-\d{2}-\d{2}$/.test(businessDateAd)) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'businessDateAd must be YYYY-MM-DD.' });
    }
    return this.qrCheckinService.listWaitingBoard({
      tenantId: ctx.tenantId,
      branchId: branchId ? assertUuid(branchId, 'branchId') : undefined,
      businessDateAd,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Patch('qr-checkins/arrivals/:arrivalId/stage')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async transitionArrivalStage(
    @Req() req: AuthenticatedRequest,
    @Param('arrivalId') arrivalId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = transitionStageSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid arrival stage payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.qrCheckinService.transitionArrivalStage({
      ...ctx,
      arrivalId: assertUuid(arrivalId, 'arrivalId'),
      nextStage: parsed.data.nextStage as ArrivalStage,
      priorityFlag: parsed.data.priorityFlag,
      priorityReason: parsed.data.priorityReason ?? null,
    });
  }
}
