import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddImpersonationSessionIdToPlatformEventLogs1780300000003 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "platform_event_logs"
      ADD COLUMN IF NOT EXISTS "impersonationSessionId" uuid NULL
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_pel_impersonation_session"
        ON "platform_event_logs" ("impersonationSessionId")
        WHERE "impersonationSessionId" IS NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_pel_impersonation_session"`);
    await queryRunner.query(`ALTER TABLE "platform_event_logs" DROP COLUMN IF EXISTS "impersonationSessionId"`);
  }
}
