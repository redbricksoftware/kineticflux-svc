import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Reconciliation migration for SVC-TEST-005 (Vault KV-destroy sweeper).
 *
 * The pendingKvDestroyVersion column, its PHASE2-only CHECK constraint, and
 * the MIGRATION_DESTROY audit action were added to the InitialSchema baseline
 * in-place (svc 96dfcefa, 2026-07-04) instead of via a forward migration, so
 * every DB that ran InitialSchema before that edit never received them —
 * SVC-TEST-005 papered over this by hand-applying idempotent DDL to the local
 * dev + test DBs, which does not travel to any other environment. This
 * migration closes that gap.
 *
 * Every statement is idempotent: safe no-op on fresh DBs (baseline already
 * has the objects) and on the hand-patched dev/test DBs.
 *
 * down() is a no-op: Postgres cannot remove enum values, and on fresh DBs the
 * column/constraint were created by InitialSchema, not by this migration —
 * dropping them here would corrupt those DBs on revert.
 */
export class AddSecretRefPendingKvDestroy1780235895000 implements MigrationInterface {
  name = 'AddSecretRefPendingKvDestroy1780235895000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."secret_access_logs_action_enum" ADD VALUE IF NOT EXISTS 'MIGRATION_DESTROY'`,
    );
    await queryRunner.query(`ALTER TABLE "secret_refs" ADD COLUMN IF NOT EXISTS "pendingKvDestroyVersion" integer`);
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'CK_secret_refs_pending_destroy_phase2'
            AND conrelid = 'public.secret_refs'::regclass
        ) THEN
          ALTER TABLE "secret_refs"
            ADD CONSTRAINT "CK_secret_refs_pending_destroy_phase2"
            CHECK ((("pendingKvDestroyVersion" IS NULL) OR ("migrationState" = 'PHASE2'::public.secret_ref_migration_state_enum)));
        END IF;
      END
      $$;
    `);
  }

  public async down(): Promise<void> {
    // Reconciliation migration — objects may be baseline-created; no-op.
  }
}
