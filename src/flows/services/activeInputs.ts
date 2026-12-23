import { COMPONENT_NODE_TYPE, type InputDefinitionDTO, InputTypeENUM } from '@kineticflux/shared-dto';

interface InputLike {
  name: string;
}

export type WiredInputs = ReadonlySet<string | null | undefined>;

/**
 * What a step has chosen for an input. The editor does not store a choice that was left at its
 * default, and the run takes the default, unless an edge supplies the choice: which one that
 * is, is not known before the run.
 */
const chosen = (inputs: readonly InputLike[], data: Record<string, unknown>, name: string, wired?: WiredInputs): unknown => data[name] ?? (wired?.has(name) ? undefined : (inputs.find((i) => i.name === name) as { value?: unknown } | undefined)?.value);

/** The inputs of a step that an edge from another step of the flow supplies. */
export function wiredInputsOf(graph: { nodes: readonly { id: string; type?: string }[]; edges: readonly { source: string; target: string; targetHandle?: string | null }[] }, nodeId: string): WiredInputs {
  return new Set(graph.edges.filter((e) => e.target === nodeId && graph.nodes.some((n) => n.id === e.source && n.type === COMPONENT_NODE_TYPE)).map((e) => e.targetHandle));
}

/**
 * Whether an input, or the loading of its options, applies to a step as it is set: each
 * condition of `activeWhen` holds, or there is none. `inputs` are those of the component,
 * `wired` those that an edge supplies. The editor (isInputActive in web) shows an input by
 * the same rule.
 */
export function activeWhenMatches(activeWhen: Record<string, string | number | boolean> | undefined, data: Record<string, unknown>, inputs: readonly InputLike[], wired?: WiredInputs): boolean {
  return Object.entries(activeWhen ?? {}).every(([name, value]) => chosen(inputs, data, name, wired) === value);
}

/** Whether an input can apply in a run: a choice that an edge supplies is only known then, also when the step has one stored. */
export function mayBecomeActive(activeWhen: Record<string, string | number | boolean> | undefined, data: Record<string, unknown>, inputs: readonly InputLike[], wired: WiredInputs): boolean {
  return Object.entries(activeWhen ?? {}).every(([name, value]) => wired.has(name) || chosen(inputs, data, name) === value);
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
export function effectiveDropdownAllowed(input: InputDefinitionDTO, data: Record<string, unknown>, inputs: readonly InputDefinitionDTO[], wired?: WiredInputs): readonly string[] | null {
  if (input.type !== InputTypeENUM.DROPDOWN) {
    // TAB has no optionsByDep / loadOptions today — fall through to options.
    return (input as { options: readonly string[] }).options;
  }
  const dd = input;

  if (dd.loadOptions) {
    if (activeWhenMatches(dd.loadOptions.activeWhen, data, inputs, wired)) return null;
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
