import { MigrationInterface, QueryRunner } from 'typeorm';

export class PartitionRunArtifact1782000000000 implements MigrationInterface {
  name = 'PartitionRunArtifact1782000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Step 1: Drop constraints / indexes that would block the table replacement.
    //
    // FK from run_artifact.flowRunId → flow_runs was already dropped in
    // 1781900000000-PartitionFlowRuns.ts (Task 1). No action needed there.
    //
    // FK from run_artifact.organizationId → organizations(organizationId)
    // is RETAINED on the new table — organizations is not partitioned, so the
    // FK works as-is from a partitioned child.
    //
    // Drop entity-managed indexes so we can re-create them on the new table.
    // -------------------------------------------------------------------------
    await queryRunner.query(`DROP INDEX IF EXISTS "run_artifact_org_run_idx"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "run_artifact_org_created_idx"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "run_artifact_expires_idx"`);

    // TypeORM auto-generates single-column indexes with IDX_ names for
    // @Index() decorators on organizationId and flowRunId.
    // We also cover any variant names TypeORM may have used.
    await queryRunner.query(`
      DO $$
      DECLARE
        idx_name text;
      BEGIN
        FOR idx_name IN
          SELECT indexname
          FROM pg_indexes
          WHERE tablename = 'run_artifact'
            AND indexname LIKE 'IDX_%'
        LOOP
          EXECUTE 'DROP INDEX IF EXISTS "' || idx_name || '"';
        END LOOP;
      END
      $$
    `);

    // -------------------------------------------------------------------------
    // Step 2: Rename the existing table to preserve data during migration
    // -------------------------------------------------------------------------
    await queryRunner.query(`ALTER TABLE "run_artifact" RENAME TO "run_artifact_legacy"`);

    await queryRunner.query(`
      ALTER TABLE "run_artifact_legacy"
        RENAME CONSTRAINT "PK_run_artifact" TO "PK_run_artifact_legacy"
    `);

    // -------------------------------------------------------------------------
    // Step 3: Create the new partitioned table
    //
    // Partition key: "createdAt" (@CreateDateColumn on RunArtifact).
    // Composite PK: (runArtifactId, createdAt) — required by Postgres for
    // partitioned tables (partition key must be part of the PK).
    //
    // FKs retained:
    //   - organizationId → organizations(organizationId) CASCADE
    //
    // FKs intentionally omitted:
    //   - flowRunId → flow_runs(flowRunId): dropped in Task 1 (PartitionFlowRuns)
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE "run_artifact" (
        "runArtifactId"       uuid                  NOT NULL DEFAULT uuidv7(),
        "organizationId"      uuid                  NOT NULL,
        "flowRunId"           uuid                  NOT NULL,
        "vertexId"            varchar(64)           NOT NULL,
        "destinationKind"     destination_kind_enum NOT NULL,
        "destinationRef"      jsonb                 NOT NULL,
        "filename"            varchar(255)          NOT NULL,
        "mimeType"            varchar(127)          NOT NULL,
        "sizeBytes"           bigint                NOT NULL,
        "checksum"            varchar(64)           NOT NULL,
        "createdAt"           timestamptz           NOT NULL DEFAULT now(),
        "expiresAt"           timestamptz,
        "metadataJson"        jsonb,
        "deletedDate"         timestamptz,
        "createdDate"         timestamptz           NOT NULL DEFAULT now(),
        "updatedDate"         timestamptz           NOT NULL DEFAULT now(),
        "modifiedByUserId"    uuid,
        CONSTRAINT "PK_run_artifact" PRIMARY KEY ("runArtifactId", "createdAt"),
        CONSTRAINT "FK_run_artifact_org"
          FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      ) PARTITION BY RANGE ("createdAt")
    `);

    // -------------------------------------------------------------------------
    // Step 4: Create monthly partitions for 2026-02 through 2026-09 + DEFAULT.
    // IF NOT EXISTS makes each step idempotent on re-run.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m02"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-02-01') TO ('2026-03-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m03"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-03-01') TO ('2026-04-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m04"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-04-01') TO ('2026-05-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m05"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-05-01') TO ('2026-06-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m06"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-06-01') TO ('2026-07-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m07"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-07-01') TO ('2026-08-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m08"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-08-01') TO ('2026-09-01')
    `);

    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_y2026m09"
        PARTITION OF "run_artifact"
        FOR VALUES FROM ('2026-09-01') TO ('2026-10-01')
    `);

    // DEFAULT partition catches any rows outside the defined ranges.
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "run_artifact_default"
        PARTITION OF "run_artifact"
        DEFAULT
    `);

    // -------------------------------------------------------------------------
    // Step 5: Re-create indexes on the partitioned table.
    // Postgres propagates global indexes to all existing and future partitions.
    //
    // Index name mapping (matches entity @Index decorators):
    //   @Index('run_artifact_org_run_idx', ['organizationId', 'flowRunId'])
    //   @Index('run_artifact_org_created_idx', ['organizationId', 'createdAt'])
    //   @Index() on organizationId   (TypeORM auto-name)
    //   @Index() on flowRunId        (TypeORM auto-name)
    //   run_artifact_expires_idx     (expiresAt) WHERE expiresAt IS NOT NULL
    //     — raw partial index, not from entity decorators; re-created here.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      CREATE INDEX "run_artifact_org_run_idx"
        ON "run_artifact" ("organizationId", "flowRunId")
    `);

    await queryRunner.query(`
      CREATE INDEX "run_artifact_org_created_idx"
        ON "run_artifact" ("organizationId", "createdAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_run_artifact_organizationId"
        ON "run_artifact" ("organizationId")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_run_artifact_flowRunId"
        ON "run_artifact" ("flowRunId")
    `);

    // Partial index — only covers rows where expiresAt IS NOT NULL (S3 rows).
    // Drives the daily retention-sweep cron efficiently.
    await queryRunner.query(`
      CREATE INDEX "run_artifact_expires_idx"
        ON "run_artifact" ("expiresAt")
        WHERE "expiresAt" IS NOT NULL
    `);

    // -------------------------------------------------------------------------
    // Step 6: Copy data from legacy table into the partitioned table.
    // Rows with createdAt outside the defined partition ranges go to DEFAULT.
    // -------------------------------------------------------------------------
    await queryRunner.query(`
      INSERT INTO "run_artifact" (
        "runArtifactId", "organizationId", "flowRunId", "vertexId",
        "destinationKind", "destinationRef", "filename", "mimeType",
        "sizeBytes", "checksum", "createdAt", "expiresAt", "metadataJson",
        "deletedDate", "createdDate", "updatedDate", "modifiedByUserId"
      )
      SELECT
        "runArtifactId", "organizationId", "flowRunId", "vertexId",
        "destinationKind", "destinationRef", "filename", "mimeType",
        "sizeBytes", "checksum", "createdAt", "expiresAt", "metadataJson",
        "deletedDate", "createdDate", "updatedDate", "modifiedByUserId"
      FROM "run_artifact_legacy"
    `);

    // -------------------------------------------------------------------------
    // Step 7: Drop the legacy table
    // -------------------------------------------------------------------------
    await queryRunner.query(`DROP TABLE "run_artifact_legacy"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // -------------------------------------------------------------------------
    // Reverse: recreate non-partitioned run_artifact, copy data back,
    // restore original constraints and indexes.
    // -------------------------------------------------------------------------

    // Rename partitioned table aside so we can copy data out of it
    await queryRunner.query(`
      ALTER TABLE "run_artifact" RENAME TO "run_artifact_partitioned_backup"
    `);

    // Recreate plain (non-partitioned) table with original single-column PK
    await queryRunner.query(`
      CREATE TABLE "run_artifact" (
        "runArtifactId"       uuid                  NOT NULL DEFAULT uuidv7(),
        "organizationId"      uuid                  NOT NULL,
        "flowRunId"           uuid                  NOT NULL,
        "vertexId"            varchar(64)           NOT NULL,
        "destinationKind"     destination_kind_enum NOT NULL,
        "destinationRef"      jsonb                 NOT NULL,
        "filename"            varchar(255)          NOT NULL,
        "mimeType"            varchar(127)          NOT NULL,
        "sizeBytes"           bigint                NOT NULL,
        "checksum"            varchar(64)           NOT NULL,
        "createdAt"           timestamptz           NOT NULL DEFAULT now(),
        "expiresAt"           timestamptz,
        "metadataJson"        jsonb,
        "deletedDate"         timestamptz,
        "createdDate"         timestamptz           NOT NULL DEFAULT now(),
        "updatedDate"         timestamptz           NOT NULL DEFAULT now(),
        "modifiedByUserId"    uuid,
        CONSTRAINT "PK_run_artifact_plain" PRIMARY KEY ("runArtifactId"),
        CONSTRAINT "FK_run_artifact_org_plain"
          FOREIGN KEY ("organizationId") REFERENCES "organizations"("organizationId") ON DELETE CASCADE
      )
    `);

    // Restore indexes
    await queryRunner.query(`
      CREATE INDEX "run_artifact_org_run_idx"
        ON "run_artifact" ("organizationId", "flowRunId")
    `);

    await queryRunner.query(`
      CREATE INDEX "run_artifact_org_created_idx"
        ON "run_artifact" ("organizationId", "createdAt")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_run_artifact_organizationId"
        ON "run_artifact" ("organizationId")
    `);

    await queryRunner.query(`
      CREATE INDEX "IDX_run_artifact_flowRunId"
        ON "run_artifact" ("flowRunId")
    `);

    await queryRunner.query(`
      CREATE INDEX "run_artifact_expires_idx"
        ON "run_artifact" ("expiresAt")
        WHERE "expiresAt" IS NOT NULL
    `);

    // Copy data back (deduplicate on runArtifactId since the partitioned table
    // had a composite PK; keep the row with the earliest createdAt per id)
    await queryRunner.query(`
      INSERT INTO "run_artifact" (
        "runArtifactId", "organizationId", "flowRunId", "vertexId",
        "destinationKind", "destinationRef", "filename", "mimeType",
        "sizeBytes", "checksum", "createdAt", "expiresAt", "metadataJson",
        "deletedDate", "createdDate", "updatedDate", "modifiedByUserId"
      )
      SELECT DISTINCT ON ("runArtifactId")
        "runArtifactId", "organizationId", "flowRunId", "vertexId",
        "destinationKind", "destinationRef", "filename", "mimeType",
        "sizeBytes", "checksum", "createdAt", "expiresAt", "metadataJson",
        "deletedDate", "createdDate", "updatedDate", "modifiedByUserId"
      FROM "run_artifact_partitioned_backup"
      ORDER BY "runArtifactId", "createdAt"
    `);

    // Drop the partitioned backup (CASCADE drops all partition children)
    await queryRunner.query(`DROP TABLE "run_artifact_partitioned_backup" CASCADE`);
  }
}
