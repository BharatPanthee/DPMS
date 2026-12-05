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
import { AttendanceStatus, SchedulingService, WorkflowStage } from './scheduling.service';

const uuidSchema = z.string().uuid();

const createChairSchema = z.object({
  branchId: z.string().uuid(),
  chairLabel: z.string().min(2).max(48),
  cleanupBufferMinutes: z.number().int().min(0).max(60).optional(),
  notes: z.string().max(300).optional(),
});

const updateChairSchema = z.object({
  chairLabel: z.string().min(2).max(48).optional(),
  isActive: z.boolean().optional(),
  cleanupBufferMinutes: z.number().int().min(0).max(60).optional(),
  notes: z.string().max(300).nullable().optional(),
});

const upsertShiftSchema = z.object({
  branchId: z.string().uuid(),
  staffAccountId: z.string().uuid(),
  dayOfWeek: z.number().int().min(0).max(6),
  startTimeLocal: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  endTimeLocal: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  breakStartLocal: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable().optional(),
  breakEndLocal: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable().optional(),
  travelBufferMinutes: z.number().int().min(0).max(120).optional(),
});

const createBlockSchema = z.object({
  branchId: z.string().uuid().nullable().optional(),
  staffAccountId: z.string().uuid().nullable().optional(),
  dentalChairId: z.string().uuid().nullable().optional(),
  blockType: z.enum(['DOCTOR_LEAVE', 'CLINIC_HOLIDAY', 'CHAIR_MAINTENANCE']),
  startAtUtc: z.string().datetime(),
  endAtUtc: z.string().datetime(),
  reason: z.string().min(3).max(300),
});

const attendanceLogSchema = z.object({
  branchId: z.string().uuid(),
  staffAccountId: z.string().uuid().optional(),
  action: z.enum(['CHECK_IN', 'CHECK_OUT']),
  notes: z.string().max(240).optional(),
});

const createContractSchema = z.object({
  branchId: z.string().uuid(),
  staffAccountId: z.string().uuid(),
  specialty: z.string().min(2).max(80),
  effectiveFromAd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  effectiveToAd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  scheduleSummary: z.string().max(160).optional(),
  commissionReference: z.string().max(120).optional(),
});

const bookAppointmentSchema = z.object({
  branchId: z.string().uuid(),
  patientId: z.string().uuid(),
  doctorId: z.string().uuid(),
  dentalChairId: z.string().uuid(),
  procedureCode: z.string().min(2).max(48).optional(),
  procedureLabel: z.string().min(2).max(140).optional(),
  durationMinutes: z.number().int().min(5).max(480).optional(),
  startAtUtc: z.string().datetime(),
  initialStatus: z.enum(['SLOT_REQUESTED', 'ACKNOWLEDGED_PENDING', 'CONFIRMED_BY_PATIENT']).optional(),
  occurrenceCount: z.number().int().min(1).max(24).optional(),
  seriesCalendar: z.enum(['BS', 'AD']).optional(),
  intervalType: z.enum(['WEEKLY', 'MONTHLY']).optional(),
  conflictPolicy: z.enum(['ALL_OR_NONE', 'ACCEPT_PARTIAL']).optional(),
  notes: z.string().max(400).optional(),
});

const acknowledgeSchema = z.object({
  doctorId: z.string().uuid().optional(),
  dentalChairId: z.string().uuid().optional(),
});

const publicConfirmActionSchema = z.object({
  token: z.string().min(16),
  action: z.enum(['CONFIRM', 'RESCHEDULE']),
  channel: z.enum(['EMAIL_LINK', 'SMS_LINK', 'WHATSAPP_LINK', 'PORTAL']).optional(),
  reason: z.string().max(300).optional(),
});

const attendanceStatusSchema = z.object({
  attendanceStatus: z.enum(['SCHEDULED', 'ARRIVED', 'COMPLETED', 'NO_SHOW', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

const releaseSchema = z.object({
  reason: z.string().min(3).max(300),
});

const addWaitlistSchema = z.object({
  branchId: z.string().uuid(),
  patientId: z.string().uuid(),
  preferredDoctorId: z.string().uuid().nullable().optional(),
  procedureLabel: z.string().min(2).max(140).optional(),
  desiredDurationMinutes: z.number().int().min(5).max(480).optional(),
  notes: z.string().max(300).optional(),
});

const blastOffersSchema = z.object({
  waitlistEntryIds: z.array(z.string().uuid()).min(1).max(20),
  offerTtlMinutes: z.number().int().min(5).max(240).optional(),
});

const claimWaitlistSchema = z.object({
  token: z.string().min(16),
});

const checkInSchema = z.object({
  branchId: z.string().uuid(),
  patientId: z.string().uuid(),
  appointmentId: z.string().uuid().nullable().optional(),
  assignedDoctorId: z.string().uuid().nullable().optional(),
  assignedChairId: z.string().uuid().nullable().optional(),
  painScore: z.number().int().min(0).max(10).nullable().optional(),
  chiefComplaint: z.string().max(300).nullable().optional(),
  emergencyOverride: z.boolean().optional(),
  emergencyReason: z.string().max(240).nullable().optional(),
  bypassTriage: z.boolean().optional(),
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
  assignedDoctorId: z.string().uuid().nullable().optional(),
  assignedChairId: z.string().uuid().nullable().optional(),
  painScore: z.number().int().min(0).max(10).nullable().optional(),
  emergencyOverride: z.boolean().optional(),
  emergencyReason: z.string().max(240).nullable().optional(),
});

function assertUuid(val: string, label: string): string {
  const parsed = uuidSchema.safeParse(val);
  if (!parsed.success) {
    throw new BadRequestException({ code: 'VALIDATION_ERROR', message: `${label} must be a valid UUID.` });
  }
  return parsed.data;
}

function assertStaffCtx(req: AuthenticatedRequest) {
  if (!req.principal?.tenantId) {
    throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context is required.' });
  }
  return {
    tenantId: req.principal.tenantId,
    actorId: req.principal.principalId,
    actorRole: req.principal.roles[0] ?? 'RECEPTIONIST',
    actorBranchIds: req.principal.branchIds,
    requestId: req.id || `req-${Date.now()}`,
  };
}

@Controller()
export class SchedulingController {
  constructor(private readonly scheduling: SchedulingService) {}

  // =========================================================================
  // Public 1-Tap Appointment Confirmation & Waitlist Slot Claim Endpoints
  // =========================================================================
  @Get('public/appointments/confirm/:token')
  async inspectConfirmation(@Param('token') token: string) {
    return this.scheduling.inspectConfirmationToken(token);
  }

  @Post('public/appointments/confirm')
  async actOnConfirmation(@Body() rawBody: unknown) {
    const parsed = publicConfirmActionSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid confirmation payload.' });
    }
    return this.scheduling.actOnConfirmationToken(parsed.data);
  }

  @Post('public/waitlist/claim')
  async claimWaitlistSlot(@Body() rawBody: unknown) {
    const parsed = claimWaitlistSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Valid claim token is required.' });
    }
    return this.scheduling.claimWaitlistOffer(parsed.data.token);
  }

  // =========================================================================
  // Chairs, Doctors, Shift Templates, Leaves, Attendance & Specialist Contracts
  // =========================================================================
  @Get('scheduling/chairs')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async listChairs(@Req() req: AuthenticatedRequest, @Query('branchId') branchId?: string) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listChairs({
      tenantId: ctx.tenantId,
      branchId: branchId ? assertUuid(branchId, 'branchId') : undefined,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('scheduling/chairs')
  @RequireAuth()
  @RequireMfa()
  @RequireRoles('CLINIC_OWNER_ADMIN')
  async createChair(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = createChairSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid chair payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.createChair({ ...ctx, ...parsed.data });
  }

  @Patch('scheduling/chairs/:chairId')
  @RequireAuth()
  @RequireMfa()
  @RequireRoles('CLINIC_OWNER_ADMIN')
  async updateChair(
    @Req() req: AuthenticatedRequest,
    @Param('chairId') chairId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = updateChairSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid chair update payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.updateChair({ ...ctx, chairId: assertUuid(chairId, 'chairId'), ...parsed.data });
  }

  @Get('scheduling/doctors')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async listDoctors(@Req() req: AuthenticatedRequest, @Query('branchId') branchId?: string) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listDoctors({
      tenantId: ctx.tenantId,
      branchId: branchId ? assertUuid(branchId, 'branchId') : undefined,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Get('scheduling/shifts')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async listShifts(@Req() req: AuthenticatedRequest, @Query('branchId') branchId?: string) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listShiftTemplates({
      tenantId: ctx.tenantId,
      branchId: branchId ? assertUuid(branchId, 'branchId') : undefined,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('scheduling/shifts')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN')
  async upsertShift(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = upsertShiftSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid shift template payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.upsertShiftTemplate({ ...ctx, ...parsed.data });
  }

  @Post('scheduling/blocks')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async createBlock(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = createBlockSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid leave/holiday block payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.createAvailabilityBlock({ ...ctx, ...parsed.data });
  }

  @Post('scheduling/attendance')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async logAttendance(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = attendanceLogSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid attendance payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.logStaffAttendance({
      ...ctx,
      branchId: parsed.data.branchId,
      staffAccountId: parsed.data.staffAccountId || ctx.actorId,
      action: parsed.data.action,
      notes: parsed.data.notes,
    });
  }

  @Get('scheduling/contracts')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  async listContracts(@Req() req: AuthenticatedRequest, @Query('branchId') branchId?: string) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listSpecialistContracts({
      tenantId: ctx.tenantId,
      branchId: branchId ? assertUuid(branchId, 'branchId') : undefined,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('scheduling/contracts')
  @RequireAuth()
  @RequireMfa()
  @RequireRoles('CLINIC_OWNER_ADMIN')
  async createContract(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = createContractSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid specialist contract payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.createSpecialistContract({ ...ctx, ...parsed.data });
  }

  // =========================================================================
  // Dual-Resource Calendar, Gap Finder, 2-Way Confirmation & Waitlist
  // =========================================================================
  @Get('scheduling/calendar')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async getCalendar(
    @Req() req: AuthenticatedRequest,
    @Query('branchId') branchId: string,
    @Query('dateAd') dateAd?: string,
  ) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listCalendar({
      tenantId: ctx.tenantId,
      branchId: assertUuid(branchId, 'branchId'),
      dateAd,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Get('scheduling/gaps')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async findGaps(
    @Req() req: AuthenticatedRequest,
    @Query('branchId') branchId: string,
    @Query('minGapMinutes') minGapMinutes?: string,
  ) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.findImmediateGaps({
      tenantId: ctx.tenantId,
      branchId: assertUuid(branchId, 'branchId'),
      minGapMinutes: minGapMinutes ? Number(minGapMinutes) : 15,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('appointments')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  async bookAppointment(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = bookAppointmentSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid appointment payload.',
        details: parsed.error.flatten(),
      });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.bookAppointment({ ...ctx, ...parsed.data });
  }

  @Post('appointments/:appointmentId/acknowledge')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_2WAY_VISIT_CONFIRM', 'NEW_WORK')
  async acknowledge(
    @Req() req: AuthenticatedRequest,
    @Param('appointmentId') appointmentId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = acknowledgeSchema.safeParse(rawBody || {});
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid acknowledge payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.acknowledgeSlotRequest({
      ...ctx,
      appointmentId: assertUuid(appointmentId, 'appointmentId'),
      ...parsed.data,
    });
  }

  @Post('appointments/:appointmentId/confirm-verbal')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async logVerbalConfirm(
    @Req() req: AuthenticatedRequest,
    @Param('appointmentId') appointmentId: string,
  ) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.logVerbalConfirmation({
      ...ctx,
      appointmentId: assertUuid(appointmentId, 'appointmentId'),
    });
  }

  @Patch('appointments/:appointmentId/attendance')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async updateAttendance(
    @Req() req: AuthenticatedRequest,
    @Param('appointmentId') appointmentId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = attendanceStatusSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid attendance status payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.updateAttendanceStatus({
      ...ctx,
      appointmentId: assertUuid(appointmentId, 'appointmentId'),
      attendanceStatus: parsed.data.attendanceStatus as AttendanceStatus,
      reason: parsed.data.reason,
    });
  }

  @Post('scheduling/evaluate-lead-times')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_2WAY_VISIT_CONFIRM', 'NEW_WORK')
  async evaluateLeadTimes(@Req() req: AuthenticatedRequest) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.evaluateConfirmationLeadTimes({ tenantId: ctx.tenantId });
  }

  @Post('appointments/:appointmentId/release')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_2WAY_VISIT_CONFIRM', 'NEW_WORK')
  async releaseToWaitlist(
    @Req() req: AuthenticatedRequest,
    @Param('appointmentId') appointmentId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = releaseSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Release reason (>= 3 chars) required.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.releaseAppointmentToWaitlist({
      ...ctx,
      appointmentId: assertUuid(appointmentId, 'appointmentId'),
      reason: parsed.data.reason,
    });
  }

  @Get('scheduling/waitlist')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST')
  async listWaitlist(@Req() req: AuthenticatedRequest, @Query('branchId') branchId?: string) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listWaitlistEntries({
      tenantId: ctx.tenantId,
      branchId: branchId ? assertUuid(branchId, 'branchId') : undefined,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('scheduling/waitlist')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  async addWaitlist(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = addWaitlistSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid waitlist entry payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.addWaitlistEntry({ ...ctx, ...parsed.data });
  }

  @Post('appointments/:appointmentId/blast-waitlist')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST')
  @RequireFeature('FEAT_2WAY_VISIT_CONFIRM', 'NEW_WORK')
  async blastWaitlist(
    @Req() req: AuthenticatedRequest,
    @Param('appointmentId') appointmentId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = blastOffersSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Select at least one waitlist entry.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.blastWaitlistOffers({
      ...ctx,
      releasedAppointmentId: assertUuid(appointmentId, 'appointmentId'),
      ...parsed.data,
    });
  }

  // =========================================================================
  // Live 5-Stage Patient Workflow Board & Emergency Priority Override
  // =========================================================================
  @Get('workflow/board')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async getWorkflowBoard(
    @Req() req: AuthenticatedRequest,
    @Query('branchId') branchId: string,
    @Query('dateAd') dateAd?: string,
  ) {
    const ctx = assertStaffCtx(req);
    return this.scheduling.listWorkflowBoard({
      tenantId: ctx.tenantId,
      branchId: assertUuid(branchId, 'branchId'),
      dateAd,
      actorBranchIds: ctx.actorBranchIds,
    });
  }

  @Post('workflow/checkin')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async checkIn(@Req() req: AuthenticatedRequest, @Body() rawBody: unknown) {
    const parsed = checkInSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid check-in payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.checkInArrival({ ...ctx, ...parsed.data });
  }

  @Patch('workflow/arrivals/:arrivalId/stage')
  @RequireAuth()
  @RequireRoles('CLINIC_OWNER_ADMIN', 'RECEPTIONIST', 'DENTIST_SPECIALIST', 'HYGIENIST')
  async transitionStage(
    @Req() req: AuthenticatedRequest,
    @Param('arrivalId') arrivalId: string,
    @Body() rawBody: unknown,
  ) {
    const parsed = transitionStageSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Invalid stage transition payload.' });
    }
    const ctx = assertStaffCtx(req);
    return this.scheduling.transitionWorkflowStage({
      ...ctx,
      arrivalId: assertUuid(arrivalId, 'arrivalId'),
      ...parsed.data,
      nextStage: parsed.data.nextStage as WorkflowStage,
    });
  }
}
