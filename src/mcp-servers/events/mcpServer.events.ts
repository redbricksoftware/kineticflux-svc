/**
 * Program D (virtual MCP servers / flow-as-tool) event vocabulary.
 *
 * `mcp_server.tool.invoked` is the ONLY audit event emitted on the hot
 * `tools/call` / `kf_get_run_result` path — its payload
 * (`McpServerToolInvokedPayload`) deliberately carries NO tool inputs and NO
 * flow outputs, only attribution + outcome metadata, so the audit sink can
 * never become a secret-leak vector (spec D §5/§6). The management-lifecycle
 * event names (created/updated/…/client.revoked) are declared here so later
 * program-D tasks emit through the same constant surface without string drift.
 */
export const MCP_SERVER_EVENTS = {
  TOOL_INVOKED: 'mcp_server.tool.invoked',
  CREATED: 'mcp_server.created',
  UPDATED: 'mcp_server.updated',
  DELETED: 'mcp_server.deleted',
  FLOW_ASSIGNED: 'mcp_server.flow.assigned',
  FLOW_REMOVED: 'mcp_server.flow.removed',
  CLIENT_CREATED: 'mcp_server.client.created',
  CLIENT_REVOKED: 'mcp_server.client.revoked',
} as const;

/**
 * Terminal disposition of a single MCP tool invocation, recorded on every
 * audit event:
 *  - `success`        — flow reached SUCCEEDED and typed outputs were returned.
 *  - `running`        — the sync wait timed out; the run is still executing and
 *                       the client was handed the run id to poll.
 *  - `failed`         — flow reached FAILED / TIMED_OUT / CANCELLED.
 *  - `forbidden`      — user actor lacked FLOW_EXECUTE or org membership.
 *  - `invalid_params` — caller inputs failed the flow interface validation.
 *  - `not_found`      — unknown/ineligible tool, or an unknown/foreign run id.
 *  - `internal_error` — an uncaught error, or an outbound-secret-scan hit that
 *                       forced the payload to be withheld.
 */
export type McpToolOutcome = 'success' | 'running' | 'failed' | 'forbidden' | 'invalid_params' | 'not_found' | 'internal_error';

/**
 * Audit payload for a virtual-MCP-server tool invocation.
 *
 * SECURITY: intentionally omits `inputs` and `outputs`. The audit trail records
 * WHO called WHAT tool with WHAT disposition — never the argument or result
 * payloads, which may carry org data or secrets. `actorId` is the user id for a
 * user actor and the OAuth client id for a client actor.
 */
export interface McpServerToolInvokedPayload {
  organizationId: string;
  mcpServerId: string;
  toolName: string;
  actorKind: 'user' | 'client';
  actorId: string;
  flowRunId?: string;
  outcome: McpToolOutcome;
  durationMs: number;
  errorId?: string;
}
