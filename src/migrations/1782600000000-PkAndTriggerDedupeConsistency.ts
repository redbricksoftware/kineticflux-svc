import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * PK-default consistency + Trigger natural-key soft-delete dedupe. Pairs with
 * the Foundation entity changes that standardized PK strategy onto uuidv7.
 *
 * prod-review-2026-05-28.md:
 *   - MEDIUM "[shared-dto] TriggerPollCursor is the only entity using v4 PK"
 *   - MEDIUM "[shared-dto] FlowRun uuidv7 vs FlowRunVertexResult v4"
 *   - Task M23: the trigger uniqueness must be scoped to live rows so a
 *     soft-deleted trigger does not block re-creating one on the same
 *     (flowId, vertexId).
 *
 * 1. trigger_poll_cursors.id and flow_run_vertex_results.flowRunVertexResultId
 *    were left on gen_random_uuid() (v4) while their entities use
 *    @PrimaryUuidV7Column. Existing rows keep their v4 ids (the column type is
 *    `uuid`, unaffected); only the DB-side default for NEW inserts flips to
 *    uuidv7() so ids become time-ordered (index locality matches FlowRun).
 *
 * 2. UQ_triggers_flow_vertex is an unconditional UNIQUE(flowId, vertexId). A
 *    soft-deleted trigger (deletedDate IS NOT NULL) still occupies the slot,
 *    so re-adding a trigger to the same vertex fails. Replace it with a PARTIAL
 *    unique index scoped to live rows. Built CONCURRENTLY to avoid a long write
 *    lock — hence transaction = false (CREATE INDEX CONCURRENTLY cannot run in
 *    a transaction block).
 *
 * NOTE (deliberately out of scope): the Flow soft-delete dedupe (drop the
 * hand-rolled `deletedAt` in favor of StandardFields.deletedDate) is NOT done
 * here. Foundation intentionally kept Flow.deletedAt (see the comment in
 * shared-dto flow.entity.ts) because svc query sites still filter on it, so
 * there is no entity change to pair a migration with yet.
 */
export class PkAndTriggerDedupeConsistency1782600000000 implements MigrationInterface {
  name = 'PkAndTriggerDedupeConsistency1782600000000';
  public transaction = false as const;

  async up(qr: QueryRunner): Promise<void> {
    // 1. PK defaults → uuidv7() for new inserts.
    await qr.query(`ALTER TABLE "trigger_poll_cursors" ALTER COLUMN "id" SET DEFAULT uuidv7()`);
    await qr.query(`ALTER TABLE "flow_run_vertex_results" ALTER COLUMN "flowRunVertexResultId" SET DEFAULT uuidv7()`);

    // 2. Trigger natural-key dedupe: partial unique scoped to live rows.
    await qr.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "ux_triggers_flow_vertex_live" ON "triggers" ("flowId", "vertexId") WHERE "deletedDate" IS NULL`);
    await qr.query(`ALTER TABLE "triggers" DROP CONSTRAINT IF EXISTS "UQ_triggers_flow_vertex"`);
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "triggers" ADD CONSTRAINT "UQ_triggers_flow_vertex" UNIQUE ("flowId", "vertexId")`);
    // Plain DROP INDEX (not CONCURRENTLY): the revert path runs migrations
    // inside a transaction even when up() opts out via `transaction = false`,
    // and DROP INDEX CONCURRENTLY cannot run in a transaction block. A brief
    // lock on rollback (a maintenance-window operation) is acceptable.
    await qr.query(`DROP INDEX IF EXISTS "ux_triggers_flow_vertex_live"`);

    await qr.query(`ALTER TABLE "flow_run_vertex_results" ALTER COLUMN "flowRunVertexResultId" SET DEFAULT gen_random_uuid()`);
    await qr.query(`ALTER TABLE "trigger_poll_cursors" ALTER COLUMN "id" SET DEFAULT gen_random_uuid()`);
  }
}
