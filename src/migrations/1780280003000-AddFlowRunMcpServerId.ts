import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds `flow_runs.mcpServerId` — attributes an MCP-triggered run back to the
 * virtual MCP server that invoked it (program D, task 3; mirrors
 * `@kineticflux/shared-dto`'s `FlowRun.mcpServerId` column exactly). No FK:
 * `flow_runs` already carries several nullable attribution columns
 * (`triggeredBy` and friends) as plain columns without FK constraints, and a
 * hard FK to `mcp_servers` here would block deleting an MCP server that has
 * run history — the same rationale documented on `oauth_pending_authorizations`
 * etc. in `McpServersAndOauth1780280000000` for the org-scoped columns.
 *
 * `flow_runs` is PARTITIONED — plain `ADD COLUMN`/`CREATE INDEX` auto-cascade
 * to every partition, so no `ON ONLY`/`ATTACH PARTITION` dance is needed here.
 */
export class AddFlowRunMcpServerId1780280003000 implements MigrationInterface {
  name = 'AddFlowRunMcpServerId1780280003000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "flow_runs" ADD COLUMN IF NOT EXISTS "mcpServerId" uuid`);
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_flow_runs_mcp_server" ON "flow_runs" ("mcpServerId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "idx_flow_runs_mcp_server"`);
    await q.query(`ALTER TABLE "flow_runs" DROP COLUMN IF EXISTS "mcpServerId"`);
  }
}
