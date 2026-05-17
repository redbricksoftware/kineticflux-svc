import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 2 Wedge 2 — Connectors Settings Redesign.
 *
 * Adds 'BOT_TOKEN' to the `connectors_authtype_enum` Postgres enum so that
 * TypeORM can persist ConnectorInstance rows with authType=BOT_TOKEN (Slack
 * inline-token connections) without an enum-mismatch error at runtime.
 *
 * The shared-dto enum value `ConnectorAuthTypeENUM.BOT_TOKEN` shipped in
 * Wedge 1; this migration closes the gap on the Postgres side.
 *
 * Idempotency: `ALTER TYPE … ADD VALUE IF NOT EXISTS` is natively idempotent
 * (Postgres 9.6+). Re-running on a DB that already has this value is a no-op.
 *
 * Down: Postgres has no `ALTER TYPE … DROP VALUE`. Rolling back requires
 * dropping and re-creating the enum type with its original value set — only
 * safe on a fresh dev DB. See the 1779400000000 migration for the same
 * pattern + rationale.
 *
 * Spec: docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md §5 Phase 2
 */
export class AddBotTokenToConnectorAuthEnum1779700000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'BOT_TOKEN'`);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`.
    // To roll back: drop and re-create the enum types with their original
    // value sets, then rebuild all columns that depend on them. In practice
    // this is only safe on a fresh dev DB — do not attempt on production.
    // See: https://www.postgresql.org/docs/current/sql-altertype.html
  }
}
