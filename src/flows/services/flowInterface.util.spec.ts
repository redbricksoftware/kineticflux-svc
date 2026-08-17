import { UnprocessableEntityException } from '@nestjs/common';
import { computeFlowInterface, findFlowInputTriggerVertexId, FLOW_IO_TYPE_VOCABULARY_HINT } from './flowInterface.util.js';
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

  // --- FLOWIO-TYPES fix wave (task-5-report.md Important #1 + #2) ---

  it('normalizes the trigger node __inputs/__outputs into normalizedData (Important #1) while preserving other node data', () => {
    const r = computeFlowInterface(
      graph([
        {
          id: 't',
          data: {
            componentId: 'generic.flow_input_trigger',
            label: 'Start',
            __inputs: [{ name: 'associateOid', type: 'string', required: true }],
            __outputs: [{ name: 'greeting', type: 'json', required: true }],
          },
        },
      ]),
    );
    const t = r.normalizedData.nodes.find((n) => n.id === 't')!;
    const data = t.data as Record<string, unknown>;
    expect(data.__inputs).toEqual([{ name: 'associateOid', type: FlowIoTypeENUM.STRING, required: true }]);
    expect(data.__outputs).toEqual([{ name: 'greeting', type: FlowIoTypeENUM.OBJECT, required: true }]);
    expect(data.label).toBe('Start');
    // interface and normalizedData agree — same normalized values, not just the interface copy
    expect(data.__inputs).toEqual(r.interface.inputs);
    expect(data.__outputs).toEqual(r.interface.outputs);
  });

  it('an invalid type in __inputs surfaces alongside other field errors in ONE 422 (error-accumulation preserved)', () => {
    let caught: unknown;
    try {
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [
                { name: 'x', type: 'banana', required: true },
                { name: 'constructor', type: 'STRING', required: true },
              ],
              __outputs: [],
            },
          },
        ]),
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as {
      errors: Array<{ code: string; fieldName: string; value?: string; allowed?: string[] }>;
    };
    expect(response.errors).toHaveLength(2);
    const nameErr = response.errors.find((e) => e.code === 'FLOW_INTERFACE_INVALID_FIELD_NAME');
    expect(nameErr?.fieldName).toBe('constructor');
    const typeErr = response.errors.find((e) => e.code === 'FLOW_INTERFACE_INVALID_FIELD_TYPE');
    expect(typeErr?.fieldName).toBe('x');
  });

  it('FLOW_INTERFACE_INVALID_FIELD_TYPE 422 items carry the rejected value and the allowed FlowIoTypeENUM set (Important #2)', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'x', type: 'banana', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    const response = (caught as UnprocessableEntityException).getResponse() as {
      errors: Array<{ code: string; fieldName: string; value?: string; allowed?: string[] }>;
    };
    expect(response.errors[0].value).toBe('banana');
    expect(response.errors[0].allowed).toEqual(Object.values(FlowIoTypeENUM));
  });

  it('truncates an overlong rejected type value to 100 chars in the 422 payload (user/model-supplied string)', () => {
    const longType = 'x'.repeat(250);
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'x', type: longType, required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ value?: string }> };
    expect(response.errors[0].value).toHaveLength(100);
    expect(response.errors[0].value).toBe(longType.slice(0, 100));
  });

  // FLOWIO-TYPES review: the 422 must be self-correcting — a bare code doesn't tell
  // a human (or Assist, which authors __inputs via set_field_value) what is legal.
  // The per-ENTRY half (`value`/`allowed`) landed in b1c66da0 and serves web; this is
  // the prose half, which is what describeFlowPersistError renders back to Assist.
  it('states the allowed type vocabulary in the top-level message for FLOW_INTERFACE_INVALID_FIELD_TYPE', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'when', type: 'date', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    const response = (caught as UnprocessableEntityException).getResponse() as { message: string; errors: Array<{ code: string; nodeId: string; fieldName: string }> };
    expect(response.message).toContain(FLOW_IO_TYPE_VOCABULARY_HINT);
    expect(FLOW_IO_TYPE_VOCABULARY_HINT).toMatch(/STRING.*NUMBER.*BOOLEAN.*OBJECT.*ARRAY.*ENUM/);
    // the message is the ONLY thing enriched here — entry keys stay exactly as b1c66da0 left them
    expect(Object.keys(response.errors[0]).sort()).toEqual(['allowed', 'code', 'fieldName', 'nodeId', 'value']);
  });

  it('leaves the top-level message untouched for non-type interface errors', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: 'constructor', type: 'STRING', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    const response = (caught as UnprocessableEntityException).getResponse() as { message: string };
    expect(response.message).toBe('Flow interface invalid');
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

  // --- FLOWIO-TYPES 422->500 regression (final fix): String(f.type) inside the bare
  // catch{} threw an uncaught TypeError for a hostile type object whose toString/
  // valueOf are both non-callable — a FLOW_EDIT user got a 500 instead of the
  // documented 422.
  it('a hostile type object with non-callable toString/valueOf yields a clean 422, not an escaped TypeError', () => {
    let caught: unknown;
    try {
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [{ name: 'x', type: { toString: 1, valueOf: 2 } as never, required: true }],
              __outputs: [],
            },
          },
        ]),
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect(caught).not.toBeInstanceOf(TypeError);
    const response = (caught as UnprocessableEntityException).getResponse() as {
      errors: Array<{ code: string; fieldName: string; value?: string; allowed?: string[] }>;
    };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_INVALID_FIELD_TYPE');
    expect(response.errors[0].fieldName).toBe('x');
    expect(response.errors[0].value).toBe('[object Object]');
    expect(response.errors[0].allowed).toEqual(Object.values(FlowIoTypeENUM));
  });

  // --- FLOWIO-TYPES review Minor: normalizedData must not alias the returned
  // interface's arrays across the trigger node / FlowReturn node(s) — a mutation
  // through one consumer (e.g. web sorting inputs in place) must not leak into
  // the other stamped copies.
  it('normalizedData arrays are fresh copies, not reference-identical to the returned interface arrays', () => {
    const r = computeFlowInterface(
      graph([
        {
          id: 't',
          data: {
            componentId: 'generic.flow_input_trigger',
            __inputs: [{ name: 'a', type: 'STRING', required: true }],
            __outputs: [{ name: 'b', type: 'STRING', required: true }],
          },
        },
        { id: 'ret', data: { componentId: 'core.flow_return' } },
      ]),
    );
    const t = r.normalizedData.nodes.find((n) => n.id === 't')!;
    const ret = r.normalizedData.nodes.find((n) => n.id === 'ret')!;
    const tData = t.data as Record<string, unknown>;
    const retData = ret.data as Record<string, unknown>;

    expect(tData.__inputs).not.toBe(r.interface.inputs);
    expect(tData.__inputs).toEqual(r.interface.inputs);
    expect(tData.__outputs).not.toBe(r.interface.outputs);
    expect(tData.__outputs).toEqual(r.interface.outputs);
    expect(retData.__fields).not.toBe(r.interface.outputs);
    expect(retData.__fields).not.toBe(tData.__outputs);
    expect(retData.__fields).toEqual(r.interface.outputs);
  });

  // --- roulette findings F1/F2/F3: name-field hardening mirrors the type path's ---

  it('a hostile name object with non-callable toString/valueOf yields a clean 422, not an escaped TypeError (F1)', () => {
    let caught: unknown;
    try {
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [{ name: { toString: 1, valueOf: 2 } as never, type: 'STRING', required: true }],
              __outputs: [],
            },
          },
        ]),
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect(caught).not.toBeInstanceOf(TypeError);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string; fieldName: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_INVALID_FIELD_NAME');
    expect(response.errors[0].fieldName).toBe('[object Object]');
  });

  it('a boolean name is rejected as FLOW_INTERFACE_INVALID_FIELD_NAME instead of coercing past NAME_RE (F3)', () => {
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: true as never, type: 'STRING', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string; fieldName: string }> };
    expect(response.errors[0].code).toBe('FLOW_INTERFACE_INVALID_FIELD_NAME');
    // never reaches `out`/hashInterface as a non-string name
    expect(response.errors[0].fieldName).not.toBe(true);
  });

  it('two boolean-named fields both reject as FLOW_INTERFACE_INVALID_FIELD_NAME rather than crashing hashInterface (F3)', () => {
    let caught: unknown;
    try {
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [
                { name: true as never, type: 'STRING', required: true },
                { name: false as never, type: 'STRING', required: true },
              ],
              __outputs: [],
            },
          },
        ]),
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect(caught).not.toBeInstanceOf(TypeError);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ code: string }> };
    expect(response.errors).toHaveLength(2);
    expect(response.errors.every((e) => e.code === 'FLOW_INTERFACE_INVALID_FIELD_NAME')).toBe(true);
  });

  it('truncates an overlong rejected field name to 100 chars in the 422 payload, matching the type path (F2)', () => {
    const invalidLongName = `1${'x'.repeat(249)}`; // starts with a digit -> always fails NAME_RE regardless of length
    let caught: unknown;
    try {
      computeFlowInterface(graph([{ id: 't', data: { componentId: 'generic.flow_input_trigger', __inputs: [{ name: invalidLongName, type: 'STRING', required: true }], __outputs: [] } }]));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    const response = (caught as UnprocessableEntityException).getResponse() as { errors: Array<{ fieldName: string }> };
    expect(response.errors[0].fieldName).toHaveLength(100);
    expect(response.errors[0].fieldName).toBe(invalidLongName.slice(0, 100));
  });

  // --- roulette finding F5: optional-field passthrough (description/default/enumValues) ---

  it('passes description/default/enumValues through normalization into the FlowInterfaceDTO (F5)', () => {
    const r = computeFlowInterface(
      graph([
        {
          id: 't',
          data: {
            componentId: 'generic.flow_input_trigger',
            __inputs: [{ name: 'mode', type: 'ENUM', required: true, description: 'the mode', default: 'a', enumValues: ['a', 'b'] }],
            __outputs: [],
          },
        },
      ]),
    );
    expect(r.interface.inputs[0]).toEqual({
      name: 'mode',
      type: FlowIoTypeENUM.ENUM,
      required: true,
      description: 'the mode',
      default: 'a',
      enumValues: ['a', 'b'],
    });
  });

  it('description/default/enumValues participate in the interface hash — changing one changes the hash (F5)', () => {
    const base = () =>
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [{ name: 'mode', type: 'ENUM', required: true, description: 'the mode', default: 'a', enumValues: ['a', 'b'] }],
              __outputs: [],
            },
          },
        ]),
      );
    const changedDescription = () =>
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [{ name: 'mode', type: 'ENUM', required: true, description: 'DIFFERENT', default: 'a', enumValues: ['a', 'b'] }],
              __outputs: [],
            },
          },
        ]),
      );
    const changedDefault = () =>
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [{ name: 'mode', type: 'ENUM', required: true, description: 'the mode', default: 'b', enumValues: ['a', 'b'] }],
              __outputs: [],
            },
          },
        ]),
      );
    const changedEnumValues = () =>
      computeFlowInterface(
        graph([
          {
            id: 't',
            data: {
              componentId: 'generic.flow_input_trigger',
              __inputs: [{ name: 'mode', type: 'ENUM', required: true, description: 'the mode', default: 'a', enumValues: ['a', 'c'] }],
              __outputs: [],
            },
          },
        ]),
      );
    const baseHash = base().interface.hash;
    expect(changedDescription().interface.hash).not.toBe(baseHash);
    expect(changedDefault().interface.hash).not.toBe(baseHash);
    expect(changedEnumValues().interface.hash).not.toBe(baseHash);
  });

  it('passes a stray enumValues through on a non-ENUM type without validating it (current, intentional behavior) (F5)', () => {
    // enumValues is only validated (FLOW_INTERFACE_ENUM_MISSING_VALUES) when normalizedType === ENUM.
    // On a STRING field, a stray enumValues is copied through unchanged like description/default —
    // this pins that as the CURRENT behavior, not a claim it's the only correct design.
    const r = computeFlowInterface(
      graph([
        {
          id: 't',
          data: {
            componentId: 'generic.flow_input_trigger',
            __inputs: [{ name: 'x', type: 'STRING', required: true, enumValues: ['a', 'b'] }],
            __outputs: [],
          },
        },
      ]),
    );
    expect(r.interface.inputs[0]).toEqual({
      name: 'x',
      type: FlowIoTypeENUM.STRING,
      required: true,
      enumValues: ['a', 'b'],
    });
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
