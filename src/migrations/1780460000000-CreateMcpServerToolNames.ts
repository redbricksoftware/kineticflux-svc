import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `mcp_server_tool_names` — sticky auto-assigned MCP tool names, one row per
 * (server, flow) pairing. Mirrors `@kineticflux/shared-dto`'s
 * `McpServerToolName` entity exactly; idioms follow
 * `CreateMcpServerFlows1780280002000`.
 *
 * WHY: `McpServerToolsetService.resolveToolset` de-dups colliding tool names
 * with `_2`/`_3` suffixes assigned POSITIONALLY over the currently-eligible
 * set. That made a name a function of the server's whole membership, so one
 * flow re-entering the toolset (republished after a fix, un-excluded) could
 * renumber OTHER flows and break MCP clients that had saved those names. The
 * builder now reserves each name here on first assignment and reuses it
 * forever after.
 *
 * WHY NOT A COLUMN ON `mcp_server_flows`: that table is MEMBERSHIP. An
 * ALL_EXCEPT-mode server has no row there for most of its flows, so holding
 * names on it would mean materialising membership rows — which would turn
 * every such flow into an explicit member the moment the server flipped to
 * SELECTED mode, and would show them as "assigned" in the admin flow picker.
 *
 * NO BACKFILL: reservations are lazily materialised by the next
 * `resolveToolset` on each server, which assigns exactly the names the
 * current positional algorithm already produces — so the first build after
 * this migration freezes today's names rather than changing them.
 *
 * `toolName` is NOT NULL (a row exists only once a name is assigned), so the
 * uniqueness index is a plain UNIQUE — unlike `uq_msf_server_toolname`, which
 * must be partial because an override may be NULL.
 */
export class CreateMcpServerToolNames1780460000000 implements MigrationInterface {
  name = 'CreateMcpServerToolNames1780460000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE IF NOT EXISTS "mcp_server_tool_names" (
      "mcpServerToolNameId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "mcpServerId" uuid NOT NULL REFERENCES "mcp_servers"("mcpServerId") ON DELETE CASCADE,
      "flowId" uuid NOT NULL REFERENCES "flows"("flowId") ON DELETE CASCADE,
      "toolName" character varying(64) NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_mstn_server_flow" ON "mcp_server_tool_names" ("mcpServerId","flowId")`);
    await q.query(`CREATE UNIQUE INDEX IF NOT EXISTS "uq_mstn_server_toolname" ON "mcp_server_tool_names" ("mcpServerId","toolName")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "mcp_server_tool_names"`);
  }
}
