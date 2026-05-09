import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTemplateLockVersionAndFlowEphemeral1778900000001 implements MigrationInterface {
  name = 'AddTemplateLockVersionAndFlowEphemeral1778900000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "templates"
      ADD COLUMN "lockVersion" integer NOT NULL DEFAULT 1
    `);

    await queryRunner.query(`
      ALTER TABLE "flows"
      ADD COLUMN "isEphemeralTestRun" boolean NOT NULL DEFAULT false
    `);

    await queryRunner.query(`
      CREATE INDEX "idx_flow_ephemeral_created"
      ON "flows" ("isEphemeralTestRun", "createdDate")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flow_ephemeral_created"`);
    await queryRunner.query(`ALTER TABLE "flows" DROP COLUMN IF EXISTS "isEphemeralTestRun"`);
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN IF EXISTS "lockVersion"`);
  }
}
