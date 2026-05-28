import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Recreate the hot composite indexes that the Logs run-list (runsQuery.service)
 * and getLastRunOutput (last-run-output.service) depend on. PartitionFlowRuns
 * rebuilt `flow_runs` as a RANGE-partitioned table (by `enqueuedAt`) and did not
 * carry the old `idx_flow_runs_org_enqueuedAt` forward, so those queries fell
 * back to sequential scans across every partition.
 *
 * Index shapes (leading equality predicate(s), then the sort key):
 *   - (organizationId, enqueuedAt DESC)              — unfiltered list
 *   - (organizationId, flowId, enqueuedAt DESC)      — list filtered by flow
 *   - (organizationId, flowId, status, enqueuedAt DESC) — list filtered by flow + status
 *   - (organizationId, flowId, status, finishedAt DESC) — getLastRunOutput (status=SUCCEEDED)
 *
 * Partitioned-table concurrency: Postgres does NOT support
 * `CREATE INDEX CONCURRENTLY` on a partitioned PARENT. The lock-minimising
 * pattern is:
 *   1. `CREATE INDEX ON ONLY <parent>` — metadata-only on the parent, marked
 *      INVALID until every partition has a matching attached index.
 *   2. `CREATE INDEX CONCURRENTLY` on each existing partition (no long lock on
 *      live partitions).
 *   3. `ALTER INDEX <parent_idx> ATTACH PARTITION <child_idx>` — once all
 *      children are attached the parent index flips to VALID automatically.
 *
 * `transaction = false` because CREATE INDEX CONCURRENTLY cannot run inside a
 * transaction block.
 */
export class RecreateFlowRunHotIndexes1782300000000 implements MigrationInterface {
  public transaction = false as const;

  // parentIndexName -> column list (raw SQL, identifiers already quoted)
  private static readonly INDEXES: ReadonlyArray<{ name: string; cols: string }> = [
    { name: 'ix_flow_runs_org_enqueued', cols: '"organizationId", "enqueuedAt" DESC' },
    { name: 'ix_flow_runs_org_flow_enqueued', cols: '"organizationId", "flowId", "enqueuedAt" DESC' },
    { name: 'ix_flow_runs_org_flow_status_enqueued', cols: '"organizationId", "flowId", status, "enqueuedAt" DESC' },
    { name: 'ix_flow_runs_org_flow_status_finished', cols: '"organizationId", "flowId", status, "finishedAt" DESC' },
  ];

  public async up(qr: QueryRunner): Promise<void> {
    const partitions = await this.partitionsOf(qr, 'flow_runs');

    for (const { name, cols } of RecreateFlowRunHotIndexes1782300000000.INDEXES) {
      // 1. Parent index, metadata-only (ON ONLY). Skip if it already exists.
      await qr.query(`CREATE INDEX IF NOT EXISTS "${name}" ON ONLY flow_runs (${cols})`);

      // 2 + 3. Build each partition's index concurrently, then attach it.
      for (const partition of partitions) {
        const childIndex = `${name}_${partition}`;
        await qr.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${childIndex}" ON "${partition}" (${cols})`);
        // ATTACH is idempotent-safe to attempt: if already attached PG errors,
        // so guard on pg_inherits to keep the migration re-runnable.
        const attached = await qr.query(`SELECT 1 FROM pg_inherits WHERE inhparent = '"${name}"'::regclass AND inhrelid = '"${childIndex}"'::regclass`);
        if (attached.length === 0) {
          await qr.query(`ALTER INDEX "${name}" ATTACH PARTITION "${childIndex}"`);
        }
      }
    }
  }

  public async down(qr: QueryRunner): Promise<void> {
    // Dropping the parent index cascades to the attached partition indexes.
    for (const { name } of RecreateFlowRunHotIndexes1782300000000.INDEXES) {
      await qr.query(`DROP INDEX IF EXISTS "${name}"`);
    }
  }

  private async partitionsOf(qr: QueryRunner, parent: string): Promise<string[]> {
    const rows: Array<{ child: string }> = await qr.query(`SELECT inhrelid::regclass::text AS child FROM pg_inherits WHERE inhparent = '${parent}'::regclass`);
    // regclass::text may schema-qualify; strip a leading "public." and quotes.
    return rows.map((r) => r.child.replace(/^public\./, '').replace(/"/g, ''));
  }
}
