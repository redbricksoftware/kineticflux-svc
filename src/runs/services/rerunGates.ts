import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';

/**
 * Non-empty stored inputs = the run qualifies for inputMode ORIGINAL (spec D2).
 *
 * Unwraps the vertex-keyed callable shape ONLY when the caller supplies
 * `flowInputTriggerVertexId` AND the object's sole key matches it exactly —
 * mirrors runsEnqueue.service.ts's own `isSoleKeyedBy` unwrap gate for the
 * same wrapper. Guessing the wrapper purely by shape (single key + object
 * value, no graph context) misreads an unrelated single-key payload — e.g. a
 * webhook body `{ event: {} }` — as "no inputs". With no id supplied (e.g. a
 * non-callable flow with no FlowInputTrigger vertex), fall back to a plain
 * non-empty check.
 */
export function hasStoredInputs(inputs: object | null | undefined, flowInputTriggerVertexId?: string | null): boolean {
  if (!inputs || typeof inputs !== 'object') return false;
  const entries = Object.entries(inputs as Record<string, unknown>);
  if (entries.length === 0) return false;
  if (flowInputTriggerVertexId && entries.length === 1 && entries[0][0] === flowInputTriggerVertexId) {
    const inner = entries[0][1];
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
      return Object.keys(inner).length > 0; // vertex-keyed wrapper around the real fields
    }
  }
  return true;
}

/** Callable interface with >=1 required input blocks inputMode NONE (spec D1). */
export function hasRequiredInterfaceInputs(iface: FlowInterfaceDTO | null | undefined): boolean {
  return Boolean(iface?.callable) && (iface!.inputs ?? []).some((i) => i.required);
}
