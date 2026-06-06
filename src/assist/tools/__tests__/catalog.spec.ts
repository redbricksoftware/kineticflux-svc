import { listCategoriesTool } from '../catalog/list-categories.tool.js';
import { searchComponentsTool } from '../catalog/search-components.tool.js';
import { getComponentSchemaTool } from '../catalog/get-component-schema.tool.js';
import { listCompatibleOutputsTool } from '../catalog/list-compatible-outputs.tool.js';
import { getTemplateInstructionsTool } from '../catalog/get-template-instructions.tool.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import { AssistToolContext } from '../types.js';

const fakeManifests = [
  { componentId: 'http.request', displayName: 'HTTP Request', category: 'NETWORK', inputs: [{ name: 'url', type: 'string' }], outputs: [{ name: 'body', type: 'string' }], aiSummary: 'Make HTTP requests' },
  { componentId: 'slack.send', displayName: 'Slack Send', category: 'CHAT', inputs: [{ name: 'channel', type: 'string' }], outputs: [{ name: 'ts', type: 'string' }] },
];

function buildCtx(overrides: Partial<AssistToolContext> = {}): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: { nodes: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: { listManifests: () => fakeManifests },
      flows: {},
      templates: { listForOrg: jest.fn().mockResolvedValue([{ id: 't-1', name: 'Greeter', aiSummary: 'Sends a hi', aiUsageNotes: 'Use this for greeting' }]) },
      secretRefs: {},
      componentAiMetadata: { resolveForComponent: jest.fn().mockResolvedValue({ aiSummary: null, aiSystemPromptNotes: null }) },
      connectorInstances: {},
      connectorRegistry: {},
      runsEnqueue: {} as unknown as AssistToolContext['services']['runsEnqueue'],
      runsQuery: {} as unknown as AssistToolContext['services']['runsQuery'],
      runsRerun: {} as unknown as AssistToolContext['services']['runsRerun'],
      runsCancel: {} as unknown as AssistToolContext['services']['runsCancel'],
      runInspector: {} as unknown as AssistToolContext['services']['runInspector'],
    },
    ...overrides,
  };
}

describe('catalog tools', () => {
  it('list_categories returns deduped sorted categories', async () => {
    const r = (await listCategoriesTool.handler({}, buildCtx())) as { categories: string[] };
    expect(r).toEqual({ categories: ['CHAT', 'NETWORK'] });
    expect(listCategoriesTool.mcpReadOnly).toBe(true);
    expect(listCategoriesTool.name).toBe(AssistToolNameENUM.LIST_CATEGORIES);
  });

  it('search_components matches displayName and componentId case-insensitively', async () => {
    const r = (await searchComponentsTool.handler({ query: 'slack' }, buildCtx())) as { results: Array<{ componentId: string }> };
    expect(r.results).toHaveLength(1);
    expect(r.results[0].componentId).toBe('slack.send');
  });

  it('get_component_schema returns inputs/outputs + AI metadata for known id', async () => {
    const r = (await getComponentSchemaTool.handler({ componentId: 'http.request' }, buildCtx())) as { componentId: string; inputs: unknown[]; aiSummary: string | null };
    expect(r.componentId).toBe('http.request');
    expect(r.inputs).toHaveLength(1);
    expect(r.aiSummary).toBe('Make HTTP requests');
  });

  it('get_component_schema throws on unknown componentId', async () => {
    await expect(getComponentSchemaTool.handler({ componentId: 'nope' }, buildCtx())).rejects.toThrow();
  });

  it('list_compatible_outputs returns outputs whose type matches the target input', async () => {
    const r = (await listCompatibleOutputsTool.handler({ componentId: 'slack.send', inputName: 'channel' }, buildCtx())) as { compatibleOutputs: unknown[] };
    expect(r.compatibleOutputs.length).toBeGreaterThan(0);
  });

  it('get_template_instructions pulls aiUsageNotes from TemplateService', async () => {
    const r = (await getTemplateInstructionsTool.handler({ templateId: 't-1' }, buildCtx())) as { aiUsageNotes: string };
    expect(r.aiUsageNotes).toBe('Use this for greeting');
  });
});
