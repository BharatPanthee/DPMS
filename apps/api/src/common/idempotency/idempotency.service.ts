import { ConflictException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { PoolClient } from 'pg';

export function computeRequestFingerprint(payload: unknown): string {
  const canonical = JSON.stringify(sortKeysDeep(payload));
  return createHash('sha256').update(canonical).digest('hex');
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

/**
 * Durable PostgreSQL command idempotency (TRD.md §4).
 *
 * Acquires a transaction-scoped PostgreSQL advisory lock (`pg_advisory_xact_lock`) keyed on
 * `(tenant_id, principal_id, route_key, idempotency_key)` BEFORE checking `command_results`
 * or invoking `handler()`. This serializes simultaneous identical commands even when no row
 * exists yet: the first commits the result and releases the lock; the second immediately sees
 * the committed row and replays it (or returns 409 IDEMPOTENCY_KEY_REUSED on payload mismatch)
 * without executing `handler()` twice or hitting a unique-constraint failure.
 */
@Injectable()
export class IdempotencyService {
  async execute<T>(
    client: PoolClient,
    params: {
      tenantId: string;
      principalId: string;
      routeKey: string;
      idempotencyKey: string;
      requestPayload: unknown;
    },
    handler: () => Promise<{ statusCode: number; body: T }>,
  ): Promise<{ statusCode: number; body: T; replayed: boolean }> {
    const fingerprint = computeRequestFingerprint(params.requestPayload);
    const lockScopeKey = `dpms:idempotency:${params.tenantId}:${params.principalId}:${params.routeKey}:${params.idempotencyKey}`;

    // Serialize concurrent calls for the same idempotency scope before checking or inserting
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockScopeKey]);

    const existing = await client.query(
      `SELECT request_fingerprint, status_code, response_body_json
         FROM command_results
        WHERE tenant_id = $1
          AND principal_id = $2
          AND route_key = $3
          AND idempotency_key = $4`,
      [params.tenantId, params.principalId, params.routeKey, params.idempotencyKey],
    );

    if (existing.rowCount && existing.rowCount > 0) {
      const row = existing.rows[0];
      if (row.request_fingerprint !== fingerprint) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'X-Idempotency-Key was previously used with a different request payload.',
        });
      }
      return {
        statusCode: Number(row.status_code),
        body: row.response_body_json as T,
        replayed: true,
      };
    }

    const result = await handler();
    await client.query(
      `INSERT INTO command_results
         (tenant_id, principal_id, route_key, idempotency_key, request_fingerprint, status_code, response_body_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.tenantId,
        params.principalId,
        params.routeKey,
        params.idempotencyKey,
        fingerprint,
        result.statusCode,
        JSON.stringify(result.body),
      ],
    );

    return { ...result, replayed: false };
  }
}
