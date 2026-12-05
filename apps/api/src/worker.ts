/**
 * Separate asynchronous outbox/BullMQ worker process (ADR-01 / TRD.md §4).
 *
 * Durability & Redis-loss recovery contract:
 * - PostgreSQL `outbox_events` is the durable authority (Redis/BullMQ is acceleration only).
 * - Events move PENDING -> CLAIMED -> PUBLISHED (with a bounded processing lease in `claimed_until_utc`)
 *   and reach terminal `PROCESSED` ONLY after a consumer atomically records `(tenant_id, consumer_name, event_id)`
 *   in `consumer_inbox` via `acknowledgeOutboxProcessed`.
 * - If Redis loses queued jobs or a worker crashes before acknowledgement, `claimed_until_utc` expires
 *   and `dispatchOutboxBatch` regenerates the BullMQ job from PostgreSQL until acknowledged or `max_attempts`
 *   moves the row to `DEAD_LETTER`.
 */
import { Queue, Worker } from 'bullmq';
import { Pool, PoolClient } from 'pg';
import { DatabaseService } from './common/db/database.service';
import { IdempotencyService } from './common/idempotency/idempotency.service';
import { OutboxService } from './common/outbox/outbox.service';
import { EntitlementCacheService } from './common/cache/entitlement-cache.service';
import { AuditService } from './modules/audit/audit.service';
import { PatientsService } from './modules/patients/patients.service';
import { UsageMeterService } from './modules/usage/usage-meter.service';
import { NotificationsService } from './modules/notifications/notifications.service';
import {
  NepalSmsGatewayAdapter,
  SesSandboxEmailAdapter,
} from './modules/notifications/notification-providers';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const DATABASE_ADMIN_URL = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;

export interface OutboxQueueLike {
  add(name: string, data: Record<string, unknown>, opts?: Record<string, unknown>): Promise<unknown>;
}

export interface DispatchOptions {
  batchSize?: number;
  claimLeaseSeconds?: number;
  publishAckTimeoutSeconds?: number;
}

export async function dispatchOutboxBatch(
  pool: Pool,
  queue: OutboxQueueLike,
  options: DispatchOptions = {},
): Promise<{ dispatched: number; deadLettered: number }> {
  const batchSize = options.batchSize ?? 25;
  const claimLeaseSeconds = options.claimLeaseSeconds ?? 60;
  const publishAckTimeoutSeconds = options.publishAckTimeoutSeconds ?? 300;

  const client = await pool.connect();
  let claimedRows: Array<{
    id: string;
    tenant_id: string;
    aggregate_type: string;
    aggregate_id: string;
    aggregate_version: number;
    event_type: string;
    schema_version: number;
    payload_json: Record<string, unknown>;
    attempt_count: number;
    max_attempts: number;
    occurred_at_utc: string;
  }> = [];
  let deadLettered = 0;

  try {
    await client.query('BEGIN');

    // Move rows that exhausted retries past their lease window to DEAD_LETTER
    const deadRes = await client.query(
      `UPDATE outbox_events
          SET status = 'DEAD_LETTER',
              last_error = COALESCE(last_error, 'Exceeded max_attempts without consumer acknowledgement')
        WHERE status IN ('CLAIMED', 'PUBLISHED')
          AND claimed_until_utc < now()
          AND attempt_count >= max_attempts`,
    );
    deadLettered = deadRes.rowCount ?? 0;

    // Claim eligible PENDING rows, expired CLAIMED rows, and unacknowledged PUBLISHED rows (Redis-loss recovery)
    const claimed = await client.query(
      `UPDATE outbox_events
          SET status = 'CLAIMED',
              attempt_count = attempt_count + 1,
              claimed_until_utc = now() + ($2::text || ' seconds')::interval
        WHERE id IN (
          SELECT id
            FROM outbox_events
           WHERE (
             status = 'PENDING'
             OR (status IN ('CLAIMED', 'PUBLISHED') AND claimed_until_utc < now())
           )
             AND attempt_count < max_attempts
           ORDER BY occurred_at_utc ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id, tenant_id, aggregate_type, aggregate_id, aggregate_version,
                  event_type, schema_version, payload_json, attempt_count, max_attempts, occurred_at_utc`,
      [batchSize, String(claimLeaseSeconds)],
    );
    await client.query('COMMIT');
    claimedRows = claimed.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  let dispatched = 0;
  for (const row of claimedRows) {
    try {
      await queue.add(
        row.event_type,
        {
          event_id: row.id,
          tenant_id: row.tenant_id,
          aggregate_type: row.aggregate_type,
          aggregate_id: row.aggregate_id,
          aggregate_version: row.aggregate_version,
          schema_version: row.schema_version,
          attempt: row.attempt_count,
          occurred_at: row.occurred_at_utc,
          payload: row.payload_json,
        },
        {
          // Attempt-scoped jobId ensures Redis-loss/timeout re-dispatch never collides with stale BullMQ state;
          // business effects remain deduplicated via consumer_inbox (tenant_id, consumer_name, event_id).
          jobId: `${row.id}-a${row.attempt_count}`,
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
        },
      );

      // Mark PUBLISHED with an explicit consumer-acknowledgement timeout; if unacknowledged (e.g. Redis flush),
      // the row becomes eligible for regeneration once `claimed_until_utc` elapses.
      await pool.query(
        `UPDATE outbox_events
            SET status = 'PUBLISHED',
                dispatched_at_utc = now(),
                claimed_until_utc = now() + ($2::text || ' seconds')::interval,
                last_error = NULL
          WHERE id = $1
            AND status = 'CLAIMED'`,
        [row.id, String(publishAckTimeoutSeconds)],
      );
      dispatched += 1;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      await pool
        .query(
          `UPDATE outbox_events
              SET last_error = $2,
                  claimed_until_utc = now()
            WHERE id = $1 AND status = 'CLAIMED'`,
          [row.id, msg.slice(0, 500)],
        )
        .catch(() => {});
    }
  }

  return { dispatched, deadLettered };
}

/**
 * Records `(tenant_id, consumer_name, event_id)` in `consumer_inbox` and marks the outbox row
 * `PROCESSED` inside the caller's existing database transaction (`client`).
 *
 * Caller MUST execute their business effect on the exact same `client` before committing so
 * the business effect, inbox deduplication entry, and outbox acknowledgement commit or roll back
 * atomically (TRD.md §4).
 */
export async function acknowledgeOutboxProcessedInTx(
  client: PoolClient,
  params: { tenantId: string; consumerName: string; eventId: string },
): Promise<{ duplicate: boolean }> {
  const inbox = await client.query(
    `INSERT INTO consumer_inbox (tenant_id, consumer_name, event_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, consumer_name, event_id) DO NOTHING
     RETURNING event_id`,
    [params.tenantId, params.consumerName, params.eventId],
  );

  await client.query(
    `UPDATE outbox_events
        SET status = 'PROCESSED',
            processed_at_utc = now(),
            claimed_until_utc = NULL
      WHERE tenant_id = $1 AND id = $2 AND status <> 'PROCESSED'`,
    [params.tenantId, params.eventId],
  );

  return { duplicate: inbox.rowCount === 0 };
}

/**
 * Atomic transactional consumer wrapper (TRD.md §4):
 * Runs `consumer_inbox` deduplication, the consumer's business-effect `handler(client)`,
 * and `outbox_events.status = 'PROCESSED'` in ONE tenant-scoped PostgreSQL transaction.
 *
 * - If `handler` throws (crash/DB error), the entire transaction rolls back: neither the business
 *   effect nor the inbox/outbox acknowledgement commits, so retry safely re-executes.
 * - If the event was already committed for `(tenantId, consumerName, eventId)`, `handler` is skipped
 *   and `{ duplicate: true }` is returned without repeating the business effect.
 */
export async function processOutboxEventAtomically<T>(
  pool: Pool,
  params: { tenantId: string; consumerName: string; eventId: string },
  handler: (client: PoolClient) => Promise<T>,
): Promise<{ duplicate: boolean; result?: T }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [params.tenantId]);

    // Insert into consumer_inbox first: serializes concurrent duplicate deliveries on the PK
    // and guarantees rollback removes it if `handler` crashes before COMMIT.
    const { duplicate } = await acknowledgeOutboxProcessedInTx(client, params);
    if (duplicate) {
      await client.query('COMMIT');
      return { duplicate: true };
    }

    const result = await handler(client);
    await client.query('COMMIT');
    return { duplicate: false, result };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export const SCHEDULING_NOTIFICATION_CONSUMER = 'scheduling-notification-consumer';

export interface SchedulingOutboxJobData {
  event_id: string;
  tenant_id: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
}

/**
 * Consumes scheduling domain outbox events (`APPOINTMENT_T24_REMINDER_QUEUED` &
 * `WAITLIST_SLOT_OFFER_QUEUED`), creates & dispatches multi-channel patient notifications
 * via `NotificationsService`. Intent creation is idempotent; every retry resumes pending
 * deliveries before acknowledging the event. Failed attempts retain the durable outbox
 * retry path, including after a crash between intent creation and dispatch.
 */
export async function handleSchedulingOutboxEvent(
  pool: Pool,
  notifications: Pick<NotificationsService, 'enqueueNotificationIntent' | 'dispatchIntentChannels'>,
  eventType: string,
  job: SchedulingOutboxJobData,
): Promise<{
  handled: boolean;
  duplicate?: boolean;
  intentId?: string;
  dispatchedCount?: number;
}> {
  if (
    eventType !== 'APPOINTMENT_T24_REMINDER_QUEUED' &&
    eventType !== 'WAITLIST_SLOT_OFFER_QUEUED'
  ) {
    return { handled: false };
  }

  const payload = job.payload || {};
  const patientId = typeof payload.patientId === 'string' ? payload.patientId : null;
  if (!patientId) {
    throw new Error(`Missing patientId in ${eventType} payload for event ${job.event_id}`);
  }

  // Idempotency guard: if already acknowledged in consumer_inbox, skip re-dispatch cleanly.
  const alreadyProcessed = await pool.query(
    `SELECT 1 FROM consumer_inbox
      WHERE tenant_id = $1 AND consumer_name = $2 AND event_id = $3`,
    [job.tenant_id, SCHEDULING_NOTIFICATION_CONSUMER, job.event_id],
  );
  if ((alreadyProcessed.rowCount ?? 0) > 0) {
    return { handled: true, duplicate: true };
  }

  const isReminder = eventType === 'APPOINTMENT_T24_REMINDER_QUEUED';
  const actionPath = isReminder ? payload.confirmPath : payload.claimPath;
  if (typeof actionPath !== 'string' || !actionPath.startsWith(isReminder ? '/confirm/' : '/waitlist-claim/')) {
    throw new Error(`Missing scheduling action path for event ${job.event_id}`);
  }
  const baseUrl = process.env.PUBLIC_PORTAL_BASE_URL || 'https://clinic.dpms.np';
  const actionUrl = new URL(actionPath, baseUrl).href;
  const start = new Date(String(payload.startAtUtc));
  if (!Number.isFinite(start.getTime())) throw new Error('Invalid scheduling startAtUtc');
  const nepalLocal = new Date(start.getTime() + 20_700_000).toISOString();
  const intent = await notifications.enqueueNotificationIntent({
    tenantId: job.tenant_id,
    patientId,
    sourceEventType: eventType,
    sourceEntityId: job.aggregate_id,
    category: 'APPOINTMENT_REMINDERS',
    templateKey: isReminder ? 'REMINDER_T24H' : 'WAITLIST_SLOT_OFFER',
    locale: 'en',
    requestedChannels: ['EMAIL', 'SMS'],
    priorityClass: 'STANDARD',
    payloadJson: {
      visitDateBs: payload.bsDateFormatted ?? '',
      visitTimeLocal: `${nepalLocal.slice(11, 16)} NPT`,
      confirmationUrl: actionUrl,
    },
    idempotencyKey: `outbox:${job.event_id}`,
    dispatchImmediately: false,
    actorId: null,
    actorRole: 'SYSTEM_WORKER',
    requestId: `outbox-consumer-${job.event_id}`,
  });

  // Always resume the intent, including idempotent replays after a crash. The delivery
  // service skips accepted/terminal channels and respects backoff and in-flight claims.
  const dispatched = await notifications.dispatchIntentChannels({
    tenantId: job.tenant_id,
    intentId: intent.intentId,
    actorId: null,
    actorRole: 'SYSTEM_WORKER',
    requestId: `outbox-consumer-${job.event_id}`,
    ignoreBackoff: false,
  });
  if (dispatched.results.some((result) => result.status === 'QUEUED' || result.status === 'UNKNOWN_OUTCOME' || 'error' in result)) {
    throw new Error(`Notification intent ${intent.intentId} still has pending deliveries`);
  }

  const ack = await processOutboxEventAtomically(
    pool,
    {
      tenantId: job.tenant_id,
      consumerName: SCHEDULING_NOTIFICATION_CONSUMER,
      eventId: job.event_id,
    },
    async () => ({ intentId: intent.intentId }),
  );

  return {
    handled: true,
    duplicate: ack.duplicate,
    intentId: intent.intentId,
    dispatchedCount: dispatched.results.length,
  };
}

async function runWorker() {
  if (!DATABASE_ADMIN_URL) {
    throw new Error('DATABASE_ADMIN_URL is required for outbox worker');
  }
  const pool = new Pool({ connectionString: DATABASE_ADMIN_URL, max: 5 });
  const queue = new Queue('dpms-domain-events', { connection: { url: REDIS_URL } });

  const dbService = new DatabaseService();
  const auditService = new AuditService();
  const idempotencyService = new IdempotencyService();
  const outboxService = new OutboxService();
  const patientsService = new PatientsService(dbService, idempotencyService, auditService);
  const usageMeterService = new UsageMeterService(dbService, auditService);
  const entitlementsCache = new EntitlementCacheService(dbService);
  const notificationsService = new NotificationsService(
    dbService,
    idempotencyService,
    outboxService,
    auditService,
    patientsService,
    usageMeterService,
    entitlementsCache,
    new SesSandboxEmailAdapter(),
    new NepalSmsGatewayAdapter(),
  );

  const consumerWorker = new Worker(
    'dpms-domain-events',
    async (job) => {
      return handleSchedulingOutboxEvent(
        pool,
        notificationsService,
        job.name,
        job.data as SchedulingOutboxJobData,
      );
    },
    { connection: { url: REDIS_URL } },
  );

  console.log('DPMS Outbox Worker + Scheduling Notification Consumer started (with Redis-loss reconciliation).');
  const timer = setInterval(async () => {
    try {
      const { dispatched, deadLettered } = await dispatchOutboxBatch(pool, queue);
      if (dispatched > 0 || deadLettered > 0) {
        console.log(`Outbox cycle: dispatched=${dispatched}, deadLettered=${deadLettered}`);
      }
    } catch (err) {
      console.error('Outbox dispatch cycle failed:', err);
    }
  }, 2000);

  const shutdown = async () => {
    clearInterval(timer);
    await consumerWorker.close();
    await queue.close();
    await entitlementsCache.onModuleDestroy();
    await dbService.onModuleDestroy();
    await pool.end();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  runWorker().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
