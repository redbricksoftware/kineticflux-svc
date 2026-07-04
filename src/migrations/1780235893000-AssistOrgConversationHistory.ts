import { MigrationInterface, QueryRunner } from 'typeorm';

export class AssistOrgConversationHistory1780235893000 implements MigrationInterface {
  name = 'AssistOrgConversationHistory1780235893000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD "title" character varying`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD "deletedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`DROP INDEX IF EXISTS "assist_conversations_active_org_per_user"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE UNIQUE INDEX "assist_conversations_active_org_per_user" ON "assist_conversations" ("organizationId","ownerUserId") WHERE kind = 'ORG' AND archived = false`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN "deletedAt"`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN "title"`);
  }
}
