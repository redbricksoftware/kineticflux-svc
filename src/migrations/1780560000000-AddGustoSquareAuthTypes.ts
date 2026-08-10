import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds GUSTO_OAUTH2 and SQUARE_OAUTH2 to the connectors_authtype_enum Postgres
 * type, alongside the shared-dto `ConnectorAuthTypeENUM` members the Gusto and
 * Square connectors introduce.
 *
 * TypeORM does NOT auto-sync a TS enum extension to Postgres — adding a value
 * to ConnectorAuthTypeENUM requires an explicit ALTER TYPE migration (memory:
 * postgres-enum-alter-type-migration; squashed-baseline-enum-drift). Without
 * one, a fresh `migration:run` deploy boots with an enum missing these values
 * and `ConnectorSeedService.onApplicationBootstrap` hard-fails on the first
 * connector whose authType is absent
 * (`invalid input value for enum connectors_authtype_enum: "GUSTO_OAUTH2"`),
 * so svc will not start. A dev DB built with `synchronize` hides this, which is
 * exactly why `scripts/check-enum-drift.mjs` fails CI on the gap.
 *
 * Both values use ADD VALUE IF NOT EXISTS so the migration is idempotent and
 * safe on a partially-applied or synchronize-built database.
 */
export class AddGustoSquareAuthTypes1780560000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const value of ['GUSTO_OAUTH2', 'SQUARE_OAUTH2']) {
      await queryRunner.query(`ALTER TYPE public.connectors_authtype_enum ADD VALUE IF NOT EXISTS '${value}';`);
    }
  }

  public down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres cannot remove individual enum values via ALTER TYPE DROP VALUE.
    // Roll back by reverting the application deploy (seed + connectors), not by
    // a down migration — see AddAdrollOneloginAuthTypes for the rationale.
    throw new Error('Down migration for AddGustoSquareAuthTypes is not supported. ' + 'Postgres does not allow removing individual enum values via ALTER TYPE. ' + 'To roll back, revert the application deploy instead.');
  }
}
