import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAssistOrgAutonomyCaps1780235881000 implements MigrationInterface {
  name = 'AddAssistOrgAutonomyCaps1780235881000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // svc-21-F4: use IF NOT EXISTS for forward idempotency, matching the other
    // recent Assist migrations (1780235879000-AddAssistConversationSummary,
    // 1780235876000-Conversations).
    await queryRunner.query(`ALTER TABLE "assist_org_configs" ADD COLUMN IF NOT EXISTS "autonomyMaxSelfDrivenRuns" integer`);
    await queryRunner.query(`ALTER TABLE "assist_org_configs" ADD COLUMN IF NOT EXISTS "autonomyMaxLoopWallClockMs" integer`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_org_configs" DROP COLUMN "autonomyMaxLoopWallClockMs"`);
    await queryRunner.query(`ALTER TABLE "assist_org_configs" DROP COLUMN "autonomyMaxSelfDrivenRuns"`);
  }
}
