import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-36-F1: Back the webhook body-hash dedup with a DB-level unique constraint
 * so concurrent identical deliveries cannot both pass the read-check and produce
 * duplicate FlowRuns.
 *
 * The existing ingress flow (webhookIngress.service.ts) queries
 * webhook_deliveries for a prior ACCEPTED row with the same (triggerId, bodyHash)
 * within DEDUP_WINDOW_MS (default 5 minutes), then enqueues + inserts.  Two
 * concurrent deliveries can both pass the read without seeing each other and both
 * enqueue, producing duplicate runs.
 *
 * Adding a unique index on (triggerId, bodyHash) WHERE result = 'ACCEPTED' makes
 * the second concurrent INSERT fail with a 23505 unique-violation that the service
 * catches and converts into the dedup return path (no second run enqueued).
 *
 * Note: the uniqueness scope is per-(triggerId, bodyHash) globally (not windowed).
 * A flow that receives the same payload body to the same trigger more than once
 * (e.g. a weekly health-check ping with identical JSON) will be permanently deduped
 * once the first delivery is recorded ACCEPTED.  This is intentional for the
 * initial hardening; a TTL-based idempotency approach (Redis key or partitioned
 * idempotency table) can replace this in a follow-up if at-most-once-in-5-min is
 * the desired semantic.  For typical webhook payloads (carrying event IDs,
 * timestamps, changing fields) the bodyHash is practically unique.
 */
export class WebhookDeliveryDedupUniqueIndex1780235885000 implements MigrationInterface {
  name = 'WebhookDeliveryDedupUniqueIndex1780235885000';

  // CONCURRENTLY requires running outside a transaction (Postgres restriction).
  // TypeORM respects this flag and runs the migration without BEGIN/COMMIT.
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Partial unique index: only ACCEPTED deliveries participate in the constraint
    // (REJECTED/ERROR rows do not block a subsequent retry of the same body).
    await queryRunner.query(`
      CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "UQ_webhook_deliveries_trigger_bodyHash_accepted"
        ON "webhook_deliveries" ("triggerId", "bodyHash")
        WHERE result = 'ACCEPTED' AND "triggerId" IS NOT NULL AND "bodyHash" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Plain DROP INDEX (no CONCURRENTLY): migration:revert wraps down() in a
    // transaction, and Postgres rejects CONCURRENTLY inside a transaction (25001).
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_webhook_deliveries_trigger_bodyHash_accepted"`);
  }
}
