import { propagateSizes } from './size-propagation';
import type { FlowGraph, FlowNode } from '@kineticflux/shared-dto/dist/runs/flow.entity';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto/dist/components/component.dto';

function node(id: string, componentId: string, data: any = {}): FlowNode {
  return { id, position: { x: 0, y: 0 }, data: { componentId, ...data } } as FlowNode;
}

const fakeManifests: Record<string, ComponentManifestDTO> = {
  'core.filter': {
    componentId: 'core.filter',
    vendor: 'core', name: 'filter', displayName: 'Filter', description: '', icon: '',
    category: 'LOGIC' as any, kind: 'ACTION' as any, version: 1,
    inputs: [
      { kind: 'data', name: 'items', displayName: 'Items', accepts: 'array' } as any,
    ],
    outputs: [],
    costContract: { kind: 'passthrough', outputSize: { kind: 'echoInput' } },
  },
  'kineticflux.llm': {
    componentId: 'kineticflux.llm',
    vendor: 'kineticflux', name: 'llm', displayName: 'Llm', description: '', icon: '',
    category: 'AGENT' as any, kind: 'ACTION' as any, version: 1,
    inputs: [],
    outputs: [
      { type: 'HANDLE', name: 'llm', displayName: 'Language Model', handleType: 'LlmClient' } as any,
    ],
    costContract: { kind: 'llmHandle', modelFrom: 'model' },
  },
};

describe('propagateSizes', () => {
  it('uses fixed size when contract specifies it', () => {
    const flowData: FlowGraph = {
      nodes: [node('a', 'core.fixed_emitter')],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as any;
    const manifests = {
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
      edges: [{ id: 'e1', source: 'upstream', target: 'filter', targetHandle: 'items' } as any],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as any;
    const manifests = {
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
    } as any;
    const manifests = {
      'webhook.trigger': {
        ...fakeManifests['core.filter'],
        componentId: 'webhook.trigger',
        costContract: { kind: 'apiCall', pricePerCallUsd: 0, outputSize: { kind: 'unknown' } },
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
    } as any;
    const manifests = {
      'webhook.trigger': {
        ...fakeManifests['core.filter'],
        componentId: 'webhook.trigger',
        costContract: { kind: 'apiCall', pricePerCallUsd: 0, outputSize: { kind: 'unknown' } },
      },
    };
    const sizes = propagateSizes(flowData, manifests, { trigger: 4200 });
    expect(sizes.outputCharSize.get('trigger')).toBe(4200);
    expect(sizes.missingSampleVertexIds).toEqual([]);
  });

  it('skips handle-typed edges in echoInput sum', () => {
    const flowData: FlowGraph = {
      nodes: [node('llm', 'kineticflux.llm'), node('filter', 'core.filter')],
      edges: [{ id: 'e1', source: 'llm', target: 'filter', sourceHandle: 'llm', targetHandle: 'items' } as any],
      viewport: { x: 0, y: 0, zoom: 1 },
    } as any;
    const sizes = propagateSizes(flowData, fakeManifests, {});
    expect(sizes.outputCharSize.get('filter')).toBe(0);
  });
});
