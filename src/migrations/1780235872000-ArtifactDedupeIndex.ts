import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds a unique partial index on run_artifacts(flowRunId, vertexId, checksum,
 * filename) to support idempotent artifact creation via INSERT … ON CONFLICT
 * DO NOTHING (PATTERN-IDEMPOTENT).
 *
 * Runner workers retry the /internal/runs/:id/artifacts POST on transient
 * failures. Without a unique constraint the retry would create duplicate rows.
 * The natural dedup key is (flowRunId, vertexId, checksum, filename) — a
 * vertex writing the same bytes twice in the same run will produce the same
 * checksum + filename, so those are safe to deduplicate.
 *
 * Partial on "vertexId <> 'run'" to avoid conflating the step-trace sentinel
 * row (vertexId='run') with user artifact rows. The sentinel's checksum changes
 * on every flush (content changes), so it is better managed by the
 * existsStepTrace idempotency guard rather than a DB unique constraint.
 *
 * Idempotent: CREATE UNIQUE INDEX IF NOT EXISTS.
 */
export class ArtifactDedupeIndex1780235872000 implements MigrationInterface {
  name = 'ArtifactDedupeIndex1780235872000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ix_run_artifact_dedupe"
        ON "run_artifacts" ("flowRunId", "vertexId", "checksum", "filename")
        WHERE "vertexId" <> 'run'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."ix_run_artifact_dedupe"`);
  }
}
