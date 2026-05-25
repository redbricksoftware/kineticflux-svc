import { MigrationInterface, QueryRunner } from 'typeorm';

export class PartitionFlowRunVertexResults1781950000000 implements MigrationInterface {
  name = 'PartitionFlowRunVertexResults1781950000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Step 1: Drop constraints that would block the table replacement.
    //
    // The FK from flow_run_vertex_results.flowRunId → flow_runs was already
    // dropped in 1781900000000-PartitionFlowRuns.ts.
    //
    // The unique constraint on (flowRunId, vertexId, iterationIndex) with
    // NULLS NOT DISTINCT cannot be carried over directly to the partitioned
    // table because Postgres requires unique constraints on partitioned tables
    // to include the partition key. We drop it here and replace with a plain
    // non-unique index in Step 5 (deduplication is handled at the application
    // layer via upsert logic).
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results"
        DROP CONSTRAINT IF EXISTS "UQ_flow_run_vertex_result_run_vertex_iter"
    `);

    // Drop any existing indexes that will be re-created on the new table.
    // TypeORM-generated index names follow the IDX_ convention; we also cover
    // the explicit name used for the composite index.
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_run_vertex_results_flowRunId_eventSeq"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_run_vertex_results_organizationId_createdAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_flow_run_vertex_results_componentId_status_createdAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flow_run_vertex_result_run_vertex_iter"`);

    // -------------------------------------------------------------------------
    // Step 2: Rename the existing table to preserve data during migration
    // -------------------------------------------------------------------------
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" RENAME TO "flow_run_vertex_results_legacy"`);

    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results_legacy"
        RENAME CONSTRAINT "PK_flow_run_vertex_results" TO "PK_flow_run_vertex_results_legacy"
    `);

    // -------------------------------------------------------------------------
    // Step 3: Create the new partitioned table
    //
    // Partition key: "createdAt" (@CreateDateColumn on FlowRunVertexResult).
    // Composite PK: (flowRunVertexResultId, createdAt) — required by Postgres
    // for partitioned tables (partition key must be part of the PK).
    //
    // FKs retained:
    //   - organizationId → organizations(organizationId) CASCADE
    //
    // FKs intentionally omitted:
    //   - flowRunId → flow_runs(flowRunId): dropped in Task 1 (PartitionFlowRuns)
    //   - modifiedByUserId → users(userId): StandardFields column only, no FK
    //     in partitioned context (consistent with how PartitionFlowRuns handled it)
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE "flow_run_vertex_results" (
        "flowRunVertexResultId"   uuid            NOT NULL,
        "organizationId"          uuid            NOT NULL,
        "flowRunId"               uuid            NOT NULL,
        "vertexId"                text            NOT NULL,
        "loopVertexId"            text,
        "iterationIndex"          int,
        "iterationTotal"          int,
        "componentId"             text            NOT NULL,
        "vendor"                  text,
        "status"                  flow_run_vertex_results_status_enum NOT NULL,
        "startedAt"               timestamptz,
        "finishedAt"              timestamptz,
        "durationMs"              int,
        "inputSummary"            jsonb,
        "outputSummary"           jsonb,
        "inputPayload"            jsonb,
        "outputPayload"           jsonb,
        "payloadPurgedAt"         timestamptz,
        "error"                   jsonb,
        "skipReason"              text,
        "reusedFromRunId"         uuid,
        "eventSeq"                bigint          NOT NULL,
        "inputTokens"             bigint          NOT NULL DEFAULT 0,
        "outputTokens"            bigint          NOT NULL DEFAULT 0,
        "cacheCreationTokens"     bigint          NOT NULL DEFAULT 0,
        "cacheReadTokens"         bigint          NOT NULL DEFAULT 0,
        "costMicros"              bigint          NOT NULL DEFAULT 0,
        "usageEventId"            uuid,
        "modelSlug"               text,
        "providerSlug"            text,
        "usageOccurredAt"         timestamptz,
        "appliedEventSeqs"        bigint[]        NOT NULL DEFAULT '{}',
        "createdAt"               timestamptz     NOT NULL DEFAULT now(),
        "updatedAt"               timestamptz,
        "deletedDate"             timestamptz,
        "createdDate"             timestamptz     NOT NULL DEFAULT now(),
        "updatedDate"             timestamptz     NOT NULL DEFAULT now(),
        "modifiedByUserId"        uuid,
        CONSTRAINT "PK_flow_run_vertex_results" PRIMARY KEY ("flowRunVertexResultId", "createdAt"),
        CONSTRAINT "FK_flow_run_vertex_results_org"
          FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      ) PARTITION BY RANGE ("createdAt")
    `);

    // -------------------------------------------------------------------------
    // Step 4: Create monthly partitions for 2026-02 through 2026-09 + DEFAULT
    // IF NOT EXISTS makes each step idempotent on re-run.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m02"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-02-01') TO ('2026-03-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m03"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-03-01') TO ('2026-04-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m04"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-04-01') TO ('2026-05-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m05"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-05-01') TO ('2026-06-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m06"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-06-01') TO ('2026-07-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m07"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-07-01') TO ('2026-08-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m08"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-08-01') TO ('2026-09-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_y2026m09"
        PARTITION OF "flow_run_vertex_results"
        FOR VALUES FROM ('2026-09-01') TO ('2026-10-01')
    `);

    // DEFAULT partition catches any rows outside the defined ranges.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_run_vertex_results_default"
        PARTITION OF "flow_run_vertex_results"
        DEFAULT
    `);

    // -------------------------------------------------------------------------
    // Step 5: Re-create indexes on the partitioned table.
    // Postgres propagates global indexes to all existing and future partitions.
    //
    // Index name mapping (matches entity @Index decorators):
    //   @Index(['flowRunId', 'eventSeq'])
    //   @Index(['organizationId', 'createdAt'])
    //   @Index(['componentId', 'status', 'createdAt'])
    //   @Index('idx_flow_run_vertex_result_run_vertex_iter', ['flowRunId', 'vertexId', 'iterationIndex'])
    //
    // The unique constraint (flowRunId, vertexId, iterationIndex) NULLS NOT DISTINCT
    // is replaced with a plain non-unique index — unique constraints on partitioned
    // tables must include the partition key (createdAt), and NULLS NOT DISTINCT
    // semantics don't translate cleanly across that boundary. The application
    // upsert layer handles deduplication.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE INDEX "IDX_flow_run_vertex_results_flowRunId_eventSeq"
        ON "flow_run_vertex_results" ("flowRunId", "eventSeq")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_run_vertex_results_organizationId_createdAt"
        ON "flow_run_vertex_results" ("organizationId", "createdAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_run_vertex_results_componentId_status_createdAt"
        ON "flow_run_vertex_results" ("componentId", "status", "createdAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_flow_run_vertex_result_run_vertex_iter"
        ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex")
    `);

    // -------------------------------------------------------------------------
    // Step 6: Copy data from legacy table into the partitioned table.
    // Rows with createdAt outside the defined partition ranges go to DEFAULT.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      INSERT INTO "flow_run_vertex_results" (
        "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
        "loopVertexId", "iterationIndex", "iterationTotal", "componentId",
        "vendor", "status", "startedAt", "finishedAt", "durationMs",
        "inputSummary", "outputSummary", "inputPayload", "outputPayload",
        "payloadPurgedAt", "error", "skipReason", "reusedFromRunId",
        "eventSeq", "inputTokens", "outputTokens", "cacheCreationTokens",
        "cacheReadTokens", "costMicros", "usageEventId", "modelSlug",
        "providerSlug", "usageOccurredAt", "appliedEventSeqs", "createdAt",
        "updatedAt", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      )
      SELECT
        "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
        "loopVertexId", "iterationIndex", "iterationTotal", "componentId",
        "vendor", "status", "startedAt", "finishedAt", "durationMs",
        "inputSummary", "outputSummary", "inputPayload", "outputPayload",
        "payloadPurgedAt", "error", "skipReason", "reusedFromRunId",
        "eventSeq", "inputTokens", "outputTokens", "cacheCreationTokens",
        "cacheReadTokens", "costMicros", "usageEventId", "modelSlug",
        "providerSlug", "usageOccurredAt", "appliedEventSeqs", "createdAt",
        "updatedAt", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      FROM "flow_run_vertex_results_legacy"
    `);

    // -------------------------------------------------------------------------
    // Step 7: Drop the legacy table
    // -------------------------------------------------------------------------
    await queryRunner.query(`DROP TABLE "flow_run_vertex_results_legacy"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Reverse: recreate non-partitioned flow_run_vertex_results, copy data back,
    // restore original constraints.
    // -------------------------------------------------------------------------

    // Rename partitioned table aside so we can copy data out of it
    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results" RENAME TO "flow_run_vertex_results_partitioned_backup"
    `);

    // Recreate plain (non-partitioned) table with original single-column PK
    await queryRunner.query(`
      CREATE TABLE "flow_run_vertex_results" (
        "flowRunVertexResultId"   uuid            NOT NULL,
        "organizationId"          uuid            NOT NULL,
        "flowRunId"               uuid            NOT NULL,
        "vertexId"                text            NOT NULL,
        "loopVertexId"            text,
        "iterationIndex"          int,
        "iterationTotal"          int,
        "componentId"             text            NOT NULL,
        "vendor"                  text,
        "status"                  flow_run_vertex_results_status_enum NOT NULL,
        "startedAt"               timestamptz,
        "finishedAt"              timestamptz,
        "durationMs"              int,
        "inputSummary"            jsonb,
        "outputSummary"           jsonb,
        "inputPayload"            jsonb,
        "outputPayload"           jsonb,
        "payloadPurgedAt"         timestamptz,
        "error"                   jsonb,
        "skipReason"              text,
        "reusedFromRunId"         uuid,
        "eventSeq"                bigint          NOT NULL,
        "inputTokens"             bigint          NOT NULL DEFAULT 0,
        "outputTokens"            bigint          NOT NULL DEFAULT 0,
        "cacheCreationTokens"     bigint          NOT NULL DEFAULT 0,
        "cacheReadTokens"         bigint          NOT NULL DEFAULT 0,
        "costMicros"              bigint          NOT NULL DEFAULT 0,
        "usageEventId"            uuid,
        "modelSlug"               text,
        "providerSlug"            text,
        "usageOccurredAt"         timestamptz,
        "appliedEventSeqs"        bigint[]        NOT NULL DEFAULT '{}',
        "createdAt"               timestamptz     NOT NULL DEFAULT now(),
        "updatedAt"               timestamptz,
        "deletedDate"             timestamptz,
        "createdDate"             timestamptz     NOT NULL DEFAULT now(),
        "updatedDate"             timestamptz     NOT NULL DEFAULT now(),
        "modifiedByUserId"        uuid,
        CONSTRAINT "PK_flow_run_vertex_results_plain" PRIMARY KEY ("flowRunVertexResultId"),
        CONSTRAINT "FK_flow_run_vertex_results_org_plain"
          FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      )
    `);

    // Restore indexes
    await queryRunner.query(`
      CREATE INDEX "IDX_flow_run_vertex_results_flowRunId_eventSeq"
        ON "flow_run_vertex_results" ("flowRunId", "eventSeq")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_run_vertex_results_organizationId_createdAt"
        ON "flow_run_vertex_results" ("organizationId", "createdAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_run_vertex_results_componentId_status_createdAt"
        ON "flow_run_vertex_results" ("componentId", "status", "createdAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_flow_run_vertex_result_run_vertex_iter"
        ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex")
    `);

    // Restore the unique constraint with NULLS NOT DISTINCT on (flowRunId, vertexId, iterationIndex).
    // Use ADD CONSTRAINT ... EXCLUDE to express NULLS NOT DISTINCT semantics, or just re-create
    // as a plain unique index — the pre-migration migration created this as a raw unique index.
    // We recreate it directly as a constraint using the inline syntax (Postgres 15+).
    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results"
        ADD CONSTRAINT "UQ_flow_run_vertex_result_run_vertex_iter"
        UNIQUE NULLS NOT DISTINCT ("flowRunId", "vertexId", "iterationIndex")
    `);

    // Copy data back (deduplicate on flowRunVertexResultId since the partitioned
    // table had a composite PK; keep the most-recently-created row per id)
    await queryRunner.query(`
      INSERT INTO "flow_run_vertex_results" (
        "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
        "loopVertexId", "iterationIndex", "iterationTotal", "componentId",
        "vendor", "status", "startedAt", "finishedAt", "durationMs",
        "inputSummary", "outputSummary", "inputPayload", "outputPayload",
        "payloadPurgedAt", "error", "skipReason", "reusedFromRunId",
        "eventSeq", "inputTokens", "outputTokens", "cacheCreationTokens",
        "cacheReadTokens", "costMicros", "usageEventId", "modelSlug",
        "providerSlug", "usageOccurredAt", "appliedEventSeqs", "createdAt",
        "updatedAt", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      )
      SELECT DISTINCT ON ("flowRunVertexResultId")
        "flowRunVertexResultId", "organizationId", "flowRunId", "vertexId",
        "loopVertexId", "iterationIndex", "iterationTotal", "componentId",
        "vendor", "status", "startedAt", "finishedAt", "durationMs",
        "inputSummary", "outputSummary", "inputPayload", "outputPayload",
        "payloadPurgedAt", "error", "skipReason", "reusedFromRunId",
        "eventSeq", "inputTokens", "outputTokens", "cacheCreationTokens",
        "cacheReadTokens", "costMicros", "usageEventId", "modelSlug",
        "providerSlug", "usageOccurredAt", "appliedEventSeqs", "createdAt",
        "updatedAt", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      FROM "flow_run_vertex_results_partitioned_backup"
      ORDER BY "flowRunVertexResultId", "createdAt"
    `);

    // Drop the partitioned backup (CASCADE drops all partition children)
    await queryRunner.query(`DROP TABLE "flow_run_vertex_results_partitioned_backup" CASCADE`);
  }
}
