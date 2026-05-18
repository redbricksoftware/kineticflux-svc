import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds environment + last-test status + last-tested timestamp to
 * connector_instances. The environment column is label-only metadata
 * (see in-canvas credential creation design §6): the runner doesn't switch
 * URLs on it, so the column is NOT NULL with a PRODUCTION default and
 * every existing row backfills to PRODUCTION.
 *
 * Two new pg enum types accompany the columns. They live alongside the
 * other connector enums (cf. connectors_authtype_enum) and follow the
 * <table>_<column>_enum naming TypeORM defaults to when enumName is
 * specified on the @Column decorator.
 */
export class AddEnvAndTestStatusToConnectorInstances1780300000005 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "public"."connector_instances_environment_enum" AS ENUM ('SANDBOX', 'PRODUCTION');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);
    await queryRunner.query(`
      DO $$ BEGIN
        CREATE TYPE "public"."connector_instances_lastteststatus_enum" AS ENUM ('VERIFIED', 'FAILED', 'NOT_TESTED');
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    await queryRunner.query(`
      ALTER TABLE "connector_instances"
        ADD COLUMN "environment" "public"."connector_instances_environment_enum" NOT NULL DEFAULT 'PRODUCTION',
        ADD COLUMN "lastTestStatus" "public"."connector_instances_lastteststatus_enum" NULL,
        ADD COLUMN "lastTestedAt" TIMESTAMPTZ NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "connector_instances"
        DROP COLUMN "lastTestedAt",
        DROP COLUMN "lastTestStatus",
        DROP COLUMN "environment"
    `);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."connector_instances_lastteststatus_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."connector_instances_environment_enum"`);
  }
}
