import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-15-F3 / XC-webhooks-ingress-F5 / svc-21-F3: Add a `processedAt` index to
 * `slack_processed_events` to support efficient TTL-based prune queries.
 *
 * The prune job (SlackProcessedEventsPruneScheduler) deletes rows older than
 * the configured retention window (default 2h) via:
 *   DELETE FROM slack_processed_events WHERE processedAt < now() - interval
 *
 * Without this index the DELETE requires a sequential scan of the entire dedup
 * table — fine today, but expensive at production scale when the table holds
 * millions of rows before the first prune cycle runs.  The index makes the
 * cleanup O(deleted rows) rather than O(total rows).
 */
export class SlackProcessedEventsRetentionIndex1780235886000 implements MigrationInterface {
  name = 'SlackProcessedEventsRetentionIndex1780235886000';

  // CONCURRENTLY requires running outside a transaction (Postgres restriction).
  // TypeORM respects this flag and runs the migration without BEGIN/COMMIT.
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX CONCURRENTLY IF NOT EXISTS "ix_slack_processed_events_processedAt"
        ON "slack_processed_events" ("processedAt")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Plain DROP INDEX (no CONCURRENTLY): migration:revert wraps down() in a
    // transaction, and Postgres rejects CONCURRENTLY inside a transaction (25001).
    await queryRunner.query(`DROP INDEX IF EXISTS "ix_slack_processed_events_processedAt"`);
  }
}
