import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ASMISC-16: GIN index on flow_versions(data) to back the dashboard
 * active-connector KPI query (DashboardKpisService.countActiveConnectors).
 *
 * That query does a CROSS JOIN LATERAL jsonb_array_elements(data->'nodes') over
 * every active published flow version for the org on each dashboard load. The
 * lateral unnest itself isn't index-driven, but a GIN index on the jsonb column
 * lets Postgres prune candidate flow_versions rows via jsonb containment/key
 * predicates before the unnest, and is the standard accelerator for jsonb-path
 * scans on this column as the dashboard query set grows (drift/atlas, etc.).
 *
 * Uses the default jsonb_ops operator class (supports key-existence `?` and
 * containment `@>`), which is the broadest fit for ad-hoc jsonb predicates on
 * `data`. A materialized per-flow vendor side-column on the publish path would
 * avoid the per-load unnest entirely but adds publish-path write coupling; that
 * is tracked as the heavier follow-up — this index is the pre-scale fix.
 *
 * Idempotent: CREATE INDEX IF NOT EXISTS.
 */
export class FlowVersionsDataNodesGinIndex1780235873000 implements MigrationInterface {
  name = 'FlowVersionsDataNodesGinIndex1780235873000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "ix_flow_versions_data_gin"
        ON "flow_versions" USING gin ("data")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."ix_flow_versions_data_gin"`);
  }
}
