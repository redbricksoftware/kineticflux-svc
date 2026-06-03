import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * P4 — flow_run_vertex_results.durationMs as a STORED generated column
 * (2026-06-02).
 *
 * durationMs was an app-written `integer` column, but the RunEvents consumer set
 * it to NULL in every branch of mapEventToUpsert (startedAt and finishedAt arrive
 * in separate events, merged via COALESCE), so the column was ALWAYS NULL —
 * silently zeroing the dashboard p50-latency probe and the runner-compute cost
 * rollup that read it. Replacing it with a generated column derives the value
 * deterministically from the two timestamps the consumer DOES populate, fixing
 * those metrics and removing all "consumer forgot to set it" drift.
 *
 * STORED (not VIRTUAL): the readers are aggregations (PERCENTILE_CONT / SUM), so
 * computing once at write beats recomputing per scan; STORED is indexable if a
 * latency index is ever needed; and STORED works on the existing PG16 test
 * containers as well as PG18, whereas VIRTUAL is PG18-only and unsupported by
 * TypeORM's Postgres driver (it coerces VIRTUAL→STORED). The 4 bytes/row are
 * negligible. flow_run_vertex_results is RANGE-partitioned by createdAt, NOT
 * durationMs, so the generated column propagates cleanly to every partition.
 *
 * A regular column cannot be converted in place, so this drops + re-adds it.
 * Pre-launch (data resettable); the column was always NULL anyway, so no data is
 * lost. The RunEvents consumer's raw-SQL upserts were updated to stop writing it.
 */
export class DurationMsGeneratedColumn1780235869000 implements MigrationInterface {
  name = 'DurationMsGeneratedColumn1780235869000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN "durationMs"`);
    await queryRunner.query(
      `ALTER TABLE "flow_run_vertex_results" ADD COLUMN "durationMs" integer ` +
        `GENERATED ALWAYS AS ((EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::int) STORED`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN "durationMs"`);
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" ADD COLUMN "durationMs" integer`);
  }
}
