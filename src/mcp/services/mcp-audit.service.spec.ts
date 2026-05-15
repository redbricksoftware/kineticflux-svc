import { Test } from '@nestjs/testing';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { McpAuditService } from './mcp-audit.service';
import { MCP_EVENTS, McpToolInvokedPayload } from '../events/mcp.events';

describe('McpAuditService', () => {
  let audit: McpAuditService;
  let emitted: { name: string; payload: unknown }[];

  beforeEach(async () => {
    emitted = [];
    const fakeEmitter = { emit: (name: string, payload: unknown) => emitted.push({ name, payload }) };
    const moduleRef = await Test.createTestingModule({
      providers: [
        McpAuditService,
        { provide: KFEventEmitterV2, useValue: fakeEmitter },
      ],
    }).compile();
    audit = moduleRef.get(McpAuditService);
  });

  it('emits mcp.tool.invoked with the right shape on success', () => {
    const payload: McpToolInvokedPayload = {
      userId: 'u1',
      organizationId: 'org1',
      toolName: 'list_categories',
      outcome: 'success',
      durationMs: 12,
    };
    audit.record(payload);
    expect(emitted).toEqual([{ name: MCP_EVENTS.TOOL_INVOKED, payload }]);
  });

  it('emits with organizationId=null when org not yet parsed (invalid_params path)', () => {
    audit.record({ userId: 'u1', organizationId: null, toolName: 'list_categories', outcome: 'invalid_params', durationMs: 3 });
    expect(emitted[0].payload).toMatchObject({ organizationId: null, outcome: 'invalid_params' });
  });

  it('does not leak tool inputs/outputs (payload shape is fixed)', () => {
    audit.record({ userId: 'u1', organizationId: 'org1', toolName: 'list_categories', outcome: 'success', durationMs: 5 });
    const keys = Object.keys((emitted[0].payload as Record<string, unknown>));
    expect(keys.sort()).toEqual(['durationMs', 'organizationId', 'outcome', 'toolName', 'userId']);
  });
});
