import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `mcp_server_flows` — the per-flow inclusion/exclusion rows that back a
 * virtual MCP server's flow-as-tool exposure (program D, task 3). Mirrors
 * `@kineticflux/shared-dto`'s `McpServerFlow` entity exactly. Idioms follow
 * `McpServersAndOauth1780280000000` (idempotent enum-type create via
 * `pg_type` guard, `IF NOT EXISTS` everywhere, partial-unique index).
 *
 * `kind` disambiguates SELECTED-mode explicit tool grants (INCLUDE) from
 * ALL_EXCEPT-mode carve-outs (EXCLUDE) — see `McpServer.mode`
 * (`mcp_server_mode_enum`) in the program C migration. `toolName` is
 * nullable (an EXCLUDE row never needs one) and the partial-unique index
 * below only enforces uniqueness when it's set, so two EXCLUDE rows for the
 * same server never collide on a NULL toolName.
 */
export class CreateMcpServerFlows1780280002000 implements MigrationInterface {
  name = 'CreateMcpServerFlows1780280002000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'mcp_server_flow_kind_enum') THEN
      CREATE TYPE "public"."mcp_server_flow_kind_enum" AS ENUM ('INCLUDE','EXCLUDE'); END IF; END $$;`);
    await q.query(`CREATE TABLE IF NOT EXISTS "mcp_server_flows" (
      "mcpServerFlowId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "mcpServerId" uuid NOT NULL REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "flowId" uuid NOT NULL REFERENCES "flows"("flowId") ON DELETE CASCADE,
      "kind" "public"."mcp_server_flow_kind_enum" NOT NULL,
      "toolName" character varying(64),
      "toolDescription" text,
      "enabled" boolean NOT NULL DEFAULT true,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_msf_server_flow" ON "mcp_server_flows" ("mcpServerId","flowId")`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_msf_server_toolname" ON "mcp_server_flows" ("mcpServerId","toolName") WHERE "toolName" IS NOT NULL`);
    await q.query(`CREATE INDEX IF NOT EXISTS "idx_msf_server" ON "mcp_server_flows" ("mcpServerId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "mcp_server_flows"`);
    await q.query(`DROP TYPE IF EXISTS "public"."mcp_server_flow_kind_enum"`);
  }
}
