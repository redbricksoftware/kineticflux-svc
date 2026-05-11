import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Fixes a column-name + type drift on `run_artifact` introduced by the
 * original create migration (`1778800000000-create-run-artifacts-and-runners`).
 * That migration created `modifiedByUser TEXT NULL` whereas every other table
 * in the schema (and the StandardFields TypeORM mixin embedded by the entity)
 * uses `modifiedByUserId UUID NULL` with an FK to `users."userId"`.
 *
 * Symptom: `ArtifactRetentionScheduler` (and any other reader using the
 * StandardFields embed) throws `column RunArtifact.modifiedByUserId does not
 * exist` on every query, breaking the artifact-retention sweep cron.
 *
 * Fix: drop the wrong-name TEXT column and add the correctly-named UUID FK.
 * Pre-launch — no production data on this column to migrate.
 *
 * See: meta task #29.
 */
export class FixRunArtifactModifiedByUserColumn1779300000003 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "run_artifact" DROP COLUMN IF EXISTS "modifiedByUser"`);
    await queryRunner.query(`ALTER TABLE "run_artifact" ADD COLUMN "modifiedByUserId" uuid NULL`);
    await queryRunner.query(
      `ALTER TABLE "run_artifact" ADD CONSTRAINT "FK_run_artifact_modifiedByUser" FOREIGN KEY ("modifiedByUserId") REFERENCES "users"("userId") ON DELETE SET NULL ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "run_artifact" DROP CONSTRAINT IF EXISTS "FK_run_artifact_modifiedByUser"`);
    await queryRunner.query(`ALTER TABLE "run_artifact" DROP COLUMN IF EXISTS "modifiedByUserId"`);
    await queryRunner.query(`ALTER TABLE "run_artifact" ADD COLUMN "modifiedByUser" TEXT NULL`);
  }
}
