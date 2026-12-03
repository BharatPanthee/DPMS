/**
 * Separate asynchronous outbox/BullMQ worker process (ADR-01 / TRD.md §4).
 * Polls `outbox_events` using `FOR UPDATE SKIP LOCKED` and dispatches scoped jobs to BullMQ.
 */
import { Queue } from 'bullmq';
import { Pool } from 'pg';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
const DATABASE_ADMIN_URL = process.env.DATABASE_ADMIN_URL || process.env.DATABASE_URL;

export async function dispatchOutboxBatch(pool: Pool, queue: Queue, batchSize = 25): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query(
      `UPDATE outbox_events
          SET status = 'CLAIMED',
              attempt_count = attempt_count + 1,
              claimed_until_utc = now() + INTERVAL '60 seconds'
        WHERE id IN (
          SELECT id
            FROM outbox_events
           WHERE status = 'PENDING'
              OR (status = 'CLAIMED' AND claimed_until_utc < now())
           ORDER BY occurred_at_utc ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
        )
        RETURNING id, tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, payload_json, occurred_at_utc`,
      [batchSize],
    );
    await client.query('COMMIT');

    for (const row of claimed.rows) {
      await queue.add(
        row.event_type,
        {
          event_id: row.id,
          tenant_id: row.tenant_id,
          aggregate_type: row.aggregate_type,
          aggregate_id: row.aggregate_id,
          aggregate_version: row.aggregate_version,
          schema_version: row.schema_version,
          occurred_at: row.occurred_at_utc,
          payload: row.payload_json,
        },
        {
          jobId: row.id, // logical deduplication in BullMQ
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
        },
      );
      await pool.query("UPDATE outbox_events SET status = 'PUBLISHED' WHERE id = $1", [row.id]);
    }

    return claimed.rowCount ?? 0;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function runWorker() {
  if (!DATABASE_ADMIN_URL) {
    throw new Error('DATABASE_ADMIN_URL is required for outbox worker');
  }
  const pool = new Pool({ connectionString: DATABASE_ADMIN_URL, max: 5 });
  const queue = new Queue('dpms-domain-events', { connection: { url: REDIS_URL } });

  console.log('DPMS R0 Outbox Worker started.');
  const timer = setInterval(async () => {
    try {
      const count = await dispatchOutboxBatch(pool, queue);
      if (count > 0) {
        console.log(`Dispatched ${count} outbox event(s) to BullMQ.`);
      }
    } catch (err) {
      console.error('Outbox dispatch cycle failed:', err);
    }
  }, 2000);

  const shutdown = async () => {
    clearInterval(timer);
    await queue.close();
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
