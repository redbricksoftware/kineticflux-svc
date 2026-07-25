import { listCategoriesTool } from '../catalog/list-categories.tool.js';
import { searchComponentsTool } from '../catalog/search-components.tool.js';
import { getComponentSchemaTool } from '../catalog/get-component-schema.tool.js';
import { listCompatibleOutputsTool } from '../catalog/list-compatible-outputs.tool.js';
import { getTemplateInstructionsTool } from '../catalog/get-template-instructions.tool.js';
import { getVertexHandlesTool } from '../catalog/get-vertex-handles.tool.js';
import { AssistToolNameENUM } from '@kineticflux/shared-dto';
import type { FlowNode } from '@kineticflux/shared-dto';
import { AssistToolContext } from '../types.js';

const fakeManifests = [
  // NOTE: input/output `type` values below are REAL wire discriminators
  // (InputTypeENUM.STRING / 'DATA' / 'HANDLE' — see component.dto.ts), not the
  // free-form placeholders this fixture used pre-SVC-BUG-198. Using the real
  // discriminators here is load-bearing: list_compatible_outputs now goes
  // through effectiveAcceptsForNonHandleInput/wireTypeSatisfies
  // (handle-accepts.ts), which only recognizes canonical InputTypeENUM values.
  { componentId: 'http.request', displayName: 'HTTP Request', category: 'NETWORK', inputs: [{ name: 'url', type: 'STRING' }], outputs: [{ name: 'body', type: 'DATA', handleType: 'string' }], aiSummary: 'Make HTTP requests' },
  { componentId: 'slack.send', displayName: 'Slack Send', category: 'CHAT', inputs: [{ name: 'channel', type: 'STRING' }], outputs: [{ name: 'ts', type: 'DATA', handleType: 'string' }] },
  // Typed-I/O dynamic-handle components (Track-3 Task 4): flow_input_trigger exposes
  // one OUTPUT per declared __inputs field; flow_return exposes one INPUT per declared
  // __fields field — neither is a static manifest handle (noHandle config inputs).
  {
    componentId: 'generic.flow_input_trigger',
    displayName: 'Flow Input Trigger',
    inputs: [
      { name: '__inputs', type: 'DATA', noHandle: true },
      { name: '__outputs', type: 'DATA', noHandle: true },
    ],
    outputs: [],
  },
  { componentId: 'core.flow_return', displayName: 'Flow Return', inputs: [{ name: '__fields', type: 'DATA', noHandle: true }], outputs: [] },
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

function node(id: string, componentId: string, extra: Record<string, unknown> = {}): FlowNode {
  return { id, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...extra } };
}

function ctxWith(nodes: FlowNode[]): AssistToolContext {
  return buildCtx({ workingFlowData: { nodes, edges: [] } });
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

  // ASSIST-NOTES-1 fix #2: search_components must route through resolveForComponent
  // so the component_ai_metadata DB override reaches this catalog-browse surface.
  it('search_components uses the DB-merged aiSummary (DB override wins over manifest)', async () => {
    const ctx = buildCtx();
    (ctx.services.componentAiMetadata as { resolveForComponent: jest.Mock }).resolveForComponent = jest.fn().mockImplementation((id: string) => Promise.resolve({ aiSummary: id === 'slack.send' ? 'DB SLACK SUMMARY' : null, aiSystemPromptNotes: null }));
    const r = (await searchComponentsTool.handler({ query: 'slack' }, ctx)) as { results: Array<{ componentId: string; aiSummary?: string }> };
    expect(r.results[0].aiSummary).toBe('DB SLACK SUMMARY');
  });

  it('search_components falls back to the manifest aiSummary when there is no DB override', async () => {
    const r = (await searchComponentsTool.handler({ query: 'http' }, buildCtx())) as { results: Array<{ componentId: string; aiSummary?: string }> };
    expect(r.results[0].aiSummary).toBe('Make HTTP requests');
  });

  it('search_components falls back to the manifest aiSummary when the metadata read fails', async () => {
    const ctx = buildCtx();
    (ctx.services.componentAiMetadata as { resolveForComponent: jest.Mock }).resolveForComponent = jest.fn().mockRejectedValue(new Error('replica down'));
    const r = (await searchComponentsTool.handler({ query: 'http' }, ctx)) as { results: Array<{ componentId: string; aiSummary?: string }> };
    expect(r.results[0].aiSummary).toBe('Make HTTP requests');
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

  it('list_compatible_outputs returns wire-compatible outputs for a STRING input (SVC-BUG-198 — was 0 before the fix)', async () => {
    const r = (await listCompatibleOutputsTool.handler({ componentId: 'slack.send', inputName: 'channel' }, buildCtx())) as { compatibleOutputs: Array<{ componentId: string; outputName: string }> };
    expect(r.compatibleOutputs.length).toBeGreaterThan(0);
    // http.request.body is a DATA output with handleType 'string', which
    // effectiveAcceptsForNonHandleInput(STRING) declares wirable.
    expect(r.compatibleOutputs).toEqual(expect.arrayContaining([expect.objectContaining({ componentId: 'http.request', outputName: 'body' })]));
  });

  // SVC-PERF-050: a common wire type could fan the whole catalog (measured ~1879 rows) into the
  // model's context. Cap the result set at 25 and flag `truncated` so the model narrows instead
  // of assuming the list is exhaustive.
  it('SVC-PERF-050: caps compatible outputs at 25 and flags truncated', async () => {
    const manyManifests = Array.from({ length: 30 }, (_, i) => ({
      componentId: `c.${i}`,
      displayName: `C${i}`,
      inputs: [{ name: 'text', type: 'STRING' }],
      outputs: [{ name: 'out', type: 'DATA', handleType: 'string' }],
    }));
    const ctx = buildCtx({ services: { ...buildCtx().services, components: { listManifests: () => manyManifests } } });
    const r = (await listCompatibleOutputsTool.handler({ componentId: 'c.0', inputName: 'text' }, ctx)) as { compatibleOutputs: unknown[]; truncated?: boolean };
    expect(r.compatibleOutputs).toHaveLength(25);
    expect(r.truncated).toBe(true);
  });

  it('get_template_instructions pulls aiUsageNotes from TemplateService', async () => {
    const r = (await getTemplateInstructionsTool.handler({ templateId: 't-1' }, buildCtx())) as { aiUsageNotes: string };
    expect(r.aiUsageNotes).toBe('Use this for greeting');
  });
});

// Track-3 Task 4 (Option H): a NEW flow-only tool for proactive per-field handle
// discovery, so get_component_schema stays untouched (dual-surface invariant).
const VTRIGGER = '019f7000-0000-7000-8000-000000000001';
const VRETURN = '019f7000-0000-7000-8000-000000000002';

describe('get_vertex_handles', () => {
  it('lists a flow_input_trigger vertex dynamic output handles (from declared __inputs)', async () => {
    const c = ctxWith([node(VTRIGGER, 'generic.flow_input_trigger', { __inputs: [{ name: 'zip' }, { name: 'email' }], __outputs: [{ name: 'rate' }] }), node(VRETURN, 'core.flow_return')]);
    const out = (await getVertexHandlesTool.handler({ vertexId: VTRIGGER }, c)) as { outputs: string[]; componentId: string };
    expect(out.componentId).toBe('generic.flow_input_trigger');
    expect(out.outputs).toEqual(expect.arrayContaining(['zip', 'email']));
    expect(out.outputs).not.toContain('__inputs'); // noHandle config filtered
  });

  it('lists a flow_return vertex dynamic input handles (from the trigger __outputs) WITHOUT mutating the graph', async () => {
    const c = ctxWith([node(VTRIGGER, 'generic.flow_input_trigger', { __inputs: [], __outputs: [{ name: 'rate' }] }), node(VRETURN, 'core.flow_return')]);
    const out = (await getVertexHandlesTool.handler({ vertexId: VRETURN }, c)) as { inputs: string[] };
    expect(out.inputs).toEqual(expect.arrayContaining(['rate']));
    expect(out.inputs).not.toContain('__fields'); // noHandle config filtered
    // non-mutation: the read did NOT stamp __fields
    const ret = c.workingFlowData!.nodes.find((n) => n.id === VRETURN)!;
    expect((ret.data as { __fields?: unknown }).__fields).toBeUndefined();
  });

  it('throws an actionable error on an unknown vertexId', async () => {
    const c = ctxWith([]);
    await expect(getVertexHandlesTool.handler({ vertexId: VTRIGGER }, c)).rejects.toThrow(/vertex not found/);
  });
});
