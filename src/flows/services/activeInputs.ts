interface InputLike {
  name: string;
}

/** What a step has chosen for an input. The editor does not store a choice that was left at its default, and the run takes the default. */
const chosen = (inputs: readonly InputLike[], data: Record<string, unknown>, name: string): unknown => data[name] ?? (inputs.find((i) => i.name === name) as { value?: unknown } | undefined)?.value;

/**
 * Whether an input, or the loading of its options, applies to a step as it is set: each
 * condition of `activeWhen` holds, or there is none. `inputs` are those of the component.
 * The editor (isInputActive in web) shows an input by the same rule.
 */
export function activeWhenMatches(activeWhen: Record<string, string | number | boolean> | undefined, data: Record<string, unknown>, inputs: readonly InputLike[]): boolean {
  return Object.entries(activeWhen ?? {}).every(([name, value]) => chosen(inputs, data, name) === value);
}
