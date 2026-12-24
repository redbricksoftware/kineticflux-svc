import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import { AssistToolNameENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { ASSIST_TOOLS } from '../../assist/tools/registry.js';
import type { AssistToolContext } from '../../assist/tools/types.js';
import type { RunsQueryService } from '../../runs/services/runsQuery.service.js';
import { McpService } from './mcp.service.js';
import { McpToolDispatcher, MCP_TOOLS_TOKEN, MCP_TOOL_SERVICES_TOKEN, type McpToolServices } from './mcp-tool-dispatcher.service.js';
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

  /** Arguments with which each tool finds what it looks for in the services below. */
  const RUN = { flowRunId: '00000000-0000-4000-8000-000000000003' };
  const ARGS: Partial<Record<AssistToolNameENUM, object>> = {
    [AssistToolNameENUM.LIST_CATEGORIES]: {},
    [AssistToolNameENUM.SEARCH_COMPONENTS]: { query: 'slack' },
    [AssistToolNameENUM.GET_COMPONENT_SCHEMA]: { componentId: 'slack' },
    [AssistToolNameENUM.LIST_COMPATIBLE_OUTPUTS]: { componentId: 'slack', inputName: 'text' },
    [AssistToolNameENUM.LIST_TRIGGERS]: {},
    [AssistToolNameENUM.GET_TEMPLATE_INSTRUCTIONS]: { templateId: 't1' },
    [AssistToolNameENUM.LIST_USER_VARIABLES]: {},
    [AssistToolNameENUM.LIST_CONNECTOR_INSTANCES]: {},
    [AssistToolNameENUM.GET_CREDENTIAL_SCHEMA]: { vendor: 'slack' },
    [AssistToolNameENUM.LIST_FLOWS]: { limit: 25 },
    [AssistToolNameENUM.LIST_RUNS]: { limit: 20 },
    [AssistToolNameENUM.LIST_RUNS_ACROSS_FLOWS]: { limit: 20 },
    [AssistToolNameENUM.GET_RUN_STATUS]: RUN,
    [AssistToolNameENUM.GET_RUN_ERROR]: RUN,
    [AssistToolNameENUM.GET_VERTEX_OUTPUT]: { ...RUN, vertexId: 'v1' },
    [AssistToolNameENUM.WAIT_FOR_RUN]: RUN,
  };

  it.each(ASSIST_TOOLS.filter((t) => t.mcpReadOnly === true).map((t) => [t.name, t] as const))('%s runs without the conversation and the canvas, which MCP does not have', async (name, tool) => {
    const run = { ...RUN, status: RunStatusENUM.SUCCEEDED, enqueuedAt: null, startedAt: null, finishedAt: null, error: null };
    const services: McpToolServices = {
      components: { listManifests: () => [{ componentId: 'slack', displayName: 'Slack', description: '', category: 'chat', inputs: [{ name: 'text', type: 'STRING' }], outputs: [] }] },
      flows: { listForOrg: () => Promise.resolve({ items: [], nextCursor: null }) },
      templates: { listForOrg: () => Promise.resolve([{ id: 't1', name: 'T' }]) },
      secretRefs: { listVariableNamesForFlow: () => Promise.resolve([]) },
      componentAiMetadata: { resolveForComponent: () => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: null }), resolveForComponents: () => Promise.resolve(new Map()) },
      connectorInstances: { listForOrg: () => Promise.resolve([]), authTypeChoicesByVendor: () => Promise.resolve([]) },
      connectorRegistry: { getSchema: () => ({ vendor: 'slack', testable: true, fields: [] }) },
      runsQuery: { list: () => Promise.resolve([run]), getStatus: () => Promise.resolve({ ...run, hasError: false }) } satisfies { [name in keyof RunsQueryService]?: unknown } as never,
      runInspector: { getError: () => Promise.resolve({ message: 'boom' }), getVertexOutput: () => Promise.resolve({}) } as never,
    };
    const notInMcp = (what: string) => () => {
      throw new Error(`${name} reads ${what}`);
    };
    const ctx = Object.defineProperties({ organizationId: '00000000-0000-4000-8000-000000000001', actorUserId: 'u1', flowId: '00000000-0000-4000-8000-000000000002', emit: () => undefined, services } as unknown as AssistToolContext, {
      conversationId: { get: notInMcp('conversationId') },
      messageId: { get: notInMcp('messageId') },
      workingFlowData: { get: notInMcp('workingFlowData') },
    });
    expect(ARGS).toHaveProperty(name);
    const result = await tool.handler(ARGS[name], ctx);
    expect(result).not.toMatchObject({ error: true });
  });
});
