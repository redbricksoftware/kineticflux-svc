import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Database-class envelope arms — Postgres / MySQL / MSSQL userpass.
 *
 * TypeScript-side adds `POSTGRES_USERPASS`, `MYSQL_USERPASS`, and
 * `MSSQL_USERPASS` to ConnectorAuthTypeENUM (commit 4bdbf42 shipped the TS
 * + connectorSeed entries but the matching ALTER TYPE migration was
 * missed — boot then fails on connector seed with
 * `invalid input value for enum connectors_authtype_enum: "POSTGRES_USERPASS"`).
 *
 * Pattern mirrors `1780700000002-AddSendgridSmtpToConnectorAuthEnum.ts`.
 *
 * NOT wrappable in a transaction (Postgres rejects ALTER TYPE inside a
 * surrounding tx). TypeORM detects the absence of `await runner.startTransaction()`
 * here and runs it outside its enclosing tx.
 */
export class AddDatabaseUserpassToConnectorAuthEnum1780900000000 implements MigrationInterface {
  name = 'AddDatabaseUserpassToConnectorAuthEnum1780900000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'POSTGRES_USERPASS'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'MYSQL_USERPASS'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'MSSQL_USERPASS'`);
  }

  async down(): Promise<void> {
    // Postgres has no DROP VALUE for enums; forward-only.
  }
}
