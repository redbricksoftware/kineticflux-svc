import { CostEstimatorService } from './cost-estimator.service.js';
import type { ComponentManifestDTO, InputDefinitionDTO, OutputDefinitionDTO } from '@kineticflux/shared-dto/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/cost/component-cost-contract.dto';
import { ComponentCategoryENUM, ComponentKindENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { BOOTSTRAP_PRICING } from './pricing-table.js';
import type { PricingCacheService } from './pricing-cache.service.js';

function makeCache(): PricingCacheService {
  return {
    lookup: (id: string) => BOOTSTRAP_PRICING[id] ?? null,
  } as unknown as PricingCacheService;
}

function manifest(componentId: string, costContract: ComponentCostContractDTO, extra: Partial<ComponentManifestDTO> = {}): ComponentManifestDTO {
  const parts = componentId.split('.');
  const vendor = parts[0];
  const name = parts.slice(1).join('.');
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

const llmManifest = manifest(
  'kineticflux.llm',
  { kind: 'llmHandle', modelFrom: 'model' },
  {
    inputs: [
      { kind: 'dropdown', name: 'model', displayName: 'Model', value: 'gpt-4o-mini' },
      { kind: 'integer', name: 'maxTokens', displayName: 'Max Tokens', value: 1024 },
    ] as unknown as InputDefinitionDTO[],
    outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }] as unknown as OutputDefinitionDTO[],
  },
);

const llmExtractManifest = manifest(
  'kineticflux.llm-extract',
  {
    kind: 'llmCall',
    modelFrom: { handleInput: 'llm' },
    promptInputs: ['data', 'instructions', 'systemPrompt'],
    schemaInput: 'schema',
    retryFactor: 2,
  },
  {
    inputs: [
      { kind: 'handle', name: 'llm', displayName: 'LLM', accepts: 'LlmClient' },
      { kind: 'multilineString', name: 'data', displayName: 'Data' },
      { kind: 'multilineString', name: 'instructions', displayName: 'Instructions' },
      { kind: 'multilineString', name: 'systemPrompt', displayName: 'System Prompt' },
      { kind: 'json', name: 'schema', displayName: 'Schema' },
    ] as unknown as InputDefinitionDTO[],
    outputs: [{ type: 'DATA', name: 'result', displayName: 'Result' }] as unknown as OutputDefinitionDTO[],
  },
);

const baseManifests: Record<string, ComponentManifestDTO> = {
  'kineticflux.llm': llmManifest,
  'kineticflux.llm-extract': llmExtractManifest,
};

describe('CostEstimatorService — llmCall', () => {
  let svc: CostEstimatorService;

  beforeEach(() => {
    svc = new CostEstimatorService(makeCache(), baseManifests);
  });

  it('estimates llmCall cost = pricePerCall(model, in, out) * retryFactor', () => {
    const flowData: FlowGraph = {
      nodes: [
        {
          id: 'llm',
          position: { x: 0, y: 0 },
          data: { componentId: 'kineticflux.llm', model: 'gpt-4o-mini', maxTokens: 1024 },
        },
        {
          id: 'ext',
          position: { x: 0, y: 0 },
          data: {
            componentId: 'kineticflux.llm-extract',
            instructions: 'extract all fields',
            data: 'some text to extract from',
            schema: { type: 'object', properties: { a: { type: 'string' } } },
          },
        },
      ],
      edges: [{ id: 'e1', source: 'llm', target: 'ext', sourceHandle: 'llm', targetHandle: 'llm' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const result = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const extEntry = result.perVertex.find((v) => v.vertexId === 'ext');

    expect(extEntry).toBeDefined();
    expect(parseFloat(extEntry!.expectedUsd)).toBeGreaterThan(0);
    // retryFactor = 2 → expected should be >= 2× a single-call (low is single call)
    expect(parseFloat(extEntry!.expectedUsd)).toBeGreaterThanOrEqual(parseFloat(extEntry!.lowUsd) * 2 - 0.000001);
    expect(result.warnings.filter((w) => /llm-extract/.test(w) || /ext/.test(w))).toHaveLength(0);
  });

  it('returns zero cost + warning when no LlmComponent is connected', () => {
    const flowData: FlowGraph = {
      nodes: [
        {
          id: 'ext',
          position: { x: 0, y: 0 },
          data: {
            componentId: 'kineticflux.llm-extract',
            instructions: 'x',
            data: 'y',
            schema: { type: 'object' },
          },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    const result = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const extEntry = result.perVertex.find((v) => v.vertexId === 'ext');

    expect(extEntry).toBeDefined();
    expect(parseFloat(extEntry!.expectedUsd)).toBe(0);
    expect(result.warnings.some((w) => /no LlmComponent/.test(w))).toBe(true);
  });
});
