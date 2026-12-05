import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  AuthenticatedRequest,
  RequireAuth,
  RequireFeature,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import { ObjectStorageService } from '../../common/storage/object-storage.service';
import {
  PatientPortalService,
  PortalChannel,
  PortalGrantBasis,
  PortalGrantScope,
  PortalSharedRecordType,
} from './portal.service';

const uuidSchema = z.string().uuid();
const channelEnum = z.enum(['SMS', 'EMAIL']);
const scopeEnum = z.enum([
  'PROFILE_VIEW',
  'APPOINTMENTS',
  'FINANCE_RECEIPTS',
  'CLINICAL_DOCUMENTS',
  'SHARED_IMAGING',
]);
const recordTypeEnum = z.enum(['CONSENT_PDF', 'RX_PDF', 'IRD_RECEIPT_PDF', 'SHARED_IMAGE']);

const staffGrantSchema = z.object({
  patientId: z.string().uuid(),
  primaryChannel: channelEnum,
  contactValue: z.string().min(5).max(160),
  grantBasis: z.enum(['SELF', 'GUARDIAN', 'DELEGATE']),
  allowedScopes: z.array(scopeEnum).min(1),
  evidenceReference: z.string().min(4).max(300),
  effectiveToUtc: z.string().datetime().nullable().optional(),
});

const revokeGrantSchema = z.object({
  reason: z.string().min(3).max(300),
});

const uploadAssetSchema = z.object({
  patientId: z.string().uuid(),
  mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']),
  base64Content: z.string().min(4),
});

const publishSharedSchema = z.object({
  patientId: z.string().uuid(),
  recordType: recordTypeEnum,
  title: z.string().min(2).max(200),
  sharedWithPatient: z.boolean(),
  assetId: z.string().uuid().nullable().optional(),
  summaryJson: z.record(z.unknown()).optional(),
});

const otpRequestSchema = z.object({
  channel: channelEnum,
  contactValue: z.string().min(5).max(160),
  locale: z.enum(['en', 'ne']).optional(),
});

const otpVerifySchema = z.object({
  channel: channelEnum,
  contactValue: z.string().min(5).max(160),
  otpCode: z.string().regex(/^\d{6}$/),
});

const contactChangeRequestSchema = z.object({
  patientId: z.string().uuid(),
  newEmail: z.string().email().max(160),
  locale: z.enum(['en', 'ne']).optional(),
});

const contactChangeConfirmSchema = z.object({
  patientId: z.string().uuid(),
  newEmail: z.string().email().max(160),
  otpCode: z.string().regex(/^\d{6}$/),
});

function assertUuid(val: string, label: string): string {
  const res = uuidSchema.safeParse(val);
  if (!res.success) {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: `${label} must be a valid UUID.` });
  }
  return res.data;
}

function assertTenantCtx(req: AuthenticatedRequest) {
  if (!req.principal?.tenantId) {
    throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context required.' });
  }
  return {
    tenantId: req.principal.tenantId,
    actorId: req.principal.principalId,
    actorRole: req.principal.roles[0] ?? 'PATIENT_PORTAL',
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
export class PatientPortalController {
  constructor(
    private readonly portalService: PatientPortalService,
    private readonly storage: ObjectStorageService,
  ) {}

  /**
   * Scoped local-memory signed download endpoint for authorized patient assets
   * (disabled in `s3` mode; strictly verifies tenantId, patient-asset key shape, HMAC scope, and expiry).
   */
  @Get('portal/assets/object')
  async streamLocalPatientAsset(
    @Query('tid') tid: string | undefined,
    @Query('key') key: string | undefined,
    @Query('exp') expRaw: string | undefined,
    @Query('sig') sig: string | undefined,
    @Res() reply: FastifyReply,
  ) {
    if (this.storage.config.mode !== 'local_memory') {
      throw new NotFoundException({ code: 'LOCAL_OBJECT_ROUTE_DISABLED', message: 'Use S3 presigned URL.' });
    }
    if (!tid || !uuidSchema.safeParse(tid).success || !key || !expRaw || !sig) {
      throw new ForbiddenException({ code: 'FORBIDDEN_OBJECT_ACCESS', message: 'Signed asset access denied.' });
    }
    if (!this.storage.verifyLocalPatientAssetSignature(tid, key, Number(expRaw), sig)) {
      throw new ForbiddenException({ code: 'INVALID_OR_EXPIRED_SIGNATURE', message: 'Signed URL is invalid or expired.' });
    }
    const obj = this.storage.getLocalObject(key);
    if (!obj) {
      throw new NotFoundException({ code: 'OBJECT_NOT_FOUND', message: 'Patient asset object not found.' });
    }
    reply
      .header('Content-Type', obj.contentType)
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', 'sandbox')
      .send(obj.body);
  }

  // =========================================================================
  // Public Passwordless OTP Endpoints (No Enumeration; Strict Rate Limits)
  // =========================================================================
  @Post('public/portal/:tenantSlug/otp/request')
  @HttpCode(202)
  async requestOtp(
    @Param('tenantSlug') tenantSlug: string,
    @Req() req: AuthenticatedRequest & { ip?: string },
    @Body() rawBody: unknown,
  ) {
    if (!/^[a-z0-9-]{2,64}$/i.test(tenantSlug)) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid clinic slug.' });
    }
    const parsed = otpRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid OTP request payload.',
        details: parsed.error.flatten(),
      });
    }
    return this.portalService.requestPortalOtp({
      tenantSlug,
      channel: parsed.data.channel as PortalChannel,
      contactValue: parsed.data.contactValue,
      locale: parsed.data.locale,
      ipAddress: extractClientIp(req),
      requestId: req.id,
    });
  }

  @Post('public/portal/:tenantSlug/otp/verify')
  @HttpCode(200)
  async verifyOtp(
    @Param('tenantSlug') tenantSlug: string,
    @Req() req: AuthenticatedRequest,
    @Body() rawBody: unknown,
  ) {
    if (!/^[a-z0-9-]{2,64}$/i.test(tenantSlug)) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid clinic slug.' });
    }
    const parsed = otpVerifySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid OTP verification payload.' });
    }
    return this.portalService.verifyPortalOtp({
      tenantSlug,
      channel: parsed.data.channel as PortalChannel,
      contactValue: parsed.data.contactValue,
      otpCode: parsed.data.otpCode,
      requestId: req.id,
    });
  }

  // =========================================================================
  // Clinic Staff Portal Grant & Shared Document Management
  // =========================================================================
  @Post('portal/staff/grants')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  @RequireFeature('FEAT_CLIENT_PATIENT_PORTAL', 'NEW_WORK')
  async grantPortalAccess(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = staffGrantSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid portal grant payload.',
        details: parsed.error.flatten(),
      });
    }
    const ctx = assertTenantCtx(req);
    return this.portalService.grantPortalAccess({
      ...ctx,
      patientId: parsed.data.patientId,
      primaryChannel: parsed.data.primaryChannel as PortalChannel,
      contactValue: parsed.data.contactValue,
      grantBasis: parsed.data.grantBasis as PortalGrantBasis,
      allowedScopes: parsed.data.allowedScopes as PortalGrantScope[],
      evidenceReference: parsed.data.evidenceReference,
      effectiveToUtc: parsed.data.effectiveToUtc ?? null,
    });
  }

  @Post('portal/staff/grants/:grantId/revoke')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  async revokePortalAccess(
    @Req() req: AuthenticatedRequest,
    @Param('grantId') grantId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = revokeGrantSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Revocation reason (>= 3 chars) required.' });
    }
    const ctx = assertTenantCtx(req);
    return this.portalService.revokePortalAccess({
      ...ctx,
      grantId: assertUuid(grantId, 'grantId'),
      reason: parsed.data.reason,
    });
  }

  @Post('portal/staff/assets')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async uploadPatientAsset(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = uploadAssetSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid patient asset upload payload.',
        details: parsed.error.flatten(),
      });
    }
    const ctx = assertTenantCtx(req);
    return this.portalService.uploadPatientAsset({
      ...ctx,
      patientId: parsed.data.patientId,
      mimeType: parsed.data.mimeType,
      base64Content: parsed.data.base64Content,
    });
  }

  @Post('portal/staff/shared-records')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async publishSharedRecord(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = publishSharedSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid shared record payload.',
        details: parsed.error.flatten(),
      });
    }
    const ctx = assertTenantCtx(req);
    return this.portalService.publishSharedRecord({
      ...ctx,
      patientId: parsed.data.patientId,
      recordType: parsed.data.recordType as PortalSharedRecordType,
      title: parsed.data.title,
      sharedWithPatient: parsed.data.sharedWithPatient,
      assetId: parsed.data.assetId ?? null,
      summaryJson: parsed.data.summaryJson,
    });
  }

  // =========================================================================
  // Authenticated Patient / Guardian Portal Endpoints (`PATIENT_PORTAL` role)
  // =========================================================================
  @Get('portal/me/profiles')
  @RequireAuth()
  @RequireRoles('PATIENT_PORTAL')
  @RequireFeature('FEAT_CLIENT_PATIENT_PORTAL', 'HISTORICAL_READ_EXPORT')
  async listMyProfiles(@Req() req: AuthenticatedRequest) {
    const ctx = assertTenantCtx(req);
    return this.portalService.listGrantedProfiles(ctx.tenantId, ctx.actorId);
  }

  @Get('portal/patients/:patientId/overview')
  @RequireAuth()
  @RequireRoles('PATIENT_PORTAL')
  @RequireFeature('FEAT_CLIENT_PATIENT_PORTAL', 'HISTORICAL_READ_EXPORT')
  async getPatientOverview(
    @Req() req: AuthenticatedRequest,
    @Param('patientId') patientId: string,
  ) {
    const ctx = assertTenantCtx(req);
    return this.portalService.getPatientPortalOverview(
      ctx.tenantId,
      ctx.actorId,
      assertUuid(patientId, 'patientId'),
    );
  }

  @Post('portal/patients/:patientId/documents/:recordId/download')
  @RequireAuth()
  @RequireRoles('PATIENT_PORTAL')
  @RequireFeature('FEAT_CLIENT_PATIENT_PORTAL', 'HISTORICAL_READ_EXPORT')
  async downloadDocument(
    @Req() req: AuthenticatedRequest,
    @Param('patientId') patientId: string,
    @Param('recordId') recordId: string,
  ) {
    const ctx = assertTenantCtx(req);
    return this.portalService.downloadPortalDocument({
      tenantId: ctx.tenantId,
      portalAccountId: ctx.actorId,
      patientId: assertUuid(patientId, 'patientId'),
      recordId: assertUuid(recordId, 'recordId'),
      requestId: ctx.requestId,
    });
  }

  @Post('portal/me/contact-change/request')
  @RequireAuth()
  @RequireRoles('PATIENT_PORTAL')
  @RequireFeature('FEAT_CLIENT_PATIENT_PORTAL', 'NEW_WORK')
  async requestEmailChange(
    @Req() req: AuthenticatedRequest & { ip?: string },
    @Body() rawBody: unknown,
  ) {
    const parsed = contactChangeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid email change payload.' });
    }
    const ctx = assertTenantCtx(req);
    return this.portalService.requestContactEmailChange({
      tenantId: ctx.tenantId,
      portalAccountId: ctx.actorId,
      patientId: parsed.data.patientId,
      newEmail: parsed.data.newEmail,
      locale: parsed.data.locale,
      ipAddress: extractClientIp(req),
      requestId: ctx.requestId,
    });
  }

  @Post('portal/me/contact-change/confirm')
  @RequireAuth()
  @RequireRoles('PATIENT_PORTAL')
  @RequireFeature('FEAT_CLIENT_PATIENT_PORTAL', 'NEW_WORK')
  async confirmEmailChange(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = contactChangeConfirmSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid email confirmation payload.' });
    }
    const ctx = assertTenantCtx(req);
    return this.portalService.confirmContactEmailChange({
      tenantId: ctx.tenantId,
      portalAccountId: ctx.actorId,
      patientId: parsed.data.patientId,
      newEmail: parsed.data.newEmail,
      otpCode: parsed.data.otpCode,
      requestId: ctx.requestId,
    });
  }
}
