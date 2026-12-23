import { propagateSizes } from './size-propagation.js';
import type { FlowGraph, FlowNode, FlowNodeData } from '@kineticflux/shared-dto/runs/flow.entity';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/components/component.dto';
import { ComponentCategoryENUM } from '@kineticflux/shared-dto/enums/componentCategory.enum';
import { ComponentKindENUM } from '@kineticflux/shared-dto/enums/componentKind.enum';
import { InputTypeENUM } from '@kineticflux/shared-dto/enums/inputType.enum';

function node(id: string, componentId: string, data: FlowNodeData = {}): FlowNode {
  return { id, position: { x: 0, y: 0 }, data: { componentId, ...data } };
}

const fakeManifests: Record<string, ComponentManifestDTO> = {
  'core.filter': {
    componentId: 'core.filter',
    vendor: 'core',
    name: 'filter',
    displayName: 'Filter',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.LOGIC,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [{ type: InputTypeENUM.DATA, name: 'items', displayName: 'Items' }],
    outputs: [],
    costContract: { kind: 'passthrough', outputSize: { kind: 'echoInput' } },
  },
  'kineticflux.llm': {
    componentId: 'kineticflux.llm',
    vendor: 'kineticflux',
    name: 'llm',
    displayName: 'Llm',
    description: '',
    icon: '',
    category: ComponentCategoryENUM.AGENT,
    kind: ComponentKindENUM.ACTION,
    version: 1,
    changelog: [],
    inputs: [],
    outputs: [{ type: 'HANDLE', name: 'llm', displayName: 'Language Model', handleType: 'LlmClient' }],
    costContract: { kind: 'llmHandle', modelFrom: 'model' },
  },
};

describe('propagateSizes', () => {
  it('uses fixed size when contract specifies it', () => {
    const flowData: FlowGraph = {
      nodes: [node('a', 'core.fixed_emitter')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const manifests: Record<string, ComponentManifestDTO> = {
      'core.fixed_emitter': {
        ...fakeManifests['core.filter'],
        componentId: 'core.fixed_emitter',
        costContract: { kind: 'tool', outputSize: { kind: 'fixed', chars: 250 } },
      },
    };
    const sizes = propagateSizes(flowData, manifests, {});
    expect(sizes.outputCharSize.get('a')).toBe(250);
    expect(sizes.missingSampleVertexIds).toEqual([]);
  });

  it('echoes input size for passthrough', () => {
    const flowData: FlowGraph = {
      nodes: [node('upstream', 'core.fixed_emitter'), node('filter', 'core.filter')],
      edges: [{ id: 'e1', source: 'upstream', target: 'filter', targetHandle: 'items' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const manifests: Record<string, ComponentManifestDTO> = {
      'core.fixed_emitter': {
        ...fakeManifests['core.filter'],
        componentId: 'core.fixed_emitter',
        costContract: { kind: 'tool', outputSize: { kind: 'fixed', chars: 800 } },
      },
      'core.filter': fakeManifests['core.filter'],
    };
    const sizes = propagateSizes(flowData, manifests, {});
    expect(sizes.outputCharSize.get('filter')).toBe(800);
  });

  it('reports missing sample for unknown-size vertex without sample', () => {
    const flowData: FlowGraph = {
      nodes: [node('trigger', 'webhook.trigger')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const manifests: Record<string, ComponentManifestDTO> = {
      'webhook.trigger': {
        ...fakeManifests['core.filter'],
        componentId: 'webhook.trigger',
        costContract: { kind: 'apiCall', pricePerCallMicros: '0', outputSize: { kind: 'unknown' } },
      },
    };
    const sizes = propagateSizes(flowData, manifests, {});
    expect(sizes.missingSampleVertexIds).toEqual(['trigger']);
    expect(sizes.outputCharSize.get('trigger')).toBe(0);
  });

  it('uses sample size when provided for unknown-size vertex', () => {
    const flowData: FlowGraph = {
      nodes: [node('trigger', 'webhook.trigger')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const manifests: Record<string, ComponentManifestDTO> = {
      'webhook.trigger': {
        ...fakeManifests['core.filter'],
        componentId: 'webhook.trigger',
        costContract: { kind: 'apiCall', pricePerCallMicros: '0', outputSize: { kind: 'unknown' } },
      },
    };
    const sizes = propagateSizes(flowData, manifests, { trigger: 4200 });
    expect(sizes.outputCharSize.get('trigger')).toBe(4200);
    expect(sizes.missingSampleVertexIds).toEqual([]);
  });

  // svc-047-07: what an agent writes is the input of the step after it.
  describe('LLM steps', () => {
    const manifests: Record<string, ComponentManifestDTO> = {
      ...fakeManifests,
      agent: {
        ...fakeManifests['core.filter'],
        componentId: 'agent',
        outputs: [{ type: 'DATA', name: 'response', displayName: 'Response' }],
        costContract: { kind: 'agent', modelFrom: { handleInput: 'llm' }, promptInputs: ['input'], iterationsFrom: 'maxIterations', expectedIterations: 3, toolGrowthFactor: 0 },
      },
      extract: { ...fakeManifests['core.filter'], componentId: 'extract', costContract: { kind: 'llmCall', modelFrom: { handleInput: 'llm' }, schemaInput: 'schema' } },
    };
    const flowData: FlowGraph = {
      nodes: [node('llm', 'kineticflux.llm', { maxTokens: 500 }), node('agent', 'agent'), node('extract', 'extract', { schema: { type: 'object', properties: { a: { type: 'string' } } } }), node('filter', 'core.filter')],
      edges: [
        { id: 'e1', source: 'llm', target: 'agent', sourceHandle: 'llm', targetHandle: 'llm' },
        { id: 'e2', source: 'agent', target: 'filter', sourceHandle: 'response', targetHandle: 'items' },
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    };

    it('have the size of their sample', () => {
      const sizes = propagateSizes(flowData, manifests, { agent: 9000, extract: 70 });
      expect(Object.fromEntries(sizes.outputCharSize)).toEqual({ llm: 0, agent: 9000, extract: 70, filter: 9000 });
      expect(sizes.missingSampleVertexIds).toEqual([]);
    });

    it('have the size of the most they can write when there is no sample', () => {
      const sizes = propagateSizes(flowData, manifests, {});
      // 500 tokens; and 16 for an object with one field.
      expect(Object.fromEntries(sizes.outputCharSize)).toEqual({ llm: 0, agent: 2000, extract: 64, filter: 2000 });
      expect(sizes.missingSampleVertexIds).toEqual([]);
    });
  });

  it('skips handle-typed edges in echoInput sum', () => {
    const flowData: FlowGraph = {
      nodes: [node('llm', 'kineticflux.llm'), node('filter', 'core.filter')],
      edges: [{ id: 'e1', source: 'llm', target: 'filter', sourceHandle: 'llm', targetHandle: 'items' }],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    const sizes = propagateSizes(flowData, fakeManifests, {});
    expect(sizes.outputCharSize.get('filter')).toBe(0);
  });
});
