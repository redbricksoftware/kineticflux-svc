import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAssistOrgAutonomyCaps1780235881000 implements MigrationInterface {
  name = 'AddAssistOrgAutonomyCaps1780235881000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_org_configs" ADD COLUMN "autonomyMaxSelfDrivenRuns" integer`);
    await queryRunner.query(`ALTER TABLE "assist_org_configs" ADD COLUMN "autonomyMaxLoopWallClockMs" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_org_configs" DROP COLUMN "autonomyMaxLoopWallClockMs"`);
    await queryRunner.query(`ALTER TABLE "assist_org_configs" DROP COLUMN "autonomyMaxSelfDrivenRuns"`);
  }
}
