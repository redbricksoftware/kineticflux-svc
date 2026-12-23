import { ConflictException } from '@nestjs/common';
import type { FlowGraph } from '@kineticflux/shared-dto';

/** A person saved the flow while a turn worked on it. That version stays, and the changes of the turn are not saved (svc-947-01). */
export const FLOW_CHANGED_MEANWHILE_CODE = 'flow_changed_meanwhile';

/** What `FlowService.update` answers to a save that does not start from the current version. */
const FLOW_VERSION_STALE = 'FLOW_VERSION_STALE';

/** Enough to know what to ask for again. */
const MAX_NAMED = 10;

const codeOf = (e: unknown): unknown => (e instanceof ConflictException ? (e.getResponse() as { code?: unknown }).code : undefined);
export const isStaleVersion = (e: unknown): boolean => codeOf(e) === FLOW_VERSION_STALE;
export const isFlowChangedMeanwhile = (e: unknown): e is ConflictException => codeOf(e) === FLOW_CHANGED_MEANWHILE_CODE;

type Step = FlowGraph['nodes'][number];
const dataOf = (step: Step): Record<string, unknown> => step.data ?? {};
const nameOf = (step: Step): string => {
  const { label, componentId } = dataOf(step);
  return JSON.stringify([label, componentId, step.id].find((name) => typeof name === 'string' && name.trim() !== ''));
};

/** The changes from one graph to the other, in words. Fields are named only: a value may be a secret. */
function describeChanges(from: FlowGraph, to: FlowGraph): string {
  const before = new Map(from.nodes.map((n) => [n.id, n]));
  const after = new Set(to.nodes.map((n) => n.id));
  const changes = to.nodes.flatMap((step) => {
    const old = before.get(step.id);
    if (!old) return [`added ${nameOf(step)}`];
    const [was, is] = [dataOf(old), dataOf(step)];
    const fields = [...new Set([...Object.keys(was), ...Object.keys(is)])].filter((name) => JSON.stringify(was[name]) !== JSON.stringify(is[name]));
    return fields.length > 0 ? [`changed ${nameOf(step)} (${fields.join(', ')})`] : [];
  });
  changes.push(...from.nodes.filter((n) => !after.has(n.id)).map((n) => `removed ${nameOf(n)}`));
  const wires = (graph: FlowGraph) => JSON.stringify(graph.edges.map((e) => [e.source, e.sourceHandle, e.target, e.targetHandle].join(' ')).sort());
  if (wires(from) !== wires(to)) changes.push('changed the connections between steps');
  const more = changes.length - MAX_NAMED;
  return changes.slice(0, MAX_NAMED).join('; ') + (more > 0 ? `; and ${more} more` : '');
}

/** The refusal, with a text for the person that says what is lost. */
export function flowChangedMeanwhile(saved: FlowGraph, unsaved: FlowGraph): ConflictException {
  const changes = describeChanges(saved, unsaved);
  return new ConflictException({
    code: FLOW_CHANGED_MEANWHILE_CODE,
    message: `The flow was changed while the assistant was working on it. That version was kept, and the assistant's changes were not saved${changes ? `: ${changes}` : ''}. Ask again, and the assistant starts from the flow as it is now.`,
  });
}

/** Tells the model, whose own calls all say that they were applied. */
export const noteForModel = (message: string): string => `System note: ${message} Do not say that these changes are in the flow.`;
