import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { adToBs, getClinicBusinessDateAd } from '@dpms/bs-calendar';
import { evaluateEntitlement } from '@dpms/shared';
import { EntitlementCacheService } from '../../common/cache/entitlement-cache.service';
import { DatabaseService } from '../../common/db/database.service';
import { OutboxService } from '../../common/outbox/outbox.service';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import {
  DEFAULT_PROCEDURE_DURATIONS,
  ImmediateGapCandidate,
  TimeIntervalMs,
  computeImmediateChairGaps,
  generateRecurringSlots,
  signSchedulingToken,
  verifySchedulingToken,
} from './scheduling-tokens.util';

const NEPAL_OFFSET_MS = 5 * 3600_000 + 45 * 60_000;

export type ConfirmStatus =
  | 'SLOT_REQUESTED'
  | 'ACKNOWLEDGED_PENDING'
  | 'CONFIRMED_BY_PATIENT'
  | 'RESCHEDULE_REQUESTED'
  | 'UNCONFIRMED_AT_RISK'
  | 'RELEASED_TO_WAITLIST'
  | 'CANCELLED';

export type AttendanceStatus = 'SCHEDULED' | 'ARRIVED' | 'COMPLETED' | 'NO_SHOW' | 'CANCELLED';

export type WorkflowStage =
  | 'ARRIVED'
  | 'TRIAGE'
  | 'WAITING'
  | 'IN_CHAIR'
  | 'READY_FOR_CHECKOUT'
  | 'CHECKED_OUT'
  | 'LEFT_WITHOUT_BEING_SEEN'
  | 'CANCELLED';

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function assertBranchAllowed(actorBranchIds: string[] | undefined, targetBranchId: string): void {
  if (actorBranchIds && actorBranchIds.length > 0 && !actorBranchIds.includes(targetBranchId)) {
    throw new ForbiddenException({
      code: 'BRANCH_SCOPE_DENIED',
      message: 'Your role assignment does not permit access to this clinic branch.',
    });
  }
}

function toBsDateFromUtc(date: Date): string {
  const nepalAd = new Date(date.getTime() + NEPAL_OFFSET_MS).toISOString().slice(0, 10);
  return adToBs(nepalAd);
}

function nepalDayOfWeek(date: Date): number {
  return new Date(date.getTime() + NEPAL_OFFSET_MS).getUTCDay(); // 0=Sun..6=Sat
}

function nepalLocalTimeToUtcMs(businessDateAd: string, timeStr: string): number {
  const [y, m, d] = businessDateAd.split('-').map(Number);
  const [hh, mm, ss = 0] = timeStr.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm, ss) - NEPAL_OFFSET_MS;
}

@Injectable()
export class SchedulingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly authService: AuthService,
    private readonly entitlements: EntitlementCacheService,
  ) {}

  private get tokenSecret(): Buffer {
    return this.authService.config.jwtAccessSecret;
  }

  private async assertTwoWayConfirmEnabled(tenantId: string): Promise<void> {
    const ent = await this.entitlements.getEntitlements(tenantId);
    const decision = evaluateEntitlement(ent, 'FEAT_2WAY_VISIT_CONFIRM', 'NEW_WORK');
    if (!decision.allowed) {
      throw new ForbiddenException({
        code: decision.code || 'FEATURE_DISABLED',
        message: decision.reason || 'FEAT_2WAY_VISIT_CONFIRM is not enabled for this clinic.',
      });
    }
  }

  // =========================================================================
  // 1. Physical Dental Chairs Within Tenant Quota (US-P2-001 / FR-SCH-01)
  // =========================================================================
  async listChairs(params: { tenantId: string; branchId?: string; actorBranchIds?: string[] }) {
    if (params.branchId) {
      assertBranchAllowed(params.actorBranchIds, params.branchId);
    }
    const ent = await this.entitlements.getEntitlements(params.tenantId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const args: unknown[] = [params.tenantId];
      let filter = '';
      if (params.branchId) {
        args.push(params.branchId);
        filter += ` AND c.branch_id = $${args.length}`;
      } else if (params.actorBranchIds && params.actorBranchIds.length > 0) {
        args.push(params.actorBranchIds);
        filter += ` AND c.branch_id = ANY($${args.length}::uuid[])`;
      }

      const res = await client.query(
        `SELECT c.id, c.branch_id, b.name AS branch_name, c.chair_label, c.is_active,
                c.cleanup_buffer_minutes, c.notes, c.created_at_utc
           FROM dental_chairs c
           JOIN branches b ON b.tenant_id = c.tenant_id AND b.id = c.branch_id
          WHERE c.tenant_id = $1 ${filter}
          ORDER BY b.name ASC, c.chair_label ASC`,
        args,
      );
      const activeTotalRes = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM dental_chairs WHERE tenant_id = $1 AND is_active = TRUE',
        [params.tenantId],
      );
      return {
        maxDentalChairs: ent?.maxDentalChairs ?? 2,
        activeDentalChairs: Number(activeTotalRes.rows[0]?.cnt ?? 0),
        chairs: res.rows.map((r) => ({
          chairId: r.id as string,
          branchId: r.branch_id as string,
          branchName: r.branch_name as string,
          chairLabel: r.chair_label as string,
          isActive: Boolean(r.is_active),
          cleanupBufferMinutes: Number(r.cleanup_buffer_minutes ?? 10),
          notes: (r.notes as string | null) ?? null,
        })),
      };
    });
  }

  async createChair(params: {
    tenantId: string;
    branchId: string;
    chairLabel: string;
    cleanupBufferMinutes?: number;
    notes?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    try {
      return await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const res = await client.query(
          `INSERT INTO dental_chairs (tenant_id, branch_id, chair_label, cleanup_buffer_minutes, notes, is_active)
           VALUES ($1, $2, $3, $4, $5, TRUE)
           RETURNING id, branch_id, chair_label, is_active, cleanup_buffer_minutes, notes`,
          [
            params.tenantId,
            params.branchId,
            params.chairLabel.trim(),
            params.cleanupBufferMinutes ?? 10,
            params.notes?.trim() || null,
          ],
        );
        const row = res.rows[0];
        await this.audit.record(client, {
          tenantId: params.tenantId,
          branchId: params.branchId,
          actorId: params.actorId,
          actorRole: params.actorRole,
          requestId: params.requestId,
          entityType: 'dental_chair',
          entityId: row.id as string,
          operation: 'CREATE_CHAIR',
          change: { chairLabel: row.chair_label, cleanupBufferMinutes: row.cleanup_buffer_minutes },
        });
        return {
          chairId: row.id as string,
          branchId: row.branch_id as string,
          chairLabel: row.chair_label as string,
          isActive: Boolean(row.is_active),
          cleanupBufferMinutes: Number(row.cleanup_buffer_minutes),
          notes: (row.notes as string | null) ?? null,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('CHAIR_QUOTA_EXCEEDED')) {
        throw new ForbiddenException({
          code: 'CHAIR_QUOTA_EXCEEDED',
          message: msg,
        });
      }
      if ((err as { code?: string })?.code === '23505') {
        throw new ConflictException({
          code: 'CHAIR_LABEL_EXISTS',
          message: `A dental chair named "${params.chairLabel}" already exists in this branch.`,
        });
      }
      throw err;
    }
  }

  async updateChair(params: {
    tenantId: string;
    chairId: string;
    chairLabel?: string;
    isActive?: boolean;
    cleanupBufferMinutes?: number;
    notes?: string | null;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    try {
      return await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const cur = await client.query(
          'SELECT id, branch_id, chair_label, is_active, cleanup_buffer_minutes, notes FROM dental_chairs WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [params.tenantId, params.chairId],
        );
        if (cur.rowCount === 0) {
          throw new NotFoundException({ code: 'CHAIR_NOT_FOUND', message: 'Dental chair not found.' });
        }
        const existing = cur.rows[0];
        assertBranchAllowed(params.actorBranchIds, existing.branch_id as string);

        const nextLabel = params.chairLabel?.trim() || (existing.chair_label as string);
        const nextActive = params.isActive !== undefined ? params.isActive : Boolean(existing.is_active);
        const nextBuffer =
          params.cleanupBufferMinutes !== undefined
            ? params.cleanupBufferMinutes
            : Number(existing.cleanup_buffer_minutes ?? 10);
        const nextNotes = params.notes !== undefined ? params.notes : (existing.notes as string | null);

        const upd = await client.query(
          `UPDATE dental_chairs
              SET chair_label = $3, is_active = $4, cleanup_buffer_minutes = $5, notes = $6, version = version + 1
            WHERE tenant_id = $1 AND id = $2
            RETURNING id, branch_id, chair_label, is_active, cleanup_buffer_minutes, notes`,
          [params.tenantId, params.chairId, nextLabel, nextActive, nextBuffer, nextNotes],
        );

        await this.audit.record(client, {
          tenantId: params.tenantId,
          branchId: existing.branch_id as string,
          actorId: params.actorId,
          actorRole: params.actorRole,
          requestId: params.requestId,
          entityType: 'dental_chair',
          entityId: params.chairId,
          operation: 'UPDATE_CHAIR',
          change: {
            before: { chairLabel: existing.chair_label, isActive: existing.is_active },
            after: { chairLabel: nextLabel, isActive: nextActive, cleanupBufferMinutes: nextBuffer },
          },
        });

        const row = upd.rows[0];
        return {
          chairId: row.id as string,
          branchId: row.branch_id as string,
          chairLabel: row.chair_label as string,
          isActive: Boolean(row.is_active),
          cleanupBufferMinutes: Number(row.cleanup_buffer_minutes),
          notes: (row.notes as string | null) ?? null,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('CHAIR_QUOTA_EXCEEDED')) {
        throw new ForbiddenException({ code: 'CHAIR_QUOTA_EXCEEDED', message: msg });
      }
      throw err;
    }
  }

  // =========================================================================
  // 2. Doctor Shifts, Leaves/Holidays, Attendance & Specialist Contracts
  //    (US-P2-002 / FR-SCH-01)
  // =========================================================================
  async listDoctors(params: { tenantId: string; branchId?: string; actorBranchIds?: string[] }) {
    if (params.branchId) assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const args: unknown[] = [params.tenantId];
      let branchJoin = '';
      if (params.branchId) {
        args.push(params.branchId);
        branchJoin = `AND EXISTS (
          SELECT 1 FROM membership_branches mb
           WHERE mb.tenant_id = sm.tenant_id AND mb.membership_id = sm.id AND mb.branch_id = $${args.length}
        )`;
      }
      const res = await client.query(
        `SELECT DISTINCT sa.id, sa.full_name, sa.email,
                array_agg(DISTINCT mr.role) AS roles
           FROM staff_accounts sa
           JOIN staff_memberships sm ON sm.tenant_id = sa.tenant_id AND sm.staff_account_id = sa.id AND sm.is_active = TRUE
           JOIN membership_roles mr ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
          WHERE sa.tenant_id = $1
            AND mr.role IN ('CLINIC_OWNER_ADMIN', 'DENTIST_SPECIALIST', 'HYGIENIST')
            ${branchJoin}
          GROUP BY sa.id, sa.full_name, sa.email
          ORDER BY sa.full_name ASC`,
        args,
      );
      return {
        doctors: res.rows.map((r) => ({
          doctorId: r.id as string,
          fullName: r.full_name as string,
          email: r.email as string,
          roles: (r.roles as string[]) || [],
        })),
      };
    });
  }

  async upsertShiftTemplate(params: {
    tenantId: string;
    branchId: string;
    staffAccountId: string;
    dayOfWeek: number;
    startTimeLocal: string;
    endTimeLocal: string;
    breakStartLocal?: string | null;
    breakEndLocal?: string | null;
    travelBufferMinutes?: number;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        `INSERT INTO doctor_shift_templates
           (tenant_id, branch_id, staff_account_id, day_of_week, start_time_local, end_time_local,
            break_start_local, break_end_local, travel_buffer_minutes, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)
         ON CONFLICT (tenant_id, branch_id, staff_account_id, day_of_week)
         DO UPDATE SET
           start_time_local = EXCLUDED.start_time_local,
           end_time_local = EXCLUDED.end_time_local,
           break_start_local = EXCLUDED.break_start_local,
           break_end_local = EXCLUDED.break_end_local,
           travel_buffer_minutes = EXCLUDED.travel_buffer_minutes,
           is_active = TRUE,
           updated_at_utc = now()
         RETURNING id, branch_id, staff_account_id, day_of_week, start_time_local, end_time_local,
                   break_start_local, break_end_local, travel_buffer_minutes`,
        [
          params.tenantId,
          params.branchId,
          params.staffAccountId,
          params.dayOfWeek,
          params.startTimeLocal,
          params.endTimeLocal,
          params.breakStartLocal || null,
          params.breakEndLocal || null,
          params.travelBufferMinutes ?? 0,
        ],
      );
      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'doctor_shift_template',
        entityId: res.rows[0].id as string,
        operation: 'UPSERT_SHIFT_TEMPLATE',
        change: {
          staffAccountId: params.staffAccountId,
          dayOfWeek: params.dayOfWeek,
          startTimeLocal: params.startTimeLocal,
          endTimeLocal: params.endTimeLocal,
        },
      });
      const r = res.rows[0];
      return {
        shiftId: r.id as string,
        branchId: r.branch_id as string,
        staffAccountId: r.staff_account_id as string,
        dayOfWeek: Number(r.day_of_week),
        startTimeLocal: String(r.start_time_local).slice(0, 5),
        endTimeLocal: String(r.end_time_local).slice(0, 5),
        breakStartLocal: r.break_start_local ? String(r.break_start_local).slice(0, 5) : null,
        breakEndLocal: r.break_end_local ? String(r.break_end_local).slice(0, 5) : null,
        travelBufferMinutes: Number(r.travel_buffer_minutes),
      };
    });
  }

  async listShiftTemplates(params: { tenantId: string; branchId?: string; actorBranchIds?: string[] }) {
    if (params.branchId) assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const args: unknown[] = [params.tenantId];
      let filter = '';
      if (params.branchId) {
        args.push(params.branchId);
        filter += ` AND st.branch_id = $${args.length}`;
      }
      const res = await client.query(
        `SELECT st.id, st.branch_id, st.staff_account_id, sa.full_name AS doctor_name,
                st.day_of_week, st.start_time_local, st.end_time_local,
                st.break_start_local, st.break_end_local, st.travel_buffer_minutes
           FROM doctor_shift_templates st
           JOIN staff_accounts sa ON sa.tenant_id = st.tenant_id AND sa.id = st.staff_account_id
          WHERE st.tenant_id = $1 AND st.is_active = TRUE ${filter}
          ORDER BY sa.full_name ASC, st.day_of_week ASC`,
        args,
      );
      return {
        shifts: res.rows.map((r) => ({
          shiftId: r.id as string,
          branchId: r.branch_id as string,
          staffAccountId: r.staff_account_id as string,
          doctorName: r.doctor_name as string,
          dayOfWeek: Number(r.day_of_week),
          startTimeLocal: String(r.start_time_local).slice(0, 5),
          endTimeLocal: String(r.end_time_local).slice(0, 5),
          breakStartLocal: r.break_start_local ? String(r.break_start_local).slice(0, 5) : null,
          breakEndLocal: r.break_end_local ? String(r.break_end_local).slice(0, 5) : null,
          travelBufferMinutes: Number(r.travel_buffer_minutes),
        })),
      };
    });
  }

  /**
   * Creates a Doctor Leave, Clinic Holiday, or Chair Maintenance block (FR-SCH-01).
   * Explicitly returns any impacted active appointments requiring reassignment/cancellation (never erases them silently).
   */
  async createAvailabilityBlock(params: {
    tenantId: string;
    branchId?: string | null;
    staffAccountId?: string | null;
    dentalChairId?: string | null;
    blockType: 'DOCTOR_LEAVE' | 'CLINIC_HOLIDAY' | 'CHAIR_MAINTENANCE';
    startAtUtc: string;
    endAtUtc: string;
    reason: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    if (params.branchId) assertBranchAllowed(params.actorBranchIds, params.branchId);
    const start = new Date(params.startAtUtc);
    const end = new Date(params.endAtUtc);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) {
      throw new BadRequestException({ code: 'INVALID_TIME_RANGE', message: 'endAtUtc must be after startAtUtc.' });
    }
    const bsDate = toBsDateFromUtc(start);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const ins = await client.query(
        `INSERT INTO doctor_leave_and_holidays
           (tenant_id, branch_id, staff_account_id, dental_chair_id, block_type, start_at_utc, end_at_utc,
            bs_date_formatted, reason, created_by_staff_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, block_type, start_at_utc, end_at_utc, bs_date_formatted, reason`,
        [
          params.tenantId,
          params.branchId ?? null,
          params.staffAccountId ?? null,
          params.dentalChairId ?? null,
          params.blockType,
          start.toISOString(),
          end.toISOString(),
          bsDate,
          params.reason.trim(),
          params.actorId,
        ],
      );

      // Identify impacted active appointments per FR-SCH-01 (requiring reassignment/cancellation workflow)
      const impactArgs: unknown[] = [params.tenantId, start.toISOString(), end.toISOString()];
      let impactFilter = '';
      if (params.blockType === 'DOCTOR_LEAVE' && params.staffAccountId) {
        impactArgs.push(params.staffAccountId);
        impactFilter = `AND a.doctor_id = $${impactArgs.length}`;
      } else if (params.blockType === 'CHAIR_MAINTENANCE' && params.dentalChairId) {
        impactArgs.push(params.dentalChairId);
        impactFilter = `AND a.dental_chair_id = $${impactArgs.length}`;
      } else if (params.branchId) {
        impactArgs.push(params.branchId);
        impactFilter = `AND a.branch_id = $${impactArgs.length}`;
      }

      const impactedRes = await client.query(
        `SELECT a.id, p.opd_id, p.full_name_display, a.start_at_utc, a.end_at_utc, a.confirm_status
           FROM appointments a
           JOIN patients p ON p.tenant_id = a.tenant_id AND p.id = a.patient_id
          WHERE a.tenant_id = $1
            AND a.confirm_status IN ('ACKNOWLEDGED_PENDING', 'CONFIRMED_BY_PATIENT', 'UNCONFIRMED_AT_RISK')
            AND a.attendance_status NOT IN ('CANCELLED', 'NO_SHOW')
            AND tstzrange(a.start_at_utc, a.end_at_utc, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')
            ${impactFilter}
          ORDER BY a.start_at_utc ASC`,
        impactArgs,
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId ?? null,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'availability_block',
        entityId: ins.rows[0].id as string,
        operation: 'CREATE_AVAILABILITY_BLOCK',
        change: {
          blockType: params.blockType,
          bsDate,
          impactedAppointments: impactedRes.rowCount,
        },
      });

      return {
        blockId: ins.rows[0].id as string,
        blockType: ins.rows[0].block_type as string,
        startAtUtc: new Date(ins.rows[0].start_at_utc).toISOString(),
        endAtUtc: new Date(ins.rows[0].end_at_utc).toISOString(),
        bsDateFormatted: ins.rows[0].bs_date_formatted as string,
        reason: ins.rows[0].reason as string,
        impactedAppointments: impactedRes.rows.map((r) => ({
          appointmentId: r.id as string,
          opdId: r.opd_id as string,
          patientName: r.full_name_display as string,
          startAtUtc: new Date(r.start_at_utc).toISOString(),
          endAtUtc: new Date(r.end_at_utc).toISOString(),
          confirmStatus: r.confirm_status as string,
        })),
      };
    });
  }

  async logStaffAttendance(params: {
    tenantId: string;
    branchId: string;
    staffAccountId: string;
    action: 'CHECK_IN' | 'CHECK_OUT';
    notes?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    const now = new Date();
    const businessDateAd = getClinicBusinessDateAd(now);
    const bsDate = adToBs(businessDateAd);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      if (params.action === 'CHECK_OUT') {
        const upd = await client.query(
          `UPDATE staff_attendance_logs
              SET checked_out_at_utc = now(), notes = COALESCE($4, notes)
            WHERE id = (
              SELECT id FROM staff_attendance_logs
               WHERE tenant_id = $1 AND branch_id = $2 AND staff_account_id = $3
                 AND business_date_ad = $5 AND checked_out_at_utc IS NULL
               ORDER BY checked_in_at_utc DESC
               LIMIT 1
            )
            RETURNING id, checked_in_at_utc, checked_out_at_utc, bs_date_formatted`,
          [params.tenantId, params.branchId, params.staffAccountId, params.notes || null, businessDateAd],
        );
        if (upd.rowCount === 0) {
          throw new BadRequestException({
            code: 'NO_ACTIVE_CHECKIN',
            message: 'No active attendance check-in found for today.',
          });
        }
        return {
          attendanceId: upd.rows[0].id as string,
          action: 'CHECK_OUT' as const,
          bsDateFormatted: upd.rows[0].bs_date_formatted as string,
          checkedInAtUtc: new Date(upd.rows[0].checked_in_at_utc).toISOString(),
          checkedOutAtUtc: new Date(upd.rows[0].checked_out_at_utc).toISOString(),
        };
      }

      const ins = await client.query(
        `INSERT INTO staff_attendance_logs
           (tenant_id, branch_id, staff_account_id, business_date_ad, bs_date_formatted, notes)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, checked_in_at_utc, bs_date_formatted`,
        [params.tenantId, params.branchId, params.staffAccountId, businessDateAd, bsDate, params.notes || null],
      );
      return {
        attendanceId: ins.rows[0].id as string,
        action: 'CHECK_IN' as const,
        bsDateFormatted: ins.rows[0].bs_date_formatted as string,
        checkedInAtUtc: new Date(ins.rows[0].checked_in_at_utc).toISOString(),
        checkedOutAtUtc: null,
      };
    });
  }

  async createSpecialistContract(params: {
    tenantId: string;
    branchId: string;
    staffAccountId: string;
    specialty: string;
    effectiveFromAd: string;
    effectiveToAd?: string | null;
    scheduleSummary?: string;
    commissionReference?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const ins = await client.query(
        `INSERT INTO specialist_contracts
           (tenant_id, branch_id, staff_account_id, specialty, effective_from_ad, effective_to_ad,
            schedule_summary, commission_reference)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, specialty, effective_from_ad, effective_to_ad, schedule_summary, commission_reference`,
        [
          params.tenantId,
          params.branchId,
          params.staffAccountId,
          params.specialty.trim(),
          params.effectiveFromAd,
          params.effectiveToAd || null,
          params.scheduleSummary?.trim() || null,
          params.commissionReference?.trim() || null,
        ],
      );
      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'specialist_contract',
        entityId: ins.rows[0].id as string,
        operation: 'CREATE_SPECIALIST_CONTRACT',
        change: { staffAccountId: params.staffAccountId, specialty: params.specialty },
      });
      const r = ins.rows[0];
      return {
        contractId: r.id as string,
        specialty: r.specialty as string,
        effectiveFromAd: new Date(r.effective_from_ad).toISOString().slice(0, 10),
        effectiveToAd: r.effective_to_ad ? new Date(r.effective_to_ad).toISOString().slice(0, 10) : null,
        scheduleSummary: (r.schedule_summary as string | null) ?? null,
        commissionReference: (r.commission_reference as string | null) ?? null,
      };
    });
  }

  async listSpecialistContracts(params: { tenantId: string; branchId?: string; actorBranchIds?: string[] }) {
    if (params.branchId) assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const args: unknown[] = [params.tenantId];
      let filter = '';
      if (params.branchId) {
        args.push(params.branchId);
        filter += ` AND sc.branch_id = $${args.length}`;
      }
      const res = await client.query(
        `SELECT sc.id, sc.branch_id, sc.staff_account_id, sa.full_name AS doctor_name,
                sc.specialty, sc.effective_from_ad, sc.effective_to_ad, sc.schedule_summary, sc.commission_reference
           FROM specialist_contracts sc
           JOIN staff_accounts sa ON sa.tenant_id = sc.tenant_id AND sa.id = sc.staff_account_id
          WHERE sc.tenant_id = $1 AND sc.is_active = TRUE ${filter}
          ORDER BY sc.created_at_utc DESC`,
        args,
      );
      return {
        contracts: res.rows.map((r) => ({
          contractId: r.id as string,
          branchId: r.branch_id as string,
          staffAccountId: r.staff_account_id as string,
          doctorName: r.doctor_name as string,
          specialty: r.specialty as string,
          effectiveFromAd: new Date(r.effective_from_ad).toISOString().slice(0, 10),
          effectiveToAd: r.effective_to_ad ? new Date(r.effective_to_ad).toISOString().slice(0, 10) : null,
          scheduleSummary: (r.schedule_summary as string | null) ?? null,
          commissionReference: (r.commission_reference as string | null) ?? null,
        })),
      };
    });
  }

  // =========================================================================
  // 3. Dual-Resource Calendar Booking & Immediate Chair Gap Finder
  //    (US-P2-003 & US-P2-004 / FR-SCH-02)
  // =========================================================================
  private async checkAvailabilityBlocksInTx(
    client: PoolClient,
    tenantId: string,
    branchId: string,
    doctorId: string,
    chairId: string,
    startAtUtc: Date,
    endAtUtc: Date,
  ): Promise<string | null> {
    const res = await client.query(
      `SELECT block_type, reason
         FROM doctor_leave_and_holidays
        WHERE tenant_id = $1
          AND tstzrange(start_at_utc, end_at_utc, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')
          AND (
            (block_type = 'CLINIC_HOLIDAY' AND (branch_id IS NULL OR branch_id = $4)) OR
            (block_type = 'DOCTOR_LEAVE' AND staff_account_id = $5) OR
            (block_type = 'CHAIR_MAINTENANCE' AND dental_chair_id = $6)
          )
        LIMIT 1`,
      [tenantId, startAtUtc.toISOString(), endAtUtc.toISOString(), branchId, doctorId, chairId],
    );
    if (res.rowCount && res.rowCount > 0) {
      return `${res.rows[0].block_type}: ${res.rows[0].reason}`;
    }
    return null;
  }

  private async checkDoctorShiftInTx(
    client: PoolClient,
    tenantId: string,
    branchId: string,
    doctorId: string,
    start: Date,
    end: Date,
  ): Promise<string | null> {
    // Only enforce shift templates once the doctor has at least one active shift configured at this branch.
    const anyShiftRes = await client.query(
      `SELECT 1 FROM doctor_shift_templates
        WHERE tenant_id = $1 AND branch_id = $2 AND staff_account_id = $3 AND is_active = TRUE
        LIMIT 1`,
      [tenantId, branchId, doctorId],
    );
    if (anyShiftRes.rowCount === 0) {
      return null;
    }

    const nepalStartDateAd = new Date(start.getTime() + NEPAL_OFFSET_MS).toISOString().slice(0, 10);
    const nepalEndDateAd = new Date(end.getTime() + NEPAL_OFFSET_MS).toISOString().slice(0, 10);
    if (nepalStartDateAd !== nepalEndDateAd) {
      return 'Appointment spans across midnight outside configured doctor shift hours.';
    }

    const dow = nepalDayOfWeek(start);
    const shiftRes = await client.query(
      `SELECT start_time_local, end_time_local, break_start_local, break_end_local
         FROM doctor_shift_templates
        WHERE tenant_id = $1 AND branch_id = $2 AND staff_account_id = $3
          AND day_of_week = $4 AND is_active = TRUE
        LIMIT 1`,
      [tenantId, branchId, doctorId, dow],
    );
    if (shiftRes.rowCount === 0) {
      return 'Doctor has no active shift scheduled on this weekday at this branch.';
    }

    const s = shiftRes.rows[0];
    const shiftStartMs = nepalLocalTimeToUtcMs(nepalStartDateAd, String(s.start_time_local));
    const shiftEndMs = nepalLocalTimeToUtcMs(nepalStartDateAd, String(s.end_time_local));
    const startMs = start.getTime();
    const endMs = end.getTime();

    if (startMs < shiftStartMs || endMs > shiftEndMs) {
      return `Outside doctor shift hours (${String(s.start_time_local).slice(0, 5)}–${String(s.end_time_local).slice(0, 5)} NPT).`;
    }

    if (s.break_start_local && s.break_end_local) {
      const breakStartMs = nepalLocalTimeToUtcMs(nepalStartDateAd, String(s.break_start_local));
      const breakEndMs = nepalLocalTimeToUtcMs(nepalStartDateAd, String(s.break_end_local));
      if (startMs < breakEndMs && endMs > breakStartMs) {
        return `Overlaps doctor scheduled break (${String(s.break_start_local).slice(0, 5)}–${String(s.break_end_local).slice(0, 5)} NPT).`;
      }
    }

    return null;
  }

  async bookAppointment(params: {
    tenantId: string;
    branchId: string;
    patientId: string;
    doctorId: string;
    dentalChairId: string;
    procedureCode?: string;
    procedureLabel?: string;
    durationMinutes?: number;
    startAtUtc: string;
    initialStatus?: 'SLOT_REQUESTED' | 'ACKNOWLEDGED_PENDING' | 'CONFIRMED_BY_PATIENT';
    occurrenceCount?: number;
    seriesCalendar?: 'BS' | 'AD';
    intervalType?: 'WEEKLY' | 'MONTHLY';
    conflictPolicy?: 'ALL_OR_NONE' | 'ACCEPT_PARTIAL';
    notes?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    const procCode = (params.procedureCode || 'CONSULT').toUpperCase();
    const defaults = DEFAULT_PROCEDURE_DURATIONS[procCode] || DEFAULT_PROCEDURE_DURATIONS.CONSULT;
    const durationMinutes = params.durationMinutes ?? defaults.durationMinutes;
    const procedureLabel = params.procedureLabel?.trim() || defaults.label;
    const startDate = new Date(params.startAtUtc);
    if (!Number.isFinite(startDate.getTime())) {
      throw new BadRequestException({ code: 'INVALID_START_TIME', message: 'Valid ISO startAtUtc is required.' });
    }

    const occurrenceCount = Math.max(1, Math.min(params.occurrenceCount ?? 1, 24));
    const seriesCalendar = params.seriesCalendar ?? 'BS';
    const intervalType = params.intervalType ?? 'MONTHLY';
    const conflictPolicy = params.conflictPolicy ?? 'ALL_OR_NONE';
    const confirmStatus: ConfirmStatus = params.initialStatus ?? 'ACKNOWLEDGED_PENDING';
    const seriesId = occurrenceCount > 1 ? randomUUID() : null;

    const slots = generateRecurringSlots({
      startAtUtc: startDate,
      durationMinutes,
      occurrenceCount,
      seriesCalendar,
      intervalType,
    });

    const created: Array<{
      appointmentId: string;
      startAtUtc: string;
      endAtUtc: string;
      bsDateFormatted: string;
      confirmStatus: ConfirmStatus;
      confirmToken: string | null;
    }> = [];
    const skippedConflicts: Array<{ startAtUtc: string; bsDateFormatted: string; reason: string }> = [];

    try {
      await this.db.withTenantTransaction(params.tenantId, async (client) => {
        // Verify chair is active and belongs to target branch
        const chairRes = await client.query(
          'SELECT id, cleanup_buffer_minutes, is_active FROM dental_chairs WHERE tenant_id = $1 AND id = $2 AND branch_id = $3',
          [params.tenantId, params.dentalChairId, params.branchId],
        );
        if (chairRes.rowCount === 0 || !chairRes.rows[0].is_active) {
          throw new BadRequestException({
            code: 'CHAIR_UNAVAILABLE',
            message: 'Selected dental chair is inactive or does not belong to this branch.',
          });
        }
        const cleanupBufferMinutes = Number(chairRes.rows[0].cleanup_buffer_minutes ?? 10);

        // Verify doctor has active staff membership
        const docRes = await client.query(
          `SELECT sa.id FROM staff_accounts sa
             JOIN staff_memberships sm ON sm.tenant_id = sa.tenant_id AND sm.staff_account_id = sa.id AND sm.is_active = TRUE
            WHERE sa.tenant_id = $1 AND sa.id = $2`,
          [params.tenantId, params.doctorId],
        );
        if (docRes.rowCount === 0) {
          throw new BadRequestException({
            code: 'DOCTOR_UNAVAILABLE',
            message: 'Selected clinician is not active in this clinic.',
          });
        }

        for (let idx = 0; idx < slots.length; idx += 1) {
          const slot = slots[idx];
          const savepoint = `sp_occ_${idx}`;
          await client.query(`SAVEPOINT ${savepoint}`);

          try {
            if (confirmStatus !== 'SLOT_REQUESTED') {
              const shiftViolation = await this.checkDoctorShiftInTx(
                client,
                params.tenantId,
                params.branchId,
                params.doctorId,
                slot.startAtUtc,
                slot.endAtUtc,
              );
              if (shiftViolation) {
                throw new ConflictException({
                  code: 'OUTSIDE_DOCTOR_SHIFT',
                  message: shiftViolation,
                });
              }

              const blockReason = await this.checkAvailabilityBlocksInTx(
                client,
                params.tenantId,
                params.branchId,
                params.doctorId,
                params.dentalChairId,
                slot.startAtUtc,
                slot.endAtUtc,
              );
              if (blockReason) {
                throw new ConflictException({
                  code: 'AVAILABILITY_BLOCKED',
                  message: `Slot blocked by ${blockReason}`,
                });
              }
            }

            const appointmentId = randomUUID();
            let confirmToken: string | null = null;
            let confirmTokenHash: string | null = null;
            let confirmTokenNonce: string | null = null;
            let confirmTokenExpiresAtUtc: string | null = null;

            if (confirmStatus === 'ACKNOWLEDGED_PENDING') {
              confirmTokenNonce = randomBytes(12).toString('hex');
              const expEpoch = Math.max(
                Math.floor(Date.now() / 1000) + 300,
                Math.floor(slot.startAtUtc.getTime() / 1000),
              );
              confirmTokenExpiresAtUtc = new Date(expEpoch * 1000).toISOString();
              confirmToken = signSchedulingToken(
                {
                  purpose: 'CONFIRM',
                  tid: params.tenantId,
                  targetId: appointmentId,
                  ver: 1,
                  nonce: confirmTokenNonce,
                  exp: expEpoch,
                },
                this.tokenSecret,
              );
              confirmTokenHash = sha256Hex(confirmToken);
            }

            const chairReservedUntilUtc = new Date(slot.endAtUtc.getTime() + cleanupBufferMinutes * 60_000);
            await client.query(
              `INSERT INTO appointments (
                 id, tenant_id, branch_id, patient_id, doctor_id, dental_chair_id,
                 procedure_code, procedure_label, duration_minutes, cleanup_buffer_minutes,
                 start_at_utc, end_at_utc, chair_reserved_until_utc, bs_date_formatted,
                 confirm_status, attendance_status,
                 confirmed_channel, confirmed_at_utc, confirmed_by_staff_id,
                 confirm_token_hash, confirm_token_version, confirm_token_nonce,
                 series_id, series_calendar, notes, created_by_staff_id, confirm_token_expires_at_utc
               ) VALUES (
                 $1, $2, $3, $4, $5, $6,
                 $7, $8, $9, $10,
                 $11, $12, $13, $14,
                 $15, 'SCHEDULED',
                 $16, $17, $18,
                 $19, 1, $20,
                 $21, $22, $23, $24, $25
               )`,
              [
                appointmentId,
                params.tenantId,
                params.branchId,
                params.patientId,
                params.doctorId,
                params.dentalChairId,
                procCode,
                procedureLabel,
                durationMinutes,
                cleanupBufferMinutes,
                slot.startAtUtc.toISOString(),
                slot.endAtUtc.toISOString(),
                chairReservedUntilUtc.toISOString(),
                slot.bsDateFormatted,
                confirmStatus,
                confirmStatus === 'CONFIRMED_BY_PATIENT' ? 'VERBAL_PHONE' : null,
                confirmStatus === 'CONFIRMED_BY_PATIENT' ? new Date().toISOString() : null,
                confirmStatus === 'CONFIRMED_BY_PATIENT' ? params.actorId : null,
                confirmTokenHash,
                confirmTokenNonce,
                seriesId,
                seriesId ? seriesCalendar : null,
                params.notes?.trim() || null,
                params.actorId,
                confirmTokenExpiresAtUtc,
              ],
            );

            await this.audit.record(client, {
              tenantId: params.tenantId,
              branchId: params.branchId,
              actorId: params.actorId,
              actorRole: params.actorRole,
              requestId: params.requestId,
              entityType: 'appointment',
              entityId: appointmentId,
              operation: 'BOOK_APPOINTMENT',
              change: {
                patientId: params.patientId,
                doctorId: params.doctorId,
                dentalChairId: params.dentalChairId,
                bsDateFormatted: slot.bsDateFormatted,
                confirmStatus,
              },
            });

            await client.query(`RELEASE SAVEPOINT ${savepoint}`);
            created.push({
              appointmentId,
              startAtUtc: slot.startAtUtc.toISOString(),
              endAtUtc: slot.endAtUtc.toISOString(),
              bsDateFormatted: slot.bsDateFormatted,
              confirmStatus,
              confirmToken,
            });
          } catch (occErr) {
            await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            await client.query(`RELEASE SAVEPOINT ${savepoint}`);
            const pgCode = (occErr as { code?: string })?.code;
            const constraint = (occErr as { constraint?: string })?.constraint || '';
            const isConflict = pgCode === '23P01' || occErr instanceof ConflictException;
            if (!isConflict) {
              throw occErr;
            }
            const reason =
              constraint === 'ex_appt_doctor_overlap'
                ? 'Doctor already has an overlapping reservation (cross-branch overlap prohibited).'
                : constraint === 'ex_appt_chair_overlap'
                  ? 'Dental chair already has an overlapping reservation.'
                  : occErr instanceof Error
                    ? occErr.message
                    : 'Resource overlap conflict.';

            if (conflictPolicy === 'ALL_OR_NONE') {
              if (occErr instanceof ConflictException) {
                throw occErr;
              }
              throw new ConflictException({
                code: 'RESOURCE_OVERLAP',
                message: reason,
                details: { startAtUtc: slot.startAtUtc.toISOString(), bsDateFormatted: slot.bsDateFormatted },
              });
            }
            skippedConflicts.push({
              startAtUtc: slot.startAtUtc.toISOString(),
              bsDateFormatted: slot.bsDateFormatted,
              reason,
            });
          }
        }

        if (created.length === 0) {
          throw new ConflictException({
            code: 'RESOURCE_OVERLAP',
            message: 'All requested occurrences conflicted with existing doctor/chair reservations.',
            details: { skippedConflicts },
          });
        }
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '23P01') {
        throw new ConflictException({
          code: 'RESOURCE_OVERLAP',
          message: 'Doctor or dental chair already has an overlapping reservation.',
        });
      }
      throw err;
    }

    return {
      seriesId,
      bookedCount: created.length,
      appointments: created,
      skippedConflicts,
    };
  }

  async listCalendar(params: {
    tenantId: string;
    branchId: string;
    dateAd?: string;
    actorBranchIds?: string[];
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    const targetAd = params.dateAd || getClinicBusinessDateAd(new Date());
    const dayStartUtc = new Date(nepalLocalTimeToUtcMs(targetAd, '00:00:00'));
    const dayEndUtc = new Date(dayStartUtc.getTime() + 86_400_000);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const [chairsRes, apptsRes, blocksRes] = await Promise.all([
        client.query(
          `SELECT id, chair_label, cleanup_buffer_minutes, is_active
             FROM dental_chairs
            WHERE tenant_id = $1 AND branch_id = $2 AND is_active = TRUE
            ORDER BY chair_label ASC`,
          [params.tenantId, params.branchId],
        ),
        client.query(
          `SELECT a.id, a.patient_id, p.opd_id, p.full_name_display, p.triage_red_flags,
                  a.doctor_id, d.full_name AS doctor_name,
                  a.dental_chair_id, c.chair_label,
                  a.procedure_code, a.procedure_label, a.duration_minutes,
                  a.start_at_utc, a.end_at_utc, a.bs_date_formatted,
                  a.confirm_status, a.attendance_status, a.confirmed_channel,
                  a.t24_reminder_sent_at_utc, a.t4_at_risk_flagged_at_utc, a.series_id
             FROM appointments a
             JOIN patients p ON p.tenant_id = a.tenant_id AND p.id = a.patient_id
             JOIN staff_accounts d ON d.tenant_id = a.tenant_id AND d.id = a.doctor_id
             JOIN dental_chairs c ON c.tenant_id = a.tenant_id AND c.id = a.dental_chair_id
            WHERE a.tenant_id = $1
              AND a.branch_id = $2
              AND a.start_at_utc >= $3
              AND a.start_at_utc < $4
            ORDER BY a.start_at_utc ASC`,
          [params.tenantId, params.branchId, dayStartUtc.toISOString(), dayEndUtc.toISOString()],
        ),
        client.query(
          `SELECT id, block_type, staff_account_id, dental_chair_id, start_at_utc, end_at_utc, reason
             FROM doctor_leave_and_holidays
            WHERE tenant_id = $1
              AND (branch_id IS NULL OR branch_id = $2)
              AND tstzrange(start_at_utc, end_at_utc, '[)') && tstzrange($3::timestamptz, $4::timestamptz, '[)')
            ORDER BY start_at_utc ASC`,
          [params.tenantId, params.branchId, dayStartUtc.toISOString(), dayEndUtc.toISOString()],
        ),
      ]);

      return {
        dateAd: targetAd,
        dateBs: adToBs(targetAd),
        chairs: chairsRes.rows.map((c) => ({
          chairId: c.id as string,
          chairLabel: c.chair_label as string,
          cleanupBufferMinutes: Number(c.cleanup_buffer_minutes ?? 10),
        })),
        appointments: apptsRes.rows.map((a) => ({
          appointmentId: a.id as string,
          patientId: a.patient_id as string,
          opdId: a.opd_id as string,
          patientName: a.full_name_display as string,
          redFlags: (a.triage_red_flags || {}) as Record<string, unknown>,
          doctorId: a.doctor_id as string,
          doctorName: a.doctor_name as string,
          dentalChairId: a.dental_chair_id as string,
          chairLabel: a.chair_label as string,
          procedureCode: a.procedure_code as string,
          procedureLabel: a.procedure_label as string,
          durationMinutes: Number(a.duration_minutes),
          startAtUtc: new Date(a.start_at_utc).toISOString(),
          endAtUtc: new Date(a.end_at_utc).toISOString(),
          bsDateFormatted: a.bs_date_formatted as string,
          confirmStatus: a.confirm_status as ConfirmStatus,
          attendanceStatus: a.attendance_status as AttendanceStatus,
          confirmedChannel: (a.confirmed_channel as string | null) ?? null,
          t24ReminderSentAtUtc: a.t24_reminder_sent_at_utc
            ? new Date(a.t24_reminder_sent_at_utc).toISOString()
            : null,
          t4AtRiskFlaggedAtUtc: a.t4_at_risk_flagged_at_utc
            ? new Date(a.t4_at_risk_flagged_at_utc).toISOString()
            : null,
          seriesId: (a.series_id as string | null) ?? null,
        })),
        blocks: blocksRes.rows.map((b) => ({
          blockId: b.id as string,
          blockType: b.block_type as string,
          staffAccountId: (b.staff_account_id as string | null) ?? null,
          dentalChairId: (b.dental_chair_id as string | null) ?? null,
          startAtUtc: new Date(b.start_at_utc).toISOString(),
          endAtUtc: new Date(b.end_at_utc).toISOString(),
          reason: b.reason as string,
        })),
      };
    });
  }

  /**
   * Immediate Chair Gap Finder (US-P2-004 / FR-SCH-02).
   * Scans active doctors, shifts, lunch breaks, leaves/holidays, active reservations & cleanup buffers.
   */
  async findImmediateGaps(params: {
    tenantId: string;
    branchId: string;
    minGapMinutes?: number;
    now?: Date;
    actorBranchIds?: string[];
  }): Promise<{ evaluatedAtUtc: string; gaps: ImmediateGapCandidate[] }> {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    const now = params.now ?? new Date();
    const nowMs = now.getTime();
    const businessDateAd = getClinicBusinessDateAd(now);
    const dow = nepalDayOfWeek(now);
    const horizonEndMs = Math.min(nowMs + 4 * 3600_000, nepalLocalTimeToUtcMs(businessDateAd, '23:59:00'));

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const [chairsRes, shiftsRes, apptsRes, blocksRes] = await Promise.all([
        client.query(
          `SELECT id, chair_label, cleanup_buffer_minutes
             FROM dental_chairs
            WHERE tenant_id = $1 AND branch_id = $2 AND is_active = TRUE`,
          [params.tenantId, params.branchId],
        ),
        client.query(
          `SELECT st.staff_account_id, sa.full_name, st.start_time_local, st.end_time_local,
                  st.break_start_local, st.break_end_local
             FROM doctor_shift_templates st
             JOIN staff_accounts sa ON sa.tenant_id = st.tenant_id AND sa.id = st.staff_account_id
            WHERE st.tenant_id = $1 AND st.branch_id = $2 AND st.day_of_week = $3 AND st.is_active = TRUE`,
          [params.tenantId, params.branchId, dow],
        ),
        client.query(
          `SELECT doctor_id, dental_chair_id, start_at_utc, end_at_utc, cleanup_buffer_minutes
             FROM appointments
            WHERE tenant_id = $1
              AND confirm_status IN ('ACKNOWLEDGED_PENDING', 'CONFIRMED_BY_PATIENT', 'UNCONFIRMED_AT_RISK')
              AND attendance_status NOT IN ('CANCELLED', 'NO_SHOW')
              AND end_at_utc > $2 AND start_at_utc < $3`,
          [params.tenantId, new Date(nowMs - 3600_000).toISOString(), new Date(horizonEndMs).toISOString()],
        ),
        client.query(
          `SELECT block_type, staff_account_id, dental_chair_id, start_at_utc, end_at_utc
             FROM doctor_leave_and_holidays
            WHERE tenant_id = $1
              AND (branch_id IS NULL OR branch_id = $2)
              AND end_at_utc > $3 AND start_at_utc < $4`,
          [params.tenantId, params.branchId, now.toISOString(), new Date(horizonEndMs).toISOString()],
        ),
      ]);

      // Fallback: if no explicit shifts configured for today, consider active branch clinicians with 09:00–19:00 Nepal window
      let doctorShifts = shiftsRes.rows.map((r) => {
        const busy: TimeIntervalMs[] = [];
        if (r.break_start_local && r.break_end_local) {
          busy.push({
            startMs: nepalLocalTimeToUtcMs(businessDateAd, String(r.break_start_local)),
            endMs: nepalLocalTimeToUtcMs(businessDateAd, String(r.break_end_local)),
          });
        }
        return {
          doctorId: r.staff_account_id as string,
          doctorName: r.full_name as string,
          shiftWindow: {
            startMs: nepalLocalTimeToUtcMs(businessDateAd, String(r.start_time_local)),
            endMs: nepalLocalTimeToUtcMs(businessDateAd, String(r.end_time_local)),
          },
          busyIntervals: busy,
        };
      });

      if (doctorShifts.length === 0) {
        const docsRes = await client.query(
          `SELECT DISTINCT sa.id, sa.full_name
             FROM staff_accounts sa
             JOIN staff_memberships sm ON sm.tenant_id = sa.tenant_id AND sm.staff_account_id = sa.id AND sm.is_active = TRUE
             JOIN membership_roles mr ON mr.tenant_id = sm.tenant_id AND mr.membership_id = sm.id
            WHERE sa.tenant_id = $1 AND mr.role IN ('CLINIC_OWNER_ADMIN', 'DENTIST_SPECIALIST', 'HYGIENIST')`,
          [params.tenantId],
        );
        doctorShifts = docsRes.rows.map((d) => ({
          doctorId: d.id as string,
          doctorName: d.full_name as string,
          shiftWindow: { startMs: nowMs, endMs: horizonEndMs },
          busyIntervals: [],
        }));
      }

      const chairMap = new Map(
        chairsRes.rows.map((c) => [
          c.id as string,
          {
            chairId: c.id as string,
            chairLabel: c.chair_label as string,
            cleanupBufferMinutes: Number(c.cleanup_buffer_minutes ?? 10),
            busyIntervals: [] as TimeIntervalMs[],
          },
        ]),
      );

      for (const a of apptsRes.rows) {
        const startMs = new Date(a.start_at_utc).getTime();
        const endMs = new Date(a.end_at_utc).getTime() + Number(a.cleanup_buffer_minutes ?? 0) * 60_000;
        const doc = doctorShifts.find((d) => d.doctorId === a.doctor_id);
        if (doc) doc.busyIntervals.push({ startMs, endMs });
        const ch = chairMap.get(a.dental_chair_id as string);
        if (ch) ch.busyIntervals.push({ startMs, endMs });
      }

      for (const b of blocksRes.rows) {
        const interval = { startMs: new Date(b.start_at_utc).getTime(), endMs: new Date(b.end_at_utc).getTime() };
        if (b.block_type === 'CLINIC_HOLIDAY') {
          for (const d of doctorShifts) d.busyIntervals.push(interval);
        } else if (b.block_type === 'DOCTOR_LEAVE' && b.staff_account_id) {
          const doc = doctorShifts.find((d) => d.doctorId === b.staff_account_id);
          if (doc) doc.busyIntervals.push(interval);
        } else if (b.block_type === 'CHAIR_MAINTENANCE' && b.dental_chair_id) {
          const ch = chairMap.get(b.dental_chair_id as string);
          if (ch) ch.busyIntervals.push(interval);
        }
      }

      const gaps = computeImmediateChairGaps({
        nowMs,
        horizonEndMs,
        minGapMinutes: params.minGapMinutes ?? 15,
        doctors: doctorShifts,
        chairs: [...chairMap.values()],
      });

      return { evaluatedAtUtc: now.toISOString(), gaps };
    });
  }

  // =========================================================================
  // 4. 2-Way Visit Confirmation FSM, Verbal Confirm & Attendance (US-P2-005..006)
  // =========================================================================
  async acknowledgeSlotRequest(params: {
    tenantId: string;
    appointmentId: string;
    doctorId?: string;
    dentalChairId?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    await this.assertTwoWayConfirmEnabled(params.tenantId);
    try {
      return await this.db.withTenantTransaction(params.tenantId, async (client) => {
        const cur = await client.query(
          `SELECT id, branch_id, patient_id, doctor_id, dental_chair_id, start_at_utc, end_at_utc,
                  bs_date_formatted, confirm_status, confirm_token_version
             FROM appointments
            WHERE tenant_id = $1 AND id = $2
              FOR UPDATE`,
          [params.tenantId, params.appointmentId],
        );
        if (cur.rowCount === 0) {
          throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found.' });
        }
        const appt = cur.rows[0];
        assertBranchAllowed(params.actorBranchIds, appt.branch_id as string);

        if (appt.confirm_status !== 'SLOT_REQUESTED') {
          throw new ConflictException({
            code: 'INVALID_STATE_TRANSITION',
            message: `Only SLOT_REQUESTED appointments can be acknowledged (current: ${appt.confirm_status}).`,
          });
        }

        const doctorId = params.doctorId || (appt.doctor_id as string);
        const chairId = params.dentalChairId || (appt.dental_chair_id as string);
        const start = new Date(appt.start_at_utc);
        const end = new Date(appt.end_at_utc);

        const shiftViolation = await this.checkDoctorShiftInTx(
          client,
          params.tenantId,
          appt.branch_id as string,
          doctorId,
          start,
          end,
        );
        if (shiftViolation) {
          throw new ConflictException({ code: 'OUTSIDE_DOCTOR_SHIFT', message: shiftViolation });
        }

        const blockReason = await this.checkAvailabilityBlocksInTx(
          client,
          params.tenantId,
          appt.branch_id as string,
          doctorId,
          chairId,
          start,
          end,
        );
        if (blockReason) {
          throw new ConflictException({ code: 'AVAILABILITY_BLOCKED', message: `Slot blocked by ${blockReason}` });
        }

        const chairMetaRes = await client.query(
          'SELECT cleanup_buffer_minutes, is_active FROM dental_chairs WHERE tenant_id = $1 AND id = $2 AND branch_id = $3',
          [params.tenantId, chairId, appt.branch_id],
        );
        if (chairMetaRes.rowCount === 0 || !chairMetaRes.rows[0].is_active) {
          throw new BadRequestException({
            code: 'CHAIR_UNAVAILABLE',
            message: 'Selected dental chair is inactive or does not belong to this branch.',
          });
        }
        const cleanupBufferMinutes = Number(chairMetaRes.rows[0].cleanup_buffer_minutes ?? 10);
        const chairReservedUntilUtc = new Date(end.getTime() + cleanupBufferMinutes * 60_000);

        const nextVer = Number(appt.confirm_token_version) + 1;
        const nonce = randomBytes(12).toString('hex');
        const expEpoch = Math.max(Math.floor(Date.now() / 1000) + 300, Math.floor(start.getTime() / 1000));
        const confirmToken = signSchedulingToken(
          {
            purpose: 'CONFIRM',
            tid: params.tenantId,
            targetId: params.appointmentId,
            ver: nextVer,
            nonce,
            exp: expEpoch,
          },
          this.tokenSecret,
        );
        const tokenHash = sha256Hex(confirmToken);

        await client.query(
          `UPDATE appointments
              SET doctor_id = $3,
                  dental_chair_id = $4,
                  cleanup_buffer_minutes = $8,
                  chair_reserved_until_utc = $9,
                  confirm_status = 'ACKNOWLEDGED_PENDING',
                  confirm_token_hash = $5,
                  confirm_token_version = $6,
                  confirm_token_nonce = $7,
                  confirm_token_expires_at_utc = $10,
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [
            params.tenantId,
            params.appointmentId,
            doctorId,
            chairId,
            tokenHash,
            nextVer,
            nonce,
            cleanupBufferMinutes,
            chairReservedUntilUtc.toISOString(),
            new Date(expEpoch * 1000).toISOString(),
          ],
        );

        await this.audit.record(client, {
          tenantId: params.tenantId,
          branchId: appt.branch_id as string,
          actorId: params.actorId,
          actorRole: params.actorRole,
          requestId: params.requestId,
          entityType: 'appointment',
          entityId: params.appointmentId,
          operation: 'ACKNOWLEDGE_SLOT_REQUEST',
          change: { doctorId, dentalChairId: chairId, confirmStatus: 'ACKNOWLEDGED_PENDING' },
        });

        await this.outbox.append(client, {
          tenantId: params.tenantId,
          aggregateType: 'appointment',
          aggregateId: params.appointmentId,
          aggregateVersion: nextVer,
          eventType: 'appointment.acknowledged',
          payload: { appointmentId: params.appointmentId, patientId: appt.patient_id },
        });

        return {
          appointmentId: params.appointmentId,
          confirmStatus: 'ACKNOWLEDGED_PENDING' as const,
          confirmToken,
          confirmPath: `/confirm/${confirmToken}`,
          expiresAtUtc: new Date(expEpoch * 1000).toISOString(),
        };
      });
    } catch (err) {
      if ((err as { code?: string })?.code === '23P01') {
        throw new ConflictException({
          code: 'RESOURCE_OVERLAP',
          message: 'Another reservation already holds this doctor or dental chair slot.',
        });
      }
      throw err;
    }
  }

  /**
   * Read-only public inspection of a 1-tap confirmation token (FR-SCH-03: GET NEVER mutates state!).
   */
  async inspectConfirmationToken(token: string, nowMs = Date.now()) {
    const check = verifySchedulingToken(token, this.tokenSecret, nowMs);
    if (!check.valid) {
      if (check.reason === 'EXPIRED') {
        throw new GoneException({
          code: 'CONFIRM_TOKEN_EXPIRED',
          message: 'This confirmation link has expired. Please call the clinic reception desk.',
        });
      }
      throw new BadRequestException({
        code: 'CONFIRM_TOKEN_INVALID',
        message: 'Invalid confirmation link. Please call the clinic reception desk.',
      });
    }
    if (check.payload.purpose !== 'CONFIRM') {
      throw new BadRequestException({ code: 'CONFIRM_TOKEN_INVALID', message: 'Wrong token purpose.' });
    }
    const tokenHash = sha256Hex(token);

    return this.db.withTenantTransaction(check.payload.tid, async (client) => {
      const res = await client.query(
        `SELECT a.id, a.start_at_utc, a.end_at_utc, a.bs_date_formatted, a.procedure_label,
                a.confirm_status, a.attendance_status, a.confirm_token_hash, a.confirm_token_version,
                d.full_name AS doctor_name, b.name AS branch_name
           FROM appointments a
           JOIN staff_accounts d ON d.tenant_id = a.tenant_id AND d.id = a.doctor_id
           JOIN branches b ON b.tenant_id = a.tenant_id AND b.id = a.branch_id
          WHERE a.tenant_id = $1 AND a.id = $2`,
        [check.payload.tid, check.payload.targetId],
      );
      if (res.rowCount === 0) {
        throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found.' });
      }
      const row = res.rows[0];
      if (row.confirm_token_hash !== tokenHash || Number(row.confirm_token_version) !== check.payload.ver) {
        throw new GoneException({
          code: 'CONFIRM_TOKEN_SUPERSEDED',
          message: 'This confirmation link is no longer valid because the slot was updated, released, or cancelled.',
        });
      }
      return {
        appointmentId: row.id as string,
        branchName: row.branch_name as string,
        doctorName: row.doctor_name as string,
        procedureLabel: row.procedure_label as string,
        startAtUtc: new Date(row.start_at_utc).toISOString(),
        endAtUtc: new Date(row.end_at_utc).toISOString(),
        bsDateFormatted: row.bs_date_formatted as string,
        confirmStatus: row.confirm_status as ConfirmStatus,
        attendanceStatus: row.attendance_status as AttendanceStatus,
        canAct: ['ACKNOWLEDGED_PENDING', 'UNCONFIRMED_AT_RISK'].includes(row.confirm_status as string),
      };
    });
  }

  /**
   * Deliberate POST action (`CONFIRM` | `RESCHEDULE`) on a signed confirmation token (US-P2-006 / FR-SCH-03).
   */
  async actOnConfirmationToken(params: {
    token: string;
    action: 'CONFIRM' | 'RESCHEDULE';
    channel?: 'EMAIL_LINK' | 'SMS_LINK' | 'WHATSAPP_LINK' | 'PORTAL';
    reason?: string;
    nowMs?: number;
  }) {
    const check = verifySchedulingToken(params.token, this.tokenSecret, params.nowMs ?? Date.now());
    if (!check.valid) {
      if (check.reason === 'EXPIRED') {
        throw new GoneException({
          code: 'CONFIRM_TOKEN_EXPIRED',
          message: 'This confirmation link has expired. Please call the clinic reception desk.',
        });
      }
      throw new BadRequestException({
        code: 'CONFIRM_TOKEN_INVALID',
        message: 'Invalid confirmation link. Please call the clinic reception desk.',
      });
    }
    if (check.payload.purpose !== 'CONFIRM') {
      throw new BadRequestException({ code: 'CONFIRM_TOKEN_INVALID', message: 'Wrong token purpose.' });
    }
    const tokenHash = sha256Hex(params.token);
    const channel = params.channel ?? 'SMS_LINK';

    return this.db.withTenantTransaction(check.payload.tid, async (client) => {
      const cur = await client.query(
        `SELECT id, branch_id, patient_id, doctor_id, procedure_label, duration_minutes,
                confirm_status, attendance_status, confirm_token_hash, confirm_token_version
           FROM appointments
          WHERE tenant_id = $1 AND id = $2
            FOR UPDATE`,
        [check.payload.tid, check.payload.targetId],
      );
      if (cur.rowCount === 0) {
        throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found.' });
      }
      const appt = cur.rows[0];
      if (appt.confirm_token_hash !== tokenHash || Number(appt.confirm_token_version) !== check.payload.ver) {
        throw new GoneException({
          code: 'CONFIRM_TOKEN_SUPERSEDED',
          message: 'This confirmation link has been superseded or released and can no longer be used.',
        });
      }

      if (params.action === 'CONFIRM') {
        if (appt.confirm_status === 'CONFIRMED_BY_PATIENT') {
          return { appointmentId: appt.id as string, confirmStatus: 'CONFIRMED_BY_PATIENT' as const, alreadyConfirmed: true };
        }
        if (!['ACKNOWLEDGED_PENDING', 'UNCONFIRMED_AT_RISK'].includes(appt.confirm_status as string)) {
          throw new GoneException({
            code: 'SLOT_NO_LONGER_CONFIRMABLE',
            message: `Appointment is in status ${appt.confirm_status} and cannot be confirmed.`,
          });
        }
        await client.query(
          `UPDATE appointments
              SET confirm_status = 'CONFIRMED_BY_PATIENT',
                  confirmed_channel = $3,
                  confirmed_at_utc = now(),
                  updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [check.payload.tid, appt.id, channel],
        );
        await this.audit.record(client, {
          tenantId: check.payload.tid,
          branchId: appt.branch_id as string,
          actorId: null,
          actorRole: 'PATIENT_PORTAL',
          requestId: `confirm-${Date.now()}`,
          entityType: 'appointment',
          entityId: appt.id as string,
          operation: 'CONFIRM_APPOINTMENT',
          change: { channel, confirmStatus: 'CONFIRMED_BY_PATIENT' },
        });
        return { appointmentId: appt.id as string, confirmStatus: 'CONFIRMED_BY_PATIENT' as const, alreadyConfirmed: false };
      }

      // RESCHEDULE_REQUESTED: invalidate token & add to Reschedule Follow-Up queue
      await client.query(
        `UPDATE appointments
            SET confirm_status = 'RESCHEDULE_REQUESTED',
                confirm_token_hash = NULL,
                confirm_token_version = confirm_token_version + 1,
                cancel_or_release_reason = COALESCE($3, 'Patient requested reschedule via 1-tap link'),
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [check.payload.tid, appt.id, params.reason || null],
      );
      await client.query(
        `INSERT INTO waitlist_entries
           (tenant_id, branch_id, patient_id, preferred_doctor_id, procedure_label,
            desired_duration_minutes, entry_source, source_appointment_id, notes)
         VALUES ($1, $2, $3, $4, $5, $6, 'RESCHEDULE_FOLLOWUP', $7, $8)`,
        [
          check.payload.tid,
          appt.branch_id,
          appt.patient_id,
          appt.doctor_id,
          appt.procedure_label,
          appt.duration_minutes,
          appt.id,
          params.reason || 'Patient tapped Request Reschedule',
        ],
      );
      return { appointmentId: appt.id as string, confirmStatus: 'RESCHEDULE_REQUESTED' as const, alreadyConfirmed: false };
    });
  }

  async logVerbalConfirmation(params: {
    tenantId: string;
    appointmentId: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const cur = await client.query(
        'SELECT id, branch_id, confirm_status FROM appointments WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [params.tenantId, params.appointmentId],
      );
      if (cur.rowCount === 0) {
        throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found.' });
      }
      assertBranchAllowed(params.actorBranchIds, cur.rows[0].branch_id as string);
      if (!['ACKNOWLEDGED_PENDING', 'UNCONFIRMED_AT_RISK'].includes(cur.rows[0].confirm_status as string)) {
        throw new ConflictException({
          code: 'INVALID_STATE_TRANSITION',
          message: `Cannot log verbal confirmation from status ${cur.rows[0].confirm_status}.`,
        });
      }
      await client.query(
        `UPDATE appointments
            SET confirm_status = 'CONFIRMED_BY_PATIENT',
                confirmed_channel = 'VERBAL_PHONE',
                confirmed_at_utc = now(),
                confirmed_by_staff_id = $3,
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.appointmentId, params.actorId],
      );
      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: cur.rows[0].branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'appointment',
        entityId: params.appointmentId,
        operation: 'LOG_VERBAL_CONFIRMATION',
        change: { confirmedChannel: 'VERBAL_PHONE' },
      });
      return {
        appointmentId: params.appointmentId,
        confirmStatus: 'CONFIRMED_BY_PATIENT' as const,
        confirmedChannel: 'VERBAL_PHONE' as const,
      };
    });
  }

  async updateAttendanceStatus(params: {
    tenantId: string;
    appointmentId: string;
    attendanceStatus: AttendanceStatus;
    reason?: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT id, branch_id, patient_id, doctor_id, procedure_label, duration_minutes,
                confirm_status, attendance_status
           FROM appointments
          WHERE tenant_id = $1 AND id = $2
            FOR UPDATE`,
        [params.tenantId, params.appointmentId],
      );
      if (cur.rowCount === 0) {
        throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found.' });
      }
      const appt = cur.rows[0];
      assertBranchAllowed(params.actorBranchIds, appt.branch_id as string);

      const invalidateToken = params.attendanceStatus === 'CANCELLED' || params.attendanceStatus === 'NO_SHOW';
      await client.query(
        `UPDATE appointments
            SET attendance_status = $3::varchar,
                confirm_status = CASE WHEN $3::varchar = 'CANCELLED' THEN 'CANCELLED' ELSE confirm_status END,
                confirm_token_hash = CASE WHEN $4 THEN NULL ELSE confirm_token_hash END,
                confirm_token_version = CASE WHEN $4 THEN confirm_token_version + 1 ELSE confirm_token_version END,
                cancel_or_release_reason = COALESCE($5, cancel_or_release_reason),
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.appointmentId, params.attendanceStatus, invalidateToken, params.reason || null],
      );

      if (invalidateToken) {
        await client.query(
          `INSERT INTO waitlist_entries
             (tenant_id, branch_id, patient_id, preferred_doctor_id, procedure_label,
              desired_duration_minutes, entry_source, source_appointment_id, notes)
           VALUES ($1, $2, $3, $4, $5, $6, 'RESCHEDULE_FOLLOWUP', $7, $8)`,
          [
            params.tenantId,
            appt.branch_id,
            appt.patient_id,
            appt.doctor_id,
            appt.procedure_label,
            appt.duration_minutes,
            appt.id,
            params.reason || `Follow-up after ${params.attendanceStatus}`,
          ],
        );
      }

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: appt.branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'appointment',
        entityId: params.appointmentId,
        operation: 'UPDATE_ATTENDANCE_STATUS',
        change: { before: appt.attendance_status, after: params.attendanceStatus, reason: params.reason ?? null },
      });

      return { appointmentId: params.appointmentId, attendanceStatus: params.attendanceStatus };
    });
  }

  // =========================================================================
  // 5. T-24h Reminders, T-4h At-Risk Cutoff & Atomic Waitlist Slot Recovery
  //    (US-P2-007 & US-P2-008 / FR-SCH-04)
  // =========================================================================
  async evaluateConfirmationLeadTimes(params: {
    tenantId: string;
    now?: Date;
    t24Hours?: number;
    t4Hours?: number;
  }) {
    const now = params.now ?? new Date();
    const t24End = new Date(now.getTime() + (params.t24Hours ?? 24) * 3600_000);
    const t4End = new Date(now.getTime() + (params.t4Hours ?? 4) * 3600_000);

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      // T-24h reminder queuing: atomically mark queued & append transactional outbox event for delivery
      const remRes = await client.query(
        `UPDATE appointments
            SET t24_reminder_sent_at_utc = $2, updated_at_utc = now()
          WHERE tenant_id = $1
            AND confirm_status = 'ACKNOWLEDGED_PENDING'
            AND attendance_status = 'SCHEDULED'
            AND t24_reminder_sent_at_utc IS NULL
            AND start_at_utc > $2
            AND start_at_utc <= $3
          RETURNING id, branch_id, patient_id, doctor_id, start_at_utc, bs_date_formatted, procedure_label, confirm_token_version, confirm_token_nonce, confirm_token_expires_at_utc, confirm_token_hash`,
        [params.tenantId, now.toISOString(), t24End.toISOString()],
      );

      const t24OutboxEventIds: string[] = [];
      for (const row of remRes.rows) {
        const confirmToken = signSchedulingToken({
          purpose: 'CONFIRM', tid: params.tenantId, targetId: row.id as string,
          ver: Number(row.confirm_token_version), nonce: row.confirm_token_nonce as string,
          exp: Math.floor(new Date(row.confirm_token_expires_at_utc).getTime() / 1000),
        }, this.tokenSecret);
        if (sha256Hex(confirmToken) !== row.confirm_token_hash) {
          throw new Error('Cannot reconstruct appointment confirmation token');
        }
        const eventId = await this.outbox.append(client, {
          tenantId: params.tenantId,
          aggregateType: 'appointment',
          aggregateId: row.id as string,
          aggregateVersion: Number(row.confirm_token_version ?? 1),
          eventType: 'APPOINTMENT_T24_REMINDER_QUEUED',
          payload: {
            appointmentId: row.id,
            confirmPath: `/confirm/${confirmToken}`,
            branchId: row.branch_id,
            patientId: row.patient_id,
            doctorId: row.doctor_id,
            startAtUtc: new Date(row.start_at_utc).toISOString(),
            bsDateFormatted: row.bs_date_formatted,
            procedureLabel: row.procedure_label,
            deliveryStatus: 'QUEUED',
          },
        });
        t24OutboxEventIds.push(eventId);
      }

      // T-4h At-Risk transition (FR-SCH-04: NEVER auto-cancels; flags UNCONFIRMED_AT_RISK for reception review!)
      const riskRes = await client.query(
        `UPDATE appointments
            SET confirm_status = 'UNCONFIRMED_AT_RISK',
                t4_at_risk_flagged_at_utc = $2,
                updated_at_utc = now()
          WHERE tenant_id = $1
            AND confirm_status = 'ACKNOWLEDGED_PENDING'
            AND attendance_status = 'SCHEDULED'
            AND start_at_utc > $2
            AND start_at_utc <= $3
          RETURNING id`,
        [params.tenantId, now.toISOString(), t4End.toISOString()],
      );

      return {
        evaluatedAtUtc: now.toISOString(),
        deliveryStatus: 'QUEUED' as const,
        t24RemindersQueuedAppointmentIds: remRes.rows.map((r) => r.id as string),
        t24OutboxEventIds,
        t4AtRiskAppointmentIds: riskRes.rows.map((r) => r.id as string),
      };
    });
  }

  async releaseAppointmentToWaitlist(params: {
    tenantId: string;
    appointmentId: string;
    reason: string;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    await this.assertTwoWayConfirmEnabled(params.tenantId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT id, branch_id, patient_id, doctor_id, dental_chair_id, procedure_label,
                duration_minutes, start_at_utc, end_at_utc, bs_date_formatted, confirm_status
           FROM appointments
          WHERE tenant_id = $1 AND id = $2
            FOR UPDATE`,
        [params.tenantId, params.appointmentId],
      );
      if (cur.rowCount === 0) {
        throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Appointment not found.' });
      }
      const appt = cur.rows[0];
      assertBranchAllowed(params.actorBranchIds, appt.branch_id as string);
      if (!['ACKNOWLEDGED_PENDING', 'UNCONFIRMED_AT_RISK', 'CONFIRMED_BY_PATIENT'].includes(appt.confirm_status as string)) {
        throw new ConflictException({
          code: 'INVALID_STATE_TRANSITION',
          message: `Cannot release appointment from status ${appt.confirm_status}.`,
        });
      }

      // Releases GiST reservation immediately & invalidates stale original confirmation token (FR-SCH-04)
      await client.query(
        `UPDATE appointments
            SET confirm_status = 'RELEASED_TO_WAITLIST',
                confirm_token_hash = NULL,
                confirm_token_version = confirm_token_version + 1,
                cancel_or_release_reason = $3,
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [params.tenantId, params.appointmentId, params.reason.trim()],
      );

      // Preserve original patient on Reschedule Follow-Up list so they are never lost to care
      const followUp = await client.query(
        `INSERT INTO waitlist_entries
           (tenant_id, branch_id, patient_id, preferred_doctor_id, procedure_label,
            desired_duration_minutes, entry_source, source_appointment_id, notes)
         VALUES ($1, $2, $3, $4, $5, $6, 'RESCHEDULE_FOLLOWUP', $7, $8)
         RETURNING id`,
        [
          params.tenantId,
          appt.branch_id,
          appt.patient_id,
          appt.doctor_id,
          appt.procedure_label,
          appt.duration_minutes,
          appt.id,
          params.reason.trim(),
        ],
      );

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: appt.branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'appointment',
        entityId: params.appointmentId,
        operation: 'RELEASE_TO_WAITLIST',
        change: { reason: params.reason.trim(), followUpEntryId: followUp.rows[0].id },
      });

      return {
        appointmentId: params.appointmentId,
        confirmStatus: 'RELEASED_TO_WAITLIST' as const,
        followUpEntryId: followUp.rows[0].id as string,
      };
    });
  }

  async addWaitlistEntry(params: {
    tenantId: string;
    branchId: string;
    patientId: string;
    preferredDoctorId?: string | null;
    procedureLabel?: string;
    desiredDurationMinutes?: number;
    notes?: string;
    actorBranchIds?: string[];
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const ins = await client.query(
        `INSERT INTO waitlist_entries
           (tenant_id, branch_id, patient_id, preferred_doctor_id, procedure_label,
            desired_duration_minutes, entry_source, notes)
         VALUES ($1, $2, $3, $4, $5, $6, 'WAITLIST', $7)
         RETURNING id, entry_source, status, created_at_utc`,
        [
          params.tenantId,
          params.branchId,
          params.patientId,
          params.preferredDoctorId || null,
          params.procedureLabel?.trim() || 'Dental Consultation',
          params.desiredDurationMinutes ?? 30,
          params.notes?.trim() || null,
        ],
      );
      return {
        waitlistEntryId: ins.rows[0].id as string,
        entrySource: ins.rows[0].entry_source as string,
        status: ins.rows[0].status as string,
      };
    });
  }

  async listWaitlistEntries(params: { tenantId: string; branchId?: string; actorBranchIds?: string[] }) {
    if (params.branchId) assertBranchAllowed(params.actorBranchIds, params.branchId);
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const args: unknown[] = [params.tenantId];
      let filter = '';
      if (params.branchId) {
        args.push(params.branchId);
        filter += ` AND w.branch_id = $${args.length}`;
      }
      const res = await client.query(
        `SELECT w.id, w.branch_id, w.patient_id, p.opd_id, p.full_name_display,
                w.preferred_doctor_id, w.procedure_label, w.desired_duration_minutes,
                w.entry_source, w.status, w.notes, w.created_at_utc
           FROM waitlist_entries w
           JOIN patients p ON p.tenant_id = w.tenant_id AND p.id = w.patient_id
          WHERE w.tenant_id = $1 AND w.status = 'ACTIVE' ${filter}
          ORDER BY w.created_at_utc ASC`,
        args,
      );
      return {
        entries: res.rows.map((r) => ({
          waitlistEntryId: r.id as string,
          branchId: r.branch_id as string,
          patientId: r.patient_id as string,
          opdId: r.opd_id as string,
          patientName: r.full_name_display as string,
          preferredDoctorId: (r.preferred_doctor_id as string | null) ?? null,
          procedureLabel: r.procedure_label as string,
          desiredDurationMinutes: Number(r.desired_duration_minutes),
          entrySource: r.entry_source as string,
          status: r.status as string,
          notes: (r.notes as string | null) ?? null,
        })),
      };
    });
  }

  /**
   * Blasts signed 1-tap waitlist claim offers for a released appointment slot (US-P2-008 / FR-SCH-04).
   */
  async blastWaitlistOffers(params: {
    tenantId: string;
    releasedAppointmentId: string;
    waitlistEntryIds: string[];
    offerTtlMinutes?: number;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    await this.assertTwoWayConfirmEnabled(params.tenantId);
    if (params.waitlistEntryIds.length === 0) {
      throw new BadRequestException({ code: 'VALIDATION_ERROR', message: 'Select at least one waitlist entry.' });
    }
    const ttlMs = Math.max(5, Math.min(params.offerTtlMinutes ?? 60, 240)) * 60_000;

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const apptRes = await client.query(
        `SELECT id, branch_id, doctor_id, dental_chair_id, start_at_utc, end_at_utc,
                bs_date_formatted, procedure_label, duration_minutes, confirm_status
           FROM appointments
          WHERE tenant_id = $1 AND id = $2
            FOR UPDATE`,
        [params.tenantId, params.releasedAppointmentId],
      );
      if (apptRes.rowCount === 0) {
        throw new NotFoundException({ code: 'APPOINTMENT_NOT_FOUND', message: 'Released appointment not found.' });
      }
      const appt = apptRes.rows[0];
      assertBranchAllowed(params.actorBranchIds, appt.branch_id as string);
      if (appt.confirm_status !== 'RELEASED_TO_WAITLIST' && appt.confirm_status !== 'CANCELLED') {
        throw new ConflictException({
          code: 'SLOT_NOT_RELEASED',
          message: 'Release or cancel the appointment before blasting waitlist offers.',
        });
      }

      const entriesRes = await client.query(
        `SELECT id, patient_id
           FROM waitlist_entries
          WHERE tenant_id = $1 AND branch_id = $2 AND status = 'ACTIVE' AND id = ANY($3::uuid[])`,
        [params.tenantId, appt.branch_id, params.waitlistEntryIds],
      );
      const expiresAt = new Date(Math.min(Date.now() + ttlMs, new Date(appt.start_at_utc).getTime()));
      const expEpoch = Math.max(Math.floor(Date.now() / 1000) + 60, Math.floor(expiresAt.getTime() / 1000));

      const offers: Array<{
        offerId: string;
        patientId: string;
        claimToken: string;
        claimPath: string;
        outboxEventId: string;
        deliveryStatus: 'QUEUED';
      }> = [];
      for (const entry of entriesRes.rows) {
        const offerId = randomUUID();
        const nonce = randomBytes(12).toString('hex');
        const claimToken = signSchedulingToken(
          {
            purpose: 'WAITLIST_CLAIM',
            tid: params.tenantId,
            targetId: offerId,
            ver: 1,
            nonce,
            exp: expEpoch,
          },
          this.tokenSecret,
        );
        await client.query(
          `INSERT INTO waitlist_slot_offers (
             id, tenant_id, branch_id, released_appointment_id, doctor_id, dental_chair_id,
             start_at_utc, end_at_utc, bs_date_formatted, procedure_label, duration_minutes,
             waitlist_entry_id, patient_id, claim_token_hash, status, expires_at_utc
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'OPEN',$15)`,
          [
            offerId,
            params.tenantId,
            appt.branch_id,
            appt.id,
            appt.doctor_id,
            appt.dental_chair_id,
            appt.start_at_utc,
            appt.end_at_utc,
            appt.bs_date_formatted,
            appt.procedure_label,
            appt.duration_minutes,
            entry.id,
            entry.patient_id,
            sha256Hex(claimToken),
            new Date(expEpoch * 1000).toISOString(),
          ],
        );
        const claimPath = `/waitlist-claim/${claimToken}`;
        const outboxEventId = await this.outbox.append(client, {
          tenantId: params.tenantId,
          aggregateType: 'waitlist_slot_offer',
          aggregateId: offerId,
          aggregateVersion: 1,
          eventType: 'WAITLIST_SLOT_OFFER_QUEUED',
          payload: {
            offerId,
            releasedAppointmentId: appt.id,
            branchId: appt.branch_id,
            patientId: entry.patient_id,
            startAtUtc: new Date(appt.start_at_utc).toISOString(),
            bsDateFormatted: appt.bs_date_formatted,
            procedureLabel: appt.procedure_label,
            claimPath,
            expiresAtUtc: new Date(expEpoch * 1000).toISOString(),
            deliveryStatus: 'QUEUED',
          },
        });
        offers.push({
          offerId,
          patientId: entry.patient_id as string,
          claimToken,
          claimPath,
          outboxEventId,
          deliveryStatus: 'QUEUED',
        });
      }

      return {
        releasedAppointmentId: params.releasedAppointmentId,
        deliveryStatus: 'QUEUED' as const,
        offersQueued: offers.length,
        offers,
      };
    });
  }

  /**
   * Atomic first-claim-wins waitlist slot claim (US-P2-008 / FR-SCH-04).
   * Uses advisory lock on releasedAppointmentId + partial unique index `ux_waitlist_single_winner` + GiST exclusion.
   */
  async claimWaitlistOffer(token: string, nowMs = Date.now()) {
    const check = verifySchedulingToken(token, this.tokenSecret, nowMs);
    if (!check.valid) {
      if (check.reason === 'EXPIRED') {
        throw new GoneException({ code: 'OFFER_EXPIRED', message: 'This waitlist offer has expired.' });
      }
      throw new BadRequestException({ code: 'OFFER_TOKEN_INVALID', message: 'Invalid waitlist offer token.' });
    }
    if (check.payload.purpose !== 'WAITLIST_CLAIM') {
      throw new BadRequestException({ code: 'OFFER_TOKEN_INVALID', message: 'Wrong token purpose.' });
    }
    const tokenHash = sha256Hex(token);

    try {
      return await this.db.withTenantTransaction(check.payload.tid, async (client) => {
        // 1. Read-only lookup (NO FOR UPDATE) to discover the shared released_appointment_id
        //    so every concurrent claimant acquires the shared advisory lock BEFORE any row lock (zero deadlock).
        const lookupRes = await client.query(
          `SELECT id, released_appointment_id
             FROM waitlist_slot_offers
            WHERE tenant_id = $1 AND id = $2 AND claim_token_hash = $3`,
          [check.payload.tid, check.payload.targetId, tokenHash],
        );
        if (lookupRes.rowCount === 0) {
          throw new NotFoundException({ code: 'OFFER_NOT_FOUND', message: 'Waitlist offer not found.' });
        }
        const releasedAppointmentId = lookupRes.rows[0].released_appointment_id as string;

        // 2. Acquire shared transaction-scoped advisory lock FIRST!
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `dpms:waitlist_claim:${check.payload.tid}:${releasedAppointmentId}`,
        ]);

        // 3. Now safely lock and revalidate the offer row under the serialized slot lock.
        const offerRes = await client.query(
          `SELECT * FROM waitlist_slot_offers
            WHERE tenant_id = $1 AND id = $2 AND claim_token_hash = $3
              FOR UPDATE`,
          [check.payload.tid, check.payload.targetId, tokenHash],
        );
        if (offerRes.rowCount === 0) {
          throw new NotFoundException({ code: 'OFFER_NOT_FOUND', message: 'Waitlist offer not found.' });
        }
        const offer = offerRes.rows[0];
        if (offer.status !== 'OPEN') {
          throw new ConflictException({
            code: 'SLOT_ALREADY_CLAIMED',
            message: 'This slot has just been claimed by another patient.',
          });
        }
        if (new Date(offer.expires_at_utc).getTime() <= nowMs) {
          throw new GoneException({ code: 'OFFER_EXPIRED', message: 'This waitlist offer has expired.' });
        }

        const chairRes = await client.query(
          'SELECT cleanup_buffer_minutes, is_active FROM dental_chairs WHERE tenant_id = $1 AND id = $2 AND branch_id = $3',
          [check.payload.tid, offer.dental_chair_id, offer.branch_id],
        );
        if (chairRes.rowCount === 0 || !chairRes.rows[0].is_active) {
          throw new ConflictException({
            code: 'CHAIR_UNAVAILABLE',
            message: 'The dental chair for this waitlist slot is no longer active.',
          });
        }
        const cleanupBufferMinutes = Number(chairRes.rows[0].cleanup_buffer_minutes ?? 10);

        const docRes = await client.query(
          `SELECT sa.id FROM staff_accounts sa
             JOIN staff_memberships sm ON sm.tenant_id = sa.tenant_id AND sm.staff_account_id = sa.id AND sm.is_active = TRUE
            WHERE sa.tenant_id = $1 AND sa.id = $2`,
          [check.payload.tid, offer.doctor_id],
        );
        if (docRes.rowCount === 0) {
          throw new ConflictException({
            code: 'DOCTOR_UNAVAILABLE',
            message: 'The clinician for this waitlist slot is no longer active.',
          });
        }

        const slotStart = new Date(offer.start_at_utc);
        const slotEnd = new Date(offer.end_at_utc);
        const shiftViolation = await this.checkDoctorShiftInTx(
          client,
          check.payload.tid,
          offer.branch_id as string,
          offer.doctor_id as string,
          slotStart,
          slotEnd,
        );
        if (shiftViolation) {
          throw new ConflictException({
            code: 'OUTSIDE_DOCTOR_SHIFT',
            message: shiftViolation,
          });
        }

        const blockReason = await this.checkAvailabilityBlocksInTx(
          client,
          check.payload.tid,
          offer.branch_id as string,
          offer.doctor_id as string,
          offer.dental_chair_id as string,
          slotStart,
          slotEnd,
        );
        if (blockReason) {
          throw new ConflictException({
            code: 'AVAILABILITY_BLOCKED',
            message: `Waitlist slot is no longer available due to ${blockReason}`,
          });
        }

        const chairReservedUntilUtc = new Date(
          slotEnd.getTime() + cleanupBufferMinutes * 60_000,
        );

        const newAppointmentId = randomUUID();
        await client.query(
          `INSERT INTO appointments (
             id, tenant_id, branch_id, patient_id, doctor_id, dental_chair_id,
             procedure_code, procedure_label, duration_minutes, cleanup_buffer_minutes,
             start_at_utc, end_at_utc, chair_reserved_until_utc, bs_date_formatted,
             confirm_status, attendance_status, confirmed_channel, confirmed_at_utc
           ) VALUES ($1,$2,$3,$4,$5,$6,'WAITLIST_CLAIM',$7,$8,$9,$10,$11,$12,$13,'CONFIRMED_BY_PATIENT','SCHEDULED','SMS_LINK',now())`,
          [
            newAppointmentId,
            check.payload.tid,
            offer.branch_id,
            offer.patient_id,
            offer.doctor_id,
            offer.dental_chair_id,
            offer.procedure_label,
            offer.duration_minutes,
            cleanupBufferMinutes,
            offer.start_at_utc,
            offer.end_at_utc,
            chairReservedUntilUtc.toISOString(),
            offer.bs_date_formatted,
          ],
        );

        await client.query(
          `UPDATE waitlist_slot_offers
              SET status = 'CLAIMED', claimed_appointment_id = $3, claimed_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [check.payload.tid, offer.id, newAppointmentId],
        );
        await client.query(
          `UPDATE waitlist_slot_offers
              SET status = 'SUPERSEDED'
            WHERE tenant_id = $1 AND released_appointment_id = $2 AND id <> $3 AND status = 'OPEN'`,
          [check.payload.tid, offer.released_appointment_id, offer.id],
        );
        await client.query(
          `UPDATE waitlist_entries SET status = 'CLAIMED', updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [check.payload.tid, offer.waitlist_entry_id],
        );

        await this.audit.record(client, {
          tenantId: check.payload.tid,
          branchId: offer.branch_id as string,
          actorId: null,
          actorRole: 'PATIENT_PORTAL',
          requestId: `waitlist-claim-${Date.now()}`,
          entityType: 'appointment',
          entityId: newAppointmentId,
          operation: 'CLAIM_WAITLIST_SLOT',
          change: { offerId: offer.id, releasedAppointmentId: offer.released_appointment_id },
        });

        return {
          claimed: true,
          appointmentId: newAppointmentId,
          confirmStatus: 'CONFIRMED_BY_PATIENT' as const,
          startAtUtc: new Date(offer.start_at_utc).toISOString(),
          bsDateFormatted: offer.bs_date_formatted as string,
        };
      });
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === '23505' || code === '23P01') {
        throw new ConflictException({
          code: 'SLOT_ALREADY_CLAIMED',
          message: 'This slot has just been claimed by another patient.',
        });
      }
      throw err;
    }
  }

  // =========================================================================
  // 6. Live 5-Stage Patient Workflow Board & Emergency Priority Override
  //    (US-P2-009 & US-P2-010 / FR-SCH-05)
  // =========================================================================
  async checkInArrival(params: {
    tenantId: string;
    branchId: string;
    patientId: string;
    appointmentId?: string | null;
    assignedDoctorId?: string | null;
    assignedChairId?: string | null;
    painScore?: number | null;
    chiefComplaint?: string | null;
    emergencyOverride?: boolean;
    emergencyReason?: string | null;
    bypassTriage?: boolean;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    const now = new Date();
    const businessDateAd = getClinicBusinessDateAd(now);
    const painScore = params.painScore ?? null;
    const isEmergency = Boolean(params.emergencyOverride) || (painScore !== null && painScore >= 8);
    const priorityReason = isEmergency
      ? params.emergencyReason?.trim() || (painScore !== null && painScore >= 8 ? `Severe pain (${painScore}/10)` : 'Manual emergency priority override')
      : null;
    const initialStage: WorkflowStage = params.bypassTriage ? 'WAITING' : 'ARRIVED';

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      if (params.appointmentId) {
        const apptRes = await client.query(
          `SELECT id, branch_id, patient_id, attendance_status
             FROM appointments
            WHERE tenant_id = $1 AND id = $2
              FOR UPDATE`,
          [params.tenantId, params.appointmentId],
        );
        if (apptRes.rowCount === 0) {
          throw new NotFoundException({
            code: 'APPOINTMENT_NOT_FOUND',
            message: 'Linked appointment not found.',
          });
        }
        const linkedAppt = apptRes.rows[0];
        if (linkedAppt.branch_id !== params.branchId) {
          throw new ForbiddenException({
            code: 'APPOINTMENT_BRANCH_MISMATCH',
            message: 'Appointment belongs to a different branch and cannot be checked in here.',
          });
        }
        if (linkedAppt.patient_id !== params.patientId) {
          throw new BadRequestException({
            code: 'APPOINTMENT_PATIENT_MISMATCH',
            message: 'Appointment belongs to a different patient.',
          });
        }
      }

      const counterRes = await client.query(
        `INSERT INTO daily_token_counters (tenant_id, branch_id, business_date_ad, last_token_no)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (tenant_id, branch_id, business_date_ad)
         DO UPDATE SET last_token_no = daily_token_counters.last_token_no + 1, updated_at_utc = now()
         RETURNING last_token_no`,
        [params.tenantId, params.branchId, businessDateAd],
      );
      const tokenNumber = Number(counterRes.rows[0].last_token_no);
      const tokenDisplay = `T-${String(tokenNumber).padStart(3, '0')}`;

      const ins = await client.query(
        `INSERT INTO arrival_episodes (
           tenant_id, branch_id, patient_id, appointment_id, assigned_doctor_id, assigned_chair_id,
           business_date_ad, token_number, token_display, stage,
           pain_score, chief_complaint, priority_flag, priority_reason,
           waiting_at_utc, created_by_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING id, token_number, token_display, stage, priority_flag, priority_reason, created_at_utc AS arrived_at_utc`,
        [
          params.tenantId,
          params.branchId,
          params.patientId,
          params.appointmentId || null,
          params.assignedDoctorId || null,
          params.assignedChairId || null,
          businessDateAd,
          tokenNumber,
          tokenDisplay,
          initialStage,
          painScore,
          params.chiefComplaint?.trim() || null,
          isEmergency,
          priorityReason,
          initialStage === 'WAITING' ? now.toISOString() : null,
          params.actorId,
        ],
      );

      if (params.appointmentId) {
        await client.query(
          `UPDATE appointments SET attendance_status = 'ARRIVED', updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, params.appointmentId],
        );
      }

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: params.branchId,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'arrival_episode',
        entityId: ins.rows[0].id as string,
        operation: isEmergency ? 'CHECKIN_EMERGENCY_PRIORITY' : 'CHECKIN_ARRIVAL',
        change: { tokenDisplay, stage: initialStage, painScore, priorityFlag: isEmergency, priorityReason },
      });

      const r = ins.rows[0];
      return {
        arrivalId: r.id as string,
        tokenNumber: Number(r.token_number),
        tokenDisplay: r.token_display as string,
        stage: r.stage as WorkflowStage,
        priorityFlag: Boolean(r.priority_flag),
        priorityReason: (r.priority_reason as string | null) ?? null,
        arrivedAtUtc: new Date(r.arrived_at_utc).toISOString(),
      };
    });
  }

  async listWorkflowBoard(params: {
    tenantId: string;
    branchId: string;
    dateAd?: string;
    actorBranchIds?: string[];
  }) {
    assertBranchAllowed(params.actorBranchIds, params.branchId);
    const businessDateAd = params.dateAd || getClinicBusinessDateAd(new Date());
    const nowMs = Date.now();

    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const res = await client.query(
        `SELECT ae.id, ae.patient_id, p.opd_id, p.full_name_display, p.triage_red_flags_json AS triage_red_flags,
                ae.appointment_id, ae.assigned_doctor_id, d.full_name AS doctor_name,
                ae.assigned_chair_id, c.chair_label,
                ae.token_number, ae.token_display, ae.stage,
                ae.pain_score, ae.chief_complaint, ae.priority_flag, ae.priority_reason,
                ae.overrun_conflict_alert,
                ae.created_at_utc AS arrived_at_utc, ae.triage_at_utc, ae.waiting_at_utc,
                ae.in_chair_at_utc, ae.checkout_ready_at_utc, ae.checked_out_at_utc
           FROM arrival_episodes ae
           JOIN patients p ON p.tenant_id = ae.tenant_id AND p.id = ae.patient_id
           LEFT JOIN staff_accounts d ON d.tenant_id = ae.tenant_id AND d.id = ae.assigned_doctor_id
           LEFT JOIN dental_chairs c ON c.tenant_id = ae.tenant_id AND c.id = ae.assigned_chair_id
          WHERE ae.tenant_id = $1 AND ae.branch_id = $2 AND ae.business_date_ad = $3
          ORDER BY ae.priority_flag DESC, ae.token_number ASC`,
        [params.tenantId, params.branchId, businessDateAd],
      );

      return {
        businessDateAd,
        businessDateBs: adToBs(businessDateAd),
        arrivals: res.rows.map((r) => {
          const arrivedMs = new Date(r.arrived_at_utc).getTime();
          const waitStartMs = r.waiting_at_utc ? new Date(r.waiting_at_utc).getTime() : arrivedMs;
          const waitEndMs = r.in_chair_at_utc ? new Date(r.in_chair_at_utc).getTime() : nowMs;
          const waitMinutes = Math.max(0, Math.floor((waitEndMs - waitStartMs) / 60_000));
          return {
            arrivalId: r.id as string,
            patientId: r.patient_id as string,
            opdId: r.opd_id as string,
            patientName: r.full_name_display as string,
            redFlags: (r.triage_red_flags || {}) as Record<string, unknown>,
            appointmentId: (r.appointment_id as string | null) ?? null,
            assignedDoctorId: (r.assigned_doctor_id as string | null) ?? null,
            doctorName: (r.doctor_name as string | null) ?? null,
            assignedChairId: (r.assigned_chair_id as string | null) ?? null,
            chairLabel: (r.chair_label as string | null) ?? null,
            tokenNumber: Number(r.token_number),
            tokenDisplay: r.token_display as string,
            stage: r.stage as WorkflowStage,
            painScore: r.pain_score === null ? null : Number(r.pain_score),
            chiefComplaint: (r.chief_complaint as string | null) ?? null,
            priorityFlag: Boolean(r.priority_flag),
            priorityReason: (r.priority_reason as string | null) ?? null,
            overrunConflictAlert: Boolean(r.overrun_conflict_alert),
            waitMinutes,
            prolongedWait: waitMinutes > 20 && r.stage === 'WAITING',
            arrivedAtUtc: new Date(r.arrived_at_utc).toISOString(),
            inChairAtUtc: r.in_chair_at_utc ? new Date(r.in_chair_at_utc).toISOString() : null,
          };
        }),
      };
    });
  }

  async transitionWorkflowStage(params: {
    tenantId: string;
    arrivalId: string;
    nextStage: WorkflowStage;
    assignedDoctorId?: string | null;
    assignedChairId?: string | null;
    painScore?: number | null;
    emergencyOverride?: boolean;
    emergencyReason?: string | null;
    actorId: string;
    actorRole: string;
    actorBranchIds?: string[];
    requestId: string;
  }) {
    return this.db.withTenantTransaction(params.tenantId, async (client) => {
      const cur = await client.query(
        `SELECT id, branch_id, patient_id, appointment_id, assigned_doctor_id, assigned_chair_id,
                stage, pain_score, priority_flag, priority_reason
           FROM arrival_episodes
          WHERE tenant_id = $1 AND id = $2
            FOR UPDATE`,
        [params.tenantId, params.arrivalId],
      );
      if (cur.rowCount === 0) {
        throw new NotFoundException({ code: 'ARRIVAL_NOT_FOUND', message: 'Arrival token not found.' });
      }
      const row = cur.rows[0];
      assertBranchAllowed(params.actorBranchIds, row.branch_id as string);

      const doctorId = params.assignedDoctorId !== undefined ? params.assignedDoctorId : (row.assigned_doctor_id as string | null);
      const chairId = params.assignedChairId !== undefined ? params.assignedChairId : (row.assigned_chair_id as string | null);
      const nextPain = params.painScore !== undefined ? params.painScore : (row.pain_score === null ? null : Number(row.pain_score));
      const nextEmergency =
        params.emergencyOverride !== undefined
          ? params.emergencyOverride
          : Boolean(row.priority_flag) || (nextPain !== null && nextPain >= 8);
      const nextReason = nextEmergency
        ? params.emergencyReason?.trim() || (row.priority_reason as string | null) || (nextPain !== null && nextPain >= 8 ? `Severe pain (${nextPain}/10)` : 'Emergency priority override')
        : null;

      // FR-SCH-05: Moving IN_CHAIR checks for overlapping active reservation on the target chair
      let overrunConflictAlert = false;
      if (params.nextStage === 'IN_CHAIR' && chairId) {
        const now = new Date();
        const clash = await client.query(
          `SELECT id FROM appointments
            WHERE tenant_id = $1 AND dental_chair_id = $2
              AND id <> COALESCE($3::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
              AND confirm_status IN ('ACKNOWLEDGED_PENDING', 'CONFIRMED_BY_PATIENT', 'UNCONFIRMED_AT_RISK')
              AND attendance_status NOT IN ('CANCELLED', 'NO_SHOW', 'COMPLETED')
              AND start_at_utc <= ($4::timestamptz + interval '20 minutes')
              AND end_at_utc > $4::timestamptz
            LIMIT 1`,
          [params.tenantId, chairId, row.appointment_id, now.toISOString()],
        );
        overrunConflictAlert = (clash.rowCount ?? 0) > 0;
      }

      const stageCol =
        params.nextStage === 'TRIAGE'
          ? 'triage_at_utc = COALESCE(triage_at_utc, now()),'
          : params.nextStage === 'WAITING'
            ? 'waiting_at_utc = COALESCE(waiting_at_utc, now()),'
            : params.nextStage === 'IN_CHAIR'
              ? 'in_chair_at_utc = COALESCE(in_chair_at_utc, now()),'
              : params.nextStage === 'READY_FOR_CHECKOUT'
                ? 'checkout_ready_at_utc = COALESCE(checkout_ready_at_utc, now()),'
                : params.nextStage === 'CHECKED_OUT'
                  ? 'checked_out_at_utc = COALESCE(checked_out_at_utc, now()),'
                  : '';

      await client.query(
        `UPDATE arrival_episodes
            SET stage = $3,
                assigned_doctor_id = $4,
                assigned_chair_id = $5,
                pain_score = $6,
                priority_flag = $7,
                priority_reason = $8,
                overrun_conflict_alert = $9,
                ${stageCol}
                updated_at_utc = now()
          WHERE tenant_id = $1 AND id = $2`,
        [
          params.tenantId,
          params.arrivalId,
          params.nextStage,
          doctorId,
          chairId,
          nextPain,
          nextEmergency,
          nextReason,
          overrunConflictAlert,
        ],
      );

      if (params.nextStage === 'CHECKED_OUT' && row.appointment_id) {
        await client.query(
          `UPDATE appointments SET attendance_status = 'COMPLETED', updated_at_utc = now()
            WHERE tenant_id = $1 AND id = $2`,
          [params.tenantId, row.appointment_id],
        );
      }

      await this.audit.record(client, {
        tenantId: params.tenantId,
        branchId: row.branch_id as string,
        actorId: params.actorId,
        actorRole: params.actorRole,
        requestId: params.requestId,
        entityType: 'arrival_episode',
        entityId: params.arrivalId,
        operation: 'TRANSITION_WORKFLOW_STAGE',
        change: {
          beforeStage: row.stage,
          afterStage: params.nextStage,
          priorityFlag: nextEmergency,
          overrunConflictAlert,
        },
      });

      return {
        arrivalId: params.arrivalId,
        stage: params.nextStage,
        priorityFlag: nextEmergency,
        priorityReason: nextReason,
        overrunConflictAlert,
      };
    });
  }
}
