import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Dashboard read-path indexes for `flow_runs`.
 *
 * Per integration-dashboard-v1 spec §9 — these two composite indexes back
 * every dashboard aggregation that walks the `flow_runs` table:
 *
 *   - `idx_flow_runs_org_enqueuedAt` covers KPI/throughput/heatmap/top-flows
 *     (org-scoped time-window scans, ordered by `enqueuedAt DESC`).
 *   - `idx_flow_runs_flowId_enqueuedAt` covers per-flow drill-downs and the
 *     vendor-attribution lateral when joining `flow_runs` to `flows.data`.
 *
 * NON-CONCURRENTLY: the spec calls for CONCURRENTLY but this codebase's
 * TypeORM transaction mode is global ("all") and per-migration overrides
 * (`transaction = false`) are not used here. The `flow_runs` table can be
 * large in production, so this migration runs blocking. Pre-launch policy
 * makes this acceptable; if revisited later for live data, switch to
 * CONCURRENTLY in a follow-up that also overrides transaction mode.
 *
 * Both indexes are `IF NOT EXISTS` so re-running is idempotent.
 */
export class DashboardIndexes1778700000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_flow_runs_org_enqueuedAt" ON "flow_runs" ("organizationId", "enqueuedAt" DESC)`,
    );
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "idx_flow_runs_flowId_enqueuedAt" ON "flow_runs" ("flowId", "enqueuedAt" DESC)`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flow_runs_flowId_enqueuedAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flow_runs_org_enqueuedAt"`);
  }
}
