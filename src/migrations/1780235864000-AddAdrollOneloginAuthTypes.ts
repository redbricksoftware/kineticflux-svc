import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds ADROLL_OAUTH2 and ONELOGIN_OAUTH2 to the connectors_authtype_enum
 * Postgres type. These two values landed in shared-dto's ConnectorAuthTypeENUM
 * after AddRecentConnectorAuthTypes but were never given an ALTER TYPE migration,
 * so a fresh `migration:run` deploy boots with a 67-value enum while shared-dto
 * declares 69, and ConnectorSeedService.onApplicationBootstrap hard-fails on the
 * first connector whose authType is missing
 * (`invalid input value for enum connectors_authtype_enum: "ADROLL_OAUTH2"`),
 * so svc won't start. The dev DB hides this because it was built with synchronize.
 *
 * TypeORM does NOT auto-sync TS enum extensions to Postgres — adding a value to
 * ConnectorAuthTypeENUM requires a manual ALTER TYPE migration (memory:
 * postgres-enum-alter-type-migration; squashed-baseline-enum-drift). The
 * scripts/check-enum-drift.mjs guard fails CI on any such gap so future
 * connector PRs can't reintroduce it.
 *
 * Both values are ADD VALUE IF NOT EXISTS so the migration is idempotent and
 * safe on partially-applied / synchronize-built databases.
 */
export class AddAdrollOneloginAuthTypes1780235864000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const value of ['ADROLL_OAUTH2', 'ONELOGIN_OAUTH2']) {
      await queryRunner.query(`ALTER TYPE public.connectors_authtype_enum ADD VALUE IF NOT EXISTS '${value}';`);
    }
  }

  public down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres cannot remove individual enum values via ALTER TYPE DROP VALUE.
    // Roll back by reverting the application deploy (seed + connectors), not by
    // a down migration — see AddMongoDbAndWoocommerceAuthTypes for the rationale.
    throw new Error('Down migration for AddAdrollOneloginAuthTypes is not supported. ' + 'Postgres does not allow removing individual enum values via ALTER TYPE. ' + 'To roll back, revert the application deploy instead.');
  }
}
