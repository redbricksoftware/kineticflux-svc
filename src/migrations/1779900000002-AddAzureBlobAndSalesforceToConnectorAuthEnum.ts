import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 6 Wedge — Connectors Settings Redesign.
 *
 * Adds 'AZURE_BLOB_KEY' and 'SALESFORCE_USERPASS' to the
 * `connectors_authtype_enum` Postgres enum so TypeORM can persist
 * ConnectorInstance rows with these vendor-arm authTypes (Azure Blob
 * Storage and Salesforce — the final two legacy single-connector vendors
 * being migrated onto the ConnectorInstance + Input.connectorInstance shape).
 *
 * The shared-dto enum values shipped in c223bd4; this migration closes the
 * gap on the Postgres side. Idempotent (ADD VALUE IF NOT EXISTS).
 *
 * Down: see 1779700000000 — Postgres has no `ALTER TYPE … DROP VALUE`;
 * rollback requires dropping + recreating the enum type. Only safe on a
 * fresh dev DB.
 *
 * Spec: docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md §5 Phase 6
 */
export class AddAzureBlobAndSalesforceToConnectorAuthEnum1779900000002 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'AZURE_BLOB_KEY'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'SALESFORCE_USERPASS'`);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`.
  }
}
