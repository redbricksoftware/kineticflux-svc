import { MigrationInterface, QueryRunner } from 'typeorm';

/** Per-org platform-admin-controlled minimum schedule interval; default 900s (15 min). */
export class AddOrgMinScheduleInterval1780235883000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "organizations" ADD COLUMN IF NOT EXISTS "runsMinScheduleIntervalSeconds" integer NOT NULL DEFAULT 900`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "organizations" DROP COLUMN IF EXISTS "runsMinScheduleIntervalSeconds"`);
  }
}
