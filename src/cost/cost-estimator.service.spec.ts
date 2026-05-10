import { CostEstimatorService } from './cost-estimator.service';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/dist/components/component.dto';
import type { FlowGraph } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import { BOOTSTRAP_PRICING } from './pricing-table';
import type { PricingCacheService } from './pricing-cache.service';

function makeCache(): PricingCacheService {
  return {
    lookup: (id: string) =>
      (BOOTSTRAP_PRICING as Record<string, { inputPerMtok: number; outputPerMtok: number }>)[id] ?? null,
  } as unknown as PricingCacheService;
}

function manifest(componentId: string, costContract: any, extra: Partial<ComponentManifestDTO> = {}): ComponentManifestDTO {
  const [vendor, name] = componentId.split('.');
  return {
    componentId, vendor, name, displayName: name, description: '', icon: '',
    category: 'LOGIC' as any, kind: 'ACTION' as any, version: 1,
    inputs: [], outputs: [], costContract,
    ...extra,
  };
}

const baseManifests: Record<string, ComponentManifestDTO> = {
  'kineticflux.agent': manifest('kineticflux.agent', {
    kind: 'agent', modelFrom: { handleInput: 'llm' },
    promptInputs: ['input'], iterationsFrom: 'maxIterations',
    expectedIterations: 3, toolGrowthFactor: 0.5,
  }, {
    inputs: [
      { kind: 'handle', name: 'llm', displayName: 'LLM', accepts: 'LlmClient' } as any,
      { kind: 'multilineString', name: 'input', displayName: 'Input' } as any,
      { kind: 'integer', name: 'maxIterations', displayName: 'Max Iterations', value: 5 } as any,
    ],
    outputs: [{ type: 'DATA', name: 'response', displayName: 'Response' } as any],
  }),
  'kineticflux.llm': manifest('kineticflux.llm',
    { kind: 'llmHandle', modelFrom: 'model' },
    {
      inputs: [
        { kind: 'dropdown', name: 'model', displayName: 'Model', value: 'claude-haiku-4-5' } as any,
        { kind: 'integer', name: 'maxTokens', displayName: 'Max Tokens', value: 1024 } as any,
      ],
      outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' } as any],
    }),
};

function flowAgentLlm(maxIterations: number, inputText: string, modelId: string = 'claude-haiku-4-5'): FlowGraph {
  return {
    nodes: [
      { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: modelId, maxTokens: 1024 } as any } as any,
      { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: inputText, maxIterations } as any } as any,
    ],
    edges: [{ id: 'e1', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' } as any],
    viewport: { x: 0, y: 0, zoom: 1 },
  } as FlowGraph;
}

describe('CostEstimatorService', () => {
  let svc: CostEstimatorService;
  beforeEach(() => { svc = new CostEstimatorService(makeCache(), baseManifests); });

  it('returns total of zero for an empty flow', () => {
    const r = svc.estimate({
      flowData: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } } as any,
      sampleSizesByVertexId: {},
    });
    expect(r.total).toEqual({ lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' });
    expect(r.perVertex).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('returns total of zero for an Llm-only flow', () => {
    const flowData = {
      nodes: [{ id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-4-5' } as any } as any],
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    expect(r.total.expectedUsd).toBe('0.000000');
  });

  it('computes a non-zero range for an Agent + Llm flow with literal input', () => {
    const r = svc.estimate({
      flowData: flowAgentLlm(5, 'a'.repeat(4000)),
      sampleSizesByVertexId: {},
    });
    expect(parseFloat(r.total.expectedUsd)).toBeGreaterThan(0);
    expect(parseFloat(r.total.highUsd)).toBeGreaterThan(parseFloat(r.total.expectedUsd));
    expect(parseFloat(r.total.lowUsd)).toBeLessThanOrEqual(parseFloat(r.total.expectedUsd));
    const agentRow = r.perVertex.find((p) => p.vertexId === 'agent');
    expect(agentRow?.resolvedModelId).toBe('claude-haiku-4-5');
  });

  it('emits warning when Agent has no upstream Llm', () => {
    const flowData: FlowGraph = {
      nodes: [{ id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'hi', maxIterations: 5 } as any } as any],
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.total.expectedUsd).toBe('0.000000');
  });

  it('emits warning for unknown model id', () => {
    const r = svc.estimate({
      flowData: flowAgentLlm(5, 'a'.repeat(100), 'claude-foo'),
      sampleSizesByVertexId: {},
    });
    expect(r.warnings.some((w) => w.includes("unknown model 'claude-foo'") || w.includes("claude-foo"))).toBe(true);
    expect(r.total.expectedUsd).toBe('0.000000');
  });

  it('reports missing samples via computeMissingSampleVertexIds', () => {
    const flowData: FlowGraph = {
      nodes: [{ id: 'trigger', position: { x: 0, y: 0 }, data: { componentId: 'webhook.trigger' } as any } as any],
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const svc2 = new CostEstimatorService(makeCache(), {
      'webhook.trigger': manifest('webhook.trigger', { kind: 'apiCall', pricePerCallUsd: 0, outputSize: { kind: 'unknown' } }),
    });
    expect(svc2.computeMissingSampleVertexIds(flowData, {})).toEqual(['trigger']);
  });

  it('emits Loop warning when flow contains a Loop component', () => {
    const flowData: FlowGraph = {
      nodes: [
        { id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop' } as any } as any,
      ],
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const svc2 = new CostEstimatorService(makeCache(), {
      'core.loop': manifest('core.loop', undefined as any),
    });
    const r = svc2.estimate({ flowData, sampleSizesByVertexId: {} });
    expect(r.warnings.some((w) => /Loop/i.test(w))).toBe(true);
    expect(r.total.expectedUsd).toBe('0.000000');
  });

  it('orders perVertex descending by highUsd', () => {
    const r = svc.estimate({
      flowData: flowAgentLlm(5, 'a'.repeat(4000)),
      sampleSizesByVertexId: {},
    });
    for (let i = 1; i < r.perVertex.length; i++) {
      expect(parseFloat(r.perVertex[i - 1].highUsd)).toBeGreaterThanOrEqual(parseFloat(r.perVertex[i].highUsd));
    }
  });

  it('populates llmVendor + inputTokens + outputTokens on Agent vertex results', () => {
    // Override the llm manifest's vendor to 'anthropic' for this test (baseManifests
    // splits componentId 'kineticflux.llm' into vendor='kineticflux', so we override).
    const manifests: Record<string, ComponentManifestDTO> = {
      ...baseManifests,
      'kineticflux.llm': { ...baseManifests['kineticflux.llm'], vendor: 'anthropic' },
    };
    const svc2 = new CostEstimatorService(makeCache(), manifests);
    // Build a flow that omits maxTokens on the LLM data so outputTokens falls
    // back to DEFAULT_MAX_OUT_TOKENS (4096).
    const flowData: FlowGraph = {
      nodes: [
        { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-4-5' } as any } as any,
        { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'a'.repeat(4000), maxIterations: 5 } as any } as any,
      ],
      edges: [{ id: 'e1', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' } as any],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const r = svc2.estimate({ flowData, sampleSizesByVertexId: {} });
    const agentRow = r.perVertex.find((p) => p.vertexId === 'agent');
    expect(agentRow?.llmVendor).toBe('anthropic');
    expect(agentRow?.inputTokens).toMatch(/^\d+$/);
    expect(agentRow?.outputTokens).toBe('4096');
  });

  it('leaves llmVendor/inputTokens/outputTokens null for Agent vertices with no upstream LLM', () => {
    const flowData: FlowGraph = {
      nodes: [{ id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'hi', maxIterations: 5 } as any } as any],
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const agentRow = r.perVertex.find((p) => p.vertexId === 'agent');
    expect(agentRow?.llmVendor).toBeNull();
    expect(agentRow?.inputTokens).toBeNull();
    expect(agentRow?.outputTokens).toBeNull();
  });

  it('omits llmVendor/inputTokens/outputTokens for non-Agent vertices', () => {
    const flowData = {
      nodes: [{ id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-4-5' } as any } as any],
      edges: [], viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const llmRow = r.perVertex.find((p) => p.vertexId === 'llm');
    expect(llmRow).toBeDefined();
    expect(llmRow?.llmVendor ?? null).toBeNull();
    expect(llmRow?.inputTokens ?? null).toBeNull();
    expect(llmRow?.outputTokens ?? null).toBeNull();
  });
});
