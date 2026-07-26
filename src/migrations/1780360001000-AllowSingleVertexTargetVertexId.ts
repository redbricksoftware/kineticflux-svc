import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Widens `CHK_flow_runs_kind_targetVertexId` so a SINGLE_VERTEX run can carry a
 * `targetVertexId`.
 *
 * The original constraint (InitialSchema) enumerated exactly two kinds:
 *   FULL    → targetVertexId IS NULL
 *   PARTIAL → targetVertexId IS NOT NULL
 * so inserting the new SINGLE_VERTEX kind failed with a check violation even
 * though the enum value itself existed. SINGLE_VERTEX has the same
 * targetVertexId requirement as PARTIAL (it names the one vertex that runs), so
 * it joins that arm.
 *
 * MUST STAY A SEPARATE MIGRATION FROM `AddSingleVertexFlowRunKind`
 * (1780360000000). Postgres refuses to use an enum value added by
 * `ALTER TYPE … ADD VALUE` inside the SAME transaction that added it. svc runs
 * migrations with `migrationsTransactionMode: 'each'` (app.module.ts +
 * data-source.ts), so the ADD VALUE has committed by the time this one opens
 * and the `'SINGLE_VERTEX'::flow_run_kind_enum` literal below resolves. Merging
 * the two would fail loudly with "unsafe use of new value of enum type".
 *
 * `flow_runs` is RANGE-partitioned and the partitions inherit this constraint
 * (`pg_constraint.coninhcount = 1`), so dropping and re-adding it on the parent
 * propagates to every partition — no per-partition DDL. The new predicate is
 * strictly weaker than the old one, so the implicit validation scan cannot fail
 * on existing rows. It does take an ACCESS EXCLUSIVE lock for the scan; that is
 * a non-issue pre-launch (no production data), but a large deployed table would
 * want ADD … NOT VALID + VALIDATE CONSTRAINT instead.
 */
export class AllowSingleVertexTargetVertexId1780360001000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE public.flow_runs DROP CONSTRAINT IF EXISTS "CHK_flow_runs_kind_targetVertexId"`);
    await queryRunner.query(`
      ALTER TABLE public.flow_runs ADD CONSTRAINT "CHK_flow_runs_kind_targetVertexId" CHECK (
        ((kind = 'FULL'::public.flow_run_kind_enum) AND ("targetVertexId" IS NULL))
        OR ((kind IN ('PARTIAL'::public.flow_run_kind_enum, 'SINGLE_VERTEX'::public.flow_run_kind_enum)) AND ("targetVertexId" IS NOT NULL))
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Reverting is only safe once no SINGLE_VERTEX rows remain; the narrower
    // constraint would otherwise fail to validate. Delete them first so the
    // down path is deterministic rather than throwing mid-rollback.
    await queryRunner.query(`DELETE FROM public.flow_runs WHERE kind = 'SINGLE_VERTEX'::public.flow_run_kind_enum`);
    await queryRunner.query(`ALTER TABLE public.flow_runs DROP CONSTRAINT IF EXISTS "CHK_flow_runs_kind_targetVertexId"`);
    await queryRunner.query(`
      ALTER TABLE public.flow_runs ADD CONSTRAINT "CHK_flow_runs_kind_targetVertexId" CHECK (
        ((kind = 'FULL'::public.flow_run_kind_enum) AND ("targetVertexId" IS NULL))
        OR ((kind = 'PARTIAL'::public.flow_run_kind_enum) AND ("targetVertexId" IS NOT NULL))
      )
    `);
  }
}
