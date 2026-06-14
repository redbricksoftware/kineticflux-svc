import { addNodeTool, unknownComponentError } from '../add-node.tool.js';
import type { AssistToolContext } from '../../types.js';

const MANIFESTS = [
  { componentId: 'http_request', displayName: 'HTTP Request' },
  { componentId: 'slack.send_message', displayName: 'Slack: Send Message' },
];

function buildCtx(overrides?: Partial<AssistToolContext>): AssistToolContext {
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
    } as AssistToolContext['services'],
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

  // svc-06-F1: initialConfig must be scanned for secret-shaped values before
  // they are spread onto node.data and persisted to the flow graph.
  it('svc-06-F1: rejects initialConfig containing a secret-shaped value', async () => {
    const ctx = buildCtx();
    await expect(addNodeTool.handler({ componentId: 'http_request', position: { x: 0, y: 0 }, initialConfig: { apiKey: 'sk_live_4eC39HqLyjWDarjtT1zdp7dc' } }, ctx)).rejects.toThrow(/secret/i);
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
