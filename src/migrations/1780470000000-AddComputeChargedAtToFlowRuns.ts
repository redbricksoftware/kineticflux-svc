import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Flow-compute flux-credit billing: the durability marker for "this run's
 * compute has been charged".
 *
 * The charge itself happens in a listener on the four terminal run events, and
 * token-svc's write is idempotent on the flowRunId. This column is what stops
 * the catch-up sweep from re-POSTing every terminal run in the table forever:
 * NULL on a started, finished run means "not charged yet", and that is exactly
 * the sweep's predicate. A crash between the POST and the stamp self-heals —
 * the sweep replays, token-svc no-ops, and the stamp lands on the second pass.
 *
 * Never-started runs (queued then cancelled) are free by ruling and keep a NULL
 * marker forever, so the index predicate also requires `startedAt IS NOT NULL`
 * to keep them out of the sweep's working set entirely.
 *
 * PARTITIONING: `flow_runs` is `PARTITION BY RANGE ("enqueuedAt")`. On a
 * partitioned parent, `ALTER TABLE … ADD COLUMN` and `CREATE INDEX` (without
 * `ONLY`) both recurse into every existing partition, and Postgres auto-creates
 * the matching partial index on any partition attached later — including the
 * monthly partitions PartitionMaintenanceService adds at boot. Partial indexes
 * are supported on partitioned tables (the predicate propagates); the
 * include-the-partition-key rule applies only to UNIQUE indexes, and this one
 * is not unique. `CONCURRENTLY` is not supported on a partitioned table, which
 * is fine pre-launch. Same discipline as 1780400000000.
 */
export class AddComputeChargedAtToFlowRuns1780470000000 implements MigrationInterface {
  name = 'AddComputeChargedAtToFlowRuns1780470000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "computeChargedAt" timestamptz`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_flow_runs_compute_uncharged" ON "flow_runs" ("finishedAt") WHERE "computeChargedAt" IS NULL AND "startedAt" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flow_runs_compute_uncharged"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "computeChargedAt"`);
  }
}
