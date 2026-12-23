import { ConflictException } from '@nestjs/common';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { isDeepStrictEqual } from 'node:util';
import type { ConfirmedVersion } from '../tools/types.js';

/** A person saved the flow while a turn worked on it. That version stays, and what it does not hold of the turn is not saved (svc-947-01, svc-956-01). */
export const FLOW_CHANGED_MEANWHILE_CODE = 'flow_changed_meanwhile';

/** What `FlowService.update` answers to a save that does not start from the current version. */
const FLOW_VERSION_STALE = 'FLOW_VERSION_STALE';

/** Enough to know what to ask for again. */
const MAX_NAMED = 10;

const codeOf = (e: unknown): unknown => (e instanceof ConflictException ? (e.getResponse() as { code?: unknown }).code : undefined);
export const isStaleVersion = (e: unknown): boolean => codeOf(e) === FLOW_VERSION_STALE;
export const isFlowChangedMeanwhile = (e: unknown): e is ConflictException => codeOf(e) === FLOW_CHANGED_MEANWHILE_CODE;

type Step = FlowGraph['nodes'][number];
type Edge = FlowGraph['edges'][number];
const dataOf = (step: Step): Record<string, unknown> => step.data ?? {};
const stepIn = (graph: FlowGraph, id: string): Step | undefined => graph.nodes.find((n) => n.id === id);
const nameOf = (step: Step): string => {
  const { label, componentId } = dataOf(step);
  return JSON.stringify([label, componentId, step.id].find((name) => typeof name === 'string' && name.trim() !== ''));
};
const wireOf = (e: Edge): string => [e.source, e.sourceHandle, e.target, e.targetHandle].join(' ');
const hasWire = (graph: FlowGraph, wire: string): boolean => graph.edges.some((e) => wireOf(e) === wire);
/** As it is stored: without what JSON leaves out. */
const asStored = (graph: FlowGraph): FlowGraph => JSON.parse(JSON.stringify(graph)) as FlowGraph;

/** A turn, and what a person saved while it ran. */
export interface Meanwhile {
  /** The graph that the turn started from, or saved last. */
  from: FlowGraph;
  /** The graphs of the turn since then, as the canvas showed them. The last one is what it wants to save. */
  shown: FlowGraph[];
  /** The versions that were saved since then. The last one is the flow as it is now. */
  saved: FlowGraph[];
}

/**
 * The changes of the turn that the flow does not have now, in words. The canvas shows the changes of a
 * turn as they come, so a person who saves it saves them too. What was in a saved version once and is
 * not any more, or has a value that the turn never gave it, was changed or deleted by the person: it is
 * theirs. Fields are named only: a value may be a secret.
 */
export function changesMissing(turn: Meanwhile): string {
  const from = asStored(turn.from);
  const shown = turn.shown.map(asStored);
  const to = shown.at(-1)!;
  const now = turn.saved.at(-1)!;
  const wasSaved = (holds: (graph: FlowGraph) => boolean): boolean => turn.saved.some(holds);

  const changes = to.nodes.flatMap((step) => {
    const old = stepIn(from, step.id);
    if (!old && !wasSaved((g) => stepIn(g, step.id) !== undefined)) return [`added ${nameOf(step)}`];
    const current = stepIn(now, step.id);
    if (!old && !current) return [];
    const [was, is] = [old ? dataOf(old) : {}, dataOf(step)];
    /** Whether the person saved what the turn had made of the field before, or what it was. */
    const isEarlier = (name: string): boolean => {
      const value = current && dataOf(current)[name];
      return [from, ...shown].some((g) => {
        const earlier = stepIn(g, step.id);
        return earlier !== undefined && isDeepStrictEqual(dataOf(earlier)[name], value);
      });
    };
    const missing = [...new Set([...Object.keys(was), ...Object.keys(is)])].filter(
      (name) =>
        !isDeepStrictEqual(was[name], is[name]) &&
        !wasSaved((g) => {
          const s = stepIn(g, step.id);
          return s !== undefined && isDeepStrictEqual(dataOf(s)[name], is[name]);
        }) &&
        (!current || isEarlier(name)),
    );
    return missing.length > 0 ? [`changed ${nameOf(step)} (${missing.join(', ')})`] : [];
  });
  changes.push(...from.nodes.filter((n) => !stepIn(to, n.id) && !wasSaved((g) => !stepIn(g, n.id))).map((n) => `removed ${nameOf(n)}`));

  /** A step that the person saved and then deleted took its connections with it. */
  const isGone = (id: string): boolean => !stepIn(now, id) && wasSaved((g) => stepIn(g, id) !== undefined);
  const added = to.edges.filter((e) => !hasWire(from, wireOf(e)) && !wasSaved((g) => hasWire(g, wireOf(e))) && !isGone(e.source) && !isGone(e.target));
  const removed = from.edges.filter((e) => !hasWire(to, wireOf(e)) && !wasSaved((g) => !hasWire(g, wireOf(e))));
  if (added.length + removed.length > 0) changes.push('changed the connections between steps');

  const more = changes.length - MAX_NAMED;
  return changes.slice(0, MAX_NAMED).join('; ') + (more > 0 ? `; and ${more} more` : '');
}

/** Whether both have the same steps, with the same values, and connections. Where a step stands on the canvas does not count. */
export function isSameFlow(a: FlowGraph, b: FlowGraph): boolean {
  const contentOf = (graph: FlowGraph) => ({ steps: new Map(asStored(graph).nodes.map((n) => [n.id, dataOf(n)])), wires: new Set(graph.edges.map(wireOf)) });
  return isDeepStrictEqual(contentOf(a), contentOf(b));
}

/** A person moved steps while a turn ran: they stay where they were put, unless the turn moved them as well (svc-968-05). `from` is what both started from. */
export function takePositions(into: Pick<FlowGraph, 'nodes'>, from: FlowGraph, now: FlowGraph): void {
  const [before, after] = [from, now].map((graph) => new Map(graph.nodes.map((n) => [n.id, n.position])));
  for (const step of into.nodes) {
    const position = after.get(step.id);
    if (position && isDeepStrictEqual(step.position, before.get(step.id))) step.position = { ...position };
  }
}

const refusal = (message: string): ConflictException => new ConflictException({ code: FLOW_CHANGED_MEANWHILE_CODE, message });

/** The refusal of a save, with a text for the person that says what is lost. */
export const flowChangedMeanwhile = (missing: string): ConflictException =>
  refusal(`The flow was changed while the assistant was working on it. That version was kept, and these changes of the assistant were not saved: ${missing}. Ask again, and the assistant starts from the flow as it is now.`);

/** For a tool that would run or publish what a person changed and the model has not seen. */
export const flowNotSeen = (): ConflictException => refusal('A person changed the flow while you were working on it. Nothing was started. Look at the flow as it is now, and tell the user before you try again.');

/** For a yes to a question about a draft that was changed, or a live version that was replaced, after it. */
export const flowChangedSinceQuestion = ({ which, forTest }: Pick<ConfirmedVersion, 'which' | 'forTest'>): ConflictException =>
  refusal(
    which === 'published'
      ? 'Another version of the flow was published after you asked the user, so the yes was for another one. It was not run. Tell the user that there is a new version, and ask again if they still want to run it.'
      : `The flow was changed after you asked the user, so the yes was for another version. Nothing was ${forTest ? 'run' : 'published'}. Tell the user that the flow was changed, and ask again if they still want to ${forTest ? 'test' : 'publish'} it.`,
  );

/** For a yes to a run that would now send to another target, or as somebody else. */
export const connectionChangedSinceQuestion = (): ConflictException =>
  refusal('A connection of the flow was changed after you asked the user, so the yes was for another target or sign-in. Nothing was run. Tell the user that the connection was changed, and ask again if they still want to test it.');

/** Tells the model, whose own calls all say that they were applied. */
export const noteForModel = (message: string): string => `System note: ${message} Do not say that these changes are in the flow.`;
