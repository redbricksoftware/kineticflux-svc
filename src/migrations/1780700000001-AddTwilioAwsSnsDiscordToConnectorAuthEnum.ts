import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 3 (standalone-component credential migration) — messaging-class
 * envelope arms.
 *
 * TypeScript-side adds `TWILIO`, `AWS_SNS`, and `DISCORD_WEBHOOK` to
 * ConnectorAuthTypeENUM (`shared-dto/src/shared/enums/connectorAuthType.enum.ts`).
 * Postgres `connectors_authtype_enum` does not auto-track TS additions, so
 * `ALTER TYPE ... ADD VALUE` is required before any connector row carries
 * one of the new values (the connectorSeed service seeds rows with these
 * authTypes on first boot after this migration runs).
 *
 * Pattern mirrors `1780700000000-AddOllamaConnectionToConnectorAuthEnum.ts`.
 *
 * NOT wrappable in a transaction (Postgres rejects ALTER TYPE inside a
 * surrounding tx). TypeORM detects the absence of `await runner.startTransaction()`
 * here and runs it outside its enclosing tx.
 */
export class AddTwilioAwsSnsDiscordToConnectorAuthEnum1780700000001 implements MigrationInterface {
  name = 'AddTwilioAwsSnsDiscordToConnectorAuthEnum1780700000001';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'TWILIO'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'AWS_SNS'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'DISCORD_WEBHOOK'`);

    // The instances/instances_authtype enum doesn't exist as a separate type
    // in all environments; the connector_instances.auth_type column re-uses
    // connectors_authtype_enum. If that ever diverges, add the parallel ALTER
    // here. As of 1780700000000 the enums are unified.
  }

  async down(): Promise<void> {
    // Postgres has no DROP VALUE for enums; rolling back would require
    // (1) checking no row uses the value, (2) renaming the old type aside,
    // (3) creating a new type without the value, (4) swapping the column.
    // For a forward-only schema this is intentionally no-op.
  }
}
