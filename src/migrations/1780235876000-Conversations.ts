import { MigrationInterface, QueryRunner } from 'typeorm';

export class Conversations1780235876000 implements MigrationInterface {
  name = 'Conversations1780235876000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── enum types ──
    await queryRunner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'channel_kind_enum') THEN CREATE TYPE "public"."channel_kind_enum" AS ENUM ('SLACK','DISCORD','TELEGRAM','HTTP'); END IF; END $$;`);
    await queryRunner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'conversation_role_enum') THEN CREATE TYPE "public"."conversation_role_enum" AS ENUM ('USER','ASSISTANT','SYSTEM'); END IF; END $$;`);
    await queryRunner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'principal_type_enum') THEN CREATE TYPE "public"."principal_type_enum" AS ENUM ('SLACK_USER','KF_USER','EXTERNAL'); END IF; END $$;`);

    // ── conversations ──
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "conversations" (
        "conversationId" uuid PRIMARY KEY DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "flowId" uuid NOT NULL,
        "sessionId" text NOT NULL,
        "channelKind" "public"."channel_kind_enum" NOT NULL,
        "channelRef" jsonb NOT NULL DEFAULT '{}',
        "summary" text,
        "summarizedThroughSeq" integer NOT NULL DEFAULT 0,
        "lastMessageAt" TIMESTAMP WITH TIME ZONE,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "uq_conversation_org_flow_session" UNIQUE ("organizationId","flowId","sessionId")
      )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_conversations_org_session" ON "conversations" ("organizationId","sessionId")`);

    // ── conversation_messages ──
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "conversation_messages" (
        "conversationMessageId" uuid PRIMARY KEY DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "conversationId" uuid NOT NULL REFERENCES "conversations"("conversationId") ON DELETE CASCADE,
        "flowRunId" uuid,
        "seq" integer NOT NULL,
        "role" "public"."conversation_role_enum" NOT NULL,
        "senderName" text,
        "senderPrincipalId" text,
        "senderPrincipalType" "public"."principal_type_enum",
        "text" text NOT NULL,
        "contentBlocks" jsonb,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_conversation_messages_convo_seq" ON "conversation_messages" ("conversationId","seq")`);

    // ── flow_runs chat columns ──
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "sessionId" text`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "conversationId" uuid`);
    await queryRunner.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "principalId" text`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "ix_flow_runs_sessionId" ON "flow_runs" ("sessionId")`);

    // ── slack event dedup ──
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "slack_processed_events" (
        "eventId" text PRIMARY KEY,
        "processedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
      )`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "slack_processed_events"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "ix_flow_runs_sessionId"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "principalId"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "conversationId"`);
    await queryRunner.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "sessionId"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "conversation_messages"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "conversations"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."principal_type_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."conversation_role_enum"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."channel_kind_enum"`);
  }
}
