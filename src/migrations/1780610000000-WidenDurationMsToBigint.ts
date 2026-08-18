import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * RW-DURMS (2026-08-18) — flow_run_vertex_results.durationMs widened from
 * GENERATED int4 to GENERATED bigint.
 *
 * durationMs (migration 1780235869000-DurationMsGeneratedColumn) is
 * `(EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::int` — Postgres
 * int4 caps at 2,147,483,647, i.e. ~24.855 days of wall-clock ms. Any vertex
 * whose finishedAt - startedAt exceeds that (an orphan-sweep CANCELLED long
 * after startedAt, a long-running Wait/human-approval component, etc.)
 * overflows the ::int cast, and the INSERT/UPDATE that sets finishedAt fails
 * with `QueryFailedError: integer out of range`. Confirmed by
 * runsReconciler.vertexSweep.int-spec.ts going deterministically red once its
 * fixed 2026-07-20 startedAt fixture aged past the ~24.8-day bound relative
 * to NOW() at test time (first observed red 2026-08-13).
 *
 * Same drop+re-add approach as 1780235869000 (a generated column's type
 * cannot be ALTER COLUMN TYPE'd in place — Postgres requires dropping and
 * recreating the generation expression); a single statement on this
 * RANGE-partitioned (by createdAt) parent propagates to every partition.
 */
export class WidenDurationMsToBigint1780610000000 implements MigrationInterface {
  name = 'WidenDurationMsToBigint1780610000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN "durationMs"`);
    await queryRunner.query(
      `ALTER TABLE "flow_run_vertex_results" ADD COLUMN "durationMs" bigint ` +
        `GENERATED ALWAYS AS ((EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::bigint) STORED`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flow_run_vertex_results" DROP COLUMN "durationMs"`);
    await queryRunner.query(
      `ALTER TABLE "flow_run_vertex_results" ADD COLUMN "durationMs" integer ` +
        `GENERATED ALWAYS AS ((EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::int) STORED`,
    );
  }
}
