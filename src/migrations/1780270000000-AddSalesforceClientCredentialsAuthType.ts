import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Salesforce SOAP->OAuth cutover (2026-07-11): adds the
 * SALESFORCE_CLIENT_CREDENTIALS authType enum value. The retired
 * SALESFORCE_USERPASS label stays in the PG enum — Postgres cannot drop enum
 * values, and orphaned labels are harmless. Pre-launch: existing
 * SALESFORCE_USERPASS rows are accepted dead weight (re-create instances).
 *
 * ADD VALUE IF NOT EXISTS so the migration is idempotent.
 */
export class AddSalesforceClientCredentialsAuthType1780270000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE public.connectors_authtype_enum ADD VALUE IF NOT EXISTS 'SALESFORCE_CLIENT_CREDENTIALS';`,
    );
  }

  public async down(): Promise<void> {
    // Postgres cannot remove enum values; intentional no-op.
  }
}
