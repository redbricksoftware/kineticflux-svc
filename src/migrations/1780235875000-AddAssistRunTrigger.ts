import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds 'ASSIST' to the run_trigger_enum Postgres type so that flow runs
 * triggered by the Assist agent can be persisted.
 *
 * The enum type was originally created as flow_runs_triggeredby_enum in
 * InitialSchema and renamed to run_trigger_enum in Wave2DdlAlignment
 * (1780235866000). That is the live name this migration targets.
 *
 * Enum value removal is unsafe in Postgres (requires recreating the type and
 * all dependent objects) so the down() is intentionally a no-op.
 */
export class AddAssistRunTrigger1780235875000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."run_trigger_enum" ADD VALUE IF NOT EXISTS 'ASSIST'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
