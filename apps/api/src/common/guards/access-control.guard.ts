import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AppRole,
  EntitlementActionClass,
  FeatureFlagKey,
  evaluateEntitlement,
} from '@dpms/shared';
import { EntitlementCacheService } from '../cache/entitlement-cache.service';

export interface RequestPrincipal {
  principalId: string;
  tenantId: string | null; // null for SAAS_SUPER_ADMIN control-plane requests
  branchIds: string[];
  roles: AppRole[];
  mfaVerified: boolean;
  deviceId?: string;
}

export interface AuthenticatedRequest {
  principal?: RequestPrincipal;
  headers: Record<string, string | string[] | undefined>;
  id?: string;
}

export const ROLES_METADATA_KEY = 'dpms:roles';
export const FEATURE_METADATA_KEY = 'dpms:feature';
export const REQUIRE_MFA_KEY = 'dpms:require_mfa';

export const RequireRoles = (...roles: AppRole[]) => SetMetadata(ROLES_METADATA_KEY, roles);
export const RequireMfa = () => SetMetadata(REQUIRE_MFA_KEY, true);
export const RequireFeature = (
  flag: FeatureFlagKey,
  actionClass: EntitlementActionClass = 'NEW_WORK',
) => SetMetadata(FEATURE_METADATA_KEY, { flag, actionClass });

/**
 * Dual-layer deny-by-default guard enforcing RBAC roles, MFA requirement,
 * and V4.1 action-class feature entitlements (FR-PLAT-02 / FR-PLAT-03).
 */
@Injectable()
export class AccessControlGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlementsCache: EntitlementCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<AppRole[] | undefined>(
      ROLES_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
    const featureSpec = this.reflector.getAllAndOverride<
      { flag: FeatureFlagKey; actionClass: EntitlementActionClass } | undefined
    >(FEATURE_METADATA_KEY, [context.getHandler(), context.getClass()]);
    const requireMfa = this.reflector.getAllAndOverride<boolean | undefined>(
      REQUIRE_MFA_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredRoles && !featureSpec && !requireMfa) {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const principal = req.principal;
    if (!principal) {
      throw new UnauthorizedException({
        code: 'UNAUTHENTICATED',
        message: 'Authentication is required.',
      });
    }

    if (requireMfa && !principal.mfaVerified) {
      throw new ForbiddenException({
        code: 'MFA_REQUIRED',
        message: 'Verified MFA is required for this administrative operation.',
      });
    }

    if (requiredRoles && requiredRoles.length > 0) {
      const hasRole = principal.roles.some((r) => requiredRoles.includes(r));
      if (!hasRole) {
        throw new ForbiddenException({
          code: 'ROLE_FORBIDDEN',
          message: 'Principal lacks required role capability.',
        });
      }
    }

    if (featureSpec) {
      if (!principal.tenantId) {
        throw new ForbiddenException({
          code: 'TENANT_CONTEXT_REQUIRED',
          message: 'Tenant context is required to evaluate clinic entitlements.',
        });
      }
      const entitlements = await this.entitlementsCache.getEntitlements(principal.tenantId);
      const decision = evaluateEntitlement(entitlements, featureSpec.flag, featureSpec.actionClass);
      if (!decision.allowed) {
        throw new ForbiddenException({
          code: decision.code || 'FEATURE_DISABLED',
          message: decision.reason || 'Operation blocked by tenant entitlement policy.',
        });
      }
    }

    return true;
  }
}
