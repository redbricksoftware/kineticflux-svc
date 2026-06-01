import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds the connector auth types introduced after the squashed baseline /
 * AddMongoDbAndWoocommerceAuthTypes but never given an ALTER TYPE migration:
 *   ANAPLAN_BASIC, DOMO_OAUTH2, LDAP_BIND, SUGARCRM_OAUTH2, ZOOMINFO_PKI.
 *
 * TypeORM does NOT auto-sync TS enum extensions to Postgres — adding a value to
 * ConnectorAuthTypeENUM requires a manual ALTER TYPE migration (memory:
 * postgres-enum-alter-type-migration; squashed-baseline-enum-drift). Without
 * these, a fresh `migration:run` deploy boots with a 62-value enum while
 * shared-dto declares 67, and ConnectorSeedService.onApplicationBootstrap
 * hard-fails on the first connector whose authType is missing
 * (`invalid input value for enum connectors_authtype_enum: "DOMO_OAUTH2"`),
 * so svc won't start. The dev DB hides this because it was built with
 * synchronize. The scripts/check-enum-drift.mjs guard now fails CI on any such
 * gap so future connector PRs can't reintroduce it.
 *
 * All values are ADD VALUE IF NOT EXISTS so the migration is idempotent and
 * safe on partially-applied / synchronize-built databases.
 */
export class AddRecentConnectorAuthTypes1780235863000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const value of ['ANAPLAN_BASIC', 'DOMO_OAUTH2', 'LDAP_BIND', 'SUGARCRM_OAUTH2', 'ZOOMINFO_PKI']) {
      await queryRunner.query(`ALTER TYPE public.connectors_authtype_enum ADD VALUE IF NOT EXISTS '${value}';`);
    }
  }

  public down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres cannot remove individual enum values via ALTER TYPE DROP VALUE.
    // Roll back by reverting the application deploy (seed + connectors), not by
    // a down migration — see AddMongoDbAndWoocommerceAuthTypes for the rationale.
    throw new Error('Down migration for AddRecentConnectorAuthTypes is not supported. ' + 'Postgres does not allow removing individual enum values via ALTER TYPE. ' + 'To roll back, revert the application deploy instead.');
  }
}
