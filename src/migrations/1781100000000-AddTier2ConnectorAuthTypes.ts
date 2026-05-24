import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds Tier-2 connector auth type values to connectors_authtype_enum.
 *
 * These values back the ConnectorAuthTypeENUM variants added in shared-dto
 * for the Tier-2 connector batch (GCS, GitHub, M365, SQS, Kafka, Pub/Sub,
 * BigQuery, Snowflake, Databricks).
 *
 * ALTER TYPE … ADD VALUE cannot run inside a transaction, so this migration
 * sets `transaction = false`.
 */
export class AddTier2ConnectorAuthTypes1781100000000 implements MigrationInterface {
  name = 'AddTier2ConnectorAuthTypes1781100000000';

  // ALTER TYPE … ADD VALUE must run outside a transaction.
  transaction = false;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Google service account — GCS, future Pub/Sub, BigQuery
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'GOOGLE_SERVICE_ACCOUNT'`);
    // AWS access key — SQS (distinct from S3_ACCESS_KEY which requires a bucket)
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'AWS_ACCESS_KEY'`);
    // Databricks personal access token
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'DATABRICKS_PAT'`);
    // GitHub App + PAT
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'GITHUB_APP'`);
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'GITHUB_PAT'`);
    // Kafka SASL
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'KAFKA_SASL'`);
    // Microsoft OAuth2 — M365, Teams, Outlook
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'MICROSOFT_OAUTH2'`);
    // Snowflake key-pair + password auth
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'SNOWFLAKE_KEYPAIR'`);
    await queryRunner.query(`ALTER TYPE "connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'SNOWFLAKE_PASSWORD'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support removing enum values. No-op down.
    // If rollback is required, drop the type and recreate it without these
    // values — only safe if no rows reference them.
  }
}
