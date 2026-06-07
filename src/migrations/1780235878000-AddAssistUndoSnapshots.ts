import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAssistUndoSnapshots1780235878000 implements MigrationInterface {
  name = 'AddAssistUndoSnapshots1780235878000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "assist_undo_snapshots" (
        "conversationId" uuid NOT NULL,
        "organizationId" uuid NOT NULL,
        "flowId" uuid NOT NULL,
        "messageId" uuid NOT NULL,
        "preGraph" jsonb NOT NULL,
        "postGraphHash" text NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_assist_undo_snapshots" PRIMARY KEY ("conversationId"),
        CONSTRAINT "fk_assist_undo_snapshots_conversation"
          FOREIGN KEY ("conversationId")
          REFERENCES "assist_conversations"("id")
          ON DELETE CASCADE
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "assist_undo_snapshots"`);
  }
}
