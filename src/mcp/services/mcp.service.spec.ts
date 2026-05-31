import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { ASSIST_TOOLS } from '../../assist/tools/registry.js';
import type { AssistToolContext } from '../../assist/tools/types.js';
import { McpService } from './mcp.service.js';
import { McpToolDispatcher, MCP_TOOLS_TOKEN, MCP_TOOL_SERVICES_TOKEN } from './mcp-tool-dispatcher.service.js';
import { McpAuditService } from './mcp-audit.service.js';

describe('McpService', () => {
  it('buildServer registers exactly the mcpReadOnly tools', async () => {
    const m = await Test.createTestingModule({
      providers: [
        McpService,
        McpToolDispatcher,
        { provide: McpAuditService, useValue: { record: () => undefined } },
        { provide: MCP_TOOLS_TOKEN, useValue: ASSIST_TOOLS },
        { provide: MCP_TOOL_SERVICES_TOKEN, useValue: { components: {}, flows: {}, templates: {}, secretRefs: {}, componentAiMetadata: {} } },
        { provide: 'MembershipService', useValue: { isMember: () => Promise.resolve(true) } },
        { provide: 'FlowsService', useValue: { getOwningOrgId: () => Promise.resolve('') } },
      ],
    }).compile();
    const svc = m.get(McpService);
    const fakeReq = { user: { sub: 'u1', userPermissions: [] } } as unknown as Request;
    const server = svc.buildServer(fakeReq);
    const expected = ASSIST_TOOLS.filter((t) => t.mcpReadOnly === true)
      .map((t) => t.name)
      .sort();
    const listed = m
      .get(McpToolDispatcher)
      .listForMcp()
      .map((t) => t.name)
      .sort();
    expect(listed).toEqual(expected);
    expect(server).toBeDefined();
  });

  it('every mcpReadOnly tool handler tolerates sentinel-context (empty flowId/conversationId/messageId, empty workingFlowData)', async () => {
    // This contract test ensures a future tool author who flips mcpReadOnly:true
    // on a handler that reads canvas-only fields will trip this assertion.
    const fakeServices = {
      components: { listManifests: () => [] },
      flows: { getById: () => Promise.resolve({ id: '', data: {} }), updateData: () => Promise.resolve(undefined) },
      templates: { listForOrg: () => Promise.resolve([]), getById: () => Promise.resolve(null), applyTo: () => Promise.resolve({ vertices: [], edges: [] }) },
      secretRefs: { listVariableNamesForFlow: () => Promise.resolve([]), createFromForm: () => Promise.resolve({ variableName: '', secretRefId: '' }) },
      componentAiMetadata: { resolveForComponent: () => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: null }) },
    };
    const ctx = {
      organizationId: '00000000-0000-4000-8000-000000000001',
      actorUserId: 'u1',
      flowId: '',
      conversationId: '',
      messageId: '',
      workingFlowData: { nodes: [], edges: [] },
      emit: () => undefined,
      services: fakeServices,
    } as const;
    const readonly = ASSIST_TOOLS.filter((t) => t.mcpReadOnly === true);
    for (const t of readonly) {
      const inputForTool = (() => {
        switch (t.name) {
          case AssistToolNameENUM.GET_COMPONENT_SCHEMA:
            return { componentId: 'noop' };
          case AssistToolNameENUM.SEARCH_COMPONENTS:
            return { query: '' };
          case AssistToolNameENUM.LIST_COMPATIBLE_OUTPUTS:
            return { componentId: 'noop' };
          case AssistToolNameENUM.GET_TEMPLATE_INSTRUCTIONS:
            return { templateId: 'noop' };
          default:
            return {};
        }
      })();
      try {
        await t.handler(inputForTool, { ...ctx, flowId: t.name === AssistToolNameENUM.LIST_USER_VARIABLES ? '00000000-0000-4000-8000-000000000002' : '' } as unknown as AssistToolContext);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        expect(msg).not.toMatch(/conversationId|messageId|workingFlowData/);
      }
    }
  });
});
