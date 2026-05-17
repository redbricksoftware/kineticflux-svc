import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 4 Wedge — Connectors Settings Redesign (HTTP Request migration).
 *
 * Adds 'OAUTH2_CLIENT_CREDENTIALS' to the `connectors_authtype_enum`
 * Postgres enum so that generic_http ConnectorInstance rows configured for
 * 2-legged machine-to-machine OAuth2 client_credentials grant can be
 * persisted.
 *
 * Distinct from OAUTH2 (which is reserved for full 3-legged authorization-code
 * flows) and from BEARER (which is a static long-lived token).
 *
 * Postgres requires each enum-value-add to be a separate statement at
 * top-level — they cannot be combined into one ALTER TYPE call. Hence the
 * two-migration split.
 *
 * Idempotency: `ALTER TYPE … ADD VALUE IF NOT EXISTS` is natively idempotent.
 *
 * Spec: docs/superpowers/specs/2026-05-17-connectors-phase-4-http-request-design.md §2.3
 */
export class AddOAuth2ClientCredsToConnectorAuthEnum1779800000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'OAUTH2_CLIENT_CREDENTIALS'`);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`. See sibling migration.
  }
}
