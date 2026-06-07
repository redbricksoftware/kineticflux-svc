import { computeFlowInterface } from './flowInterface.util.js';
import type { FlowGraph } from '@kineticflux/shared-dto';

function graph(nodes: unknown[]): FlowGraph {
  return { nodes: nodes as never, edges: [] };
}

describe('computeFlowInterface', () => {
  it('returns non-callable for a graph with no FlowInputTrigger', () => {
    const r = computeFlowInterface(graph([{ id: 'a', data: { componentId: 'core.halt' } }]));
    expect(r.interface.callable).toBe(false);
    expect(r.interface.inputs).toEqual([]);
  });

  it('extracts inputs/outputs from the FlowInputTrigger and marks callable', () => {
    const r = computeFlowInterface(graph([
      { id: 't', data: { componentId: 'generic.flow_input_trigger',
        __inputs: [{ name: 'name', type: 'STRING', required: true }],
        __outputs: [{ name: 'greeting', type: 'STRING', required: true }] } },
    ]));
    expect(r.interface.callable).toBe(true);
    expect(r.interface.inputs[0].name).toBe('name');
    expect(r.interface.outputs[0].name).toBe('greeting');
    expect(r.interface.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('stamps __fields onto FlowReturn nodes from the declared outputs', () => {
    const r = computeFlowInterface(graph([
      { id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [], __outputs: [{ name: 'greeting', type: 'STRING', required: true }] } },
      { id: 'ret', data: { componentId: 'core.flow_return' } },
    ]));
    const ret = r.normalizedData.nodes.find((n) => n.id === 'ret')!;
    expect((ret.data as Record<string, unknown>).__fields).toEqual([{ name: 'greeting', type: 'STRING', required: true }]);
  });

  it('throws UnprocessableEntity on duplicate field names', () => {
    expect(() => computeFlowInterface(graph([
      { id: 't', data: { componentId: 'generic.flow_input_trigger',
        __inputs: [{ name: 'a', type: 'STRING', required: true }, { name: 'a', type: 'NUMBER', required: true }], __outputs: [] } },
    ]))).toThrow();
  });
});
