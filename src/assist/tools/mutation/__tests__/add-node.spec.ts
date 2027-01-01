import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { DataMapperConfigDTO, InputTypeENUM } from '@kineticflux/shared-dto';
import { addNodeTool, unknownComponentError } from '../add-node.tool.js';
import type { AssistToolContext } from '../../types.js';

const MANIFESTS = [
  {
    componentId: 'http_request',
    displayName: 'HTTP Request',
    inputs: [
      { name: 'url', type: InputTypeENUM.STRING },
      { name: 'method', type: InputTypeENUM.DROPDOWN, options: ['GET', 'POST'] },
      { name: 'timeout', type: InputTypeENUM.INTEGER },
      { name: 'apiKey', type: InputTypeENUM.SECRET },
    ],
  },
  { componentId: 'slack.send_message', displayName: 'Slack: Send Message', inputs: [] },
  { componentId: 'core.data-mapper', displayName: 'Data Mapper', inputs: [{ name: 'config', type: InputTypeENUM.DATA_MAPPER_CONFIG }] },
];

function buildCtx(overrides?: Partial<AssistToolContext>, resolveForComponent?: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>): AssistToolContext {
  const nodes: unknown[] = [];
  const workingFlowData = { nodes, edges: [] };
  return {
    organizationId: 'org-1',
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    messageId: 'msg-1',
    workingFlowData: workingFlowData as AssistToolContext['workingFlowData'],
    emit: jest.fn(),
    services: {
      components: { listManifests: () => MANIFESTS },
      componentAiMetadata: {
        resolveForComponent: resolveForComponent ?? ((_id: string) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: null })),
      },
    } as unknown as AssistToolContext['services'],
    ...overrides,
  };
}

describe('addNodeTool', () => {
  it('adds a node and returns vertexId', async () => {
    const ctx = buildCtx();
    const out = await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 } }, ctx);
    const result = out as { vertexId: string };
    expect(result.vertexId).toBeTruthy();
    expect(ctx.workingFlowData!.nodes).toHaveLength(1);
    const node = ctx.workingFlowData!.nodes[0] as unknown as { data: { componentId: string } };
    expect(node.data.componentId).toBe('http_request');
  });

  it('throws for unknown componentId', async () => {
    const ctx = buildCtx();
    await expect(addNodeTool.handler({ componentId: 'made.up', position: { x: 0, y: 0 } }, ctx)).rejects.toThrow(/unknown componentId/i);
  });

  it('spreads initialConfig onto node.data', async () => {
    const ctx = buildCtx();
    await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { url: 'https://x.test' } }, ctx);
    expect((ctx.workingFlowData!.nodes[0] as { data: Record<string, unknown> }).data.url).toBe('https://x.test');
  });

  it.each([
    ['a field that the component does not have', { urll: 'https://x.test' }, /"urll" is not a valid input for http_request.*url/],
    ['another component', { componentId: 'slack.send_message' }, /"componentId" is not a valid input/],
    ['a value of the wrong type', { timeout: 'soon' }, /"timeout" expects an integer/],
    ['a value that is no option', { method: 'FETCH' }, /"method" expects one of \[GET, POST\]/],
  ])('refuses %s and adds nothing (svc-015-06)', async (_what, initialConfig, message) => {
    const ctx = buildCtx();
    await expect(addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { url: 'https://x.test', ...initialConfig } }, ctx)).rejects.toThrow(message);
    expect(ctx.workingFlowData!.nodes).toHaveLength(0);
  });

  it('sets a value as set_field_value does, whatever the order (svc-015-06)', async () => {
    const ctx = buildCtx();
    await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { timeout: '30' } }, ctx);
    expect(ctx.workingFlowData!.nodes[0].data).toMatchObject({ componentId: 'http_request', timeout: 30 });
  });

  // svc-06-F1: initialConfig must be scanned for secret-shaped values before
  // they are spread onto node.data and persisted to the flow graph.
  it('svc-06-F1: rejects initialConfig containing a secret-shaped value', async () => {
    const ctx = buildCtx();
    await expect(addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { apiKey: 'sk_' + 'live_4eC39HqLyjWDarjtT1zdp7dc' } }, ctx)).rejects.toThrow(/secret/i);
    // Node must NOT have been added — the flow graph is clean
    expect(ctx.workingFlowData!.nodes).toHaveLength(0);
  });

  it('svc-06-F1: rejects initialConfig with Anthropic key value', async () => {
    const ctx = buildCtx();
    await expect(addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { llmKey: 'sk-ant-api03-testkey123456789012345678901234567890' } }, ctx)).rejects.toThrow(/secret/i);
    expect(ctx.workingFlowData!.nodes).toHaveLength(0);
  });

  it('svc-06-F1: allows initialConfig with safe non-secret values', async () => {
    const ctx = buildCtx();
    const out = await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { method: 'GET', timeout: 30 } }, ctx);
    const result = out as { vertexId: string };
    expect(result.vertexId).toBeTruthy();
    expect(ctx.workingFlowData!.nodes).toHaveLength(1);
  });

  // A core.data-mapper vertex requires a structurally-valid DataMapperConfigDTO
  // on node.data.config or the flow-graph STRUCTURE validator rejects it
  // ("config object is missing"). This broke Assist mid-build: it adds the node,
  // then pauses for user input BEFORE authoring mappings, and the suspend-persist
  // rejected the partial draft. add_node must seed a valid empty config so the
  // node is persistable the moment it is created.
  it('seeds a structurally-valid default config when adding a core.data-mapper node', async () => {
    const ctx = buildCtx();
    await addNodeTool.handler({ componentId: 'core.data-mapper', position: { x: 0, y: 0 } }, ctx);
    const node = ctx.workingFlowData!.nodes[0] as { data: Record<string, unknown> };
    expect(node.data.config).toBeDefined();
    const errors = validateSync(plainToInstance(DataMapperConfigDTO, node.data.config), { stopAtFirstError: false });
    expect(errors).toEqual([]);
  });

  it('does NOT overwrite an explicit config passed via initialConfig for a data-mapper', async () => {
    const ctx = buildCtx();
    const explicit = {
      mode: 'manual',
      source: { kind: 'sample', data: null, inferred: { kind: 'object', optional: false, fields: {} } },
      target: { kind: 'manual', inferred: { kind: 'object', optional: false, fields: {} } },
      mappings: [],
      dynamicFields: [],
      outputMode: 'wrapInArray',
      errorMode: 'fail',
      cacheMode: 'always',
    };
    await addNodeTool.handler({ componentId: 'core.data-mapper', position: { x: 0, y: 0 }, initialConfig: { config: explicit } }, ctx);
    const node = ctx.workingFlowData!.nodes[0] as { data: Record<string, unknown> };
    expect((node.data.config as { outputMode: string }).outputMode).toBe('wrapInArray');
  });

  it('does NOT seed a config for a non-data-mapper component', async () => {
    const ctx = buildCtx();
    await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 } }, ctx);
    const node = ctx.workingFlowData!.nodes[0] as { data: Record<string, unknown> };
    expect(node.data.config).toBeUndefined();
  });

  // ASSIST-NOTES-1: the DB-merged aiSystemPromptNotes for the placed component
  // must ride back in the add_node result so the model receives a component's
  // setup instructions the instant it places it — without having to volunteer a
  // separate get_component_schema call (the root defect).
  it('returns the DB-merged aiSystemPromptNotes for the placed component', async () => {
    const NOTES = '**Composition hints:** ask the user for a representative sample payload before wiring body mappings.';
    const ctx = buildCtx({}, (id: string) => Promise.resolve({ aiSummary: null, aiSystemPromptNotes: id === 'http_request' ? NOTES : null }));
    const out = (await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 } }, ctx)) as { vertexId: string; aiSystemPromptNotes: string | null };
    expect(out.vertexId).toBeTruthy();
    expect(out.aiSystemPromptNotes).toBe(NOTES);
  });

  it('returns aiSystemPromptNotes null when the component has no notes', async () => {
    const ctx = buildCtx();
    const out = (await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 } }, ctx)) as { aiSystemPromptNotes: string | null };
    expect(out.aiSystemPromptNotes).toBeNull();
  });

  // The node placement is the contract; the notes read is auxiliary. A transient
  // metadata-resolution failure must NOT reject after the node was already pushed
  // (which would leave the graph mutated but the caller told it failed).
  it('still returns the vertexId (notes null) when notes resolution fails', async () => {
    const ctx = buildCtx({}, () => Promise.reject(new Error('replica down')));
    const out = (await addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 } }, ctx)) as { vertexId: string; aiSystemPromptNotes: string | null };
    expect(out.vertexId).toBeTruthy();
    expect(out.aiSystemPromptNotes).toBeNull();
    expect(ctx.workingFlowData!.nodes).toHaveLength(1);
  });
});

describe('unknownComponentError', () => {
  it('includes fuzzy suggestions when there are matches', () => {
    const msg = unknownComponentError('slack_send', MANIFESTS);
    expect(msg).toMatch(/slack\.send_message/);
  });

  it('returns no-match message when nothing is similar', () => {
    const msg = unknownComponentError('zzzunknownxyz', MANIFESTS);
    expect(msg).toMatch(/No similar components/);
  });
});
