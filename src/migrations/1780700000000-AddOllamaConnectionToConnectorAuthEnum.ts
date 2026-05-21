import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 1 (standalone-component credential migration) — Ollama groundwork.
 *
 * Adds 'OLLAMA_CONNECTION' to the `connectors_authtype_enum` Postgres enum so
 * TypeORM can persist Connector + ConnectorInstance rows with the Ollama
 * authType. Unique among the supported authTypes in that the resolved
 * envelope has NO Vault payload — the sole "credential" is a non-secret
 * baseUrl on ConnectorInstance.metadata. The svc resolver short-circuits
 * before the SecretRef lookup for this authType.
 *
 * Idempotent (ADD VALUE IF NOT EXISTS). Down: see precedent
 * 1779900000002 — Postgres has no `ALTER TYPE … DROP VALUE`; rollback
 * requires dropping + recreating the enum type, only safe on a fresh dev DB.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-19-standalone-component-credential-ux-design.md
 */
export class AddOllamaConnectionToConnectorAuthEnum1780700000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'OLLAMA_CONNECTION'`);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`.
  }
}
