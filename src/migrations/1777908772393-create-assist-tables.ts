import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateAssistTables1777908772393 implements MigrationInterface {
  name = 'CreateAssistTables1777908772393';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TYPE assist_message_role AS ENUM ('USER', 'ASSISTANT', 'TOOL', 'SYSTEM');
    `);

    await queryRunner.query(`
      CREATE TABLE assist_conversation (
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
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
        id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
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
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS assist_message_by_conversation;`);
    await queryRunner.query(`DROP TABLE IF EXISTS assist_message;`);
    await queryRunner.query(`DROP INDEX IF EXISTS assist_conversation_active_per_flow;`);
    await queryRunner.query(`DROP TABLE IF EXISTS assist_conversation;`);
    await queryRunner.query(`DROP TYPE IF EXISTS assist_message_role;`);
  }
}
