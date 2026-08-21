import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds MONDAY_OAUTH2 to the connectors_authtype_enum Postgres type, alongside
 * the shared-dto `ConnectorAuthTypeENUM` member the monday OAuth-App credential
 * introduces.
 *
 * TypeORM does NOT auto-sync a TS enum extension to Postgres — adding a value
 * to ConnectorAuthTypeENUM requires an explicit ALTER TYPE migration (memory:
 * postgres-enum-alter-type-migration; squashed-baseline-enum-drift). Without
 * one, a fresh `migration:run` deploy boots with an enum missing the value and
 * `ConnectorSeedService.onApplicationBootstrap` hard-fails when it seeds the
 * monday connector, whose `allowedAuthTypes` now includes MONDAY_OAUTH2
 * (`invalid input value for enum connectors_authtype_enum: "MONDAY_OAUTH2"`),
 * so svc will not start. A dev DB built with `synchronize` hides this, which is
 * exactly why `scripts/check-enum-drift.mjs` fails CI on the gap.
 *
 * ADD VALUE IF NOT EXISTS keeps the migration idempotent and safe on a
 * partially-applied or synchronize-built database.
 */
export class AddMondayOauth2AuthType1781210000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE public.connectors_authtype_enum ADD VALUE IF NOT EXISTS 'MONDAY_OAUTH2';`);
  }

  public down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres cannot remove individual enum values via ALTER TYPE DROP VALUE.
    // Roll back by reverting the application deploy (seed + connectors), not by
    // a down migration — see AddGustoSquareAuthTypes for the rationale.
    throw new Error('Down migration for AddMondayOauth2AuthType is not supported. ' + 'Postgres does not allow removing individual enum values via ALTER TYPE. ' + 'To roll back, revert the application deploy instead.');
  }
}
