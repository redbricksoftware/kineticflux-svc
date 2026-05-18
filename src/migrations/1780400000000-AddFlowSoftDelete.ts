import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds soft-delete columns to the `flows` table:
 *   - `deletedAt`        timestamptz NULL — set when a flow is soft-deleted
 *   - `deletedByUserId`  uuid NULL        — FK to users.userId (SET NULL on user delete)
 *
 * An index on `deletedAt` is added so the common query pattern
 * `WHERE "deletedAt" IS NULL` benefits from an index scan on large tables.
 */
export class AddFlowSoftDelete1780400000000 implements MigrationInterface {
  name = 'AddFlowSoftDelete1780400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "flows"
        ADD COLUMN "deletedAt" timestamptz NULL,
        ADD COLUMN "deletedByUserId" uuid NULL
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_flows_deletedAt" ON "flows" ("deletedAt")
    `);
    await queryRunner.query(`
      ALTER TABLE "flows"
        ADD CONSTRAINT "FK_flows_deletedByUserId"
        FOREIGN KEY ("deletedByUserId") REFERENCES "users"("userId")
        ON DELETE SET NULL ON UPDATE NO ACTION
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flows" DROP CONSTRAINT "FK_flows_deletedByUserId"`);
    await queryRunner.query(`DROP INDEX "IDX_flows_deletedAt"`);
    await queryRunner.query(`ALTER TABLE "flows" DROP COLUMN "deletedByUserId", DROP COLUMN "deletedAt"`);
  }
}
