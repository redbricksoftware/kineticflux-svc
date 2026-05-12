import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds the missing `deletedDate` column to `run_artifact`. The entity embeds
 * `StandardFields` (shared-dto), which has `@DeleteDateColumn() deletedDate`.
 * TypeORM auto-injects `"deletedDate" IS NULL` into every SELECT against an
 * entity with a soft-delete column, so every query against `run_artifact`
 * blows up with `column RunArtifact.deletedDate does not exist` — including
 * the daily artifact-retention sweep.
 *
 * Same drift class as the earlier `1779300000003-FixRunArtifactModifiedByUserColumn`
 * fix: the original create migration (1778800000000) wrote out the
 * StandardFields columns by hand and missed one. Pre-launch — no production
 * data to backfill.
 */
export class AddRunArtifactDeletedDateColumn1779400000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "run_artifact" ADD COLUMN "deletedDate" TIMESTAMPTZ NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "run_artifact" DROP COLUMN IF EXISTS "deletedDate"`);
  }
}
