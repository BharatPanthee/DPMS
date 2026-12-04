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
import { AuthService, ResolvedPrincipal } from '../../modules/auth/auth.service';

export type RequestPrincipal = ResolvedPrincipal & {
  deviceId?: string;
};

export interface AuthenticatedRequest {
  principal?: RequestPrincipal;
  headers: Record<string, string | string[] | undefined>;
  id?: string;
}

export const AUTH_METADATA_KEY = 'dpms:require_auth';
export const ROLES_METADATA_KEY = 'dpms:roles';
export const FEATURE_METADATA_KEY = 'dpms:feature';
export const REQUIRE_MFA_KEY = 'dpms:require_mfa';

export const RequireAuth = () => SetMetadata(AUTH_METADATA_KEY, true);
export const RequireRoles = (...roles: AppRole[]) => SetMetadata(ROLES_METADATA_KEY, roles);
export const RequireMfa = () => SetMetadata(REQUIRE_MFA_KEY, true);
export const RequireFeature = (
  flag: FeatureFlagKey,
  actionClass: EntitlementActionClass = 'NEW_WORK',
) => SetMetadata(FEATURE_METADATA_KEY, { flag, actionClass });

/**
 * Live JWT authentication + deny-by-default RBAC, MFA, and V4.1 action-class
 * entitlement guard (FR-PLAT-02 / FR-PLAT-03 / SECURITY-AND-OFFLINE.md §2).
 */
@Injectable()
export class AccessControlGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly entitlementsCache: EntitlementCacheService,
    private readonly authService: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requireAuth = this.reflector.getAllAndOverride<boolean | undefined>(
      AUTH_METADATA_KEY,
      [context.getHandler(), context.getClass()],
    );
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

    if (!requireAuth && !requiredRoles && !featureSpec && !requireMfa) {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    let principal = req.principal;

    if (!principal) {
      const authHeader = req.headers.authorization;
      if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        const token = authHeader.slice('Bearer '.length).trim();
        principal = await this.authService.resolvePrincipalFromAccessToken(token);
        req.principal = principal;
      }
    }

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
