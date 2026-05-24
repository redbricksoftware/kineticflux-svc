import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddLoopIterationFieldsToVertexResults1781000000005 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN "loopVertexId" text`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN "iterationIndex" integer`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN "iterationTotal" integer`);

    // Drop old constraint keyed on (flowRunId, vertexId) — one row per vertex.
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP CONSTRAINT IF EXISTS "uq_flow_run_vertex_result_run_vertex"`);

    // Replace with a unique index that uses NULLS NOT DISTINCT so that two rows
    // with the same (flowRunId, vertexId) and iterationIndex = NULL are still
    // treated as duplicates (i.e. non-loop vertices keep their one-row invariant).
    await queryRunner.query(`
      CREATE UNIQUE INDEX "uq_flow_run_vertex_result_run_vertex_iter"
      ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex") NULLS NOT DISTINCT
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "uq_flow_run_vertex_result_run_vertex_iter"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "iterationTotal"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "iterationIndex"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "loopVertexId"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD CONSTRAINT "uq_flow_run_vertex_result_run_vertex" UNIQUE ("flowRunId", "vertexId")`);
  }
}
