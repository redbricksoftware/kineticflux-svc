import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds ZENDESK_API_TOKEN and ZENDESK_OAUTH2 to the connectors_authtype_enum
 * Postgres enum. These auth-type values back the ConnectorAuthTypeENUM variants
 * added in shared-dto Rework-A.
 *
 * ALTER TYPE … ADD VALUE cannot run inside a transaction, so this migration
 * sets `transaction = false`.
 */
export class AddZendeskToConnectorAuthEnum1781000000003 implements MigrationInterface {
  name = 'AddZendeskToConnectorAuthEnum1781000000003';

  // ALTER TYPE … ADD VALUE must run outside a transaction.
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'ZENDESK_API_TOKEN'`);
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'ZENDESK_OAUTH2'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support removing enum values. No-op down.
    // If rollback is required, drop the type and recreate it without these values —
    // only safe if no rows reference them, which is guaranteed by the
    // DropZendeskInstallations migration that already ran.
  }
}
