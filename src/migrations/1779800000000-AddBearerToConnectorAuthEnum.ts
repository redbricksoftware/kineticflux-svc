import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 4 Wedge — Connectors Settings Redesign (HTTP Request migration).
 *
 * Adds 'BEARER' to the `connectors_authtype_enum` Postgres enum so that
 * generic_http ConnectorInstance rows with authType=BEARER can be persisted.
 *
 * BEARER is distinct from OAUTH2 in our taxonomy — OAUTH2 is reserved for
 * full 3-legged authorization-code flows (no producer today, future work),
 * while BEARER covers the case where the user pastes a long-lived static
 * token sent as `Authorization: Bearer <token>` on every request.
 *
 * Idempotency: `ALTER TYPE … ADD VALUE IF NOT EXISTS` is natively idempotent
 * (Postgres 9.6+). Re-running on a DB that already has this value is a no-op.
 *
 * Down: Postgres has no `ALTER TYPE … DROP VALUE`. See the
 * 1779700000000 migration for the same pattern + rationale.
 *
 * Spec: docs/superpowers/specs/2026-05-17-connectors-phase-4-http-request-design.md §2.3
 */
export class AddBearerToConnectorAuthEnum1779800000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'BEARER'`);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`. To roll back: drop
    // and recreate the enum type with its original value set, then rebuild
    // dependent columns. Only safe on a fresh dev DB.
    // See: https://www.postgresql.org/docs/current/sql-altertype.html
  }
}
