import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Reconciliation migration for RUNNER-PERF-007 (Kafka streaming trigger).
 *
 * 'STREAMING' was added to the InitialSchema baseline in-place (svc d66dcef,
 * 2026-07-04) instead of via a forward migration, so every DB that ran
 * InitialSchema before that edit never received the value — only brand-new
 * DBs built from scratch have it. This migration closes that gap.
 *
 * The run-trigger enum was created as flow_runs_triggeredby_enum in
 * InitialSchema and renamed to run_trigger_enum in Wave2DdlAlignment
 * (1780235866000). That is the live name this migration targets.
 *
 * ADD VALUE IF NOT EXISTS makes this a safe no-op on fresh DBs (baseline
 * already has the value) and on the hand-patched dev/test DBs.
 *
 * Enum value removal is unsafe in Postgres (requires recreating the type and
 * all dependent objects) so the down() is intentionally a no-op.
 */
export class AddStreamingTriggerEnums1780235894000 implements MigrationInterface {
  name = 'AddStreamingTriggerEnums1780235894000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."run_trigger_enum" ADD VALUE IF NOT EXISTS 'STREAMING'`);
    await queryRunner.query(`ALTER TYPE "public"."triggers_kind_enum" ADD VALUE IF NOT EXISTS 'STREAMING'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
