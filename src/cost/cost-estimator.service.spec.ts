import { CostEstimatorService } from './cost-estimator.service.js';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/cost/component-cost-contract.dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { ComponentCategoryENUM } from '@kineticflux/shared-dto/enums/componentCategory.enum';
import { ComponentKindENUM } from '@kineticflux/shared-dto/enums/componentKind.enum';
import { InputTypeENUM } from '@kineticflux/shared-dto/enums/inputType.enum';
import { BOOTSTRAP_PRICING } from './pricing-table.js';
import type { PricingCacheService } from './pricing-cache.service.js';

function makeCache(): PricingCacheService {
  return {
    lookup: (id: string) => (BOOTSTRAP_PRICING as Record<string, { inputPerMtok: number; outputPerMtok: number; cacheCreationPerMtok?: number; cacheReadPerMtok?: number }>)[id] ?? null,
  } as unknown as PricingCacheService;
}

function manifest(componentId: string, costContract: ComponentCostContractDTO, extra: Partial<ComponentManifestDTO> = {}): ComponentManifestDTO {
  const [vendor, name] = componentId.split('.');
  return {
    componentId,
    vendor,
    name,
    displayName: name,
    description: '',
    icon: '',
    category: ComponentCategoryENUM.LOGIC,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [],
    outputs: [],
    costContract,
    ...extra,
  };
}

const baseManifests: Record<string, ComponentManifestDTO> = {
  'kineticflux.agent': manifest(
    'kineticflux.agent',
    {
      kind: 'agent',
      modelFrom: { handleInput: 'llm' },
      promptInputs: ['input'],
      iterationsFrom: 'maxIterations',
      expectedIterations: 3,
      toolGrowthFactor: 0.5,
    },
    {
      inputs: [
        { type: InputTypeENUM.HANDLE, name: 'llm', displayName: 'LLM', accepts: 'LlmClient' },
        { type: InputTypeENUM.MULTILINE_STRING, name: 'input', displayName: 'Input' },
        { type: InputTypeENUM.INTEGER, name: 'maxIterations', displayName: 'Max Iterations', value: 5 },
      ],
      outputs: [{ type: 'DATA', name: 'response', displayName: 'Response' }],
    },
  ),
  'kineticflux.llm': manifest(
    'kineticflux.llm',
    { kind: 'llmHandle', modelFrom: 'model' },
    {
      inputs: [
        { type: InputTypeENUM.DROPDOWN, name: 'model', displayName: 'Model', options: [], value: 'claude-haiku-4-5' },
        { type: InputTypeENUM.INTEGER, name: 'maxTokens', displayName: 'Max Tokens', value: 1024 },
      ],
      outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }],
    },
  ),
};

function flowAgentLlm(maxIterations: number, inputText: string, modelId: string = 'claude-haiku-4-5'): FlowGraph {
  return {
    nodes: [
      { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: modelId, maxTokens: 1024 } },
      { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: inputText, maxIterations } },
    ],
    edges: [{ id: 'e1', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' }],
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

describe('CostEstimatorService', () => {
  let svc: CostEstimatorService;
  beforeEach(() => {
    svc = new CostEstimatorService(makeCache(), baseManifests);
  });

  it('returns total of zero for an empty flow', () => {
    const r = svc.estimate({
      flowData: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      sampleSizesByVertexId: {},
    });
    expect(r.total).toEqual({ lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' });
    expect(r.perVertex).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('returns total of zero for an Llm-only flow', () => {
    const flowData = {
      nodes: [{ id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-4-5' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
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
      nodes: [{ id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'hi', maxIterations: 5 } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    expect(r.warnings.length).toBeGreaterThan(0);
    expect(r.total.expectedUsd).toBe('0.000000');
  });

  it('emits warning for unknown model id', () => {
    const r = svc.estimate({
      flowData: flowAgentLlm(5, 'a'.repeat(100), 'claude-foo'),
      sampleSizesByVertexId: {},
    });
    expect(r.warnings.some((w) => w.includes("unknown model 'claude-foo'") || w.includes('claude-foo'))).toBe(true);
    expect(r.total.expectedUsd).toBe('0.000000');
  });

  it('reports missing samples via computeMissingSampleVertexIds', () => {
    const flowData: FlowGraph = {
      nodes: [{ id: 'trigger', position: { x: 0, y: 0 }, data: { componentId: 'webhook.trigger' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const svc2 = new CostEstimatorService(makeCache(), {
      'webhook.trigger': manifest('webhook.trigger', { kind: 'apiCall', pricePerCallMicros: '0', outputSize: { kind: 'unknown' } }),
    });
    expect(svc2.computeMissingSampleVertexIds(flowData, {})).toEqual(['trigger']);
  });

  it('does NOT emit a global "Flow contains Loop components" warning', () => {
    // The old global warning is removed; per-Loop warnings (default iteration guess)
    // are emitted instead.
    const svc2 = new CostEstimatorService(makeCache(), {
      'core.loop': manifest('core.loop', {
        kind: 'loop',
        itemsInput: 'items',
        itemsPath: '',
        bodyVertexEndIdInput: 'loopEndId',
        defaultIterations: 5,
      }),
    });
    const flowData: FlowGraph = {
      nodes: [{ id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId: 'loopEnd' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svc2.estimate({ flowData, sampleSizesByVertexId: {} });
    // Should NOT have the old global warning
    expect(r.warnings.every((w) => !w.includes('cost shown is per single iteration'))).toBe(true);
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
        { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-4-5' } },
        { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'a'.repeat(4000), maxIterations: 5 } },
      ],
      edges: [{ id: 'e1', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svc2.estimate({ flowData, sampleSizesByVertexId: {} });
    const agentRow = r.perVertex.find((p) => p.vertexId === 'agent');
    expect(agentRow?.llmVendor).toBe('anthropic');
    expect(agentRow?.inputTokens).toMatch(/^\d+$/);
    expect(agentRow?.outputTokens).toBe('4096');
  });

  it('leaves llmVendor/inputTokens/outputTokens null for Agent vertices with no upstream LLM', () => {
    const flowData: FlowGraph = {
      nodes: [{ id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'hi', maxIterations: 5 } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const agentRow = r.perVertex.find((p) => p.vertexId === 'agent');
    expect(agentRow?.llmVendor).toBeNull();
    expect(agentRow?.inputTokens).toBeNull();
    expect(agentRow?.outputTokens).toBeNull();
  });

  it('omits llmVendor/inputTokens/outputTokens for non-Agent vertices', () => {
    const flowData = {
      nodes: [{ id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-4-5' } }],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as FlowGraph;
    const r = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const llmRow = r.perVertex.find((p) => p.vertexId === 'llm');
    expect(llmRow).toBeDefined();
    expect(llmRow?.llmVendor ?? null).toBeNull();
    expect(llmRow?.inputTokens ?? null).toBeNull();
    expect(llmRow?.outputTokens ?? null).toBeNull();
  });
});

describe('CostEstimatorService — Loop body multiplication', () => {
  // Manifests for loop tests
  const apiCallManifest = manifest('core.apiCall', {
    kind: 'apiCall',
    pricePerCallMicros: '1000', // $0.001
    outputSize: { kind: 'fixed', chars: 100 },
  });

  const loopManifest = manifest('core.loop', {
    kind: 'loop',
    itemsInput: 'items',
    itemsPath: '',
    bodyVertexEndIdInput: 'loopEndId',
    defaultIterations: 5,
  });

  function makeLoopSvc(): CostEstimatorService {
    return new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      'core.apiCall': apiCallManifest,
    });
  }

  /** A flow: [loop] → [apiCall] (body) → [loopEnd (not in manifests, just an id)] */
  function loopFlow(loopEndId = 'loopEnd'): FlowGraph {
    return {
      nodes: [
        { id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId } },
        { id: 'body', position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } },
      ],
      edges: [
        { id: 'e1', source: 'loop', target: 'body' },
        // loopEnd is a node id referenced but not in nodes — that's fine for BFS termination
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  it('multiplies body vertex cost by sampled array length', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 50 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    // $0.001 per call × 50 iterations = $0.05
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(0.05, 5);
    expect(parseFloat(bodyRow!.lowUsd)).toBeCloseTo(0.05, 5);
    expect(parseFloat(bodyRow!.highUsd)).toBeCloseTo(0.05, 5);
  });

  it('falls back to defaultIterations and emits warning when no sample provided', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
    });
    // defaultIterations = 5; $0.001 × 5 = $0.005
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(0.005, 5);
    expect(r.warnings.some((w) => w.includes('iteration count guessed'))).toBe(true);
    // Source must be 'default'
    const loopRow = r.perVertex.find((v) => v.vertexId === 'loop');
    expect(loopRow?.loopIterationsSource).toBe('default');
    expect(loopRow?.loopIterationsUsed).toBe(5);
  });

  it('honors iterationsByLoopVertexId override over sample', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      iterationsByLoopVertexId: { loop: 10 },
      sampleArrayLengthsByLoopVertexId: { loop: 50 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    // override wins: 10 × $0.001 = $0.01
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(0.01, 5);
    const loopRow = r.perVertex.find((v) => v.vertexId === 'loop');
    expect(loopRow?.loopIterationsSource).toBe('override');
    expect(loopRow?.loopIterationsUsed).toBe(10);
  });

  it('compounds nested loop iterations (outer 5, inner 3 → body × 15)', () => {
    const svcL = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      'core.apiCall': apiCallManifest,
    });
    // outer loop → inner loop → body → (inner loopEnd) → (outer loopEnd)
    const flowData: FlowGraph = {
      nodes: [
        { id: 'outerLoop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId: 'outerEnd' } },
        { id: 'innerLoop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId: 'innerEnd' } },
        { id: 'body', position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } },
      ],
      edges: [
        { id: 'e1', source: 'outerLoop', target: 'innerLoop' },
        { id: 'e2', source: 'innerLoop', target: 'body' },
        { id: 'e3', source: 'body', target: 'innerEnd' },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svcL.estimate({
      flowData,
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { outerLoop: 5, innerLoop: 3 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    // outer 5 × inner 3 = 15; $0.001 × 15 = $0.015
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(0.015, 5);
  });

  it('emits Loop reporting row with loopIterationsUsed and loopIterationsSource', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 7 },
    });
    const loopRow = r.perVertex.find((v) => v.vertexId === 'loop');
    expect(loopRow).toBeDefined();
    expect(loopRow?.loopIterationsUsed).toBe(7);
    expect(loopRow?.loopIterationsSource).toBe('sample');
    // Loop itself has $0 cost
    expect(loopRow?.expectedUsd).toBe('0.000000');
  });

  it('does NOT emit the old global "cost shown is per single iteration" warning', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 3 },
    });
    expect(r.warnings.every((w) => !w.includes('cost shown is per single iteration'))).toBe(true);
  });

  it('emits overflow warning when Loop multiplication brings a vertex cost >= $100K', () => {
    // apiCall at $1 per call × 200,000 iterations (clamped to 100K) = $100K exactly → warning.
    const expensiveApiCallManifest = manifest('core.expensiveApiCall', {
      kind: 'apiCall',
      pricePerCallMicros: '1000000', // $1.00
      outputSize: { kind: 'fixed', chars: 100 },
    });
    const svcOverflow = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      'core.expensiveApiCall': expensiveApiCallManifest,
    });
    const flowData: FlowGraph = {
      nodes: [
        { id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId: 'loopEnd' } },
        { id: 'body', position: { x: 0, y: 0 }, data: { componentId: 'core.expensiveApiCall' } },
      ],
      edges: [{ id: 'e1', source: 'loop', target: 'body' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    // 100,000 iterations × $1.00 per call = $100,000 — exactly at the warning threshold.
    const r = svcOverflow.estimate({
      flowData,
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100_000 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(100_000, 0);
    expect(r.warnings.some((w) => w.includes('body') && w.includes('$100,000') && w.includes('Loop iteration multiplication'))).toBe(true);
  });
});
