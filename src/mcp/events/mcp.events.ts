// Per-module event-name constants. Mirrors svc/src/assist/events/assist.events.ts
// — there is no central events enum in shared-dto.
export const MCP_EVENTS = {
  TOOL_INVOKED: 'mcp.tool.invoked',
} as const;

export type McpEventName = (typeof MCP_EVENTS)[keyof typeof MCP_EVENTS];

export type McpToolOutcome = 'success' | 'forbidden' | 'invalid_params' | 'not_found' | 'internal_error';

export interface McpToolInvokedPayload {
  userId: string;
  organizationId: string | null;
  toolName: string;
  outcome: McpToolOutcome;
  durationMs: number;
  errorId?: string;
}
