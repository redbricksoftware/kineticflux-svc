import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AUTODIAG task 2: `flow_diagnoses` — one row per automatic/manual Assist
 * diagnosis of a failed flow run. Mirrors `@kineticflux/shared-dto`'s
 * `FlowDiagnosis` entity exactly, including its two indexes. NOT partitioned
 * (unlike `flow_run_vertex_results`) — diagnosis volume is orders of
 * magnitude lower than vertex-result volume (cooldown + same-error
 * de-duplication keep writes rare).
 *
 * StandardFields columns (`modifiedByUserId`, `deletedDate`, `createdDate`,
 * `updatedDate`) are mirrored from the entity's
 * `@Column(() => StandardFields, { prefix: false })` embed — see
 * `1780236000000-TierOrgConfigs.ts` for the same column set on another
 * StandardFields-embedding table.
 *
 * FK constraints: `organizationId` → `organizations` and `flowId` → `flows`,
 * both `ON DELETE CASCADE`, mirroring `1780290000000-CreateFlowTodoItems.ts`'s
 * FK syntax/naming exactly (owner decision — diagnoses are org/flow-scoped
 * data that should not outlive their parent). `flowRunId` and `flowVersionId`
 * stay bare (no FK): `flow_runs` is a partitioned table, and Postgres FKs
 * cannot target a partitioned parent's individual partitions the way a plain
 * REFERENCES clause would need to.
 * Spec: meta/docs/superpowers/plans/2026-07-19-auto-diagnose-failed-flows.md
 */
export class CreateFlowDiagnoses1780340000000 implements MigrationInterface {
  name = 'CreateFlowDiagnoses1780340000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_diagnosis_status_enum') THEN
        CREATE TYPE "public"."flow_diagnosis_status_enum" AS ENUM ('PENDING','RUNNING','COMPLETED','FAILED');
      END IF;
    END $$;`);

    await q.query(`CREATE TABLE IF NOT EXISTS "flow_diagnoses" (
      "diagnosisId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "flowId" uuid NOT NULL REFERENCES "flows"("flowId") ON DELETE CASCADE,
      "flowRunId" uuid NOT NULL,
      "flowVersionId" uuid,
      "errorSignature" text NOT NULL,
      "status" "public"."flow_diagnosis_status_enum" NOT NULL DEFAULT 'PENDING',
      "failReason" text,
      "summary" text,
      "markdown" text,
      "model" text,
      "inputTokens" bigint,
      "outputTokens" bigint,
      "costUsd" numeric(12,6),
      "modifiedByUserId" uuid REFERENCES "users"("userId"),
      "deletedDate" timestamptz,
      "createdDate" timestamptz NOT NULL DEFAULT now(),
      "updatedDate" timestamptz NOT NULL DEFAULT now()
    )`);

    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_flow_diagnoses_org_flow_created" ON "flow_diagnoses" ("organizationId","flowId","createdDate")`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_flow_diagnoses_org_run" ON "flow_diagnoses" ("organizationId","flowRunId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "flow_diagnoses"`);
    await q.query(`DROP TYPE IF EXISTS "public"."flow_diagnosis_status_enum"`);
  }
}
