import { StaffRole } from '@dpms/shared';

export interface ActiveResourceUsage {
  activeStaffCount: number;
  activeBranchesCount: number;
  activeChairsCount: number;
  activeRoleCounts: Partial<Record<StaffRole, number>>;
}

export interface TargetLicenseQuotas {
  maxActiveUsers: number;
  maxBranches: number;
  maxDentalChairs: number;
  roleSeatLimits: Partial<Record<StaffRole, number>> | null;
}

export interface QuotaViolation {
  quota: string;
  requested: number;
  activeUsage: number;
  message: string;
}

/**
 * FR-PLAT-03: Reject quota reductions below active usage across ALL resource quotas
 * (total active staff, per-role seat caps, active branches, and active dental chairs).
 */
export function validateLicenseQuotaDowngrade(
  usage: ActiveResourceUsage,
  target: TargetLicenseQuotas,
): QuotaViolation[] {
  const violations: QuotaViolation[] = [];

  if (target.maxActiveUsers < usage.activeStaffCount) {
    violations.push({
      quota: 'max_active_users',
      requested: target.maxActiveUsers,
      activeUsage: usage.activeStaffCount,
      message: `Cannot lower max_active_users to ${target.maxActiveUsers}; ${usage.activeStaffCount} staff seats are currently active.`,
    });
  }

  if (target.maxBranches < usage.activeBranchesCount) {
    violations.push({
      quota: 'max_branches',
      requested: target.maxBranches,
      activeUsage: usage.activeBranchesCount,
      message: `Cannot lower max_branches to ${target.maxBranches}; ${usage.activeBranchesCount} branches are currently active.`,
    });
  }

  if (target.maxDentalChairs < usage.activeChairsCount) {
    violations.push({
      quota: 'max_dental_chairs',
      requested: target.maxDentalChairs,
      activeUsage: usage.activeChairsCount,
      message: `Cannot lower max_dental_chairs to ${target.maxDentalChairs}; ${usage.activeChairsCount} dental chairs are currently active.`,
    });
  }

  // Per-Role Seat Cap Mode: non-null, non-empty map disallows omitted roles and enforces per-role caps
  if (target.roleSeatLimits && Object.keys(target.roleSeatLimits).length > 0) {
    for (const [roleKey, activeCount] of Object.entries(usage.activeRoleCounts)) {
      const count = activeCount ?? 0;
      if (count <= 0) continue;

      const role = roleKey as StaffRole;
      const cap = target.roleSeatLimits[role];
      if (cap === undefined) {
        violations.push({
          quota: `role_seat_limits.${role}`,
          requested: 0,
          activeUsage: count,
          message: `Cannot omit ${role} from role_seat_limits while ${count} active staff hold that role.`,
        });
      } else if (cap < count) {
        violations.push({
          quota: `role_seat_limits.${role}`,
          requested: cap,
          activeUsage: count,
          message: `Cannot lower role_seat_limits.${role} to ${cap}; ${count} active staff currently hold ${role}.`,
        });
      }
    }
  }

  return violations;
}
