import type { FlowNode } from '@kineticflux/shared-dto';
import { dynamicOutputHandleNames, dynamicInputHandleNames, stampFlowReturnFields, declaredFlowOutputs, fieldNames } from '../dynamic-handles.js';

const node = (componentId: string, extra: Record<string, unknown> = {}): FlowNode => ({ id: componentId, type: 'component', position: { x: 0, y: 0 }, data: { componentId, ...extra } });

describe('dynamic-handles', () => {
  it('fieldNames extracts .name from an array, ignoring malformed entries', () => {
    expect(fieldNames([{ name: 'a' }, { nope: 1 }, { name: 'b' }])).toEqual(['a', 'b']);
    expect(fieldNames('nope')).toEqual([]);
    expect(fieldNames(undefined)).toEqual([]);
  });
  it('fieldNames drops reserved/invalid names and dedupes (N1 parity with normalizeFields)', () => {
    expect(fieldNames([{ name: '__proto__' }, { name: 'a' }, { name: 'a' }, { name: '1bad' }, { name: 'constructor' }])).toEqual(['a']);
  });
  it('lists flow_input_trigger output handles from __inputs', () => {
    expect(dynamicOutputHandleNames('generic.flow_input_trigger', { __inputs: [{ name: 'zip' }, { name: 'email' }] })).toEqual(['zip', 'email']);
  });
  it('returns [] output handles for a non-flow_input component', () => {
    expect(dynamicOutputHandleNames('slack.post', { __inputs: [{ name: 'x' }] })).toEqual([]);
  });
  it('lists flow_return input handles from __fields', () => {
    expect(dynamicInputHandleNames('core.flow_return', { __fields: [{ name: 'rate' }] })).toEqual(['rate']);
  });
  it('returns [] when data is undefined or malformed', () => {
    expect(dynamicOutputHandleNames('generic.flow_input_trigger', undefined)).toEqual([]);
    expect(dynamicInputHandleNames('core.flow_return', { __fields: 'nope' })).toEqual([]);
  });
  it('stampFlowReturnFields copies the trigger __outputs onto every flow_return __fields (fresh array, not aliased)', () => {
    const nodes = [node('generic.flow_input_trigger', { __outputs: [{ name: 'rate' }] }), node('core.flow_return'), node('core.flow_return')];
    stampFlowReturnFields(nodes);
    expect((nodes[1].data as { __fields?: unknown }).__fields).toEqual([{ name: 'rate' }]);
    expect((nodes[2].data as { __fields?: unknown }).__fields).toEqual([{ name: 'rate' }]);
    // N3: not the same array object as the trigger's __outputs
    expect((nodes[1].data as { __fields?: unknown }).__fields).not.toBe((nodes[0].data as { __outputs?: unknown }).__outputs);
  });
  it('stampFlowReturnFields no-ops when there is no trigger or no __outputs', () => {
    const nodes = [node('core.flow_return')];
    stampFlowReturnFields(nodes);
    expect((nodes[0].data as { __fields?: unknown }).__fields).toBeUndefined();
  });
  it('declaredFlowOutputs returns the trigger __outputs array (read-only, no mutation)', () => {
    const nodes = [node('generic.flow_input_trigger', { __outputs: [{ name: 'rate' }] }), node('core.flow_return')];
    expect(declaredFlowOutputs(nodes)).toEqual([{ name: 'rate' }]);
    expect((nodes[1].data as { __fields?: unknown }).__fields).toBeUndefined(); // did NOT stamp
  });
});
