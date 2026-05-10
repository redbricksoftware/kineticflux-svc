import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Add TEMPLATE_TEST to flow_runs.triggeredBy enum.
 *
 * RunTriggerENUM in shared-dto already exposes TEMPLATE_TEST (used by the
 * template ephemeral test-run flow), but the original FlowsAndRuns migration
 * predated its addition. Without this value the test-run service fails with
 * `invalid input value for enum flow_runs_triggeredby_enum: "TEMPLATE_TEST"`.
 *
 * Postgres requires `ALTER TYPE ... ADD VALUE` to run outside a transaction.
 */
export class AddTemplateTestToFlowRunTriggerEnum1779100000000 implements MigrationInterface {
  name = 'AddTemplateTestToFlowRunTriggerEnum1779100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."flow_runs_triggeredby_enum" ADD VALUE IF NOT EXISTS 'TEMPLATE_TEST'`);
  }

  public async down(): Promise<void> {
    // Postgres has no DROP VALUE for enums; the down migration is a no-op.
    // To revert, recreate the enum type without TEMPLATE_TEST and ALTER TABLE
    // ... ALTER COLUMN TYPE — heavy and rarely needed pre-launch.
  }
}
