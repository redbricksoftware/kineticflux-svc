import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddFlowRunKindAndTargetVertexId1777862411187 implements MigrationInterface {
  name = 'AddFlowRunKindAndTargetVertexId1777862411187';

  async up(queryRunner: QueryRunner): Promise<void> {
    // Use varchar (not Postgres enum) so adding new kind values later
    // (SCHEDULED, WEBHOOK, ...) is a no-op data migration.
    await queryRunner.query(`
      ALTER TABLE "FlowRuns"
        ADD COLUMN "kind" varchar(16) NOT NULL DEFAULT 'FULL',
        ADD COLUMN "targetVertexId" text NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "FlowRuns"
        ADD CONSTRAINT "FlowRuns_kind_targetVertexId_check"
        CHECK (
          ("kind" = 'FULL' AND "targetVertexId" IS NULL)
          OR ("kind" = 'PARTIAL' AND "targetVertexId" IS NOT NULL)
        )
    `);
    // Used by Phase 2 reuse-eligibility lookups; harmless to add now.
    await queryRunner.query(`
      CREATE INDEX "FlowRuns_flowId_status_enqueuedAt_idx"
        ON "FlowRuns" ("flowId", "status", "enqueuedAt" DESC)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "FlowRuns_flowId_status_enqueuedAt_idx"`);
    await queryRunner.query(`ALTER TABLE "FlowRuns" DROP CONSTRAINT IF EXISTS "FlowRuns_kind_targetVertexId_check"`);
    await queryRunner.query(`ALTER TABLE "FlowRuns" DROP COLUMN IF EXISTS "targetVertexId"`);
    await queryRunner.query(`ALTER TABLE "FlowRuns" DROP COLUMN IF EXISTS "kind"`);
  }
}
