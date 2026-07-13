import { Injectable } from '@nestjs/common';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { MCP_SERVER_EVENTS, type McpServerToolInvokedPayload } from '../events/mcpServer.events.js';

/**
 * Single audit sink for the virtual-MCP-server tool-dispatch path. Every
 * `tools/call` and `kf_get_run_result` invocation records exactly one
 * `mcp_server.tool.invoked` event through here (from the dispatcher's `finally`,
 * so no branch can skip it). The payload type forbids inputs/outputs at the
 * type level, so this sink can never leak argument or result data.
 */
@Injectable()
export class McpServerAuditService {
  constructor(private readonly events: KFEventEmitterV2) {}

  record(payload: McpServerToolInvokedPayload): void {
    this.events.emit(MCP_SERVER_EVENTS.TOOL_INVOKED, payload);
  }
}
