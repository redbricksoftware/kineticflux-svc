import type { FlowNode } from '@kineticflux/shared-dto';
import { NAME_RE, RESERVED_NAMES } from '../../../flows/services/flowInterface.util.js';

const FLOW_INPUT_TRIGGER_ID = 'generic.flow_input_trigger';
const FLOW_RETURN_ID = 'core.flow_return';

function componentIdOf(node: { data?: unknown }): string {
  const raw = (node.data as Record<string, unknown>)?.componentId;
  return typeof raw === 'string' ? raw : '';
}

/**
 * Names of the `.name` fields in a FlowIoFieldDTO[]-shaped value, filtered to the
 * SAME rules production `normalizeFields` (flowInterface.util.ts) enforces on the
 * declaration — NAME_RE, the reserved-name set, and dedupe. This keeps the Assist
 * validator from advertising (and accepting an edge into) a field whose declaration
 * persist would reject with FLOW_INTERFACE_INVALID_FIELD_NAME (N1 parity). [] for
 * a non-array.
 */
export function fieldNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const f of raw) {
    const name = (f as { name?: unknown })?.name;
    if (typeof name !== 'string' || !NAME_RE.test(name) || RESERVED_NAMES.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/**
 * OUTPUT handle names a vertex exposes dynamically (not in the static manifest).
 * A `generic.flow_input_trigger` exposes one per declared `data.__inputs` field.
 * Mirrors flowGraph.validator.ts `isDynamicFlowInputSource` (:688-692).
 */
export function dynamicOutputHandleNames(componentId: string | undefined, data: Record<string, unknown> | undefined): string[] {
  return componentId === FLOW_INPUT_TRIGGER_ID ? fieldNames(data?.__inputs) : [];
}

/**
 * INPUT handle names a vertex exposes dynamically (not in the static manifest).
 * A `core.flow_return` exposes one per declared `data.__fields` field (mirrored from
 * the trigger's `__outputs`). Mirrors flowGraph.validator.ts `isDynamicFlowReturnTarget` (:694-697).
 */
export function dynamicInputHandleNames(componentId: string | undefined, data: Record<string, unknown> | undefined): string[] {
  return componentId === FLOW_RETURN_ID ? fieldNames(data?.__fields) : [];
}

/**
 * The single flow_input_trigger's raw declared `__outputs` in the graph, or undefined.
 * READ-ONLY — used by get_component_schema to synthesize flow_return input handles
 * without mutating the working graph (N2).
 */
export function declaredFlowOutputs(nodes: Array<{ data?: unknown }>): unknown {
  const trigger = nodes.find((n) => componentIdOf(n) === FLOW_INPUT_TRIGGER_ID);
  return trigger ? (trigger.data as Record<string, unknown>).__outputs : undefined;
}

/**
 * In-place mirror of computeFlowInterface's stamping step: copy the single
 * flow_input_trigger's declared `__outputs` onto every flow_return node's
 * `__fields` (a FRESH array — N3, not aliased to the trigger's), so
 * dynamicInputHandleNames resolves during edge validation. Never throws
 * (assist-tool contract): a malformed/absent interface just no-ops.
 */
export function stampFlowReturnFields(nodes: FlowNode[]): void {
  const trigger = nodes.find((n) => componentIdOf(n) === FLOW_INPUT_TRIGGER_ID);
  const outputs = trigger ? (trigger.data as Record<string, unknown>).__outputs : undefined;
  if (!Array.isArray(outputs)) return;
  // lib.es5's `Array.isArray` narrows `unknown` to `any[]`, not `unknown[]` — re-widen
  // explicitly so the spread below doesn't trip @typescript-eslint/no-unsafe-assignment.
  const safeOutputs: unknown[] = outputs;
  for (const n of nodes) {
    if (componentIdOf(n) === FLOW_RETURN_ID) (n.data as Record<string, unknown>).__fields = [...safeOutputs];
  }
}
