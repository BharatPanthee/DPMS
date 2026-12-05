import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { Algorithm, hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { AuthRuntimeConfig } from './auth.config';

const ARGON2_OPTIONS = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 65536, // 64 MiB
  timeCost: 3,
  parallelism: 1,
};

// Cached dummy hash for constant-time rejection when an email does not exist
let dummyHashPromise: Promise<string> | null = null;

export async function hashPassword(plain: string): Promise<string> {
  return argon2Hash(plain, ARGON2_OPTIONS);
}

export async function verifyPassword(storedHash: string, plain: string): Promise<boolean> {
  try {
    return await argon2Verify(storedHash, plain);
  } catch {
    return false;
  }
}

export async function verifyAgainstDummyPassword(plain: string): Promise<void> {
  if (!dummyHashPromise) {
    dummyHashPromise = hashPassword('dpms-dummy-timing-equalizer');
  }
  const dummy = await dummyHashPromise;
  await verifyPassword(dummy, plain);
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

export function generateOpaqueRefreshToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomBytes(32).toString('base64url');
  return { rawToken, tokenHash: sha256Hex(rawToken) };
}

// ============================================================================
// Strict RFC 7519 HS256 Access JWT
// ============================================================================
export interface AccessTokenClaims {
  typ: 'staff' | 'platform' | 'portal';
  sub: string;       // staff_account_id, platform_account_id, or portal_account_id
  sid: string;       // session_id
  tid: string | null; // tenant_id (null for platform)
  mid: string | null; // staff_membership_id (null for platform & portal)
  rv: number;        // revocation_version at issuance
  mfa: boolean;      // whether MFA was verified for this session
  jti: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
}

export function signAccessToken(
  input: Omit<AccessTokenClaims, 'jti' | 'iss' | 'aud' | 'iat' | 'exp'>,
  config: AuthRuntimeConfig,
  nowMs = Date.now(),
): { token: string; claims: AccessTokenClaims } {
  const iat = Math.floor(nowMs / 1000);
  const claims: AccessTokenClaims = {
    ...input,
    jti: randomUUID(),
    iss: config.jwtIssuer,
    aud: config.jwtAudience,
    iat,
    exp: iat + config.accessTokenTtlSeconds,
  };

  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payloadB64 = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${headerB64}.${payloadB64}`;
  const sigB64 = createHmac('sha256', config.jwtAccessSecret)
    .update(signingInput)
    .digest('base64url');

  return { token: `${signingInput}.${sigB64}`, claims };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function verifyAccessToken(
  token: string,
  config: AuthRuntimeConfig,
  nowMs = Date.now(),
): AccessTokenClaims | null {
  if (typeof token !== 'string' || token.length === 0) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let headerRaw: unknown;
  try {
    headerRaw = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(headerRaw) || headerRaw.alg !== 'HS256' || headerRaw.typ !== 'JWT') {
    return null;
  }

  const expectedSig = createHmac('sha256', config.jwtAccessSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length || !timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  let claimsRaw: unknown;
  try {
    claimsRaw = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isPlainObject(claimsRaw)) return null;

  const claims = claimsRaw as Partial<AccessTokenClaims>;
  const nowSec = Math.floor(nowMs / 1000);
  if (
    claims.iss !== config.jwtIssuer ||
    claims.aud !== config.jwtAudience ||
    typeof claims.exp !== 'number' ||
    !Number.isFinite(claims.exp) ||
    claims.exp <= nowSec ||
    typeof claims.iat !== 'number' ||
    !Number.isFinite(claims.iat) ||
    claims.iat > nowSec + 30 ||
    (claims.typ !== 'staff' && claims.typ !== 'platform' && claims.typ !== 'portal') ||
    typeof claims.sub !== 'string' ||
    claims.sub.length === 0 ||
    typeof claims.sid !== 'string' ||
    claims.sid.length === 0 ||
    typeof claims.rv !== 'number' ||
    !Number.isInteger(claims.rv) ||
    typeof claims.mfa !== 'boolean' ||
    typeof claims.jti !== 'string' ||
    claims.jti.length === 0 ||
    (claims.tid !== null && typeof claims.tid !== 'string') ||
    (claims.mid !== null && typeof claims.mid !== 'string')
  ) {
    return null;
  }

  return claims as AccessTokenClaims;
}

// ============================================================================
// RFC 6238 TOTP (6 digits, 30s period, HMAC-SHA1, replay-protected)
// ============================================================================
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(str: string): Buffer {
  const clean = str.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid Base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecretBase32(): string {
  return base32Encode(randomBytes(20));
}

export function buildOtpAuthUri(issuer: string, accountLabel: string, secretBase32: string): string {
  const label = encodeURIComponent(`${issuer}:${accountLabel}`);
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function computeTotpForStep(secretBase32: string, step: number): string {
  const key = base32Decode(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step), 0);
  const hmac = createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binCode % 1_000_000).padStart(6, '0');
}

/**
 * Verifies a 6-digit TOTP code across `[currentStep - 1, currentStep + 1]`
 * while strictly rejecting any step <= `lastUsedStep` to prevent code replay.
 */
export function verifyTotpCode(
  secretBase32: string,
  submittedCode: string,
  lastUsedStep: number | null,
  nowMs = Date.now(),
): { valid: boolean; matchedStep?: number } {
  const clean = submittedCode.trim();
  if (!/^\d{6}$/.test(clean)) return { valid: false };

  const currentStep = Math.floor(nowMs / 1000 / 30);
  const submittedBuf = Buffer.from(clean, 'utf8');

  for (const delta of [-1, 0, 1]) {
    const candidateStep = currentStep + delta;
    if (lastUsedStep !== null && candidateStep <= lastUsedStep) {
      continue;
    }
    const expected = Buffer.from(computeTotpForStep(secretBase32, candidateStep), 'utf8');
    if (timingSafeEqual(submittedBuf, expected)) {
      return { valid: true, matchedStep: candidateStep };
    }
  }
  return { valid: false };
}

// ============================================================================
// AES-256-GCM Encryption for MFA Secrets at Rest
// ============================================================================
export function encryptMfaSecret(secretBase32: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function decryptMfaSecret(encrypted: string, key: Buffer): string {
  const parts = encrypted.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid encrypted MFA secret format');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// ============================================================================
// One-Time MFA Recovery Codes
// ============================================================================
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateRecoveryCodes(count = 8): Array<{ displayCode: string; codeHash: string }> {
  const codes: Array<{ displayCode: string; codeHash: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = randomBytes(10);
    let raw = '';
    for (const b of bytes) {
      raw += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
    }
    const displayCode = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`;
    codes.push({ displayCode, codeHash: sha256Hex(raw) });
  }
  return codes;
}
