import { UnprocessableEntityException } from '@nestjs/common';
import { computeFlowInterface, findFlowInputTriggerVertexId } from './flowInterface.util.js';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto';
import type { FlowGraph } from '@kineticflux/shared-dto';

function graph(nodes: unknown[]): FlowGraph {
  return { nodes: nodes as never, edges: [] };
}

describe('findFlowInputTriggerVertexId', () => {
  it('returns the FlowInputTrigger vertex id when present', () => {
    const g = graph([
      { id: 'wh', data: { componentId: 'generic.webhook_trigger' } },
      { id: 'fit-7', data: { componentId: 'generic.flow_input_trigger', __inputs: [] } },
    ]);
    expect(findFlowInputTriggerVertexId(g)).toBe('fit-7');
  });

  it('returns null when the graph has no FlowInputTrigger', () => {
    const g = graph([{ id: 'a', data: { componentId: 'core.halt' } }]);
    expect(findFlowInputTriggerVertexId(g)).toBeNull();
  });
});

describe('computeFlowInterface', () => {
  it('returns non-callable for a graph with no FlowInputTrigger', () => {
    const r = computeFlowInterface(graph([{ id: 'a', data: { componentId: 'core.halt' } }]));
    expect(r.interface.callable).toBe(false);
    expect(r.interface.inputs).toEqual([]);
  });

  it('extracts inputs/outputs from the FlowInputTrigger and marks callable', () => {
    const r = computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'name', type: 'STRING', required: true }], __outputs: [{ name: 'greeting', type: 'STRING', required: true }] } }]));
    expect(r.interface.callable).toBe(true);
    expect(r.interface.inputs[0].name).toBe('name');
    expect(r.interface.outputs[0].name).toBe('greeting');
    expect(r.interface.hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('stamps __fields onto FlowReturn nodes from the declared outputs', () => {
    const r = computeFlowInterface(
      graph([
        { id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [], __outputs: [{ name: 'greeting', type: 'STRING', required: true }] } },
        { id: 'ret', data: { componentId: 'core.flow_return' } },
      ]),
    );
    const ret = r.normalizedData.nodes.find((n) => n.id === 'ret')!;
    expect((ret.data as Record<string, unknown>).__fields).toEqual([{ name: 'greeting', type: 'STRING', required: true }]);
  });

  it('throws UnprocessableEntity on duplicate field names', () => {
    expect(() =>
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [
                { name: 'a', type: 'STRING', required: true },
                { name: 'a', type: 'NUMBER', required: true },
              ],
              __outputs: [],
            },
          },
        ]),
      ),
    ).toThrow();
  });

  it('throws UnprocessableEntity with FLOW_INTERFACE_INVALID_FIELD_NAME for reserved JS name "constructor"', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'constructor', type: 'STRING', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_INVALID_FIELD_NAME');
  });

  it('throws UnprocessableEntity with FLOW_INTERFACE_ENUM_MISSING_VALUES for enum field with non-string elements', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'e', type: 'ENUM', required: true, enumValues: [null, 42, ''] }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_ENUM_MISSING_VALUES');
  });

  it('normalizes lowercase/alias declared field types into FlowIoTypeENUM at stamp time', () => {
    const r = computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'associateOid', type: 'string', required: true }], __outputs: [] } }]));
    expect(r.interface.inputs[0].type).toBe(FlowIoTypeENUM.STRING);
  });

  it('throws UnprocessableEntity with FLOW_INTERFACE_INVALID_FIELD_TYPE for an unknown declared type', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'x', type: 'banana', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string; fieldName: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_INVALID_FIELD_TYPE');
    expect(response.errors[0].fieldName).toBe('x');
  });

  it('runs the enumValues check on a lowercase "enum" declared type (FLOW_INTERFACE_ENUM_MISSING_VALUES)', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'mode', type: 'enum', enumValues: [] }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_ENUM_MISSING_VALUES');
  });

  it('throws UnprocessableEntity with FLOW_INTERFACE_MULTIPLE_TRIGGERS when graph has two FlowInputTrigger nodes', () => {
    let caught: unknown;
    try {
      computeFlowInterface(
        graph([
          { id: 't1', data: { componentId: 'generic.flow_input_trigger', __inputs: [], __outputs: [] } },
          { id: 't2', data: { componentId: 'generic.flow_input_trigger', __inputs: [], __outputs: [] } },
        ]),
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_MULTIPLE_TRIGGERS');
  });
});
