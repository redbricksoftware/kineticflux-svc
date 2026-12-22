import { type InputDefinitionDTO, InputTypeENUM } from '@kineticflux/shared-dto';

/** The data of a step with the manifest's default for each choice it does not hold: the editor does not store one that was left at its default. */
export function withDefaults(inputs: readonly { name: string; value?: unknown }[], data: Record<string, unknown>): Record<string, unknown> {
  return { ...data, ...Object.fromEntries(inputs.map((i) => [i.name, data[i.name] ?? i.value])) };
}

/**
 * Evaluates an `activeWhen` predicate against a node-data snapshot. Returns
 * true when no gate is declared (undefined activeWhen = always active) OR
 * when every (k,v) pair in the gate matches `data[k] === v`. Shared between
 * input-level activeWhen (gates visibility + required-ness) and
 * `LoadOptionsDeclaration.activeWhen` (gates the loadOptions HTTP fetch).
 */
export function activeWhenMatches(activeWhen: Record<string, string | number | boolean> | undefined, data: Record<string, unknown>): boolean {
  if (!activeWhen) return true;
  return Object.entries(activeWhen).every(([k, v]) => data[k] === v);
}

/**
 * Compute the effective allowed-values list for a DROPDOWN/TAB input given
 * the node's data values. Returns:
 *   - `null` when the input has a loadOptions block whose `activeWhen` is
 *     satisfied by the current data (any non-empty string is acceptable;
 *     options are dynamically loaded by svc — see LoadOptionsService).
 *   - the per-dep list from `optionsByDep` when `dependsOn[0]`'s value is a
 *     key in that map.
 *   - `input.options` otherwise.
 *
 * Mirrors LoadOptionsService.invoke()'s `activeWhen` semantics (every key
 * must match) and LlmComponent's optionsByDep keying (dependsOn[0]). When
 * this helper diverges from those, save-time validation will reject values
 * that the load-options endpoint and runtime actually accept.
 */
export function effectiveDropdownAllowed(input: InputDefinitionDTO, data: Record<string, unknown>): readonly string[] | null {
  if (input.type !== InputTypeENUM.DROPDOWN) {
    // TAB has no optionsByDep / loadOptions today — fall through to options.
    return (input as { options: readonly string[] }).options;
  }
  const dd = input;

  if (dd.loadOptions) {
    if (activeWhenMatches(dd.loadOptions.activeWhen, data)) return null;
  }

  if (dd.optionsByDep && dd.dependsOn && dd.dependsOn.length > 0) {
    const depKey = dd.dependsOn[0];
    const depVal = data[depKey];
    if (typeof depVal === 'string' && Object.prototype.hasOwnProperty.call(dd.optionsByDep, depVal)) {
      return dd.optionsByDep[depVal];
    }
  }

  return dd.options;
}
