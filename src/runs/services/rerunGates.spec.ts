import { hasRequiredInterfaceInputs, hasStoredInputs } from './rerunGates.js';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto';

describe('hasStoredInputs', () => {
  // ── Vertex-keyed wrapper: unwrap ONLY when the sole key matches the supplied id ──
  it('true-positive: single key matching flowInputTriggerVertexId with non-empty inner object -> true', () => {
    expect(hasStoredInputs({ 'vertex-1': { field: 'val' } }, 'vertex-1')).toBe(true);
  });

  it('true-negative: single key matching flowInputTriggerVertexId with EMPTY inner object -> false', () => {
    expect(hasStoredInputs({ 'vertex-1': {} }, 'vertex-1')).toBe(false);
  });

  // ── Graph-blind guard: a same-shaped payload that does NOT match the trigger id must NOT be unwrapped ──
  it('graph-blind guard: single key NOT matching flowInputTriggerVertexId counts as real inputs even when the inner object is empty', () => {
    // A webhook payload shaped `{ event: {} }` is structurally identical to the
    // vertex-keyed wrapper, but 'event' is not the flow's trigger vertex id —
    // must be treated as real stored input, not unwrapped/misread as empty.
    expect(hasStoredInputs({ event: {} }, 'vertex-1')).toBe(true);
  });

  // ── No id supplied: plain non-empty check, no unwrap attempted ──
  it('no id supplied: non-empty object -> true without attempting unwrap', () => {
    expect(hasStoredInputs({ 'vertex-1': {} }, undefined)).toBe(true);
  });

  it('no id supplied: empty object -> false', () => {
    expect(hasStoredInputs({}, undefined)).toBe(false);
  });

  it('no id supplied (null id): non-empty object -> true', () => {
    expect(hasStoredInputs({ hello: 'world' }, null)).toBe(true);
  });

  // ── Baseline null/undefined/non-object handling ──
  it('null inputs -> false', () => {
    expect(hasStoredInputs(null, 'vertex-1')).toBe(false);
  });

  it('undefined inputs -> false', () => {
    expect(hasStoredInputs(undefined, 'vertex-1')).toBe(false);
  });

  it('multi-key object -> true regardless of id (never a candidate for the vertex wrapper)', () => {
    expect(hasStoredInputs({ a: 1, b: 2 }, 'vertex-1')).toBe(true);
  });

  it('single key matching the id but with a non-object (primitive) value -> true (not unwrapped, falls back to plain non-empty check)', () => {
    expect(hasStoredInputs({ 'vertex-1': 'scalar' }, 'vertex-1')).toBe(true);
  });
});

describe('hasRequiredInterfaceInputs', () => {
  function iface(callable: boolean, required: boolean): FlowInterfaceDTO {
    return { callable, inputs: [{ name: 'userName', type: FlowIoTypeENUM.STRING, required }], outputs: [], hash: 'h1' };
  }

  it('true when callable and at least one required input', () => {
    expect(hasRequiredInterfaceInputs(iface(true, true))).toBe(true);
  });

  it('false when callable but no required inputs', () => {
    expect(hasRequiredInterfaceInputs(iface(true, false))).toBe(false);
  });

  it('false when not callable, even with a required-shaped input', () => {
    expect(hasRequiredInterfaceInputs(iface(false, true))).toBe(false);
  });

  it('false when null/undefined', () => {
    expect(hasRequiredInterfaceInputs(null)).toBe(false);
    expect(hasRequiredInterfaceInputs(undefined)).toBe(false);
  });
});
