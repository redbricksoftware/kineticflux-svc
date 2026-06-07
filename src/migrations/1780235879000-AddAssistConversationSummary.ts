import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAssistConversationSummary1780235879000 implements MigrationInterface {
  name = 'AddAssistConversationSummary1780235879000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD COLUMN IF NOT EXISTS "summary" text`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD COLUMN IF NOT EXISTS "summarizedThroughMessageId" uuid`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD COLUMN IF NOT EXISTS "summaryUpdatedAt" TIMESTAMP WITH TIME ZONE`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN IF EXISTS "summaryUpdatedAt"`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN IF EXISTS "summarizedThroughMessageId"`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN IF EXISTS "summary"`);
  }
}
