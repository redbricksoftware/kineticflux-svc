import { MigrationInterface, QueryRunner } from 'typeorm';

export class PartitionFlowRuns1781900000000 implements MigrationInterface {
  name = 'PartitionFlowRuns1781900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Step 1: Drop FK constraints FROM child tables referencing flow_runs(flowRunId)
    // These cannot be satisfied once the PK becomes composite (flowRunId, enqueuedAt).
    // Application-level integrity is sufficient pre-launch; archival cron handles cleanup.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results"
        DROP CONSTRAINT IF EXISTS "FK_970a9e4bebaace5842c60cd79df"
    `);

    await queryRunner.query(`
      ALTER TABLE "run_artifact"
        DROP CONSTRAINT IF EXISTS "FK_run_artifact_flow_run"
    `);

    await queryRunner.query(`
      ALTER TABLE "webhook_deliveries"
        DROP CONSTRAINT IF EXISTS "FK_b1595a548f56f977d0a28d84bc8"
    `);

    // Self-referential FK (parentFlowRunId → flowRunId) must also be dropped
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        DROP CONSTRAINT IF EXISTS "FK_312ab82b55e31a13f727c75d330"
    `);

    // -------------------------------------------------------------------------
    // Step 2: Rename the existing table to preserve data during migration
    // -------------------------------------------------------------------------
    await queryRunner.query(`ALTER TABLE "flow_runs" RENAME TO "flow_runs_legacy"`);

    // -------------------------------------------------------------------------
    // Step 3: Create the new partitioned table
    // PK must include the partition key column (enqueuedAt).
    // FKs TO parent tables (organizations, flows, users, flow_versions, triggers)
    // are retained — those tables are not partitioned and their PKs are unchanged.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE "flow_runs" (
        "flowRunId"               uuid          NOT NULL,
        "organizationId"          uuid          NOT NULL,
        "flowId"                  uuid          NOT NULL,
        "parentFlowRunId"         uuid,
        "flowVersionId"           uuid,
        "triggerId"               uuid,
        "status"                  flow_runs_status_enum   NOT NULL,
        "triggeredBy"             flow_runs_triggeredby_enum  NOT NULL,
        "actorUserId"             uuid,
        "priorityTier"            flow_runs_prioritytier_enum NOT NULL,
        "kind"                    flow_runs_kind_enum NOT NULL DEFAULT 'FULL',
        "targetVertexId"          text,
        "inputs"                  jsonb         NOT NULL DEFAULT '{}',
        "flowSnapshot"            jsonb         NOT NULL,
        "result"                  jsonb,
        "vertexConfigHashes"      jsonb,
        "seedOutputs"             jsonb,
        "error"                   jsonb,
        "attempt"                 int           NOT NULL DEFAULT 1,
        "maxRetries"              int           NOT NULL DEFAULT 3,
        "autoRetry"               boolean       NOT NULL DEFAULT true,
        "timeoutSeconds"          int,
        "workerId"                text,
        "startedAt"               timestamptz,
        "finishedAt"              timestamptz,
        "heartbeatAt"             timestamptz,
        "enqueuedAt"              timestamptz   NOT NULL DEFAULT now(),
        "enqueueNonce"            text,
        "rescueAttempt"           smallint      NOT NULL DEFAULT 0,
        "executionTargetAgentId"  uuid,
        "retryAvailableAt"        timestamptz,
        "totalCostMicros"         bigint        NOT NULL DEFAULT 0,
        "deletedDate"             timestamptz,
        "createdDate"             timestamptz   NOT NULL DEFAULT now(),
        "updatedDate"             timestamptz   NOT NULL DEFAULT now(),
        "modifiedByUserId"        uuid,
        CONSTRAINT "PK_flow_runs" PRIMARY KEY ("flowRunId", "enqueuedAt"),
        CONSTRAINT "FK_flow_runs_org"
          FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
        CONSTRAINT "FK_flow_runs_flow"
          FOREIGN KEY ("flowId") REFERENCES "flows"("flowId") ON DELETE CASCADE,
        CONSTRAINT "FK_flow_runs_actor_user"
          FOREIGN KEY ("actorUserId") REFERENCES "users"("userId") ON DELETE SET NULL,
        CONSTRAINT "FK_flow_runs_flowVersionId"
          FOREIGN KEY ("flowVersionId") REFERENCES "flow_versions"("flowVersionId") ON DELETE SET NULL,
        CONSTRAINT "FK_flow_runs_trigger"
          FOREIGN KEY ("triggerId") REFERENCES "triggers"("triggerId") ON DELETE SET NULL
      ) PARTITION BY RANGE ("enqueuedAt")
    `);

    // -------------------------------------------------------------------------
    // Step 4: CHECK constraint for kind/targetVertexId
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "CHK_flow_runs_kind_targetVertexId"
        CHECK (
          ("kind" = 'FULL' AND "targetVertexId" IS NULL) OR
          ("kind" = 'PARTIAL' AND "targetVertexId" IS NOT NULL)
        )
    `);

    // -------------------------------------------------------------------------
    // Step 5: Create monthly partitions (current month ± 3 months + DEFAULT)
    // Using 2026-02 through 2026-09 to cover ± 3 months from 2026-05 (deploy month).
    // IF NOT EXISTS makes the step idempotent on re-run.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m02"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-02-01') TO ('2026-03-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m03"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-03-01') TO ('2026-04-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m04"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-04-01') TO ('2026-05-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m05"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-05-01') TO ('2026-06-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m06"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-06-01') TO ('2026-07-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m07"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-07-01') TO ('2026-08-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m08"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-08-01') TO ('2026-09-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_y2026m09"
        PARTITION OF "flow_runs"
        FOR VALUES FROM ('2026-09-01') TO ('2026-10-01')
    `);

    // DEFAULT partition catches any rows outside defined ranges (future months, historical data)
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "flow_runs_default"
        PARTITION OF "flow_runs"
        DEFAULT
    `);

    // -------------------------------------------------------------------------
    // Step 6: Re-create indexes on the partitioned table
    // Postgres propagates these to all existing (and future) partitions automatically.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_org_status"
        ON "flow_runs" ("organizationId", "status")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_status_heartbeat"
        ON "flow_runs" ("status", "heartbeatAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_parentFlowRunId"
        ON "flow_runs" ("parentFlowRunId")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_flowVersionId"
        ON "flow_runs" ("flowVersionId")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_executionTargetAgentId"
        ON "flow_runs" ("executionTargetAgentId")
    `);

    // -------------------------------------------------------------------------
    // Step 7: Copy data from legacy table into the partitioned table.
    // Rows with enqueuedAt outside the defined partition ranges go to DEFAULT.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      INSERT INTO "flow_runs" (
        "flowRunId", "organizationId", "flowId", "parentFlowRunId",
        "flowVersionId", "triggerId", "status", "triggeredBy", "actorUserId",
        "priorityTier", "kind", "targetVertexId", "inputs", "flowSnapshot",
        "result", "vertexConfigHashes", "seedOutputs", "error", "attempt",
        "maxRetries", "autoRetry", "timeoutSeconds", "workerId", "startedAt",
        "finishedAt", "heartbeatAt", "enqueuedAt", "enqueueNonce",
        "rescueAttempt", "executionTargetAgentId", "retryAvailableAt",
        "totalCostMicros", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      )
      SELECT
        "flowRunId", "organizationId", "flowId", "parentFlowRunId",
        "flowVersionId", "triggerId", "status", "triggeredBy", "actorUserId",
        "priorityTier", "kind", "targetVertexId", "inputs", "flowSnapshot",
        "result", "vertexConfigHashes", "seedOutputs", "error", "attempt",
        "maxRetries", "autoRetry", "timeoutSeconds", "workerId", "startedAt",
        "finishedAt", "heartbeatAt", "enqueuedAt", "enqueueNonce",
        "rescueAttempt", "executionTargetAgentId", "retryAvailableAt",
        "totalCostMicros", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      FROM "flow_runs_legacy"
    `);

    // -------------------------------------------------------------------------
    // Step 8: Drop the legacy table
    // -------------------------------------------------------------------------
    await queryRunner.query(`DROP TABLE "flow_runs_legacy"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Reverse: recreate non-partitioned flow_runs, copy data back, restore FKs.
    // -------------------------------------------------------------------------

    // Rename partitioned table away
    await queryRunner.query(`ALTER TABLE "flow_runs" RENAME TO "flow_runs_partitioned_backup"`);

    // Create plain (non-partitioned) flow_runs
    await queryRunner.query(`
      CREATE TABLE "flow_runs" (
        "flowRunId"               uuid          NOT NULL,
        "organizationId"          uuid          NOT NULL,
        "flowId"                  uuid          NOT NULL,
        "parentFlowRunId"         uuid,
        "flowVersionId"           uuid,
        "triggerId"               uuid,
        "status"                  flow_runs_status_enum   NOT NULL,
        "triggeredBy"             flow_runs_triggeredby_enum  NOT NULL,
        "actorUserId"             uuid,
        "priorityTier"            flow_runs_prioritytier_enum NOT NULL,
        "kind"                    flow_runs_kind_enum NOT NULL DEFAULT 'FULL',
        "targetVertexId"          text,
        "inputs"                  jsonb         NOT NULL DEFAULT '{}',
        "flowSnapshot"            jsonb         NOT NULL,
        "result"                  jsonb,
        "vertexConfigHashes"      jsonb,
        "seedOutputs"             jsonb,
        "error"                   jsonb,
        "attempt"                 int           NOT NULL DEFAULT 1,
        "maxRetries"              int           NOT NULL DEFAULT 3,
        "autoRetry"               boolean       NOT NULL DEFAULT true,
        "timeoutSeconds"          int,
        "workerId"                text,
        "startedAt"               timestamptz,
        "finishedAt"              timestamptz,
        "heartbeatAt"             timestamptz,
        "enqueuedAt"              timestamptz   NOT NULL DEFAULT now(),
        "enqueueNonce"            text,
        "rescueAttempt"           smallint      NOT NULL DEFAULT 0,
        "executionTargetAgentId"  uuid,
        "retryAvailableAt"        timestamptz,
        "totalCostMicros"         bigint        NOT NULL DEFAULT 0,
        "deletedDate"             timestamptz,
        "createdDate"             timestamptz   NOT NULL DEFAULT now(),
        "updatedDate"             timestamptz   NOT NULL DEFAULT now(),
        "modifiedByUserId"        uuid,
        CONSTRAINT "PK_flow_runs_plain" PRIMARY KEY ("flowRunId")
      )
    `);

    // Restore indexes
    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_org_status"
        ON "flow_runs" ("organizationId", "status")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_status_heartbeat"
        ON "flow_runs" ("status", "heartbeatAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_parentFlowRunId"
        ON "flow_runs" ("parentFlowRunId")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_flowVersionId"
        ON "flow_runs" ("flowVersionId")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_flow_runs_executionTargetAgentId"
        ON "flow_runs" ("executionTargetAgentId")
    `);

    // Restore CHECK constraint
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "CHK_flow_runs_kind_targetVertexId"
        CHECK (
          ("kind" = 'FULL' AND "targetVertexId" IS NULL) OR
          ("kind" = 'PARTIAL' AND "targetVertexId" IS NOT NULL)
        )
    `);

    // Restore FKs on flow_runs itself
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "FK_flow_runs_org"
        FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
    `);

    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "FK_flow_runs_flow"
        FOREIGN KEY ("flowId") REFERENCES "flows"("flowId") ON DELETE CASCADE
    `);

    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "FK_flow_runs_actor_user"
        FOREIGN KEY ("actorUserId") REFERENCES "users"("userId") ON DELETE SET NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "FK_flow_runs_flowVersionId"
        FOREIGN KEY ("flowVersionId") REFERENCES "flow_versions"("flowVersionId") ON DELETE SET NULL
    `);

    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "FK_flow_runs_trigger"
        FOREIGN KEY ("triggerId") REFERENCES "triggers"("triggerId") ON DELETE SET NULL
    `);

    // Copy data back (deduplicate on flowRunId since partitioned table had composite PK)
    await queryRunner.query(`
      INSERT INTO "flow_runs" (
        "flowRunId", "organizationId", "flowId", "parentFlowRunId",
        "flowVersionId", "triggerId", "status", "triggeredBy", "actorUserId",
        "priorityTier", "kind", "targetVertexId", "inputs", "flowSnapshot",
        "result", "vertexConfigHashes", "seedOutputs", "error", "attempt",
        "maxRetries", "autoRetry", "timeoutSeconds", "workerId", "startedAt",
        "finishedAt", "heartbeatAt", "enqueuedAt", "enqueueNonce",
        "rescueAttempt", "executionTargetAgentId", "retryAvailableAt",
        "totalCostMicros", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      )
      SELECT DISTINCT ON ("flowRunId")
        "flowRunId", "organizationId", "flowId", "parentFlowRunId",
        "flowVersionId", "triggerId", "status", "triggeredBy", "actorUserId",
        "priorityTier", "kind", "targetVertexId", "inputs", "flowSnapshot",
        "result", "vertexConfigHashes", "seedOutputs", "error", "attempt",
        "maxRetries", "autoRetry", "timeoutSeconds", "workerId", "startedAt",
        "finishedAt", "heartbeatAt", "enqueuedAt", "enqueueNonce",
        "rescueAttempt", "executionTargetAgentId", "retryAvailableAt",
        "totalCostMicros", "deletedDate", "createdDate", "updatedDate",
        "modifiedByUserId"
      FROM "flow_runs_partitioned_backup"
      ORDER BY "flowRunId", "enqueuedAt"
    `);

    // Drop the partitioned backup (cascades to all partition children)
    await queryRunner.query(`DROP TABLE "flow_runs_partitioned_backup" CASCADE`);

    // Restore FK constraints on child tables
    await queryRunner.query(`
      ALTER TABLE "flow_run_vertex_results"
        ADD CONSTRAINT "FK_970a9e4bebaace5842c60cd79df"
        FOREIGN KEY ("flowRunId") REFERENCES "flow_runs"("flowRunId") ON DELETE CASCADE
    `);

    await queryRunner.query(`
      ALTER TABLE "run_artifact"
        ADD CONSTRAINT "FK_run_artifact_flow_run"
        FOREIGN KEY ("flowRunId") REFERENCES "flow_runs"("flowRunId") ON DELETE CASCADE
    `);

    await queryRunner.query(`
      ALTER TABLE "webhook_deliveries"
        ADD CONSTRAINT "FK_b1595a548f56f977d0a28d84bc8"
        FOREIGN KEY ("flowRunId") REFERENCES "flow_runs"("flowRunId") ON DELETE SET NULL
    `);

    // Restore self-referential FK
    await queryRunner.query(`
      ALTER TABLE "flow_runs"
        ADD CONSTRAINT "FK_312ab82b55e31a13f727c75d330"
        FOREIGN KEY ("parentFlowRunId") REFERENCES "flow_runs"("flowRunId") ON DELETE NO ACTION
    `);
  }
}
