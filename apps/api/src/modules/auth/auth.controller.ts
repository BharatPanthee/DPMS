import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AuthenticatedRequest,
  RequireAuth,
} from '../../common/guards/access-control.guard';
import { AuthService, TooManyAttemptsException } from './auth.service';

export const REFRESH_COOKIE_NAME = 'dpms_refresh';

const staffLoginSchema = z.object({
  tenantSlug: z.string().regex(/^[a-z0-9-]{3,64}$/),
  email: z.string().email().max(160),
  password: z.string().min(1).max(256),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
  recoveryCode: z.string().min(8).max(32).optional(),
});

const platformLoginSchema = z.object({
  email: z.string().email().max(160),
  password: z.string().min(1).max(256),
  totpCode: z.string().regex(/^\d{6}$/).optional(),
  recoveryCode: z.string().min(8).max(32).optional(),
});

const verifyMfaSchema = z.object({
  totpCode: z.string().regex(/^\d{6}$/),
});

type CookieRequest = AuthenticatedRequest &
  FastifyRequest & {
    cookies?: Record<string, string | undefined>;
  };

type CookieReply = FastifyReply & {
  setCookie: (name: string, value: string, opts: Record<string, unknown>) => CookieReply;
  clearCookie: (name: string, opts: Record<string, unknown>) => CookieReply;
};

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  private setRefreshCookie(reply: CookieReply, value: string): void {
    reply.setCookie(REFRESH_COOKIE_NAME, value, {
      httpOnly: true,
      secure: this.auth.config.cookieSecure,
      sameSite: 'lax',
      path: '/api/v1/auth',
      maxAge: this.auth.config.refreshTokenTtlDays * 86_400,
    });
  }

  private assertCsrf(req: CookieRequest): void {
    if (req.headers['x-dpms-csrf'] !== '1') {
      throw new ForbiddenException({
        code: 'CSRF_HEADER_REQUIRED',
        message: 'Cookie-authenticated mutations require X-DPMS-CSRF: 1 header.',
      });
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && !this.auth.config.allowedOrigins.includes(origin)) {
      throw new ForbiddenException({
        code: 'CSRF_ORIGIN_REJECTED',
        message: 'Request Origin is not permitted.',
      });
    }
  }

  private async withRetryAfterHeader<T>(reply: CookieReply, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof TooManyAttemptsException) {
        reply.header('Retry-After', String(err.retryAfterSeconds));
      }
      throw err;
    }
  }

  @Post('staff/login')
  async staffLogin(
    @Body() rawBody: unknown,
    @Req() req: CookieRequest,
    @Res({ passthrough: true }) reply: CookieReply,
  ) {
    const parsed = staffLoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid login payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const result = await this.withRetryAfterHeader(reply, () =>
      this.auth.loginStaff({
        ...parsed.data,
        ipAddress: req.ip,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
        requestId,
      }),
    );
    this.setRefreshCookie(reply, result.refreshCookieValue);
    return {
      data: {
        accessToken: result.accessToken,
        expiresInSeconds: result.expiresInSeconds,
        mfaVerified: result.mfaVerified,
        mfaEnrollmentRequired: result.mfaEnrollmentRequired,
        principal: result.principal,
      },
      meta: { request_id: requestId },
      error: null,
    };
  }

  @Post('platform/login')
  async platformLogin(
    @Body() rawBody: unknown,
    @Req() req: CookieRequest,
    @Res({ passthrough: true }) reply: CookieReply,
  ) {
    const parsed = platformLoginSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: 'Invalid platform login payload.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const result = await this.withRetryAfterHeader(reply, () =>
      this.auth.loginPlatform({
        ...parsed.data,
        ipAddress: req.ip,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      }),
    );
    this.setRefreshCookie(reply, result.refreshCookieValue);
    return {
      data: {
        accessToken: result.accessToken,
        expiresInSeconds: result.expiresInSeconds,
        mfaVerified: result.mfaVerified,
        mfaEnrollmentRequired: result.mfaEnrollmentRequired,
        principal: result.principal,
      },
      meta: { request_id: requestId },
      error: null,
    };
  }

  @Post('refresh')
  async refresh(
    @Req() req: CookieRequest,
    @Res({ passthrough: true }) reply: CookieReply,
  ) {
    this.assertCsrf(req);
    const cookieVal = req.cookies?.[REFRESH_COOKIE_NAME];
    if (!cookieVal) {
      throw new UnauthorizedException({
        code: 'REFRESH_COOKIE_MISSING',
        message: 'Refresh token cookie is required.',
      });
    }
    const requestId = req.id || 'req-unknown';
    const result = await this.auth.rotateRefreshToken({
      refreshCookieValue: cookieVal,
      ipAddress: req.ip,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      requestId,
    });
    this.setRefreshCookie(reply, result.refreshCookieValue);
    return {
      data: {
        accessToken: result.accessToken,
        expiresInSeconds: result.expiresInSeconds,
        mfaVerified: result.mfaVerified,
        mfaEnrollmentRequired: result.mfaEnrollmentRequired,
        principal: result.principal,
      },
      meta: { request_id: requestId },
      error: null,
    };
  }

  @Post('logout')
  @RequireAuth()
  async logout(
    @Req() req: CookieRequest,
    @Res({ passthrough: true }) reply: CookieReply,
  ) {
    this.assertCsrf(req);
    const requestId = req.id || 'req-unknown';
    if (req.principal) {
      await this.auth.logoutSession(req.principal, requestId);
    }
    reply.clearCookie(REFRESH_COOKIE_NAME, { path: '/api/v1/auth' });
    return { data: { loggedOut: true }, meta: { request_id: requestId }, error: null };
  }

  @Post('mfa/enroll')
  @RequireAuth()
  async enrollMfa(@Req() req: CookieRequest) {
    if (!req.principal) {
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Authentication required.' });
    }
    const data = await this.auth.enrollMfa(req.principal);
    return { data, meta: { request_id: req.id || 'req-unknown' }, error: null };
  }

  @Post('mfa/verify')
  @RequireAuth()
  async verifyMfa(
    @Body() rawBody: unknown,
    @Req() req: CookieRequest,
    @Res({ passthrough: true }) reply: CookieReply,
  ) {
    if (!req.principal) {
      throw new UnauthorizedException({ code: 'UNAUTHENTICATED', message: 'Authentication required.' });
    }
    const parsed = verifyMfaSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_ERROR',
        message: '6-digit totpCode is required.',
        details: parsed.error.flatten(),
      });
    }
    const requestId = req.id || 'req-unknown';
    const data = await this.withRetryAfterHeader(reply, () =>
      this.auth.verifyAndActivateMfa(req.principal!, parsed.data.totpCode, requestId, {
        ipAddress: req.ip,
        userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : undefined,
      }),
    );
    this.setRefreshCookie(reply, data.refreshCookieValue);
    return {
      data: {
        accessToken: data.accessToken,
        expiresInSeconds: data.expiresInSeconds,
        mfaVerified: true,
        recoveryCodes: data.recoveryCodes,
        principal: data.principal,
      },
      meta: { request_id: requestId },
      error: null,
    };
  }
}
