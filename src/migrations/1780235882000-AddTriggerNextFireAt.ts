import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * SCHEDULE triggers: add `triggers.nextFireAt` (the per-fire lease) + a partial
 * index for the poller due-query. Additive + nullable: non-SCHEDULE rows keep NULL.
 */
export class AddTriggerNextFireAt1780235882000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "triggers" ADD COLUMN IF NOT EXISTS "nextFireAt" timestamptz`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IX_triggers_kind_enabled_nextfire" ON "triggers" ("kind", "enabled", "nextFireAt") WHERE "kind" = 'SCHEDULE'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IX_triggers_kind_enabled_nextfire"`);
    await queryRunner.query(`ALTER TABLE "triggers" DROP COLUMN IF EXISTS "nextFireAt"`);
  }
}
