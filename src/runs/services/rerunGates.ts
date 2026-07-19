import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';

/** Non-empty stored inputs = the run qualifies for inputMode ORIGINAL (spec D2). Unwraps the vertex-keyed callable shape. */
export function hasStoredInputs(inputs: object | null | undefined): boolean {
  if (!inputs || typeof inputs !== 'object') return false;
  const entries = Object.entries(inputs as Record<string, unknown>);
  if (entries.length === 0) return false;
  if (entries.length === 1 && entries[0][1] !== null && typeof entries[0][1] === 'object' && !Array.isArray(entries[0][1])) {
    return Object.keys(entries[0][1]).length > 0; // vertex-keyed wrapper around the real fields
  }
  return true;
}

/** Callable interface with >=1 required input blocks inputMode NONE (spec D1). */
export function hasRequiredInterfaceInputs(iface: FlowInterfaceDTO | null | undefined): boolean {
  return Boolean(iface?.callable) && (iface!.inputs ?? []).some((i) => i.required);
}
