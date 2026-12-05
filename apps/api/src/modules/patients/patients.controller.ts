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
  RequireFeature,
  RequireRoles,
} from '../../common/guards/access-control.guard';
import {
  CommunicationCategory,
  CommunicationChannel,
  PatientsService,
} from './patients.service';

const identifierSchema = z.object({
  type: z.enum(['NATIONAL_ID', 'CITIZENSHIP', 'STUDENT_ID', 'PASSPORT']),
  value: z.string().min(3).max(96),
});

const triageRedFlagsSchema = z
  .object({
    bp: z.boolean().optional(),
    diabetes: z.boolean().optional(),
    bloodThinners: z.boolean().optional(),
    allergies: z.boolean().optional(),
    pregnancy: z.boolean().optional(),
    notes: z.string().max(500).optional(),
  })
  .optional();

const duplicateCheckSchema = z.object({
  fullName: z.string().max(180).nullable().optional(),
  dobAd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  estimatedAgeValue: z.number().int().min(0).max(130).nullable().optional(),
  estimatedAgeUnit: z.enum(['YEARS', 'MONTHS']).nullable().optional(),
  phonePrimary: z.string().max(32).nullable().optional(),
  email: z.string().max(160).nullable().optional(),
  tole: z.string().max(120).nullable().optional(),
  identifiers: z.array(identifierSchema).max(5).optional(),
});

const registerPatientSchema = z.object({
  branchId: z.string().uuid(),
  fullName: z.string().min(2).max(180),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER', 'UNDISCLOSED']),
  dobAd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  estimatedAgeValue: z.number().int().min(0).max(130).nullable().optional(),
  estimatedAgeUnit: z.enum(['YEARS', 'MONTHS']).nullable().optional(),
  phonePrimary: z.string().max(32).nullable().optional(),
  email: z.string().max(160).nullable().optional(),
  noPhoneConfirmed: z.boolean().optional(),
  noEmailConfirmed: z.boolean().optional(),
  province: z.string().max(80).nullable().optional(),
  district: z.string().max(80).nullable().optional(),
  municipality: z.string().max(120).nullable().optional(),
  wardNo: z.number().int().min(1).max(35).nullable().optional(),
  tole: z.string().max(120).nullable().optional(),
  identifiers: z.array(identifierSchema).max(5).optional(),
  medicalHistoryStatus: z.enum(['UNKNOWN', 'RECORDED']).optional(),
  triageRedFlags: triageRedFlagsSchema,
  chiefComplaint: z.string().max(1000).nullable().optional(),
  painScore: z.number().int().min(0).max(10).nullable().optional(),
  primaryDoctorId: z.string().uuid().nullable().optional(),
  duplicateReviewDecision: z.enum(['NONE', 'CONFIRMED_NEW_PATIENT']).optional(),
  duplicateOverrideReason: z.string().max(300).nullable().optional(),
});

const categoryEnum = z.enum(['APPOINTMENT_REMINDERS', 'BILLING_RECEIPTS', 'CLINICAL_DOCUMENTS']);
const channelEnum = z.enum(['SMS', 'EMAIL']);

const linkRelationshipSchema = z.object({
  relatedPatientId: z.string().uuid(),
  relationshipType: z.enum(['PARENT', 'CHILD', 'SPOUSE', 'GUARDIAN', 'DEPENDENT', 'SIBLING', 'OTHER']),
  isFinancialResponsible: z.boolean().optional(),
  effectiveToUtc: z.string().datetime().nullable().optional(),
  communicationAuthorization: z
    .object({
      allowedCategories: z.array(categoryEnum).min(1),
      allowedChannels: z.array(channelEnum).min(1).optional(),
    })
    .optional(),
});

const grantCommAuthSchema = z.object({
  recipientPatientId: z.string().uuid(),
  relationshipId: z.string().uuid().nullable().optional(),
  allowedCategories: z.array(categoryEnum).min(1),
  allowedChannels: z.array(channelEnum).min(1).optional(),
  effectiveToUtc: z.string().datetime().nullable().optional(),
});

const revokeSchema = z.object({
  reason: z.string().min(3).max(300),
});

const uuidParamSchema = z.string().uuid();
const dateOnlyParamSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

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

@Controller('patients')
@RequireAuth()
export class PatientsController {
  constructor(private readonly patients: PatientsService) {}

  @Get('search')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async search(
    @Query('q') q: string | undefined,
    @Query('approxAge') approxAgeRaw: string | undefined,
    @Query('tole') tole: string | undefined,
    @Query('nationalId') nationalId: string | undefined,
    @Query('doctorId') doctorId: string | undefined,
    @Query('visitDateAd') visitDateAd: string | undefined,
    @Query('limit') limitRaw: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const approxAge =
      approxAgeRaw !== undefined && approxAgeRaw !== '' && /^\d{1,3}$/.test(approxAgeRaw)
        ? Number(approxAgeRaw)
        : undefined;
    const limit =
      limitRaw !== undefined && /^\d{1,2}$/.test(limitRaw) ? Number(limitRaw) : undefined;
    const validatedDoctorId = doctorId ? assertUuidParam(doctorId, 'doctorId') : undefined;
    if (visitDateAd && !dateOnlyParamSchema.safeParse(visitDateAd).success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'visitDateAd must be YYYY-MM-DD.',
      });
    }
    const requestId = req.id || 'req-unknown';

    const data = await this.patients.searchPatients({
      tenantId,
      actorBranchIds: req.principal?.branchIds,
      q,
      approxAge,
      tole,
      nationalId,
      doctorId: validatedDoctorId,
      visitDateAd,
      limit,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post('duplicate-check')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async duplicateCheck(@Body() rawBody: unknown, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const parsed = duplicateCheckSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid duplicate check payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.checkDuplicates({
      tenantId,
      actorBranchIds: req.principal?.branchIds,
      ...parsed.data,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async register(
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
        message: 'X-Idempotency-Key header is required for patient registration.',
      });
    }
    const parsed = registerPatientSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid patient registration payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.registerPatient({
      tenantId: p.tenantId,
      actorId: p.principalId,
      actorRole: p.roles[0] || 'RECEPTIONIST',
      actorBranchIds: p.branchIds,
      idempotencyKey: idempotencyKey.trim(),
      requestId,
      ...parsed.data,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Get(':id')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async getDetail(@Param('id') rawPatientId: string, @Req() req: AuthenticatedRequest) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.getPatientDetail(tenantId, patientId, req.principal?.branchIds);
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post(':id/contacts/:contactId/verify')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async verifyContact(
    @Param('id') rawPatientId: string,
    @Param('contactId') rawContactId: string,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const contactId = assertUuidParam(rawContactId, 'contactId');
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.verifyPatientContact({
      tenantId: p.tenantId,
      patientId,
      contactId,
      actorId: p.principalId,
      actorRole: p.roles[0] || 'RECEPTIONIST',
      actorBranchIds: p.branchIds,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post(':id/relationships')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async linkRelationship(
    @Param('id') rawPatientId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const parsed = linkRelationshipSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid household relationship payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.linkFamilyRelationship({
      tenantId: p.tenantId,
      subjectPatientId: patientId,
      actorId: p.principalId,
      actorRole: p.roles[0] || 'RECEPTIONIST',
      actorBranchIds: p.branchIds,
      requestId,
      ...parsed.data,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post(':id/relationships/:relationshipId/revoke')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async revokeRelationship(
    @Param('id') rawPatientId: string,
    @Param('relationshipId') rawRelationshipId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const relationshipId = assertUuidParam(rawRelationshipId, 'relationshipId');
    const parsed = revokeSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'A revocation reason (min 3 chars) is required.',
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.revokeFamilyRelationship({
      tenantId: p.tenantId,
      patientId,
      relationshipId,
      reason: parsed.data.reason,
      actorId: p.principalId,
      actorRole: p.roles[0] || 'RECEPTIONIST',
      actorBranchIds: p.branchIds,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post(':id/communication-authorizations')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async grantCommunicationAuthorization(
    @Param('id') rawPatientId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const parsed = grantCommAuthSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid communication authorization payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.grantCommunicationAuthorization({
      tenantId: p.tenantId,
      patientId,
      actorId: p.principalId,
      actorRole: p.roles[0] || 'RECEPTIONIST',
      actorBranchIds: p.branchIds,
      requestId,
      ...parsed.data,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Post(':id/communication-authorizations/:authId/revoke')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'NEW_WORK')
  async revokeCommunicationAuthorization(
    @Param('id') rawPatientId: string,
    @Param('authId') rawAuthorizationId: string,
    @Body() rawBody: unknown,
    @Req() req: AuthenticatedRequest,
  ) {
    const p = req.principal;
    if (!p?.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const authorizationId = assertUuidParam(rawAuthorizationId, 'authId');
    const parsed = revokeSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'A revocation reason (min 3 chars) is required.',
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.revokeCommunicationAuthorization({
      tenantId: p.tenantId,
      patientId,
      authorizationId,
      reason: parsed.data.reason,
      actorId: p.principalId,
      actorRole: p.roles[0] || 'RECEPTIONIST',
      actorBranchIds: p.branchIds,
      requestId,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }

  @Get(':id/communication-route')
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  @RequireFeature('FEAT_CORE_PMS_5WAY_LOOKUP', 'HISTORICAL_READ_EXPORT')
  async resolveCommunicationRoute(
    @Param('id') rawPatientId: string,
    @Query('category') category: string | undefined,
    @Query('channel') channel: string | undefined,
    @Req() req: AuthenticatedRequest,
  ) {
    const tenantId = req.principal?.tenantId;
    if (!tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const patientId = assertUuidParam(rawPatientId, 'patientId');
    const catCheck = categoryEnum.safeParse(category);
    const chCheck = channelEnum.safeParse(channel);
    if (!catCheck.success || !chCheck.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Valid category and channel (SMS|EMAIL) query parameters are required.',
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.patients.resolveCommunicationDestination({
      tenantId,
      patientId,
      category: catCheck.data as CommunicationCategory,
      channel: chCheck.data as CommunicationChannel,
      actorBranchIds: req.principal?.branchIds,
    });
    return { data, meta: { request_id: requestId }, error: null };
  }
}
