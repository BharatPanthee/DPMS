import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AppRole } from '@dpms/shared';
import { DatabaseService } from '../../common/db/database.service';
import { AuditService } from '../audit/audit.service';
import { AuthRuntimeConfig, loadAuthConfig } from './auth.config';
import {
  buildOtpAuthUri,
  decryptMfaSecret,
  encryptMfaSecret,
  generateOpaqueRefreshToken,
  generateRecoveryCodes,
  generateTotpSecretBase32,
  normalizeRecoveryCode,
  sha256Hex,
  signAccessToken,
  verifyAccessToken,
  verifyAgainstDummyPassword,
  verifyPassword,
  verifyTotpCode,
} from './crypto.util';

export interface ResolvedPrincipal {
  principalId: string;
  accountType: 'staff' | 'platform';
  tenantId: string | null;
  membershipId: string | null;
  sessionId: string;
  branchIds: string[];
  roles: AppRole[];
  mfaVerified: boolean;
}

export interface LoginResult {
  accessToken: string;
  expiresInSeconds: number;
  refreshCookieValue: string;
  mfaVerified: boolean;
  mfaEnrollmentRequired: boolean;
  principal: ResolvedPrincipal;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AuthService {
  readonly config: AuthRuntimeConfig;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
  ) {
    this.config = loadAuthConfig();
  }

  /**
   * Resolves a Bearer access token into a live, server-authoritative principal.
   * Re-verifies active membership, `revocation_version`, session revocation, and live roles/branches
   * so deactivated staff lose access immediately rather than waiting for JWT expiry.
   */
  async resolvePrincipalFromAccessToken(token: string): Promise<ResolvedPrincipal> {
    const claims = verifyAccessToken(token, this.config);
    if (!claims) {
      throw new UnauthorizedException({
        code: 'INVALID_ACCESS_TOKEN',
        message: 'Access token is invalid or expired.',
      });
    }

    if (claims.typ === 'platform') {
      const principal = await this.db.withPlatformTransaction(async (client) => {
        const res = await client.query(
          `SELECT pa.id, pa.is_active, pa.revocation_version,
                  ps.id AS session_id, ps.mfa_verified, ps.revoked_at_utc, ps.rotated_at_utc, ps.expires_at_utc
             FROM platform_accounts pa
             JOIN platform_sessions ps ON ps.platform_account_id = pa.id
            WHERE pa.id = $1 AND ps.id = $2`,
          [claims.sub, claims.sid],
        );
        if (res.rowCount === 0) return null;
        const r = res.rows[0];
        if (
          !r.is_active ||
          Number(r.revocation_version) !== claims.rv ||
          r.revoked_at_utc !== null ||
          r.rotated_at_utc !== null ||
          new Date(r.expires_at_utc).getTime() <= Date.now()
        ) {
          return null;
        }
        return {
          principalId: r.id as string,
          accountType: 'platform' as const,
          tenantId: null,
          membershipId: null,
          sessionId: r.session_id as string,
          branchIds: [] as string[],
          roles: ['SAAS_SUPER_ADMIN'] as AppRole[],
          mfaVerified: Boolean(r.mfa_verified),
        };
      });

      if (!principal) {
        throw new UnauthorizedException({
          code: 'SESSION_REVOKED',
          message: 'Platform session has been revoked or expired.',
        });
      }
      return principal;
    }

    // Staff principal (tenant-scoped via RLS)
    if (!claims.tid || !claims.mid) {
      throw new UnauthorizedException({
        code: 'INVALID_ACCESS_TOKEN',
        message: 'Staff token missing tenant or membership claim.',
      });
    }

    const principal = await this.db.withTenantTransaction(claims.tid, async (client) => {
      const res = await client.query(
        `SELECT sm.id AS membership_id, sm.staff_account_id, sm.is_active, sm.revocation_version,
                ss.id AS session_id, ss.mfa_verified, ss.revoked_at_utc, ss.rotated_at_utc, ss.expires_at_utc
           FROM staff_memberships sm
           JOIN staff_sessions ss
             ON ss.tenant_id = sm.tenant_id AND ss.membership_id = sm.id
          WHERE sm.tenant_id = $1 AND sm.id = $2 AND sm.staff_account_id = $3 AND ss.id = $4`,
        [claims.tid, claims.mid, claims.sub, claims.sid],
      );
      if (res.rowCount === 0) return null;
      const r = res.rows[0];
      if (
        !r.is_active ||
        Number(r.revocation_version) !== claims.rv ||
        r.revoked_at_utc !== null ||
        r.rotated_at_utc !== null ||
        new Date(r.expires_at_utc).getTime() <= Date.now()
      ) {
        return null;
      }

      const [rolesRes, branchesRes] = await Promise.all([
        client.query(
          'SELECT role FROM membership_roles WHERE tenant_id = $1 AND membership_id = $2',
          [claims.tid, claims.mid],
        ),
        client.query(
          'SELECT branch_id FROM membership_branches WHERE tenant_id = $1 AND membership_id = $2',
          [claims.tid, claims.mid],
        ),
      ]);

      return {
        principalId: r.staff_account_id as string,
        accountType: 'staff' as const,
        tenantId: claims.tid,
        membershipId: r.membership_id as string,
        sessionId: r.session_id as string,
        branchIds: branchesRes.rows.map((b) => b.branch_id as string),
        roles: rolesRes.rows.map((rr) => rr.role as AppRole),
        mfaVerified: Boolean(r.mfa_verified),
      };
    });

    if (!principal) {
      throw new UnauthorizedException({
        code: 'SESSION_REVOKED',
        message: 'Staff session has been revoked, deactivated, or expired.',
      });
    }
    return principal;
  }

  async loginStaff(params: {
    tenantSlug: string;
    email: string;
    password: string;
    totpCode?: string;
    recoveryCode?: string;
    ipAddress?: string;
    userAgent?: string;
    requestId: string;
  }): Promise<LoginResult> {
    // Resolve tenantSlug via narrow platform lookup so dpms_runtime needs zero access to tenants table
    const tenantId = await this.db.withPlatformTransaction(async (client) => {
      const res = await client.query('SELECT id FROM tenants WHERE slug = $1', [params.tenantSlug]);
      return res.rowCount ? (res.rows[0].id as string) : null;
    });

    if (!tenantId) {
      await verifyAgainstDummyPassword(params.password);
      throw new UnauthorizedException({ code: 'INVALID_CREDENTIALS', message: 'Invalid credentials.' });
    }

    const outcome = await this.db.withTenantTransaction(tenantId, async (client) => {
      const accRes = await client.query(
        `SELECT sa.id AS account_id, sa.email, sa.password_hash, sa.mfa_enabled, sa.mfa_secret_enc, sa.mfa_last_used_step,
                sm.id AS membership_id, sm.is_active, sm.revocation_version
           FROM staff_accounts sa
           JOIN staff_memberships sm
             ON sm.tenant_id = sa.tenant_id AND sm.staff_account_id = sa.id
          WHERE sa.tenant_id = $1 AND lower(sa.email) = lower($2)
            FOR UPDATE OF sa`,
        [tenantId, params.email],
      );

      if (accRes.rowCount === 0) {
        await verifyAgainstDummyPassword(params.password);
        return { kind: 'invalid_credentials' as const };
      }

      const row = accRes.rows[0];
      const passwordOk = await verifyPassword(row.password_hash, params.password);
      if (!passwordOk || !row.is_active) {
        // Commit DENIED audit row before throwing 401 outside transaction
        await this.audit.record(client, {
          tenantId,
          actorId: row.account_id,
          actorRole: 'STAFF',
          requestId: params.requestId,
          entityType: 'staff_session',
          operation: 'LOGIN',
          outcome: 'DENIED',
          change: { reason: !passwordOk ? 'BAD_PASSWORD' : 'INACTIVE_MEMBERSHIP' },
        });
        return { kind: 'invalid_credentials' as const };
      }

      const [rolesRes, branchesRes] = await Promise.all([
        client.query('SELECT role FROM membership_roles WHERE tenant_id = $1 AND membership_id = $2', [
          tenantId,
          row.membership_id,
        ]),
        client.query('SELECT branch_id FROM membership_branches WHERE tenant_id = $1 AND membership_id = $2', [
          tenantId,
          row.membership_id,
        ]),
      ]);
      const roles = rolesRes.rows.map((r) => r.role as AppRole);
      const branchIds = branchesRes.rows.map((b) => b.branch_id as string);
      const isAdmin = roles.includes('CLINIC_OWNER_ADMIN');

      let mfaVerified = false;
      if (row.mfa_enabled) {
        if (!params.totpCode && !params.recoveryCode) {
          return { kind: 'mfa_required' as const };
        }
        if (params.totpCode) {
          if (!row.mfa_secret_enc) {
            return { kind: 'invalid_mfa' as const };
          }
          const secret = decryptMfaSecret(row.mfa_secret_enc, this.config.mfaEncryptionKey);
          const check = verifyTotpCode(
            secret,
            params.totpCode,
            row.mfa_last_used_step !== null ? Number(row.mfa_last_used_step) : null,
          );
          if (!check.valid || check.matchedStep === undefined) {
            await this.audit.record(client, {
              tenantId,
              actorId: row.account_id,
              actorRole: roles[0] || 'STAFF',
              requestId: params.requestId,
              entityType: 'staff_session',
              operation: 'LOGIN_MFA',
              outcome: 'DENIED',
              change: { reason: 'INVALID_OR_REPLAYED_TOTP' },
            });
            return { kind: 'invalid_mfa' as const };
          }
          await client.query(
            'UPDATE staff_accounts SET mfa_last_used_step = $2 WHERE tenant_id = $1 AND id = $3',
            [tenantId, check.matchedStep, row.account_id],
          );
          mfaVerified = true;
        } else if (params.recoveryCode) {
          const codeHash = sha256Hex(normalizeRecoveryCode(params.recoveryCode));
          const used = await client.query(
            `UPDATE staff_mfa_recovery_codes
                SET used_at_utc = now()
              WHERE tenant_id = $1 AND staff_account_id = $2 AND code_hash = $3 AND used_at_utc IS NULL
              RETURNING id`,
            [tenantId, row.account_id, codeHash],
          );
          if (used.rowCount === 0) {
            await this.audit.record(client, {
              tenantId,
              actorId: row.account_id,
              actorRole: roles[0] || 'STAFF',
              requestId: params.requestId,
              entityType: 'staff_session',
              operation: 'LOGIN_MFA',
              outcome: 'DENIED',
              change: { reason: 'INVALID_RECOVERY_CODE' },
            });
            return { kind: 'invalid_mfa' as const };
          }
          mfaVerified = true;
        }
      }

      const { rawToken, tokenHash } = generateOpaqueRefreshToken();
      const tokenFamilyId = randomUUID();
      const expiresAt = new Date(Date.now() + this.config.refreshTokenTtlDays * 86_400_000);

      const sessRes = await client.query(
        `INSERT INTO staff_sessions
           (tenant_id, staff_account_id, membership_id, token_family_id, refresh_token_hash,
            revocation_version_at_issue, mfa_verified, ip_address, user_agent, expires_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          tenantId,
          row.account_id,
          row.membership_id,
          tokenFamilyId,
          tokenHash,
          Number(row.revocation_version),
          mfaVerified,
          params.ipAddress ?? null,
          params.userAgent ? params.userAgent.slice(0, 256) : null,
          expiresAt.toISOString(),
        ],
      );
      const sessionId = sessRes.rows[0].id as string;

      await this.audit.record(client, {
        tenantId,
        actorId: row.account_id,
        actorRole: roles[0] || 'STAFF',
        requestId: params.requestId,
        entityType: 'staff_session',
        entityId: sessionId,
        operation: 'LOGIN',
        outcome: 'SUCCESS',
        change: { mfaVerified, mfaEnrollmentRequired: isAdmin && !row.mfa_enabled },
      });

      const { token } = signAccessToken(
        {
          typ: 'staff',
          sub: row.account_id,
          sid: sessionId,
          tid: tenantId,
          mid: row.membership_id,
          rv: Number(row.revocation_version),
          mfa: mfaVerified,
        },
        this.config,
      );

      return {
        kind: 'ok' as const,
        result: {
          accessToken: token,
          expiresInSeconds: this.config.accessTokenTtlSeconds,
          refreshCookieValue: `${tenantId}.${rawToken}`,
          mfaVerified,
          mfaEnrollmentRequired: isAdmin && !row.mfa_enabled,
          principal: {
            principalId: row.account_id,
            accountType: 'staff' as const,
            tenantId,
            membershipId: row.membership_id,
            sessionId,
            branchIds,
            roles,
            mfaVerified,
          },
        },
      };
    });

    if (outcome.kind === 'mfa_required') {
      throw new UnauthorizedException({
        code: 'MFA_CHALLENGE_REQUIRED',
        message: 'TOTP or recovery code is required.',
      });
    }
    if (outcome.kind === 'invalid_mfa') {
      throw new UnauthorizedException({
        code: 'INVALID_MFA_CODE',
        message: 'Invalid or replayed MFA code.',
      });
    }
    if (outcome.kind !== 'ok') {
      throw new UnauthorizedException({ code: 'INVALID_CREDENTIALS', message: 'Invalid credentials.' });
    }
    return outcome.result;
  }

  async loginPlatform(params: {
    email: string;
    password: string;
    totpCode?: string;
    recoveryCode?: string;
    ipAddress?: string;
    userAgent?: string;
  }): Promise<LoginResult> {
    return this.db.withPlatformTransaction(async (client) => {
      const accRes = await client.query(
        `SELECT id, email, password_hash, mfa_enabled, mfa_secret_enc, mfa_last_used_step, is_active, revocation_version
           FROM platform_accounts
          WHERE lower(email) = lower($1)
            FOR UPDATE`,
        [params.email],
      );

      if (accRes.rowCount === 0) {
        await verifyAgainstDummyPassword(params.password);
        throw new UnauthorizedException({ code: 'INVALID_CREDENTIALS', message: 'Invalid credentials.' });
      }

      const row = accRes.rows[0];
      const passwordOk = await verifyPassword(row.password_hash, params.password);
      if (!passwordOk || !row.is_active) {
        throw new UnauthorizedException({ code: 'INVALID_CREDENTIALS', message: 'Invalid credentials.' });
      }

      let mfaVerified = false;
      if (row.mfa_enabled) {
        if (!params.totpCode && !params.recoveryCode) {
          throw new UnauthorizedException({
            code: 'MFA_CHALLENGE_REQUIRED',
            message: 'TOTP or recovery code is required.',
          });
        }
        if (params.totpCode) {
          if (!row.mfa_secret_enc) {
            throw new UnauthorizedException({ code: 'INVALID_MFA_CODE', message: 'Invalid MFA code.' });
          }
          const secret = decryptMfaSecret(row.mfa_secret_enc, this.config.mfaEncryptionKey);
          const check = verifyTotpCode(
            secret,
            params.totpCode,
            row.mfa_last_used_step !== null ? Number(row.mfa_last_used_step) : null,
          );
          if (!check.valid || check.matchedStep === undefined) {
            throw new UnauthorizedException({ code: 'INVALID_MFA_CODE', message: 'Invalid or replayed TOTP code.' });
          }
          await client.query(
            'UPDATE platform_accounts SET mfa_last_used_step = $1 WHERE id = $2',
            [check.matchedStep, row.id],
          );
          mfaVerified = true;
        } else if (params.recoveryCode) {
          const codeHash = sha256Hex(normalizeRecoveryCode(params.recoveryCode));
          const used = await client.query(
            `UPDATE platform_mfa_recovery_codes
                SET used_at_utc = now()
              WHERE platform_account_id = $1 AND code_hash = $2 AND used_at_utc IS NULL
              RETURNING id`,
            [row.id, codeHash],
          );
          if (used.rowCount === 0) {
            throw new UnauthorizedException({ code: 'INVALID_MFA_CODE', message: 'Invalid or already used recovery code.' });
          }
          mfaVerified = true;
        }
      }

      const { rawToken, tokenHash } = generateOpaqueRefreshToken();
      const tokenFamilyId = randomUUID();
      const expiresAt = new Date(Date.now() + this.config.refreshTokenTtlDays * 86_400_000);

      const sessRes = await client.query(
        `INSERT INTO platform_sessions
           (platform_account_id, token_family_id, refresh_token_hash, revocation_version_at_issue,
            mfa_verified, ip_address, user_agent, expires_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          row.id,
          tokenFamilyId,
          tokenHash,
          Number(row.revocation_version),
          mfaVerified,
          params.ipAddress ?? null,
          params.userAgent ? params.userAgent.slice(0, 256) : null,
          expiresAt.toISOString(),
        ],
      );
      const sessionId = sessRes.rows[0].id as string;

      const { token } = signAccessToken(
        {
          typ: 'platform',
          sub: row.id,
          sid: sessionId,
          tid: null,
          mid: null,
          rv: Number(row.revocation_version),
          mfa: mfaVerified,
        },
        this.config,
      );

      return {
        accessToken: token,
        expiresInSeconds: this.config.accessTokenTtlSeconds,
        refreshCookieValue: `platform.${rawToken}`,
        mfaVerified,
        mfaEnrollmentRequired: !row.mfa_enabled,
        principal: {
          principalId: row.id,
          accountType: 'platform',
          tenantId: null,
          membershipId: null,
          sessionId,
          branchIds: [],
          roles: ['SAAS_SUPER_ADMIN'],
          mfaVerified,
        },
      };
    });
  }

  /**
   * Rotates a refresh token cookie (`<tenantId>.<rawToken>` or `platform.<rawToken>`).
   * Detects refresh token reuse and durably revokes the entire `token_family_id` BEFORE throwing 401.
   */
  async rotateRefreshToken(params: {
    refreshCookieValue: string;
    ipAddress?: string;
    userAgent?: string;
    requestId: string;
  }): Promise<LoginResult> {
    const dotIdx = params.refreshCookieValue.indexOf('.');
    if (dotIdx <= 0) {
      throw new UnauthorizedException({ code: 'INVALID_REFRESH_TOKEN', message: 'Invalid refresh token.' });
    }
    const scope = params.refreshCookieValue.slice(0, dotIdx);
    const rawToken = params.refreshCookieValue.slice(dotIdx + 1);
    if (!rawToken) {
      throw new UnauthorizedException({ code: 'INVALID_REFRESH_TOKEN', message: 'Invalid refresh token.' });
    }
    const tokenHash = sha256Hex(rawToken);

    if (scope === 'platform') {
      const outcome = await this.db.withPlatformTransaction(async (client) => {
        const res = await client.query(
          `SELECT ps.*, pa.is_active, pa.revocation_version, pa.mfa_enabled
             FROM platform_sessions ps
             JOIN platform_accounts pa ON pa.id = ps.platform_account_id
            WHERE ps.refresh_token_hash = $1
              FOR UPDATE OF ps`,
          [tokenHash],
        );
        if (res.rowCount === 0) return { kind: 'invalid' as const };
        const s = res.rows[0];

        if (s.rotated_at_utc !== null || s.revoked_at_utc !== null) {
          // Reuse detected: durably revoke the entire token family and commit before throwing 401
          await client.query(
            `UPDATE platform_sessions
                SET revoked_at_utc = COALESCE(revoked_at_utc, now()),
                    revoked_reason = 'REFRESH_REUSE_DETECTED'
              WHERE token_family_id = $1`,
            [s.token_family_id],
          );
          return { kind: 'reused' as const };
        }

        if (
          !s.is_active ||
          Number(s.revocation_version) !== Number(s.revocation_version_at_issue) ||
          new Date(s.expires_at_utc).getTime() <= Date.now()
        ) {
          return { kind: 'revoked' as const };
        }

        const nextTok = generateOpaqueRefreshToken();
        const nextExp = new Date(Date.now() + this.config.refreshTokenTtlDays * 86_400_000);
        const ins = await client.query(
          `INSERT INTO platform_sessions
             (platform_account_id, token_family_id, refresh_token_hash, revocation_version_at_issue,
              mfa_verified, ip_address, user_agent, expires_at_utc)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING id`,
          [
            s.platform_account_id,
            s.token_family_id,
            nextTok.tokenHash,
            Number(s.revocation_version),
            Boolean(s.mfa_verified),
            params.ipAddress ?? null,
            params.userAgent ? params.userAgent.slice(0, 256) : null,
            nextExp.toISOString(),
          ],
        );
        const nextSessionId = ins.rows[0].id as string;
        await client.query(
          'UPDATE platform_sessions SET rotated_at_utc = now(), replaced_by_session_id = $2 WHERE id = $1',
          [s.id, nextSessionId],
        );

        const { token } = signAccessToken(
          {
            typ: 'platform',
            sub: s.platform_account_id,
            sid: nextSessionId,
            tid: null,
            mid: null,
            rv: Number(s.revocation_version),
            mfa: Boolean(s.mfa_verified),
          },
          this.config,
        );

        return {
          kind: 'ok' as const,
          result: {
            accessToken: token,
            expiresInSeconds: this.config.accessTokenTtlSeconds,
            refreshCookieValue: `platform.${nextTok.rawToken}`,
            mfaVerified: Boolean(s.mfa_verified),
            mfaEnrollmentRequired: !s.mfa_enabled,
            principal: {
              principalId: s.platform_account_id as string,
              accountType: 'platform' as const,
              tenantId: null,
              membershipId: null,
              sessionId: nextSessionId,
              branchIds: [] as string[],
              roles: ['SAAS_SUPER_ADMIN'] as AppRole[],
              mfaVerified: Boolean(s.mfa_verified),
            },
          },
        };
      });

      if (outcome.kind === 'reused') {
        throw new UnauthorizedException({
          code: 'REFRESH_TOKEN_REUSED',
          message: 'Refresh token reuse detected; session family revoked.',
        });
      }
      if (outcome.kind !== 'ok') {
        throw new UnauthorizedException({
          code: 'SESSION_REVOKED',
          message: 'Refresh token is invalid, expired, or revoked.',
        });
      }
      return outcome.result;
    }

    // Staff refresh inside strict tenant RLS transaction
    if (!UUID_REGEX.test(scope)) {
      throw new UnauthorizedException({ code: 'INVALID_REFRESH_TOKEN', message: 'Invalid refresh token scope.' });
    }
    const tenantId = scope;

    const outcome = await this.db.withTenantTransaction(tenantId, async (client) => {
      const res = await client.query(
        `SELECT ss.*, sm.is_active, sm.revocation_version, sa.mfa_enabled
           FROM staff_sessions ss
           JOIN staff_memberships sm
             ON sm.tenant_id = ss.tenant_id AND sm.id = ss.membership_id
           JOIN staff_accounts sa
             ON sa.tenant_id = ss.tenant_id AND sa.id = ss.staff_account_id
          WHERE ss.tenant_id = $1 AND ss.refresh_token_hash = $2
            FOR UPDATE OF ss`,
        [tenantId, tokenHash],
      );
      if (res.rowCount === 0) return { kind: 'invalid' as const };
      const s = res.rows[0];

      if (s.rotated_at_utc !== null || s.revoked_at_utc !== null) {
        // Durably revoke entire token family + audit BEFORE throwing outside tx
        await client.query(
          `UPDATE staff_sessions
              SET revoked_at_utc = COALESCE(revoked_at_utc, now()),
                  revoked_reason = 'REFRESH_REUSE_DETECTED'
            WHERE tenant_id = $1 AND token_family_id = $2`,
          [tenantId, s.token_family_id],
        );
        await this.audit.record(client, {
          tenantId,
          actorId: s.staff_account_id,
          actorRole: 'STAFF',
          requestId: params.requestId,
          entityType: 'staff_session',
          entityId: s.id,
          operation: 'REFRESH_REUSE_DETECTED',
          outcome: 'DENIED',
          change: { tokenFamilyId: s.token_family_id },
        });
        return { kind: 'reused' as const };
      }

      if (
        !s.is_active ||
        Number(s.revocation_version) !== Number(s.revocation_version_at_issue) ||
        new Date(s.expires_at_utc).getTime() <= Date.now()
      ) {
        return { kind: 'revoked' as const };
      }

      const [rolesRes, branchesRes] = await Promise.all([
        client.query('SELECT role FROM membership_roles WHERE tenant_id = $1 AND membership_id = $2', [
          tenantId,
          s.membership_id,
        ]),
        client.query('SELECT branch_id FROM membership_branches WHERE tenant_id = $1 AND membership_id = $2', [
          tenantId,
          s.membership_id,
        ]),
      ]);
      const roles = rolesRes.rows.map((r) => r.role as AppRole);
      const branchIds = branchesRes.rows.map((b) => b.branch_id as string);

      const nextTok = generateOpaqueRefreshToken();
      const nextExp = new Date(Date.now() + this.config.refreshTokenTtlDays * 86_400_000);
      const ins = await client.query(
        `INSERT INTO staff_sessions
           (tenant_id, staff_account_id, membership_id, token_family_id, refresh_token_hash,
            revocation_version_at_issue, mfa_verified, ip_address, user_agent, expires_at_utc)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          tenantId,
          s.staff_account_id,
          s.membership_id,
          s.token_family_id,
          nextTok.tokenHash,
          Number(s.revocation_version),
          Boolean(s.mfa_verified),
          params.ipAddress ?? null,
          params.userAgent ? params.userAgent.slice(0, 256) : null,
          nextExp.toISOString(),
        ],
      );
      const nextSessionId = ins.rows[0].id as string;
      await client.query(
        'UPDATE staff_sessions SET rotated_at_utc = now(), replaced_by_session_id = $3 WHERE tenant_id = $1 AND id = $2',
        [tenantId, s.id, nextSessionId],
      );

      const { token } = signAccessToken(
        {
          typ: 'staff',
          sub: s.staff_account_id,
          sid: nextSessionId,
          tid: tenantId,
          mid: s.membership_id,
          rv: Number(s.revocation_version),
          mfa: Boolean(s.mfa_verified),
        },
        this.config,
      );

      return {
        kind: 'ok' as const,
        result: {
          accessToken: token,
          expiresInSeconds: this.config.accessTokenTtlSeconds,
          refreshCookieValue: `${tenantId}.${nextTok.rawToken}`,
          mfaVerified: Boolean(s.mfa_verified),
          mfaEnrollmentRequired: roles.includes('CLINIC_OWNER_ADMIN') && !s.mfa_enabled,
          principal: {
            principalId: s.staff_account_id as string,
            accountType: 'staff' as const,
            tenantId,
            membershipId: s.membership_id as string,
            sessionId: nextSessionId,
            branchIds,
            roles,
            mfaVerified: Boolean(s.mfa_verified),
          },
        },
      };
    });

    if (outcome.kind === 'reused') {
      throw new UnauthorizedException({
        code: 'REFRESH_TOKEN_REUSED',
        message: 'Refresh token reuse detected; session family revoked.',
      });
    }
    if (outcome.kind !== 'ok') {
      throw new UnauthorizedException({
        code: 'SESSION_REVOKED',
        message: 'Refresh token is invalid, expired, or revoked.',
      });
    }
    return outcome.result;
  }

  async logoutSession(principal: ResolvedPrincipal, requestId: string): Promise<void> {
    if (principal.accountType === 'platform') {
      await this.db.withPlatformTransaction(async (client) => {
        await client.query(
          `UPDATE platform_sessions
              SET revoked_at_utc = now(), revoked_reason = 'LOGOUT'
            WHERE id = $1 AND revoked_at_utc IS NULL`,
          [principal.sessionId],
        );
      });
      return;
    }

    if (!principal.tenantId) return;
    await this.db.withTenantTransaction(principal.tenantId, async (client) => {
      await client.query(
        `UPDATE staff_sessions
            SET revoked_at_utc = now(), revoked_reason = 'LOGOUT'
          WHERE tenant_id = $1 AND id = $2 AND revoked_at_utc IS NULL`,
        [principal.tenantId, principal.sessionId],
      );
      await this.audit.record(client, {
        tenantId: principal.tenantId!,
        actorId: principal.principalId,
        actorRole: principal.roles[0] || 'STAFF',
        requestId,
        entityType: 'staff_session',
        entityId: principal.sessionId,
        operation: 'LOGOUT',
      });
    });
  }

  /**
   * Begins TOTP MFA enrollment (generates encrypted secret, keeps mfa_enabled=FALSE until verified).
   * Rejects accounts that already have MFA enabled so an active MFA factor can never be downgraded.
   */
  async enrollMfa(principal: ResolvedPrincipal): Promise<{ secretBase32: string; otpauthUri: string }> {
    const secretBase32 = generateTotpSecretBase32();
    const encrypted = encryptMfaSecret(secretBase32, this.config.mfaEncryptionKey);

    if (principal.accountType === 'platform') {
      const email = await this.db.withPlatformTransaction(async (client) => {
        const cur = await client.query(
          'SELECT email, mfa_enabled FROM platform_accounts WHERE id = $1 FOR UPDATE',
          [principal.principalId],
        );
        if (cur.rowCount === 0) throw new BadRequestException({ code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.' });
        if (cur.rows[0].mfa_enabled) {
          throw new ConflictException({
            code: 'MFA_ALREADY_ENABLED',
            message: 'MFA is already active on this account; use audited MFA recovery/reset.',
          });
        }
        await client.query(
          `UPDATE platform_accounts
              SET mfa_secret_enc = $2, mfa_last_used_step = NULL
            WHERE id = $1`,
          [principal.principalId, encrypted],
        );
        return cur.rows[0].email as string;
      });
      return { secretBase32, otpauthUri: buildOtpAuthUri('DPMS Platform', email, secretBase32) };
    }

    if (!principal.tenantId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const email = await this.db.withTenantTransaction(principal.tenantId, async (client) => {
      const cur = await client.query(
        'SELECT email, mfa_enabled FROM staff_accounts WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
        [principal.tenantId, principal.principalId],
      );
      if (cur.rowCount === 0) throw new BadRequestException({ code: 'ACCOUNT_NOT_FOUND', message: 'Account not found.' });
      if (cur.rows[0].mfa_enabled) {
        throw new ConflictException({
          code: 'MFA_ALREADY_ENABLED',
          message: 'MFA is already active on this account; use audited MFA recovery/reset.',
        });
      }
      await client.query(
        `UPDATE staff_accounts
            SET mfa_secret_enc = $3, mfa_last_used_step = NULL
          WHERE tenant_id = $1 AND id = $2`,
        [principal.tenantId, principal.principalId, encrypted],
      );
      return (cur.rows[0].email as string) || principal.principalId;
    });
    return { secretBase32, otpauthUri: buildOtpAuthUri('DPMS Clinic', email, secretBase32) };
  }

  /**
   * Completes TOTP MFA enrollment, generates 8 one-time hashed recovery codes, upgrades the
   * active session to `mfa_verified = TRUE`, and returns a fresh access token with `mfa: true`.
   */
  async verifyAndActivateMfa(
    principal: ResolvedPrincipal,
    totpCode: string,
    requestId: string,
  ): Promise<{ accessToken: string; expiresInSeconds: number; recoveryCodes: string[] }> {
    const recoveryPairs = generateRecoveryCodes(8);

    if (principal.accountType === 'platform') {
      const rv = await this.db.withPlatformTransaction(async (client) => {
        const res = await client.query(
          `SELECT mfa_secret_enc, mfa_last_used_step, revocation_version
             FROM platform_accounts
            WHERE id = $1
              FOR UPDATE`,
          [principal.principalId],
        );
        if (res.rowCount === 0 || !res.rows[0].mfa_secret_enc) {
          throw new BadRequestException({ code: 'MFA_NOT_ENROLLED', message: 'Enroll MFA first.' });
        }
        const secret = decryptMfaSecret(res.rows[0].mfa_secret_enc, this.config.mfaEncryptionKey);
        const check = verifyTotpCode(
          secret,
          totpCode,
          res.rows[0].mfa_last_used_step !== null ? Number(res.rows[0].mfa_last_used_step) : null,
        );
        if (!check.valid || check.matchedStep === undefined) {
          throw new UnauthorizedException({ code: 'INVALID_MFA_CODE', message: 'Invalid or replayed TOTP code.' });
        }

        await client.query(
          'UPDATE platform_accounts SET mfa_enabled = TRUE, mfa_last_used_step = $2 WHERE id = $1',
          [principal.principalId, check.matchedStep],
        );
        await client.query('DELETE FROM platform_mfa_recovery_codes WHERE platform_account_id = $1', [
          principal.principalId,
        ]);
        for (const pair of recoveryPairs) {
          await client.query(
            'INSERT INTO platform_mfa_recovery_codes (platform_account_id, code_hash) VALUES ($1, $2)',
            [principal.principalId, pair.codeHash],
          );
        }
        await client.query('UPDATE platform_sessions SET mfa_verified = TRUE WHERE id = $1', [
          principal.sessionId,
        ]);
        return Number(res.rows[0].revocation_version);
      });

      const { token } = signAccessToken(
        {
          typ: 'platform',
          sub: principal.principalId,
          sid: principal.sessionId,
          tid: null,
          mid: null,
          rv,
          mfa: true,
        },
        this.config,
      );
      return {
        accessToken: token,
        expiresInSeconds: this.config.accessTokenTtlSeconds,
        recoveryCodes: recoveryPairs.map((p) => p.displayCode),
      };
    }

    if (!principal.tenantId || !principal.membershipId) {
      throw new ForbiddenException({ code: 'TENANT_CONTEXT_REQUIRED', message: 'Tenant context missing.' });
    }
    const tenantId = principal.tenantId;
    const rv = await this.db.withTenantTransaction(tenantId, async (client) => {
      const res = await client.query(
        `SELECT sa.mfa_secret_enc, sa.mfa_last_used_step, sm.revocation_version
           FROM staff_accounts sa
           JOIN staff_memberships sm ON sm.tenant_id = sa.tenant_id AND sm.staff_account_id = sa.id
          WHERE sa.tenant_id = $1 AND sa.id = $2 AND sm.id = $3
            FOR UPDATE OF sa`,
        [tenantId, principal.principalId, principal.membershipId],
      );
      if (res.rowCount === 0 || !res.rows[0].mfa_secret_enc) {
        throw new BadRequestException({ code: 'MFA_NOT_ENROLLED', message: 'Enroll MFA first.' });
      }
      const secret = decryptMfaSecret(res.rows[0].mfa_secret_enc, this.config.mfaEncryptionKey);
      const check = verifyTotpCode(
        secret,
        totpCode,
        res.rows[0].mfa_last_used_step !== null ? Number(res.rows[0].mfa_last_used_step) : null,
      );
      if (!check.valid || check.matchedStep === undefined) {
        throw new UnauthorizedException({ code: 'INVALID_MFA_CODE', message: 'Invalid or replayed TOTP code.' });
      }

      await client.query(
        'UPDATE staff_accounts SET mfa_enabled = TRUE, mfa_last_used_step = $3 WHERE tenant_id = $1 AND id = $2',
        [tenantId, principal.principalId, check.matchedStep],
      );
      await client.query(
        'DELETE FROM staff_mfa_recovery_codes WHERE tenant_id = $1 AND staff_account_id = $2',
        [tenantId, principal.principalId],
      );
      for (const pair of recoveryPairs) {
        await client.query(
          'INSERT INTO staff_mfa_recovery_codes (tenant_id, staff_account_id, code_hash) VALUES ($1, $2, $3)',
          [tenantId, principal.principalId, pair.codeHash],
        );
      }
      await client.query(
        'UPDATE staff_sessions SET mfa_verified = TRUE WHERE tenant_id = $1 AND id = $2',
        [tenantId, principal.sessionId],
      );
      await this.audit.record(client, {
        tenantId,
        actorId: principal.principalId,
        actorRole: principal.roles[0] || 'STAFF',
        requestId,
        entityType: 'staff_account',
        entityId: principal.principalId,
        operation: 'MFA_ENROLLED',
      });
      return Number(res.rows[0].revocation_version);
    });

    const { token } = signAccessToken(
      {
        typ: 'staff',
        sub: principal.principalId,
        sid: principal.sessionId,
        tid: tenantId,
        mid: principal.membershipId,
        rv,
        mfa: true,
      },
      this.config,
    );
    return {
      accessToken: token,
      expiresInSeconds: this.config.accessTokenTtlSeconds,
      recoveryCodes: recoveryPairs.map((p) => p.displayCode),
    };
  }
}
