import { COMPONENT_NODE_TYPE } from '@kineticflux/shared-dto';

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
