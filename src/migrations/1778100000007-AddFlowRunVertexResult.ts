import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Creates `flow_run_vertex_results` — durable per-vertex run metadata.
 *
 * Per spec §2 + §8.5 (FlowRunVertexResult design, 2026-05-08):
 *   - Status / timing / error / skip context for every executed vertex.
 *   - inputSummary + outputSummary jsonb (NOT full payloads — full output
 *     payloads remain on FlowRun.result.outputs per spec §8.4 Option C).
 *   - eventSeq bigint for deterministic ordering and out-of-order guard
 *     in the consumer's upsert.
 *   - Four indexes: (flowRunId, eventSeq) covers read-endpoint ORDER BY,
 *     unique (flowRunId, vertexId) is the consumer's ON CONFLICT target,
 *     (organizationId, createdAt) feeds dashboard + prune cron,
 *     (componentId, status, createdAt) feeds dashboard error rate +
 *     latency aggregations.
 *   - Non-unique indexes ship as plain CREATE INDEX. Spec §7.3 calls for
 *     CONCURRENTLY but the table is brand-new and empty at migration time,
 *     so non-CONCURRENTLY index creation is sub-millisecond and avoids
 *     the per-migration transaction-mode override that conflicts with the
 *     global "all" mode in this codebase. If the table later needs an
 *     additional index against live data, that follow-up migration MUST
 *     use CONCURRENTLY (and override transaction = false).
 *
 * No backfill — historic runs lack the source events (Redis streams were
 * ephemeral and are gone).
 */
export class AddFlowRunVertexResult1778100000007 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // --- Enum type ---
    await queryRunner.query(
      `CREATE TYPE "public"."flow_run_vertex_results_status_enum" AS ENUM(
        'PENDING','BUILDING','BUILT','CACHED','FAILED','FAILED_HANDLED','SKIPPED','TIMED_OUT','CANCELLED'
      )`,
    );

    // --- Table ---
    await queryRunner.query(`
      CREATE TABLE "flow_run_vertex_results" (
        "flowRunVertexResultId" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "organizationId" uuid NOT NULL,
        "flowRunId" uuid NOT NULL,
        "vertexId" text NOT NULL,
        "componentId" text NOT NULL,
        "vendor" text,
        "status" "public"."flow_run_vertex_results_status_enum" NOT NULL,
        "startedAt" TIMESTAMP WITH TIME ZONE,
        "finishedAt" TIMESTAMP WITH TIME ZONE,
        "durationMs" integer,
        "inputSummary" jsonb,
        "outputSummary" jsonb,
        "error" jsonb,
        "skipReason" text,
        "reusedFromRunId" uuid,
        "eventSeq" bigint NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE,
        "deletedDate" TIMESTAMP,
        "createdDate" TIMESTAMP NOT NULL DEFAULT now(),
        "updatedDate" TIMESTAMP NOT NULL DEFAULT now(),
        "modifiedByUserId" uuid,
        CONSTRAINT "PK_flow_run_vertex_results" PRIMARY KEY ("flowRunVertexResultId"),
        CONSTRAINT "uq_flow_run_vertex_result_run_vertex" UNIQUE ("flowRunId", "vertexId")
      )
    `);

    // --- FKs ---
    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results"
        ADD CONSTRAINT "FK_flow_run_vertex_results_org" FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON UPDATE NO ACTION ON DELETE CASCADE,
        ADD CONSTRAINT "FK_flow_run_vertex_results_run" FOREIGN KEY ("flowRunId") REFERENCES "flow_runs"("flowRunId") ON UPDATE NO ACTION ON DELETE CASCADE,
        ADD CONSTRAINT "FK_flow_run_vertex_results_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON UPDATE NO ACTION ON DELETE NO ACTION
    `);

    // --- Indexes ---
    await queryRunner.query(`CREATE INDEX "IDX_flow_run_vertex_results_run_seq" ON "flow_run_vertex_results" ("flowRunId", "eventSeq")`);
    await queryRunner.query(`CREATE INDEX "IDX_flow_run_vertex_results_org_createdAt" ON "flow_run_vertex_results" ("organizationId", "createdAt")`);
    await queryRunner.query(`CREATE INDEX "IDX_flow_run_vertex_results_component_status_createdAt" ON "flow_run_vertex_results" ("componentId", "status", "createdAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_run_vertex_results_component_status_createdAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_run_vertex_results_org_createdAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_run_vertex_results_run_seq"`);
    await queryRunner.query(`DROP TABLE "flow_run_vertex_results"`);
    await queryRunner.query(`DROP TYPE "public"."flow_run_vertex_results_status_enum"`);
  }
}
