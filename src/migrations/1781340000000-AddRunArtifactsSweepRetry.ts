import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How often the retention sweep failed to delete the object of an artifact, and
 * when it may try again, so that objects that cannot be deleted do not stand in
 * the way of the others (svc-902-01).
 *
 * Both columns have a value for every row that exists, and an older svc, which
 * does not know them, can run beside this one.
 */
export class AddRunArtifactsSweepRetry1781340000000 implements MigrationInterface {
  name = 'AddRunArtifactsSweepRetry1781340000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "run_artifacts" ADD COLUMN "sweepAttempts" integer NOT NULL DEFAULT 0, ADD COLUMN "sweepRetryAt" timestamptz`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "run_artifacts" DROP COLUMN "sweepRetryAt", DROP COLUMN "sweepAttempts"`);
  }
}
