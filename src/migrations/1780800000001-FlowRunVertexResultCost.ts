import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds cost-tracking columns to flow_run_vertex_results and the rollup
 * column to flow_runs.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §6.1-6.2
 */
export class FlowRunVertexResultCost1780800000001 implements MigrationInterface {
  name = 'FlowRunVertexResultCost1780800000001';

  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(`
      ALTER TABLE "flow_run_vertex_results"
        ADD COLUMN "inputTokens"          BIGINT      NOT NULL DEFAULT 0,
        ADD COLUMN "outputTokens"         BIGINT      NOT NULL DEFAULT 0,
        ADD COLUMN "cacheCreationTokens"  BIGINT      NOT NULL DEFAULT 0,
        ADD COLUMN "cacheReadTokens"      BIGINT      NOT NULL DEFAULT 0,
        ADD COLUMN "costMicros"           BIGINT      NOT NULL DEFAULT 0,
        ADD COLUMN "usageEventId"         UUID        NULL,
        ADD COLUMN "modelSlug"            TEXT        NULL,
        ADD COLUMN "providerSlug"         TEXT        NULL,
        ADD COLUMN "usageOccurredAt"      TIMESTAMPTZ NULL,
        ADD COLUMN "appliedEventSeqs"     BIGINT[]    NOT NULL DEFAULT '{}'::bigint[];
    `);

    await qr.query(`
      CREATE INDEX "idx_frvr_usage_event_id_null"
        ON "flow_run_vertex_results" ("flowRunId")
        WHERE "usageEventId" IS NULL
          AND ("inputTokens" + "outputTokens") > 0;
    `);

    await qr.query(`
      ALTER TABLE "flow_runs"
        ADD COLUMN "totalCostMicros" BIGINT NOT NULL DEFAULT 0;
    `);
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "flow_runs" DROP COLUMN "totalCostMicros";`);
    await qr.query(`DROP INDEX IF EXISTS "idx_frvr_usage_event_id_null";`);
    await qr.query(`
      ALTER TABLE "flow_run_vertex_results"
        DROP COLUMN "inputTokens",
        DROP COLUMN "outputTokens",
        DROP COLUMN "cacheCreationTokens",
        DROP COLUMN "cacheReadTokens",
        DROP COLUMN "costMicros",
        DROP COLUMN "usageEventId",
        DROP COLUMN "modelSlug",
        DROP COLUMN "providerSlug",
        DROP COLUMN "usageOccurredAt",
        DROP COLUMN "appliedEventSeqs";
    `);
  }
}
