import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDroppedUsageRejectionSource1780300000000 implements MigrationInterface {
  name = 'AddDroppedUsageRejectionSource1780300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Discriminator; existing rows backfill to RUNNER_DROP via the column default.
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ADD COLUMN IF NOT EXISTS "source" text NOT NULL DEFAULT 'RUNNER_DROP'`);
    // Reject-path idempotency key (the usage idempotencyKey), full replayable body,
    // and replay-resolution stamps.
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ADD COLUMN IF NOT EXISTS "idempotencyKey" text`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ADD COLUMN IF NOT EXISTS "submissionBody" jsonb`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ADD COLUMN IF NOT EXISTS "resolvedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ADD COLUMN IF NOT EXISTS "resolvedUsageEventId" text`);
    // Reject rows carry neither a runner dropSeq nor a componentType.
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ALTER COLUMN "dropSeq" DROP NOT NULL`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ALTER COLUMN "componentType" DROP NOT NULL`);
    // Idempotent reject inserts: one row per rejected usage idempotencyKey. Partial
    // so it never collides with runner rows (which have NULL idempotencyKey) and
    // leaves the existing (flowRunId, vertexId, dropSeq) constraint untouched.
    await queryRunner.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS "uq_dropped_llm_usage_reject_idem"
        ON "dropped_llm_usage_records" ("idempotencyKey")
        WHERE "source" = 'TOKEN_SVC_REJECT'
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "uq_dropped_llm_usage_reject_idem"`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ALTER COLUMN "componentType" SET NOT NULL`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" ALTER COLUMN "dropSeq" SET NOT NULL`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" DROP COLUMN IF EXISTS "resolvedUsageEventId"`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" DROP COLUMN IF EXISTS "resolvedAt"`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" DROP COLUMN IF EXISTS "submissionBody"`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" DROP COLUMN IF EXISTS "idempotencyKey"`);
    await queryRunner.query(`ALTER TABLE "dropped_llm_usage_records" DROP COLUMN IF EXISTS "source"`);
  }
}
