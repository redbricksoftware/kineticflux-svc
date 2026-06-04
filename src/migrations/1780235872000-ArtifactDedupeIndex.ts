import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds a non-unique partial index on run_artifacts(flowRunId, vertexId,
 * checksum, filename) to support fast dedup lookups (PATTERN-IDEMPOTENT).
 *
 * NOTE ON PARTITIONING: run_artifacts is PARTITION BY RANGE ("createdAt").
 * Postgres requires every UNIQUE index on a partitioned table to include the
 * partition key — which would change the dedup semantic (two rows at different
 * timestamps would not conflict). We therefore use a NON-UNIQUE index here and
 * enforce idempotency at the application layer (see RunArtifactService.createBatch):
 * before inserting, existing rows are fetched by (flowRunId, vertexId, checksum,
 * filename); only genuinely new rows are inserted.
 *
 * Runner workers retry the /internal/runs/:id/artifacts POST on transient
 * failures. This index makes the pre-insert existsCheck fast even for large runs.
 *
 * Partial on "vertexId <> 'run'" to exclude the step-trace sentinel row
 * (vertexId='run'), which has a different idempotency contract (existsStepTrace
 * in StepTraceFlushService).
 *
 * Idempotent: CREATE INDEX IF NOT EXISTS.
 */
export class ArtifactDedupeIndex1780235872000 implements MigrationInterface {
  name = 'ArtifactDedupeIndex1780235872000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "ix_run_artifact_dedupe"
        ON "run_artifacts" ("flowRunId", "vertexId", "checksum", "filename")
        WHERE "vertexId" <> 'run'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."ix_run_artifact_dedupe"`);
  }
}
