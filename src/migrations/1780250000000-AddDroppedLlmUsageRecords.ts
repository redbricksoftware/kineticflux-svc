import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDroppedLlmUsageRecords1780250000000 implements MigrationInterface {
  name = 'AddDroppedLlmUsageRecords1780250000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "dropped_llm_usage_records" (
        "id" uuid NOT NULL DEFAULT uuidv7(),
        "organizationId" uuid NOT NULL,
        "flowRunId" uuid NOT NULL,
        "vertexId" text NOT NULL,
        "componentType" text NOT NULL,
        "dropSeq" integer NOT NULL,
        "reason" text NOT NULL,
        "inputTokens" integer NOT NULL,
        "outputTokens" integer NOT NULL,
        "cacheCreationTokens" integer NOT NULL DEFAULT 0,
        "cacheReadTokens" integer NOT NULL DEFAULT 0,
        "durationSec" numeric,
        "characterCount" integer,
        "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL,
        "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "pk_dropped_llm_usage_records" PRIMARY KEY ("id"),
        CONSTRAINT "uq_dropped_llm_usage_run_vertex_seq" UNIQUE ("flowRunId", "vertexId", "dropSeq")
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "idx_dropped_llm_usage_org_occurred"
        ON "dropped_llm_usage_records" ("organizationId", "occurredAt")
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "dropped_llm_usage_records"`);
  }
}
