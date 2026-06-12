import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-03-F3: Enforce singleton semantics for assist_platform_configs at the
 * DB level.  The table has only a PK column as a uniqueness constraint, so two
 * concurrent first-time PATCH requests can both observe no existing row (via
 * the read replica) and both INSERT, producing two config rows that resolve
 * non-deterministically.
 *
 * A WHERE-TRUE partial unique index on a constant expression enforces at most
 * one row in the table without requiring a sentinel/fixed-PK column.
 * INSERT of a second row will violate the index and throw 23505.
 */
export class AssistPlatformConfigSingletonIndex1780235889000 implements MigrationInterface {
  name = 'AssistPlatformConfigSingletonIndex1780235889000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "uq_assist_platform_configs_singleton"
       ON "assist_platform_configs" ((true))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "uq_assist_platform_configs_singleton"`);
  }
}
