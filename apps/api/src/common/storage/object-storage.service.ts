import { Inject, Injectable, Optional } from '@nestjs/common';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const OBJECT_STORAGE_CONFIG = Symbol('OBJECT_STORAGE_CONFIG');

/**
 * Private S3-compatible Object Storage Service (MinIO locally, AWS S3 / Cloudflare R2 in prod).
 * Implements SECURITY-AND-OFFLINE.md §8:
 * - Private bucket with opaque tenant-scoped keys (`tenants/<tenantId>/...`).
 * - Short-lived AWS Signature V4 presigned download URLs (strictly clamped to <= 300s).
 * - Fails closed in NODE_ENV=production if S3 credentials or bucket are missing.
 * - Falls back to an isolated in-memory dev/test store when S3 credentials are absent outside prod.
 */

export const MAX_PRESIGNED_TTL_SECONDS = 300; // 5 minutes per SECURITY-AND-OFFLINE.md §8
export const DEFAULT_S3_REQUEST_TIMEOUT_MS = 60_000;
export const MAX_S3_REQUEST_TIMEOUT_MS = 120_000; // Strictly below 5-minute storage reservation TTL

export interface ObjectStorageConfig {
  mode: 's3' | 'local_memory';
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  localSigningSecret: Buffer;
  requestTimeoutMs: number;
}

export function loadObjectStorageConfig(env: NodeJS.ProcessEnv = process.env): ObjectStorageConfig {
  const isProd = env.NODE_ENV === 'production';
  const endpoint = (env.S3_ENDPOINT || 'http://localhost:9000').replace(/\/+$/, '');
  const region = env.S3_REGION || 'ap-south-1';
  const bucket = env.S3_BUCKET || 'dpms-private-dev';
  const accessKeyId = env.S3_ACCESS_KEY_ID || '';
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY || '';
  const forcePathStyle = env.S3_FORCE_PATH_STYLE !== 'false';
  const parsedTimeout = Number(env.S3_REQUEST_TIMEOUT_MS);
  const requestTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(1_000, Math.min(Math.trunc(parsedTimeout), MAX_S3_REQUEST_TIMEOUT_MS))
    : DEFAULT_S3_REQUEST_TIMEOUT_MS;

  if (isProd && (!bucket || !accessKeyId || !secretAccessKey)) {
    throw new Error('S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required in production.');
  }

  const mode = accessKeyId && secretAccessKey ? 's3' : 'local_memory';
  const localSecretRaw = env.JWT_ACCESS_SECRET || 'dpms-local-dev-storage-signing';

  return {
    mode,
    endpoint,
    region,
    bucket,
    accessKeyId,
    secretAccessKey,
    forcePathStyle,
    localSigningSecret: createHash('sha256').update(localSecretRaw).digest(),
    requestTimeoutMs,
  };
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeS3KeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function formatAmzDates(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

function deriveSigningKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  return hmacSha256(kService, 'aws4_request');
}

export function buildS3ObjectUrl(config: ObjectStorageConfig, key: string): { url: URL; canonicalUri: string } {
  const cleanKey = key.replace(/^\/+/, '');
  const base = new URL(config.endpoint);
  if (config.forcePathStyle) {
    const canonicalUri = `/${encodeRfc3986(config.bucket)}/${encodeS3KeyPath(cleanKey)}`;
    const url = new URL(`${base.origin}${canonicalUri}`);
    return { url, canonicalUri };
  }
  const canonicalUri = `/${encodeS3KeyPath(cleanKey)}`;
  const url = new URL(`${base.protocol}//${config.bucket}.${base.host}${canonicalUri}`);
  return { url, canonicalUri };
}

/**
 * Pure AWS Signature V4 presigned GET URL generator (compatible with MinIO, AWS S3, Cloudflare R2).
 * Strictly enforces `expiresInSeconds <= 300` per V4.1 SECURITY-AND-OFFLINE.md §8.
 */
export function signAwsV4PresignedGet(params: {
  config: Pick<ObjectStorageConfig, 'endpoint' | 'region' | 'bucket' | 'accessKeyId' | 'secretAccessKey' | 'forcePathStyle'>;
  key: string;
  expiresInSeconds?: number;
  now?: Date;
}): string {
  const ttl = Math.max(1, Math.min(params.expiresInSeconds ?? MAX_PRESIGNED_TTL_SECONDS, MAX_PRESIGNED_TTL_SECONDS));
  const now = params.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDates(now);
  const credentialScope = `${dateStamp}/${params.config.region}/s3/aws4_request`;
  const { url, canonicalUri } = buildS3ObjectUrl(
    { ...params.config, mode: 's3', localSigningSecret: Buffer.alloc(0), requestTimeoutMs: DEFAULT_S3_REQUEST_TIMEOUT_MS },
    params.key,
  );

  const queryParams: Array<[string, string]> = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${params.config.accessKeyId}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(ttl)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  queryParams.sort(([a], [b]) => a.localeCompare(b));
  const canonicalQuery = queryParams.map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`).join('&');

  const canonicalHeaders = `host:${url.host}\n`;
  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = deriveSigningKey(params.config.secretAccessKey, dateStamp, params.config.region);
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

  return `${url.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export interface StoredLocalObject {
  key: string;
  body: Buffer;
  contentType: string;
  sha256Hex: string;
  storedAtUtc: string;
}

@Injectable()
export class ObjectStorageService {
  readonly config: ObjectStorageConfig;
  private readonly localObjects = new Map<string, StoredLocalObject>();

  constructor(@Optional() @Inject(OBJECT_STORAGE_CONFIG) config?: ObjectStorageConfig) {
    this.config = config ?? loadObjectStorageConfig();
  }

  async putObject(params: {
    key: string;
    body: Buffer;
    contentType: string;
    sha256Hex?: string;
  }): Promise<{ key: string; bytes: number; sha256Hex: string }> {
    const digest = params.sha256Hex ?? sha256Hex(params.body);

    if (this.config.mode === 'local_memory') {
      this.localObjects.set(params.key, {
        key: params.key,
        body: Buffer.from(params.body),
        contentType: params.contentType,
        sha256Hex: digest,
        storedAtUtc: new Date().toISOString(),
      });
      return { key: params.key, bytes: params.body.length, sha256Hex: digest };
    }

    const now = new Date();
    const { amzDate, dateStamp } = formatAmzDates(now);
    const { url, canonicalUri } = buildS3ObjectUrl(this.config, params.key);
    const credentialScope = `${dateStamp}/${this.config.region}/s3/aws4_request`;

    const signedHeaderEntries: Array<[string, string]> = [
      ['content-type', params.contentType],
      ['host', url.host],
      ['x-amz-content-sha256', digest],
      ['x-amz-date', amzDate],
    ];
    signedHeaderEntries.sort(([a], [b]) => a.localeCompare(b));
    const canonicalHeaders = signedHeaderEntries.map(([k, v]) => `${k}:${v}\n`).join('');
    const signedHeaders = signedHeaderEntries.map(([k]) => k).join(';');

    const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, digest].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
    const signingKey = deriveSigningKey(this.config.secretAccessKey, dateStamp, this.config.region);
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');

    const authorization = `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const resp = await fetch(url.toString(), {
      method: 'PUT',
      headers: {
        'Content-Type': params.contentType,
        'x-amz-content-sha256': digest,
        'x-amz-date': amzDate,
        Authorization: authorization,
      },
      body: params.body,
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });

    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`S3 PUT failed (${resp.status}): ${errBody.slice(0, 200)}`);
    }

    return { key: params.key, bytes: params.body.length, sha256Hex: digest };
  }

  getPresignedDownloadUrl(params: {
    key: string;
    expiresInSeconds?: number;
  }): { url: string; expiresAtUtc: string; expiresInSeconds: number } {
    const ttl = Math.max(1, Math.min(params.expiresInSeconds ?? MAX_PRESIGNED_TTL_SECONDS, MAX_PRESIGNED_TTL_SECONDS));
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttl * 1000);

    if (this.config.mode === 'local_memory') {
      const expEpoch = Math.floor(expiresAt.getTime() / 1000);
      const tidMatch = /^tenants\/([^/]+)\//.exec(params.key);
      const tid = tidMatch ? tidMatch[1] : '';
      const isPatientAsset =
        Boolean(tid) &&
        /^tenants\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/branches\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/patients\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(pdf|png|jpg|webp)$/i.test(
          params.key,
        );
      if (isPatientAsset) {
        const sig = createHmac('sha256', this.config.localSigningSecret)
          .update(`patient_asset:${tid}:${params.key}:${expEpoch}`)
          .digest('base64url');
        return {
          url: `/api/v1/portal/assets/object?tid=${encodeURIComponent(tid)}&key=${encodeURIComponent(params.key)}&exp=${expEpoch}&sig=${sig}`,
          expiresAtUtc: expiresAt.toISOString(),
          expiresInSeconds: ttl,
        };
      }
      const sig = createHmac('sha256', this.config.localSigningSecret)
        .update(`${tid}:${params.key}:${expEpoch}`)
        .digest('base64url');
      return {
        url: `/api/v1/tenant/branding/logo/object?tid=${encodeURIComponent(tid)}&key=${encodeURIComponent(params.key)}&exp=${expEpoch}&sig=${sig}`,
        expiresAtUtc: expiresAt.toISOString(),
        expiresInSeconds: ttl,
      };
    }

    const url = signAwsV4PresignedGet({
      config: this.config,
      key: params.key,
      expiresInSeconds: ttl,
      now,
    });
    return { url, expiresAtUtc: expiresAt.toISOString(), expiresInSeconds: ttl };
  }

  verifyLocalDownloadSignature(
    tenantId: string,
    key: string,
    expEpoch: number,
    sig: string,
    nowMs = Date.now(),
  ): boolean {
    if (!tenantId || !key.startsWith(`tenants/${tenantId}/branding/`)) return false;
    if (!Number.isFinite(expEpoch) || expEpoch * 1000 <= nowMs) return false;
    const expected = createHmac('sha256', this.config.localSigningSecret)
      .update(`${tenantId}:${key}:${expEpoch}`)
      .digest('base64url');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(sig, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  verifyLocalPatientAssetSignature(
    tenantId: string,
    key: string,
    expEpoch: number,
    sig: string,
    nowMs = Date.now(),
  ): boolean {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) return false;
    const expectedPattern = new RegExp(
      `^tenants/${tenantId}/branches/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/patients/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/assets/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(pdf|png|jpg|webp)$`,
      'i',
    );
    if (!expectedPattern.test(key)) return false;
    if (!Number.isFinite(expEpoch) || expEpoch * 1000 <= nowMs) return false;
    const expected = createHmac('sha256', this.config.localSigningSecret)
      .update(`patient_asset:${tenantId}:${key}:${expEpoch}`)
      .digest('base64url');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(sig, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async deleteObject(key: string): Promise<void> {
    if (this.config.mode === 'local_memory') {
      this.localObjects.delete(key);
      return;
    }

    const now = new Date();
    const { amzDate, dateStamp } = formatAmzDates(now);
    const { url, canonicalUri } = buildS3ObjectUrl(this.config, key);
    const credentialScope = `${dateStamp}/${this.config.region}/s3/aws4_request`;
    const emptySha256 = sha256Hex('');

    const signedHeaderEntries: Array<[string, string]> = [
      ['host', url.host],
      ['x-amz-content-sha256', emptySha256],
      ['x-amz-date', amzDate],
    ];
    signedHeaderEntries.sort(([a], [b]) => a.localeCompare(b));
    const canonicalHeaders = signedHeaderEntries.map(([k, v]) => `${k}:${v}\n`).join('');
    const signedHeaders = signedHeaderEntries.map(([k]) => k).join(';');

    const canonicalRequest = ['DELETE', canonicalUri, '', canonicalHeaders, signedHeaders, emptySha256].join('\n');
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');
    const signingKey = deriveSigningKey(this.config.secretAccessKey, dateStamp, this.config.region);
    const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.config.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const resp = await fetch(url.toString(), {
      method: 'DELETE',
      headers: {
        'x-amz-content-sha256': emptySha256,
        'x-amz-date': amzDate,
        Authorization: authorization,
      },
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });
    if (!resp.ok && resp.status !== 404) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`S3 DELETE failed (${resp.status}): ${errBody.slice(0, 200)}`);
    }
  }

  getLocalObject(key: string): StoredLocalObject | null {
    return this.localObjects.get(key) ?? null;
  }
}
