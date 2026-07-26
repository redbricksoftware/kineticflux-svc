import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ROULETTE-2B-FU(e): make "can this row be replayed as per-record token-svc
 * submissions?" an EXPLICIT stored fact instead of an inference.
 *
 * The billing-retry cron and the 24h age-out belt used to infer it from
 * `modelSlug`/`providerSlug` being null. That signal conflated three unrelated
 * situations — a genuine multi-record aggregate, a legacy row written before
 * those columns existed, and a non-LLM vertex — so ops could not tell from a
 * traced row WHY it was refused. `recordCount` states it directly: how many
 * individual LLM usage records were folded into this row's token columns.
 *
 * Replayable ⇔ `recordCount = cardinality("appliedEventSeqs")` (each applied
 * event contributed exactly one record). See FlowRunVertexResult.recordCount
 * in shared-dto for the full contract.
 *
 * NOT NULL DEFAULT 0 with no backfill: 0 reads as "unknown / no LLM usage",
 * which the retry paths treat as NOT replayable — the fail-safe direction (a
 * row is traced durably rather than re-billed on a guess). Pre-launch there is
 * no production data to backfill; the DB is resettable.
 */
export class AddFlowRunVertexResultRecordCount1780450000000 implements MigrationInterface {
  name = 'AddFlowRunVertexResultRecordCount1780450000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN IF NOT EXISTS "recordCount" integer NOT NULL DEFAULT 0`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN IF EXISTS "recordCount"`);
  }
}
