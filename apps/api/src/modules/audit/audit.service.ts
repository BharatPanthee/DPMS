import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';

export interface AuditEventInput {
  tenantId: string;
  branchId?: string | null;
  actorId?: string | null;
  actorRole: string;
  deviceId?: string | null;
  requestId: string;
  entityType: string;
  entityId?: string | null;
  operation: string;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILED';
  change?: Record<string, unknown> | null;
}

/**
 * Protected-transaction audit writer (SECURITY-AND-OFFLINE.md §9).
 * Failure to write a required audit event rolls back the protected mutation.
 */
@Injectable()
export class AuditService {
  async record(client: PoolClient, entry: AuditEventInput): Promise<void> {
    await client.query(
      `INSERT INTO audit_events
         (tenant_id, branch_id, actor_id, actor_role, device_id, request_id,
          entity_type, entity_id, operation, outcome, change_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        entry.tenantId,
        entry.branchId ?? null,
        entry.actorId ?? null,
        entry.actorRole,
        entry.deviceId ?? null,
        entry.requestId,
        entry.entityType,
        entry.entityId ?? null,
        entry.operation,
        entry.outcome ?? 'SUCCESS',
        entry.change ? JSON.stringify(entry.change) : null,
      ],
    );
  }
}
