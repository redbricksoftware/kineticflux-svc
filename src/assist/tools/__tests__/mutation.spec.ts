import { addNodeTool } from '../mutation/add-node.tool';
import { addEdgeTool } from '../mutation/add-edge.tool';
import { setFieldValueTool } from '../mutation/set-field-value.tool';
import { applyTemplateTool } from '../mutation/apply-template.tool';
import { looksLikeSecret } from '../mutation/secret-pattern-detector';
import { AssistToolContext } from '../types';

function buildCtx(overrides: Partial<AssistToolContext> = {}): AssistToolContext {
  return {
    organizationId: 'org-1',
    actorUserId: 'user-1',
    flowId: 'flow-1',
    conversationId: 'conv-1',
    workingFlowData: { vertices: [], edges: [] },
    emit: jest.fn(),
    services: {
      components: {
        listManifests: () => [
          {
            componentId: 'http.request',
            displayName: 'HTTP Request',
            inputs: [
              { name: 'url', type: 'string' },
              { name: 'apiKey', type: 'string' },
            ],
            outputs: [{ name: 'body', type: 'string' }],
          },
        ],
      },
      flows: {},
      templates: { applyTo: jest.fn().mockResolvedValue({ vertices: [{ id: 'v-new', componentId: 'http.request' }], edges: [] }) },
      secretRefs: {},
      componentAiMetadata: {},
    },
    ...overrides,
  };
}

describe('mutation tools', () => {
  describe('add_node', () => {
    it('inserts a vertex into workingFlowData', async () => {
      const ctx = buildCtx();
      const r = (await addNodeTool.handler({ componentId: 'http.request', position: { x: 100, y: 200 } }, ctx)) as { vertexId: string };
      expect(ctx.workingFlowData.vertices).toHaveLength(1);
      expect(r.vertexId).toBeTruthy();
    });

    it('rejects unknown componentId', async () => {
      const ctx = buildCtx();
      await expect(addNodeTool.handler({ componentId: 'nope', position: { x: 0, y: 0 } }, ctx)).rejects.toThrow(/unknown/i);
    });
  });

  describe('add_edge', () => {
    it('inserts an edge between existing vertices', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request' });
      ctx.workingFlowData.vertices.push({ id: 'v-2', componentId: 'http.request' });
      const r = (await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)) as { edgeId: string };
      expect(ctx.workingFlowData.edges).toHaveLength(1);
      expect(r.edgeId).toBeTruthy();
    });

    it('rejects edge against missing vertex', async () => {
      const ctx = buildCtx();
      await expect(addEdgeTool.handler({ sourceVertexId: 'nope', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)).rejects.toThrow();
    });

    it('rejects self-loop (sourceVertexId === targetVertexId)', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request' });
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-1', targetInput: 'url' }, ctx)).rejects.toThrow(/self-loop/i);
    });

    it('rejects duplicate quad (same source/sourceHandle/target/targetHandle, different id)', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request' });
      ctx.workingFlowData.vertices.push({ id: 'v-2', componentId: 'http.request' });
      // First call succeeds
      await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx);
      // Second call with the same quad must be rejected
      await expect(addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-2', targetInput: 'url' }, ctx)).rejects.toThrow(/duplicate edge/i);
    });

    it('allows fan-in: different source into the same target handle', async () => {
      // Fan-in is permitted — runner and canvas do not enforce single-inbound.
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request' });
      ctx.workingFlowData.vertices.push({ id: 'v-2', componentId: 'http.request' });
      ctx.workingFlowData.vertices.push({ id: 'v-3', componentId: 'http.request' });
      await addEdgeTool.handler({ sourceVertexId: 'v-1', sourceOutput: 'body', targetVertexId: 'v-3', targetInput: 'url' }, ctx);
      // Different source (v-2) into same target handle — allowed
      const r = (await addEdgeTool.handler({ sourceVertexId: 'v-2', sourceOutput: 'body', targetVertexId: 'v-3', targetInput: 'url' }, ctx)) as { edgeId: string };
      expect(r.edgeId).toBeTruthy();
      expect(ctx.workingFlowData.edges).toHaveLength(2);
    });
  });

  describe('set_field_value', () => {
    it('writes a non-secret value into the vertex config', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request', data: { config: {} } });
      const r = (await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: 'https://example.com' }, ctx)) as { applied: boolean };
      expect(r.applied).toBe(true);
      expect((ctx.workingFlowData.vertices[0] as { data: { config: { url: string } } }).data.config.url).toBe('https://example.com');
    });

    it('writes a variable-name reference for secret fields', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request', data: { config: {} } });
      const r = (await setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'apiKey', value: { variableName: 'KF_VAR_apiKey_abc' } }, ctx)) as { applied: boolean };
      expect(r.applied).toBe(true);
    });

    it('rejects values that look like raw secrets', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request', data: { config: {} } });
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'apiKey', value: 'sk_live_4eC39HqLyjWDarjtT1zdp7dc' }, ctx)).rejects.toThrow(/looks like a secret/i);
    });

    it('rejects a fieldName that is not in the manifest', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'http.request', data: { config: {} } });
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'madeUpField', value: 'some-value' }, ctx)).rejects.toThrow(/field not in manifest/i);
    });

    it('rejects when the vertex componentId resolves to no manifest', async () => {
      const ctx = buildCtx();
      // componentId 'unknown.component' is not registered in the mock manifest list
      ctx.workingFlowData.vertices.push({ id: 'v-1', componentId: 'unknown.component', data: { config: {} } });
      await expect(setFieldValueTool.handler({ vertexId: 'v-1', fieldName: 'url', value: 'https://example.com' }, ctx)).rejects.toThrow(/no manifest found/i);
    });
  });

  describe('looksLikeSecret', () => {
    it.each([
      ['sk_live_4eC39HqLyjWDarjtT1zdp7dc', true],
      ['Bearer abcd1234567890', true],
      ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxIn0.signature_x', true],
      ['hello world', false],
      ['https://example.com', false],
      // whitespace tolerance
      ['   sk_live_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', true],
      ['sk_live_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA   ', true],
      // AWS access key
      ['AKIAIOSFODNN7EXAMPLE', true],
      // Google API key (AIzaSy + exactly 33 chars)
      ['AIzaSy' + 'A'.repeat(33), true],
      // GitHub fine-grained PAT (github_pat_ + 82 chars)
      ['github_pat_' + 'A'.repeat(82), true],
      // regression: plain string still false
      ['hello world again', false],
    ])('detects %p -> %p', (v, expected) => {
      expect(looksLikeSecret(v as string)).toBe(expected);
    });
  });

  describe('apply_template', () => {
    it('regenerates ids and merges into workingFlowData on empty flow', async () => {
      const ctx = buildCtx();
      const r = (await applyTemplateTool.handler({ templateId: 't-1' }, ctx)) as { appliedVertexCount: number; appliedEdgeCount: number };
      expect(r.appliedVertexCount).toBeGreaterThan(0);
      expect(ctx.workingFlowData.vertices.length).toBeGreaterThan(0);
    });

    it('rejects when target flow already has vertices', async () => {
      const ctx = buildCtx();
      ctx.workingFlowData.vertices.push({ id: 'pre' });
      await expect(applyTemplateTool.handler({ templateId: 't-1' }, ctx)).rejects.toThrow(/empty/i);
    });
  });
});
