import { CostEstimatorService } from './cost-estimator.service.js';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/cost/component-cost-contract.dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { ComponentCategoryENUM } from '@kineticflux/shared-dto/enums/componentCategory.enum';
import { ComponentKindENUM } from '@kineticflux/shared-dto/enums/componentKind.enum';
import { FlowEdgeKindENUM } from '@kineticflux/shared-dto/enums/flowEdgeKind.enum';
import { InputTypeENUM } from '@kineticflux/shared-dto/enums/inputType.enum';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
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
        { type: InputTypeENUM.DROPDOWN, name: 'model', displayName: 'Model', options: [], value: 'claude-haiku-5-5' },
        { type: InputTypeENUM.INTEGER, name: 'maxTokens', displayName: 'Max Tokens', value: 1024 },
      ],
      outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }],
    },
  ),
};

function flowAgentLlm(maxIterations: number, inputText: string, modelId: string = 'claude-haiku-5-5'): FlowGraph {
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
      nodes: [{ id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-5-5' } }],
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
    expect(agentRow?.resolvedModelId).toBe('claude-haiku-5-5');
  });

  // svc-046-05, svc-047-04: a node that was dropped on the canvas and not edited has only
  // its component in `data`; the runner fills in the defaults of the manifest.
  it('estimates an untouched node with the defaults the runner gives it', () => {
    const agent = baseManifests['kineticflux.agent'];
    const withPrompt = {
      ...baseManifests,
      'kineticflux.agent': {
        ...agent,
        costContract: { ...agent.costContract, promptInputs: ['input', 'systemPrompt'] } as ComponentCostContractDTO,
        inputs: [...agent.inputs, { type: InputTypeENUM.MULTILINE_STRING, name: 'systemPrompt', displayName: 'Instructions', value: 'You are a helpful assistant.' } as const],
      },
    };
    const service = new CostEstimatorService(makeCache(), withPrompt);
    const graph = (data: Record<string, unknown>, llm: Record<string, unknown>): FlowGraph => ({
      ...flowAgentLlm(5, ''),
      nodes: [
        { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', ...llm } },
        { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', ...data } },
      ],
    });

    const untouched = graph({}, {});
    const r = service.estimate({ flowData: untouched, sampleSizesByVertexId: {} });
    expect(r).toEqual(service.estimate({ flowData: graph({ maxIterations: 5, systemPrompt: 'You are a helpful assistant.' }, { model: 'claude-haiku-5-5', maxTokens: 1024 }), sampleSizesByVertexId: {} }));
    expect(r.perVertex[0]).toMatchObject({ agentMaxIterations: 5, outputTokens: '1024', resolvedModelId: 'claude-haiku-5-5' });
    expect(parseFloat(r.perVertex[0].highUsd)).toBeGreaterThan(4 * parseFloat(r.perVertex[0].lowUsd));
    // The graph of the caller stays as it is.
    expect(untouched.nodes[1].data).toEqual({ componentId: 'kineticflux.agent' });
  });

  // svc-047-05: on a managed tier the runner does not read `model`.
  it.each([
    ['with nothing else', {}],
    ['with the model of an earlier choice still there', { model: 'claude-haiku-5-5' }],
  ])('does not price a step on a managed tier from `model`, and says so (%s)', (_name, llm) => {
    const manifests = Object.fromEntries(ALL_MANIFESTS.map((m) => [m.componentId, m]));
    const service = new CostEstimatorService(makeCache(), manifests);
    for (const componentId of ['kineticflux.agent', 'kineticflux.llm-extract']) {
      expect(manifests[componentId]).toBeDefined();
      const flowData: FlowGraph = {
        nodes: [
          { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', modelSource: 'KF_TIER', ...llm } },
          { id: 'step', position: { x: 0, y: 0 }, data: { componentId, input: 'hi' } },
        ],
        edges: [{ id: 'e1', source: 'llm', target: 'step', sourceHandle: 'llm', targetHandle: 'llm' }],
        viewport: { x: 0, y: 0, zoom: 1 },
      };
      const r = service.estimate({ flowData, sampleSizesByVertexId: {} });
      expect(r.perVertex.find((v) => v.vertexId === 'step')).toMatchObject({ resolvedModelId: null, highUsd: '0.000000' });
      expect(r.warnings).toEqual([expect.stringContaining('the cost of the managed FOCUS tier is not estimated')]);

      flowData.nodes[0].data = { componentId: 'kineticflux.llm', modelSource: 'BYO', provider: 'anthropic', model: 'claude-haiku-5-5' };
      expect(parseFloat(service.estimate({ flowData, sampleSizesByVertexId: {} }).total.highUsd)).toBeGreaterThan(0);
    }
  });

  // svc-047-10
  describe('templates in a prompt', () => {
    const manifests: Record<string, ComponentManifestDTO> = {
      ...baseManifests,
      webhook: manifest('core.webhook', { kind: 'apiCall', pricePerCallMicros: '0', outputSize: { kind: 'unknown' } }, { outputs: [{ type: 'DATA', name: 'body', displayName: 'Body' }] }),
    };
    const flow = (input: string, edges: FlowGraph['edges'] = []): FlowGraph => {
      const graph = flowAgentLlm(5, input);
      return { ...graph, nodes: [...graph.nodes, { id: 'hook-1', position: { x: 0, y: 0 }, data: { componentId: 'webhook' } }], edges: [...graph.edges, ...edges] };
    };
    const estimate = (flowData: FlowGraph) => {
      const r = new CostEstimatorService(makeCache(), manifests).estimate({ flowData, sampleSizesByVertexId: { 'hook-1': 9000 } });
      return { tokens: Number(r.perVertex.find((v) => v.vertexId === 'agent')?.inputTokens), warnings: r.warnings };
    };

    it('count as the output they stand for, next to the text around them', () => {
      expect(estimate(flow('{{hook-1.body}}'))).toEqual({ tokens: 2250, warnings: [] });
      const { tokens } = estimate(flow('Summarize this: {{hook-1.body.a}} and {{ hook-1.body.b | default("-") }}'));
      expect(tokens).toBeGreaterThan(4500);
      expect(tokens).toBeLessThan(4515);
    });

    it('win over a wire to the same input, as they do in the runner', () => {
      const wire = [{ id: 'e2', source: 'hook-1', target: 'agent', sourceHandle: 'body', targetHandle: 'input' }];
      expect(estimate(flow('{{hook-1.body}}{{hook-1.body}}', wire)).tokens).toBe(4500);
      expect(estimate(flow('not a template', wire)).tokens).toBe(2250);
    });

    it('are named in a warning when their size is not known', () => {
      const { tokens, warnings } = estimate(flow('{{$loop.item}} {{gone.body}} {{now | date("iso")}}'));
      expect(tokens).toBeLessThan(20);
      expect(warnings).toEqual([expect.stringContaining('the size of {{$loop.item}}, {{gone.body}} is not known')]);
    });

    it('are plain text when they do not parse, or when the component reads them itself', () => {
      expect(estimate(flow('{{hook-1.}} }}')).tokens).toBeLessThan(20);
      const agent = manifests['kineticflux.agent'];
      const own = { ...manifests, 'kineticflux.agent': { ...agent, inputs: agent.inputs.map((i) => (i.name === 'input' ? { ...i, templateExpressions: false } : i)) as typeof agent.inputs } };
      const r = new CostEstimatorService(makeCache(), own).estimate({ flowData: flow('{{hook-1.body}}'), sampleSizesByVertexId: { 'hook-1': 9000 } });
      expect(Number(r.perVertex.find((v) => v.vertexId === 'agent')?.inputTokens)).toBeLessThan(20);
    });
  });

  it('warns about a size that is only a lower bound (svc-047-08)', () => {
    const r = svc.estimate({ flowData: flowAgentLlm(5, 'hi'), sampleSizesByVertexId: {}, atLimitVertexIds: ['agent', 'not in the graph'] });
    expect(r.warnings).toEqual([expect.stringContaining('Vertex agent: its output had 10000 characters or more in the last run')]);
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
    // The flow omits maxTokens on the LLM data, so it is the 1024 of the manifest.
    const flowData: FlowGraph = {
      nodes: [
        { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-5-5' } },
        { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.agent', input: 'a'.repeat(4000), maxIterations: 5 } },
      ],
      edges: [{ id: 'e1', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svc2.estimate({ flowData, sampleSizesByVertexId: {} });
    const agentRow = r.perVertex.find((p) => p.vertexId === 'agent');
    expect(agentRow?.llmVendor).toBe('anthropic');
    expect(agentRow?.inputTokens).toMatch(/^\d+$/);
    expect(agentRow?.outputTokens).toBe('1024');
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
      nodes: [{ id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: 'claude-haiku-5-5' } }],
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

/**
 * Token accounting through `estimate()`. The other suites drive the Agent arm
 * with literal strings, an empty `sampleSizesByVertexId` and no `tools` wiring,
 * which leaves three branches of the shared prompt tokenizer unexercised end-to-end:
 * the cacheable/fresh split, the tool-growth contribution, and the
 * chars→tokens conversion for upstream-flowed inputs.
 *
 * Sizes are chosen so every expected number is hand-computable: cl100k_base
 * (Claude + older GPT) is exactly 4.0 chars/token, o200k_base is 3.7.
 */
describe('CostEstimatorService — Agent token accounting', () => {
  const AGENT = 'kineticflux.agent-c';
  const llmManifest = manifest('kineticflux.llm', { kind: 'llmHandle', modelFrom: 'model' }, { outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }] });

  function agentManifest(extra: Partial<Extract<ComponentCostContractDTO, { kind: 'agent' }>> = {}): ComponentManifestDTO {
    return manifest(AGENT, {
      kind: 'agent',
      modelFrom: { handleInput: 'llm' },
      promptInputs: ['input', 'systemPrompt'],
      iterationsFrom: 'maxIterations',
      expectedIterations: 3,
      toolGrowthFactor: 0.5,
      cacheableInputs: ['systemPrompt'],
      providerCacheable: 'anthropic-explicit',
      ...extra,
    });
  }

  /** $0-cost data source emitting a fixed char payload. */
  function sourceManifest(componentId: string, chars: number): ComponentManifestDTO {
    return manifest(componentId, { kind: 'apiCall', pricePerCallMicros: '0', outputSize: { kind: 'fixed', chars } });
  }

  const sizeManifests: Record<string, ComponentManifestDTO> = {
    'kineticflux.llm': llmManifest,
    'core.src4000': sourceManifest('core.src4000', 4000),
    'core.src800': sourceManifest('core.src800', 800),
    'core.tool2000': manifest('core.tool2000', { kind: 'tool', outputSize: { kind: 'fixed', chars: 2000 } }),
    'core.sampled': manifest('core.sampled', { kind: 'dbCall', outputSize: { kind: 'unknown' } }),
  };

  /** llm + agent, with `wires` fanning data sources into named agent inputs. */
  function agentFlow(wires: Array<{ id: string; componentId: string; targetHandle: string }>, modelId = 'claude-opus-5-6', maxTokens = 1000): FlowGraph {
    return {
      nodes: [
        { id: 'llm', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm', model: modelId, maxTokens } },
        { id: 'agent', position: { x: 0, y: 0 }, data: { componentId: AGENT, maxIterations: 3 } },
        ...wires.map((w) => ({ id: w.id, position: { x: 0, y: 0 }, data: { componentId: w.componentId } })),
      ],
      edges: [{ id: 'llmEdge', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' }, ...wires.map((w) => ({ id: `edge-${w.id}`, source: w.id, target: 'agent', sourceHandle: 'result', targetHandle: w.targetHandle }))],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
  }

  it('splits cacheable vs fresh input tokens and prices the cache-creation/read rates', () => {
    const svcC = new CostEstimatorService(makeCache(), { ...sizeManifests, [AGENT]: agentManifest() });
    const r = svcC.estimate({
      flowData: agentFlow([
        { id: 'sys', componentId: 'core.src4000', targetHandle: 'systemPrompt' },
        { id: 'usr', componentId: 'core.src800', targetHandle: 'input' },
      ]),
      sampleSizesByVertexId: {},
    });
    const agent = r.perVertex.find((v) => v.vertexId === 'agent')!;
    // 4000 chars / 4.0 = 1000 cacheable; 800 / 4.0 = 200 fresh.
    expect(agent.cacheableInputTokens).toBe('1000');
    expect(agent.freshInputTokens).toBe('200');
    expect(agent.inputTokens).toBe('1200');
    // claude-opus-5-6: in 4, out 20, cacheCreate 5, cacheRead 0.2 per Mtok;
    // maxTokens 1000 → out cost 0.02/iteration; toolGrowthFactor 0.5 grows fresh.
    //   i0: 1000×5/1e6   + 200×4/1e6      + 0.02 = 0.025800
    //   i1: 1000×0.2/1e6 + 200×1.5×4/1e6  + 0.02 = 0.021400
    //   i2: 1000×0.2/1e6 + 200×2.0×4/1e6  + 0.02 = 0.021800
    expect(agent.lowUsd).toBe('0.025800');
    expect(agent.expectedUsd).toBe('0.069000');
    expect(parseFloat(agent.highUsd)).toBeCloseTo(0.069 * 1.1, 9);
  });

  it('bills the whole prompt at the input rate when the contract declares no cache support', () => {
    // Negative control for the split above: same graph, same tokens, no
    // providerCacheable/cacheableInputs → every token bills at inputPerMtok.
    //   i0: 1200×4/1e6     + 0.02 = 0.024800
    //   i1: 1200×1.5×4/1e6 + 0.02 = 0.027200
    //   i2: 1200×2.0×4/1e6 + 0.02 = 0.029600
    const svcC = new CostEstimatorService(makeCache(), {
      ...sizeManifests,
      [AGENT]: agentManifest({ cacheableInputs: undefined, providerCacheable: undefined }),
    });
    const r = svcC.estimate({
      flowData: agentFlow([
        { id: 'sys', componentId: 'core.src4000', targetHandle: 'systemPrompt' },
        { id: 'usr', componentId: 'core.src800', targetHandle: 'input' },
      ]),
      sampleSizesByVertexId: {},
    });
    const agent = r.perVertex.find((v) => v.vertexId === 'agent')!;
    expect(agent.cacheableInputTokens).toBe('0');
    expect(agent.freshInputTokens).toBe('1200');
    expect(agent.expectedUsd).toBe('0.081600');
  });

  it('adds tool-emitting vertices at toolGrowthFactor, always on the fresh side', () => {
    const svcC = new CostEstimatorService(makeCache(), { ...sizeManifests, [AGENT]: agentManifest() });
    const r = svcC.estimate({
      flowData: agentFlow([
        { id: 'sys', componentId: 'core.src4000', targetHandle: 'systemPrompt' },
        { id: 'usr', componentId: 'core.src800', targetHandle: 'input' },
        { id: 'tool', componentId: 'core.tool2000', targetHandle: 'tools' },
      ]),
      sampleSizesByVertexId: {},
    });
    const agent = r.perVertex.find((v) => v.vertexId === 'agent')!;
    // tool: 2000 chars / 4.0 = 500 tokens × 0.5 growth = 250, added to fresh.
    expect(agent.freshInputTokens).toBe('450');
    expect(agent.cacheableInputTokens).toBe('1000');
    //   i0: 0.005  + 450×4/1e6     + 0.02 = 0.026800
    //   i1: 0.0002 + 450×1.5×4/1e6 + 0.02 = 0.022900
    //   i2: 0.0002 + 450×2.0×4/1e6 + 0.02 = 0.023800
    expect(agent.expectedUsd).toBe('0.073500');
  });

  it("converts upstream-flowed sample chars with the model's own chars/token ratio", () => {
    const svcC = new CostEstimatorService(makeCache(), { ...sizeManifests, [AGENT]: agentManifest() });
    const flowData = agentFlow([{ id: 'sampled', componentId: 'core.sampled', targetHandle: 'input' }]);
    // cl100k_base (Claude): 4000 / 4.0 = 1000 tokens exactly.
    const claude = svcC.estimate({ flowData, sampleSizesByVertexId: { sampled: 4000 } });
    expect(claude.perVertex.find((v) => v.vertexId === 'agent')!.freshInputTokens).toBe('1000');

    // o200k_base (GPT): 4000 / 3.7 = 1081.08… → 1081.
    const gpt = svcC.estimate({
      flowData: agentFlow([{ id: 'sampled', componentId: 'core.sampled', targetHandle: 'input' }], 'gpt-6-luna'),
      sampleSizesByVertexId: { sampled: 4000 },
    });
    expect(gpt.perVertex.find((v) => v.vertexId === 'agent')!.freshInputTokens).toBe('1081');
  });

  it("resolves the Agent's model handle from contract.modelFrom.handleInput", () => {
    const svcC = new CostEstimatorService(makeCache(), {
      ...sizeManifests,
      [AGENT]: agentManifest({ modelFrom: { handleInput: 'brain' } }),
    });
    const flowData = agentFlow([]);
    flowData.edges[0].targetHandle = 'brain';
    const r = svcC.estimate({ flowData, sampleSizesByVertexId: {} });
    const agent = r.perVertex.find((v) => v.vertexId === 'agent')!;
    expect(agent.resolvedModelId).toBe('claude-opus-5-6');
    expect(r.warnings.some((w) => /no LlmComponent/.test(w))).toBe(false);
  });

  it('bounds the simulated iteration count so an absurd maxIterations cannot hang the estimator', () => {
    const svcC = new CostEstimatorService(makeCache(), { ...sizeManifests, [AGENT]: agentManifest() });
    const flowData = agentFlow([{ id: 'usr', componentId: 'core.src800', targetHandle: 'input' }]);
    (flowData.nodes.find((n) => n.id === 'agent')!.data as Record<string, unknown>).maxIterations = 1_000_000_000;
    const started = Date.now();
    const r = svcC.estimate({ flowData, sampleSizesByVertexId: {} });
    expect(Date.now() - started).toBeLessThan(2000);
    const agent = r.perVertex.find((v) => v.vertexId === 'agent')!;
    expect(agent.highUsd).toMatch(/^\d+(\.\d+)?$/);
    expect(r.warnings.some((w) => w.includes('agent') && w.includes('iteration'))).toBe(true);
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

  /**
   * A flow: [loop] --item--> [apiCall] (body) --> [loopEnd].
   *
   * Mirrors what the canvas actually persists: the body hangs off the Loop's
   * `item` handle and terminates at the paired LoopEnd. Body membership follows
   * `loopScopes` of shared-dto, the rule of the engine, so a fixture without the `item` handle or without a
   * path into LoopEnd describes a graph that could not run.
   */
  function loopFlow(loopEndId = 'loopEnd'): FlowGraph {
    return {
      nodes: [
        { id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId } },
        { id: 'body', position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } },
        { id: loopEndId, position: { x: 0, y: 0 }, data: { componentId: 'core.loop-end' } },
      ],
      edges: [
        { id: 'e1', source: 'loop', target: 'body', sourceHandle: 'item' },
        { id: 'e2', source: 'body', target: loopEndId, sourceHandle: 'result', targetHandle: 'bodyResult' },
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

  /**
   * `depth` nested Loops around one apiCall body:
   *   loop0 --item--> loop1 --item--> … --> body --> end_{n-1} --> … --> end0
   * Each loopN pairs with endN, so the body sits inside every loop and its
   * multiplier is the product of all of their iteration counts.
   */
  function nestedLoopFlow(depth: number, bodyComponentId = 'core.apiCall'): FlowGraph {
    const nodes: FlowGraph['nodes'] = [];
    const edges: FlowGraph['edges'] = [];
    for (let i = 0; i < depth; i++) {
      nodes.push({ id: `loop${i}`, position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId: `end${i}` } });
      nodes.push({ id: `end${i}`, position: { x: 0, y: 0 }, data: { componentId: 'core.loop-end' } });
      const next = i === depth - 1 ? 'body' : `loop${i + 1}`;
      edges.push({ id: `in${i}`, source: `loop${i}`, target: next, sourceHandle: 'item' });
      const back = i === depth - 1 ? 'body' : `end${i + 1}`;
      edges.push({ id: `out${i}`, source: back, target: `end${i}`, sourceHandle: 'result', targetHandle: 'bodyResult' });
    }
    nodes.push({ id: 'body', position: { x: 0, y: 0 }, data: { componentId: bodyComponentId } });
    return { nodes, edges, viewport: { x: 0, y: 0, zoom: 1 } };
  }

  it('compounds nested loop iterations (outer 5, inner 3 → body × 15)', () => {
    const svcL = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      'core.apiCall': apiCallManifest,
    });
    const r = svcL.estimate({
      flowData: nestedLoopFlow(2),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop0: 5, loop1: 3 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    // outer 5 × inner 3 = 15; $0.001 × 15 = $0.015
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(0.015, 5);
  });

  it("does NOT multiply a vertex wired from the Loop's `done` handle (post-loop, runs once)", () => {
    const svcL = makeLoopSvc();
    const flowData = loopFlow();
    flowData.nodes.push({ id: 'summary', position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } });
    // `done` fires once, after every iteration — its consumers are post-loop.
    flowData.edges.push({ id: 'e3', source: 'loop', target: 'summary', sourceHandle: 'done', targetHandle: 'input' });

    const r = svcL.estimate({
      flowData,
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100 },
    });
    expect(parseFloat(r.perVertex.find((v) => v.vertexId === 'body')!.expectedUsd)).toBeCloseTo(0.1, 6);
    expect(parseFloat(r.perVertex.find((v) => v.vertexId === 'summary')!.expectedUsd)).toBeCloseTo(0.001, 6);
  });

  it('counts a step that runs in several places in each of them', () => {
    const { nodes, edges } = loopFlow();
    const copy = (id: string) => (id === 'loop' || id === 'body' || id === 'loopEnd' ? `${id}2` : id);
    const r = makeLoopSvc().estimate({
      flowData: {
        nodes: [
          ...nodes,
          ...nodes.map((n) => ({ ...n, id: copy(n.id), data: { ...n.data, ...(n.id === 'loop' ? { loopEndId: 'loopEnd2' } : {}) } })),
          ...['before', 'handler'].map((id) => ({ id, position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } })),
        ],
        edges: [
          ...edges,
          ...edges.map((e) => ({ ...e, id: `${e.id}-2`, source: copy(e.source), target: copy(e.target) })),
          ...['before', 'body', 'body2'].map((source) => ({ id: `failed-${source}`, source, target: 'handler', sourceHandle: '__error__', targetHandle: 'error', data: { kind: FlowEdgeKindENUM.ERROR } })),
        ],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100, loop2: 10 },
    });
    // Once in the flow, and once per item of each loop.
    expect(parseFloat(r.perVertex.find((v) => v.vertexId === 'handler')!.expectedUsd)).toBeCloseTo(0.111, 6);
  });

  it('multiplies a side branch of the body, and not a step that also follows the loop', () => {
    const svcL = makeLoopSvc();
    const flowData = loopFlow();
    // The engine runs `side` once per item, although it has no path into LoopEnd.
    // `after` has to wait for the end of the loop.
    for (const id of ['side', 'after']) {
      flowData.nodes.push({ id, position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } });
      flowData.edges.push({ id: `body-${id}`, source: 'body', target: id, sourceHandle: 'result', targetHandle: 'input' });
    }
    flowData.edges.push({ id: 'done', source: 'loop', target: 'after', sourceHandle: 'done', targetHandle: 'other' });

    const r = svcL.estimate({
      flowData,
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100 },
    });
    const cost = Object.fromEntries(r.perVertex.map((v) => [v.vertexId, parseFloat(v.expectedUsd)]));
    expect(cost).toMatchObject({ body: 0.1, side: 0.1, after: 0.001 });
  });

  it('warns and multiplies nothing when the body has no path into LoopEnd: that loop cannot run', () => {
    const svcL = makeLoopSvc();
    const flowData = loopFlow();
    flowData.edges.pop();
    const r = svcL.estimate({ flowData, sampleSizesByVertexId: {}, sampleArrayLengthsByLoopVertexId: { loop: 100 } });
    expect(parseFloat(r.perVertex.find((v) => v.vertexId === 'body')!.expectedUsd)).toBeCloseTo(0.001, 6);
    expect(r.warnings).toContainEqual(expect.stringContaining('no body sub-graph found'));
  });

  it('warns and multiplies nothing when no body is wired from the `item` handle', () => {
    const svcL = makeLoopSvc();
    const flowData: FlowGraph = {
      nodes: [
        { id: 'loop', position: { x: 0, y: 0 }, data: { componentId: 'core.loop', loopEndId: 'loopEnd' } },
        { id: 'summary', position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } },
      ],
      edges: [{ id: 'e1', source: 'loop', target: 'summary', sourceHandle: 'done', targetHandle: 'input' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const r = svcL.estimate({ flowData, sampleSizesByVertexId: {}, sampleArrayLengthsByLoopVertexId: { loop: 100 } });
    expect(parseFloat(r.perVertex.find((v) => v.vertexId === 'summary')!.expectedUsd)).toBeCloseTo(0.001, 6);
    expect(r.warnings.some((w) => w.includes('loop') && w.includes('item'))).toBe(true);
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
    const svcOverflow = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      // $1.00 per call
      'core.apiCall': manifest('core.apiCall', { kind: 'apiCall', pricePerCallMicros: '1000000', outputSize: { kind: 'fixed', chars: 100 } }),
    });
    // 100,000 iterations × $1.00 per call = $100,000 — exactly at the warning threshold.
    const r = svcOverflow.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100_000 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body');
    expect(parseFloat(bodyRow!.expectedUsd)).toBeCloseTo(100_000, 0);
    expect(r.warnings.some((w) => w.includes('body') && w.includes('$100,000') && w.includes('Loop iteration multiplication'))).toBe(true);
  });

  // The response DTO pins every money field to /^\d+(\.\d+)?$/ and numeric(12,6),
  // so no input — however absurd — may produce a string outside that contract.
  const MONEY = /^\d+(\.\d+)?$/;
  const CEILING = '999999.999999';

  it('clamps a vertex cost that breaches numeric(12,6) after Loop multiplication, and says so', () => {
    const svcOverflow = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      // $100 per call × 100,000 iterations = $10,000,000 — well past the ceiling.
      'core.apiCall': manifest('core.apiCall', { kind: 'apiCall', pricePerCallMicros: '100000000', outputSize: { kind: 'fixed', chars: 100 } }),
    });
    const r = svcOverflow.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100_000 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body')!;
    expect(bodyRow.expectedUsd).toBe(CEILING);
    expect(bodyRow.lowUsd).toMatch(MONEY);
    expect(bodyRow.highUsd).toBe(CEILING);
    expect(r.total.expectedUsd).toMatch(MONEY);
    // The clamped number is a lie about magnitude on its own — the warning must
    // carry the real one.
    expect(r.warnings.some((w) => w.includes('body') && w.includes('10000000') && w.includes('999999.999999'))).toBe(true);
  });

  it('never emits exponential notation, even when nesting drives the product past 1e21', () => {
    const svcOverflow = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      'core.apiCall': manifest('core.apiCall', { kind: 'apiCall', pricePerCallMicros: '100000000', outputSize: { kind: 'fixed', chars: 100 } }),
    });
    // 4 nested loops × 100K each = 1e20 iterations; × $100/call = $1e22, which
    // toFixed(6) would render as "1e+22" — a DTO-contract violation.
    const r = svcOverflow.estimate({
      flowData: nestedLoopFlow(4),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop0: 100_000, loop1: 100_000, loop2: 100_000, loop3: 100_000 },
    });
    for (const v of r.perVertex) {
      expect(v.lowUsd).toMatch(MONEY);
      expect(v.expectedUsd).toMatch(MONEY);
      expect(v.highUsd).toMatch(MONEY);
    }
    expect(r.total.lowUsd).toMatch(MONEY);
    expect(r.total.expectedUsd).toMatch(MONEY);
    expect(r.total.highUsd).toMatch(MONEY);
    expect(r.perVertex.find((v) => v.vertexId === 'body')!.expectedUsd).toBe(CEILING);
  });

  it('clamps the TOTAL when several clamped vertices sum past the ceiling', () => {
    const svcOverflow = new CostEstimatorService(makeCache(), {
      'core.loop': loopManifest,
      'core.apiCall': manifest('core.apiCall', { kind: 'apiCall', pricePerCallMicros: '100000000', outputSize: { kind: 'fixed', chars: 100 } }),
    });
    const flowData = loopFlow();
    flowData.nodes.push({ id: 'body2', position: { x: 0, y: 0 }, data: { componentId: 'core.apiCall' } });
    flowData.edges.push({ id: 'e3', source: 'loop', target: 'body2', sourceHandle: 'item', targetHandle: 'input' });
    flowData.edges.push({ id: 'e4', source: 'body2', target: 'loopEnd', sourceHandle: 'result', targetHandle: 'bodyResult' });

    const r = svcOverflow.estimate({
      flowData,
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: 100_000 },
    });
    expect(r.total.expectedUsd).toBe(CEILING);
    expect(r.total.highUsd).toBe(CEILING);
    expect(r.warnings.some((w) => w.toLowerCase().includes('total'))).toBe(true);
  });

  it('ignores a non-finite sampled iteration count instead of multiplying by NaN', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      sampleArrayLengthsByLoopVertexId: { loop: Number.NaN },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body')!;
    expect(bodyRow.expectedUsd).toMatch(MONEY);
    // Falls through to the contract default (5), exactly as if no sample existed.
    expect(parseFloat(bodyRow.expectedUsd)).toBeCloseTo(0.005, 6);
    expect(r.perVertex.find((v) => v.vertexId === 'loop')!.loopIterationsSource).toBe('default');
  });

  it('ignores a non-finite iteration override instead of multiplying by NaN', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      iterationsByLoopVertexId: { loop: Number.POSITIVE_INFINITY },
      sampleArrayLengthsByLoopVertexId: { loop: 4 },
    });
    const bodyRow = r.perVertex.find((v) => v.vertexId === 'body')!;
    expect(bodyRow.expectedUsd).toMatch(MONEY);
    // Falls back to the sample (4), not to Infinity.
    expect(parseFloat(bodyRow.expectedUsd)).toBeCloseTo(0.004, 6);
  });

  it('warns when an over-ceiling iteration override is clamped, instead of clamping silently', () => {
    const svcL = makeLoopSvc();
    const r = svcL.estimate({
      flowData: loopFlow(),
      sampleSizesByVertexId: {},
      iterationsByLoopVertexId: { loop: 250_000 },
    });
    expect(parseFloat(r.perVertex.find((v) => v.vertexId === 'body')!.expectedUsd)).toBeCloseTo(100, 6);
    expect(r.warnings.some((w) => w.includes('250000') && w.includes('100K'))).toBe(true);
  });
});
