import { createHash } from 'node:crypto';

export interface AuthRuntimeConfig {
  jwtIssuer: string;
  jwtAudience: string;
  jwtAccessSecret: Buffer;
  mfaEncryptionKey: Buffer; // 32 bytes for AES-256-GCM
  accessTokenTtlSeconds: number;
  refreshTokenTtlDays: number;
  cookieSecure: boolean;
  allowedOrigins: string[];
  loginMaxAttempts: number;
  loginIpMaxAttempts: number;
  loginWindowSeconds: number;
  loginLockoutSeconds: number;
  mfaMaxAttempts: number;
  mfaWindowSeconds: number;
  mfaLockoutSeconds: number;
}

/**
 * Loads authentication & MFA crypto configuration.
 * Fails closed in NODE_ENV=production if secrets are unset or too short.
 */
export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): AuthRuntimeConfig {
  const isProd = env.NODE_ENV === 'production';

  const rawJwtMaterial = env.JWT_ACCESS_SECRET || (isProd ? '' : 'dpms-local-dev-jwt');
  const rawMfaMaterial = env.MFA_ENCRYPTION_KEY || (isProd ? '' : 'dpms-local-dev-mfa');

  if (isProd && rawJwtMaterial.length < 32) {
    throw new Error('JWT_ACCESS_SECRET (>= 32 chars) is required in production.');
  }
  if (isProd && rawMfaMaterial.length < 32) {
    throw new Error('MFA_ENCRYPTION_KEY (>= 32 chars) is required in production.');
  }

  return {
    jwtIssuer: env.JWT_ISSUER || 'dpms-api',
    jwtAudience: env.JWT_AUDIENCE || 'dpms-clients',
    jwtAccessSecret: createHash('sha256').update(rawJwtMaterial).digest(),
    mfaEncryptionKey: createHash('sha256').update(rawMfaMaterial).digest(),
    accessTokenTtlSeconds: Number(env.JWT_ACCESS_TTL_SECONDS || 300), // 5 minutes per SECURITY-AND-OFFLINE.md §2
    refreshTokenTtlDays: Number(env.REFRESH_TOKEN_TTL_DAYS || 14),
    cookieSecure: isProd || env.COOKIE_SECURE === 'true',
    allowedOrigins: (env.ALLOWED_ORIGINS || 'http://localhost:5173,http://localhost:3000')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    loginMaxAttempts: Number(env.AUTH_LOGIN_MAX_ATTEMPTS || 5),
    loginIpMaxAttempts: Number(env.AUTH_LOGIN_IP_MAX_ATTEMPTS || 20),
    loginWindowSeconds: Number(env.AUTH_LOGIN_WINDOW_SECONDS || 900),
    loginLockoutSeconds: Number(env.AUTH_LOGIN_LOCKOUT_SECONDS || 900),
    mfaMaxAttempts: Number(env.AUTH_MFA_MAX_ATTEMPTS || 5),
    mfaWindowSeconds: Number(env.AUTH_MFA_WINDOW_SECONDS || 900),
    mfaLockoutSeconds: Number(env.AUTH_MFA_LOCKOUT_SECONDS || 900),
  };
}
