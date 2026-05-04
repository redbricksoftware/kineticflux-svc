import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateAssistTables1777908772393 implements MigrationInterface {
  name = 'CreateAssistTables1777908772393';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TYPE assist_message_role AS ENUM ('USER', 'ASSISTANT', 'TOOL', 'SYSTEM');
    `);

    await queryRunner.query(`
      CREATE TABLE assist_conversation (
        id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        "organizationId"    UUID NOT NULL,
        "flowId"            UUID NOT NULL,
        "createdByUserId"   UUID NOT NULL,
        greeted             BOOLEAN NOT NULL DEFAULT FALSE,
        archived            BOOLEAN NOT NULL DEFAULT FALSE,
        "createdAt"         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
        "updatedAt"         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE UNIQUE INDEX assist_conversation_active_per_flow
        ON assist_conversation ("organizationId", "flowId")
        WHERE archived = FALSE;
    `);

    await queryRunner.query(`
      CREATE TABLE assist_message (
        id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
        "conversationId"    UUID NOT NULL REFERENCES assist_conversation(id) ON DELETE CASCADE,
        "organizationId"    UUID NOT NULL,
        role                assist_message_role NOT NULL,
        blocks              JSONB NOT NULL,
        "inputTokens"       INTEGER,
        "outputTokens"      INTEGER,
        "costUsd"           NUMERIC(12, 6),
        "modelId"           TEXT,
        "createdAt"         TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
      );
    `);

    await queryRunner.query(`
      CREATE INDEX assist_message_by_conversation
        ON assist_message ("conversationId", "createdAt");
    `);

    await queryRunner.query(`ALTER TABLE "assist_conversation" ADD CONSTRAINT "FK_assist_conversation_organizationId" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE NO ACTION ON UPDATE NO ACTION;`);
    await queryRunner.query(`ALTER TABLE "assist_conversation" ADD CONSTRAINT "FK_assist_conversation_flowId" FOREIGN KEY ("flowId") REFERENCES "Flows"("flowId") ON DELETE CASCADE ON UPDATE NO ACTION;`);
    await queryRunner.query(`ALTER TABLE "assist_conversation" ADD CONSTRAINT "FK_assist_conversation_createdByUserId" FOREIGN KEY ("createdByUserId") REFERENCES "Users"("userId") ON DELETE NO ACTION ON UPDATE NO ACTION;`);
    await queryRunner.query(`ALTER TABLE "assist_message" ADD CONSTRAINT "FK_assist_message_organizationId" FOREIGN KEY ("organizationId") REFERENCES "Organizations"("organizationId") ON DELETE NO ACTION ON UPDATE NO ACTION;`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "assist_message" DROP CONSTRAINT IF EXISTS "FK_assist_message_organizationId";`);
    await queryRunner.query(`ALTER TABLE "assist_conversation" DROP CONSTRAINT IF EXISTS "FK_assist_conversation_createdByUserId";`);
    await queryRunner.query(`ALTER TABLE "assist_conversation" DROP CONSTRAINT IF EXISTS "FK_assist_conversation_flowId";`);
    await queryRunner.query(`ALTER TABLE "assist_conversation" DROP CONSTRAINT IF EXISTS "FK_assist_conversation_organizationId";`);
    await queryRunner.query(`DROP INDEX IF EXISTS assist_message_by_conversation;`);
    await queryRunner.query(`DROP TABLE IF EXISTS assist_message;`);
    await queryRunner.query(`DROP INDEX IF EXISTS assist_conversation_active_per_flow;`);
    await queryRunner.query(`DROP TABLE IF EXISTS assist_conversation;`);
    await queryRunner.query(`DROP TYPE IF EXISTS assist_message_role;`);
  }
}
