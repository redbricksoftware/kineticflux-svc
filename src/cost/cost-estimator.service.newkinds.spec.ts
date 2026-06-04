import { CostEstimatorService } from './cost-estimator.service.js';
import type { ComponentManifestDTO, InputDefinitionDTO, OutputDefinitionDTO } from '@kineticflux/shared-dto/components/component.dto';
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/cost/component-cost-contract.dto';
import { ComponentCategoryENUM, ComponentKindENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto/runs/flow.entity';
import { BOOTSTRAP_PRICING } from './pricing-table.js';
import type { PricingCacheService } from './pricing-cache.service.js';

// RC-15 regression coverage: dbCall / embeddingCall / ragCall used to ride an
// `any` cast on the component manifests. Once typed into ComponentCostContractDTO,
// the estimator must (a) NOT throw "unknown costContract.kind" and (b) NOT crash
// size-propagation on a missing outputSize. The router-shape llmCall (modelFrom
// only, no promptInputs/schemaInput/retryFactor) must also estimate cleanly.

function makeCache(): PricingCacheService {
  return { lookup: (id: string) => BOOTSTRAP_PRICING[id] ?? null } as unknown as PricingCacheService;
}

function manifest(componentId: string, costContract: ComponentCostContractDTO, extra: Partial<ComponentManifestDTO> = {}): ComponentManifestDTO {
  const parts = componentId.split('.');
  return {
    componentId,
    vendor: parts[0],
    name: parts.slice(1).join('.'),
    displayName: parts.slice(1).join('.'),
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

const manifests: Record<string, ComponentManifestDTO> = {
  'kineticflux.database-query': manifest('kineticflux.database-query', { kind: 'dbCall', outputSize: { kind: 'unknown' } }),
  'kineticflux.embedding': manifest('kineticflux.embedding', { kind: 'embeddingCall', modelFrom: 'model', outputSize: { kind: 'unknown' } }),
  'kineticflux.rag': manifest('kineticflux.rag', { kind: 'ragCall', modelFrom: 'embeddingModel', outputSize: { kind: 'unknown' } }),
  'kineticflux.llm': manifest(
    'kineticflux.llm',
    { kind: 'llmHandle', modelFrom: 'model' },
    {
      inputs: [{ kind: 'dropdown', name: 'model', displayName: 'Model', value: 'gpt-4o-mini' }] as unknown as InputDefinitionDTO[],
      outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'LLM', handleType: 'LlmClient' }] as unknown as OutputDefinitionDTO[],
    },
  ),
  // Router-shape llmCall: modelFrom only, no promptInputs/schemaInput/retryFactor.
  'kineticflux.llm-router': manifest('kineticflux.llm-router', { kind: 'llmCall', modelFrom: { handleInput: 'llm' } }, {
    inputs: [{ kind: 'handle', name: 'llm', displayName: 'LLM', accepts: 'LlmClient' }] as unknown as InputDefinitionDTO[],
  }),
};

function node(id: string, componentId: string, data: Record<string, unknown> = {}) {
  return { id, position: { x: 0, y: 0 }, data: { componentId, ...data } };
}

describe('CostEstimatorService — dbCall/embeddingCall/ragCall/router-llmCall (RC-15)', () => {
  let svc: CostEstimatorService;
  beforeEach(() => {
    svc = new CostEstimatorService(makeCache(), manifests);
  });

  it('estimates a dbCall vertex as $0 without throwing', () => {
    const flowData: FlowGraph = {
      nodes: [node('db', 'kineticflux.database-query')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const result = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const entry = result.perVertex.find((v) => v.vertexId === 'db');
    expect(entry).toBeDefined();
    expect(parseFloat(entry!.expectedUsd)).toBe(0);
  });

  it('estimates embeddingCall and ragCall as $0 with a pending-pricing warning', () => {
    const flowData: FlowGraph = {
      nodes: [node('emb', 'kineticflux.embedding'), node('rag', 'kineticflux.rag')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const result = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    expect(parseFloat(result.perVertex.find((v) => v.vertexId === 'emb')!.expectedUsd)).toBe(0);
    expect(parseFloat(result.perVertex.find((v) => v.vertexId === 'rag')!.expectedUsd)).toBe(0);
    expect(result.warnings.some((w) => /embeddingCall cost not yet estimated/.test(w))).toBe(true);
    expect(result.warnings.some((w) => /ragCall cost not yet estimated/.test(w))).toBe(true);
  });

  it('estimates a router-shape llmCall (modelFrom only) without throwing', () => {
    const flowData: FlowGraph = {
      nodes: [
        node('llm', 'kineticflux.llm', { model: 'gpt-4o-mini' }),
        node('router', 'kineticflux.llm-router'),
      ],
      edges: [{ id: 'e1', source: 'llm', target: 'router', sourceHandle: 'llm', targetHandle: 'llm' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const result = svc.estimate({ flowData, sampleSizesByVertexId: {} });
    const entry = result.perVertex.find((v) => v.vertexId === 'router');
    expect(entry).toBeDefined();
    // No promptInputs/schema → ~$0, but crucially no throw and no NaN.
    expect(Number.isFinite(parseFloat(entry!.expectedUsd))).toBe(true);
  });
});
