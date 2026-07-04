import { MigrationInterface, QueryRunner } from 'typeorm';

export class AssistOrgConversationHistory1780235893000 implements MigrationInterface {
  name = 'AssistOrgConversationHistory1780235893000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD "title" character varying`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" ADD "deletedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`DROP INDEX IF EXISTS "assist_conversations_active_org_per_user"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // NOTE: this recreates the one-active-ORG-conversation-per-user constraint
    // this migration's `up()` dropped. It will FAIL if any user already has 2+
    // active (non-archived) ORG conversations by the time `down()` runs — which
    // is expected once the multi-conversation history feature is in use.
    // Pre-launch, no prod data exists yet, so this is acceptable as-is.
    await queryRunner.query(`CREATE UNIQUE INDEX "assist_conversations_active_org_per_user" ON "assist_conversations" ("organizationId","ownerUserId") WHERE kind = 'ORG' AND archived = false`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN "deletedAt"`);
    await queryRunner.query(`ALTER TABLE "assist_conversations" DROP COLUMN "title"`);
  }
}
