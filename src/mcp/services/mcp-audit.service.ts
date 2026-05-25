import { Injectable } from '@nestjs/common';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service';
import { MCP_EVENTS, McpToolInvokedPayload } from '../events/mcp.events';

@Injectable()
export class McpAuditService {
  constructor(private readonly events: KFEventEmitterV2) {}

  record(payload: McpToolInvokedPayload): void {
    this.events.emit(MCP_EVENTS.TOOL_INVOKED, payload);
  }
}
