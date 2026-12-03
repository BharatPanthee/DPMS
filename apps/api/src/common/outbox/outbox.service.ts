import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';

export interface OutboxEventInput {
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  eventType: string;
  payload: Record<string, unknown>;
}

/**
 * Transactional outbox writer (TRD.md §4 — ADR-01 / F20).
 * Always invoked inside the originating business transaction so DB commit and event capture are atomic.
 */
@Injectable()
export class OutboxService {
  async append(client: PoolClient, event: OutboxEventInput): Promise<string> {
    const res = await client.query(
      `INSERT INTO outbox_events
         (tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload_json)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [
        event.tenantId,
        event.aggregateType,
        event.aggregateId,
        event.aggregateVersion,
        event.eventType,
        JSON.stringify(event.payload),
      ],
    );
    return res.rows[0].id as string;
  }
}
