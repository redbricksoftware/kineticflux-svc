import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SVC-PERF-059: index the leader-only queue-health `recentFailures` probe.
 *
 * `RecentFailuresProbe.probe()` (src/platform/queue-health/probes/recentFailures.probe.ts)
 * runs every ~5s on the leader pod:
 *   WHERE status = 'FAILED' ORDER BY COALESCE("finishedAt", "updatedDate") DESC LIMIT 10
 *
 * `flow_runs` has no expression index on the COALESCE, no partial index for
 * FAILED, and no bare finishedAt/updatedDate sort index (the existing
 * indexes lead with status/organizationId then heartbeatAt/enqueuedAt — see
 * shared-dto flowRun.entity.ts). The planner can locate FAILED rows via a
 * (status, ·) prefix but must then heap-fetch + top-N-sort ALL of them —
 * O(total FAILED history) I/O per tick, unbounded absent retention (flow_runs
 * currently has only a `_default` partition; SVC-BUG-209/PartitionMaintenance
 * only creates FUTURE monthly partitions, it does not retroactively split
 * existing FAILED history out of `_default`).
 *
 * A partial expression index on exactly the probe's WHERE + ORDER BY lets
 * Postgres answer the LIMIT 10 with an index-only top-N scan instead of a
 * full FAILED-set sort.
 *
 * `flow_runs` is `PARTITION BY RANGE ("enqueuedAt")` (InitialSchema) — a plain
 * `CREATE INDEX` on the partitioned PARENT table cascades to every existing
 * partition (today, just `flow_runs_default`) and every future one
 * automatically; no per-partition DDL needed.
 *
 * Not `CONCURRENTLY`: Postgres does not support `CREATE INDEX CONCURRENTLY`
 * directly on a partitioned parent table (it must be built per-partition then
 * attached — needless complexity pre-launch with no production traffic to
 * block; the assist-conversation index migration set the same precedent).
 */
export class AddFlowRunsRecentFailuresIndex1780500000000 implements MigrationInterface {
  name = 'AddFlowRunsRecentFailuresIndex1780500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "flow_runs_failed_recent_idx"
       ON "flow_runs" (COALESCE("finishedAt", "updatedDate") DESC)
       WHERE status = 'FAILED'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "flow_runs_failed_recent_idx"`);
  }
}
