import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 4 (standalone-component credential migration) — email-class
 * envelope arms.
 *
 * TypeScript-side adds `SENDGRID_API_KEY` and `SMTP` to
 * ConnectorAuthTypeENUM (`shared-dto/src/shared/enums/connectorAuthType.enum.ts`).
 * Postgres `connectors_authtype_enum` does not auto-track TS additions, so
 * `ALTER TYPE ... ADD VALUE` is required before any connector row carries
 * one of the new values (the connectorSeed service seeds rows with these
 * authTypes on first boot after this migration runs).
 *
 * Pattern mirrors `1780700000001-AddTwilioAwsSnsDiscordToConnectorAuthEnum.ts`.
 *
 * NOT wrappable in a transaction (Postgres rejects ALTER TYPE inside a
 * surrounding tx). TypeORM detects the absence of `await runner.startTransaction()`
 * here and runs it outside its enclosing tx.
 */
export class AddSendgridSmtpToConnectorAuthEnum1780700000002 implements MigrationInterface {
  name = 'AddSendgridSmtpToConnectorAuthEnum1780700000002';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'SENDGRID_API_KEY'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'SMTP'`);

    // The connector_instances.auth_type column re-uses connectors_authtype_enum.
    // If that ever diverges into a separate type, add the parallel ALTER here.
    // As of 1780700000001 the enums are unified.
  }

  async down(): Promise<void> {
    // Postgres has no DROP VALUE for enums; rolling back would require
    // (1) checking no row uses the value, (2) renaming the old type aside,
    // (3) creating a new type without the value, (4) swapping the column.
    // For a forward-only schema this is intentionally no-op.
  }
}
