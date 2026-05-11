import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds three enum values that shipped in shared-dto without a matching migration:
 *
 *   connectors_category_enum  ← 'STORAGE'      (shared-dto commit 2e63853)
 *   connectors_authtype_enum  ← 'SFTP'         (shared-dto commit 4e61966)
 *   connectors_authtype_enum  ← 'S3_ACCESS_KEY' (shared-dto commit d06bf5a / svc seed)
 *
 * Without this migration every developer whose local DB was created before
 * those shared-dto commits has a divergent enum, causing INSERT / TypeORM
 * enum-sync errors at boot (ConnectorSeedService.onApplicationBootstrap).
 *
 * Idempotency: Postgres `ALTER TYPE … ADD VALUE IF NOT EXISTS` is natively
 * idempotent (Postgres 9.6+). Running this migration on a DB that already
 * has these values is a no-op.
 *
 * Down: Postgres cannot drop individual enum values (`ALTER TYPE … DROP VALUE`
 * does not exist). The down() is therefore a deliberate no-op with a comment
 * explaining why. Revert by reverting the shared-dto changes and re-creating
 * the DB from scratch in development.
 */
export class AddStorageAndSftpToConnectorEnums1779400000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // Add 'STORAGE' to the category enum if not already present.
    await queryRunner.query(
      `ALTER TYPE "public"."connectors_category_enum" ADD VALUE IF NOT EXISTS 'STORAGE'`,
    );

    // Add 'SFTP' to the authtype enum if not already present.
    await queryRunner.query(
      `ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'SFTP'`,
    );

    // Add 'S3_ACCESS_KEY' to the authtype enum if not already present.
    await queryRunner.query(
      `ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'S3_ACCESS_KEY'`,
    );
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`.
    // To roll back: drop and re-create the enum types with their original
    // value sets, then rebuild all columns that depend on them. In practice
    // this is only safe on a fresh dev DB — do not attempt on production.
    // See: https://www.postgresql.org/docs/current/sql-altertype.html
  }
}
