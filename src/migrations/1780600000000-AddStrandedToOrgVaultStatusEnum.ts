import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bug #38 — STRANDED detection on boot.
 *
 * Adds `STRANDED` to the `org_vault_status_enum` Postgres enum so that
 * `OrgVaultReconcilerService` can mark vault rows whose Transit key was
 * dropped (typical dev surface: `docker volume rm vault-data`).
 *
 * Idempotency: `ALTER TYPE … ADD VALUE IF NOT EXISTS` is natively idempotent
 * (Postgres 9.6+). Re-running on a DB that already has this value is a no-op.
 *
 * Down: Postgres has no `ALTER TYPE … DROP VALUE`. Rollback requires dropping
 * and re-creating the enum type with its original value set, then rebuilding
 * dependent columns — only safe on a fresh dev DB.
 */
export class AddStrandedToOrgVaultStatusEnum1780600000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."org_vault_status_enum" ADD VALUE IF NOT EXISTS 'STRANDED'`);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`. See sibling migrations
    // (e.g. 1779700000000-AddBotTokenToConnectorAuthEnum.ts) for the rationale.
  }
}
