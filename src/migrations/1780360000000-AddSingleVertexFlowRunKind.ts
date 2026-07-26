import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds 'SINGLE_VERTEX' to the flow_run_kind_enum Postgres type.
 *
 * Backs the editor's "test this node" endpoint
 * (`POST /flows/:flowId/vertices/:vertexId/runs`), which stopped executing
 * components inside the svc process and now enqueues a run for the worker like
 * every other trigger (decision D1). The new kind distinguishes it from
 * PARTIAL: PARTIAL executes the target's whole upstream cone, SINGLE_VERTEX
 * executes exactly the target vertex seeded from caller-supplied inputs.
 *
 * The distinction is load-bearing beyond bookkeeping — `previewReuse` excludes
 * SINGLE_VERTEX runs from the partial-run reuse candidate set, because their
 * outputs came from hand-typed editor inputs rather than a real upstream.
 *
 * Enum value removal is unsafe in Postgres (requires recreating the type and
 * all dependent objects) so the down() is intentionally a no-op.
 */
export class AddSingleVertexFlowRunKind1780360000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."flow_run_kind_enum" ADD VALUE IF NOT EXISTS 'SINGLE_VERTEX'`);
  }

  public async down(): Promise<void> {
    // enum value removal is unsafe; no-op
  }
}
