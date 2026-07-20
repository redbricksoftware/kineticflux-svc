import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One-time data heal for the iterationIndex NULL-vs-0 wire mismatch (VERTEXFIX).
 *
 * Before the fix, the runner sent `iterationIndex: 0` for non-loop vertices to
 * the vertex-payloads internal endpoint, while the run-events consumer keyed
 * non-loop rows with `iterationIndex = NULL`. `upsertPayload`'s equality-only
 * lookup therefore never matched the consumer's row and INSERTed a stub row
 * (`status = BUILDING`, `eventSeq = '0'`, `componentId = ''`, `iterationIndex = 0`,
 * carrying only the payloads) that the consumer could never merge. Every non-loop
 * vertex ended up with TWO rows; the run-inspect UI sometimes showed the stub.
 *
 * This migration collapses each such duplicate pair back to one row:
 *   1. Merge each stub's inputPayload/outputPayload onto its NULL-keyed sibling
 *      (same flowRunId+vertexId, `iterationIndex IS NULL`) — only where the
 *      sibling's own column is NULL — then
 *   2. DELETE the stubs that had a sibling, and
 *   3. Re-key any orphan stub (no NULL-keyed sibling) to `iterationIndex = NULL`
 *      so it becomes the awaiting-merge row the consumer will later fill in.
 *
 * Partitioned-table safe: `flow_run_vertex_results` is RANGE-partitioned on
 * `createdAt`, and `iterationIndex` is NOT the partition key — so re-keying it to
 * NULL is an in-place UPDATE (no cross-partition row move). No ON CONFLICT is
 * used (the triple has only a plain btree, no unique constraint). `durationMs`
 * is a GENERATED STORED column and is never written here.
 */
export class HealDuplicateVertexPayloadStubRows1780320000000 implements MigrationInterface {
  name = 'HealDuplicateVertexPayloadStubRows1780320000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Merge stub payloads onto the NULL-keyed sibling, per-column, only where
    //    the sibling's column is NULL (COALESCE keeps any value the sibling
    //    already has). The WHERE guard skips siblings that already carry both.
    await queryRunner.query(`
      UPDATE "flow_run_vertex_results" AS sib
      SET "inputPayload"  = COALESCE(sib."inputPayload",  stub."inputPayload"),
          "outputPayload" = COALESCE(sib."outputPayload", stub."outputPayload"),
          "updatedAt"     = NOW()
      FROM "flow_run_vertex_results" AS stub
      WHERE stub."eventSeq" = 0
        AND stub."componentId" = ''
        AND stub."status" = 'BUILDING'
        AND stub."iterationIndex" = 0
        AND sib."flowRunId" = stub."flowRunId"
        AND sib."vertexId"  = stub."vertexId"
        AND sib."iterationIndex" IS NULL
        AND (sib."inputPayload" IS NULL OR sib."outputPayload" IS NULL)
    `);

    // 2. DELETE stubs whose payloads have a NULL-keyed sibling to live on. The
    //    EXISTS check is independent of step 1's WHERE guard, so a stub whose
    //    sibling already had both payloads (skipped by step 1) is still removed.
    await queryRunner.query(`
      DELETE FROM "flow_run_vertex_results" AS stub
      WHERE stub."eventSeq" = 0
        AND stub."componentId" = ''
        AND stub."status" = 'BUILDING'
        AND stub."iterationIndex" = 0
        AND EXISTS (
          SELECT 1 FROM "flow_run_vertex_results" AS sib
          WHERE sib."flowRunId" = stub."flowRunId"
            AND sib."vertexId"  = stub."vertexId"
            AND sib."iterationIndex" IS NULL
        )
    `);

    // 3. Re-key orphan stubs (no NULL-keyed sibling) to iterationIndex = NULL so
    //    they become the awaiting-merge row. The NOT EXISTS guard ensures we
    //    never create a second NULL-keyed row for a (flowRunId, vertexId) — the
    //    key the consumer's NULL-safe lookup matches on. (`upsertPayload`
    //    de-dupes at (run, vertex, iterationIndex=0), so multiple orphan stubs
    //    for one vertex do not arise in practice.)
    await queryRunner.query(`
      UPDATE "flow_run_vertex_results" AS stub
      SET "iterationIndex" = NULL,
          "updatedAt" = NOW()
      WHERE stub."eventSeq" = 0
        AND stub."componentId" = ''
        AND stub."status" = 'BUILDING'
        AND stub."iterationIndex" = 0
        AND NOT EXISTS (
          SELECT 1 FROM "flow_run_vertex_results" AS sib
          WHERE sib."flowRunId" = stub."flowRunId"
            AND sib."vertexId"  = stub."vertexId"
            AND sib."iterationIndex" IS NULL
        )
    `);
  }

  public async down(): Promise<void> {
    // Non-reversible data heal: deleted stub rows and merged payloads cannot be
    // reconstructed. Migrations here are forward-only (see CLAUDE.md); down() is
    // an intentional no-op so `migration:revert` does not fail on this entry.
  }
}
