import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `flow_runs.rootFlowRunId` — attributes a rerun back to the FIRST run
 * in its rerun chain (mirrors `@kineticflux/shared-dto`'s `FlowRun.rootFlowRunId`
 * column exactly, shared-dto v0.0.233). No FK: `flow_runs` already carries
 * several nullable attribution columns (`parentFlowRunId`, `mcpServerId`, etc.)
 * as plain columns without FK constraints — a hard FK here would block
 * deleting a run whose chain has descendants, same rationale as
 * `AddFlowRunMcpServerId1780280003000`.
 *
 * `flow_runs` is PARTITIONED — plain `ADD COLUMN`/`CREATE INDEX` auto-cascade
 * to every partition, so no `ON ONLY`/`ATTACH PARTITION` dance is needed here.
 */
export class AddRootFlowRunId1780300000000 implements MigrationInterface {
  name = 'AddRootFlowRunId1780300000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "rootFlowRunId" uuid`);
    await q.query(`CREATE INDEX IF NOT EXISTS "IDX_flow_runs_org_root" ON "flow_runs" ("organizationId", "rootFlowRunId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "IDX_flow_runs_org_root"`);
    await q.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "rootFlowRunId"`);
  }
}
