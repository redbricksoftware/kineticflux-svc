import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * R2: give the Run Audit per-vertex row an upsert key that survives nested loops.
 *
 * The key was (flowRunId, vertexId, iterationIndex), but the runner only ever put
 * the INNERMOST loop's index on the wire. Under an outer x inner loop, outer-0 /
 * inner-3 and outer-1 / inner-3 therefore produced the same triple and both svc
 * writers — the run-events consumer (`mapEventToUpsert`) and the payload-write
 * HTTP path (`upsertPayload`) — silently overwrote every outer iteration but one.
 *
 * `loopIterationPath` is the runner's `loopIterationPathOf` value: dot-separated
 * outer→inner indices ('2.0.7'), injective for arbitrary nesting depth. It
 * becomes the key discriminator; `iterationIndex` stays as web's display value
 * next to `iterationTotal`.
 *
 * BACKFILL: existing rows predate the field, so a run-events event for one of
 * them would derive a path ('3') that matches nothing and insert a duplicate.
 * Setting the path to `iterationIndex::text` reproduces exactly what both
 * writers derive for an old runner (no path on the wire → fall back to the
 * index), so old rows keep converging. Non-loop rows keep a NULL index and a
 * NULL path — the writers' NULL-safe predicates handle that pair.
 *
 * The UPDATE is deliberately in-place. `flow_run_vertex_results` carries a
 * STORED GENERATED column (`durationMs`), so any row-move / `INSERT … SELECT *`
 * rewrite would fail on the generated column; an in-place UPDATE never touches it.
 *
 * PARTITIONING: the table is `PARTITION BY RANGE ("createdAt")`. `ALTER TABLE …
 * ADD COLUMN` and `CREATE INDEX` (WITHOUT `ONLY`) on the parent both recurse to
 * every existing partition, and the partitioned index is auto-created on any
 * partition added later. `CONCURRENTLY` is not supported on a partitioned table,
 * which is fine pre-launch (no production data).
 */
export class AddFlowRunVertexResultLoopIterationPath1780400000000 implements MigrationInterface {
  name = 'AddFlowRunVertexResultLoopIterationPath1780400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "loopIterationPath" text`);
    await queryRunner.query(`UPDATE "flow_run_vertex_results" SET "loopIterationPath" = "iterationIndex"::text WHERE "iterationIndex" IS NOT NULL AND "loopIterationPath" IS NULL`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_flow_run_vertex_result_run_vertex_path" ON "flow_run_vertex_results" ("flowRunId", "vertexId", "loopIterationPath")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "idx_flow_run_vertex_result_run_vertex_path"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "loopIterationPath"`);
  }
}
