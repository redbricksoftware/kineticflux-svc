import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds MONGODB_CONNECTION_STRING and WOOCOMMERCE_API_KEY to the
 * connectors_authtype_enum Postgres type.
 *
 * TypeORM does NOT auto-sync TS enum extensions to Postgres — adding a value to
 * ConnectorAuthTypeENUM requires a manual ALTER TYPE migration (memory:
 * postgres-enum-alter-type-migration-required-on-ts-enum-extension).
 *
 * Both new enum values are ADD VALUE IF NOT EXISTS so the migration is safe to
 * re-run and handles partially-applied states (e.g. from a failed migration or
 * a partially-applied schema from a prior synchronize run).
 *
 * The connectorSeed.service.ts upsert will update any existing mongodb/woocommerce
 * Connector rows on the next boot; existing ConnectorInstance rows previously
 * seeded with API_KEY will need to be re-created with the new authType via the
 * credential wizard (they will fail validation until reconnected, which is the
 * correct UX for this kind of breaking change).
 *
 * Audit ref: 2026-05-29-runner-connectors-security.md [CRITICAL]
 */
export class AddMongoDbAndWoocommerceAuthTypes1780094969135 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TYPE public.connectors_authtype_enum
        ADD VALUE IF NOT EXISTS 'MONGODB_CONNECTION_STRING';
    `);
    await queryRunner.query(`
      ALTER TYPE public.connectors_authtype_enum
        ADD VALUE IF NOT EXISTS 'WOOCOMMERCE_API_KEY';
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support removing individual enum values via ALTER TYPE DROP VALUE.
    // To roll back: delete any Connector/ConnectorInstance rows using these values,
    // then recreate the enum type from scratch via a sequence of:
    //   ALTER TABLE connectors ALTER COLUMN "authType" TYPE text;
    //   DROP TYPE public.connectors_authtype_enum;
    //   CREATE TYPE public.connectors_authtype_enum AS ENUM (...old values...);
    //   ALTER TABLE connectors ALTER COLUMN "authType" TYPE public.connectors_authtype_enum USING ...;
    // This is impractical in practice; rollback should be handled at the application
    // layer by reverting the seed + deploy instead of running the down migration.
    throw new Error(
      'Down migration for AddMongoDbAndWoocommerceAuthTypes is not supported. ' +
        'Postgres does not allow removing individual enum values via ALTER TYPE. ' +
        'To roll back, revert the application deploy instead.',
    );
  }
}
