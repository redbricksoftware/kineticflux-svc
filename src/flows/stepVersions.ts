import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { FlowNode } from '@kineticflux/shared-dto';
import { type ComponentUpgradeError, MANIFEST_BY_ID } from './liveGraph.js';

type StepData = Record<string, unknown> | null | undefined;

/** A component version as it can be stored. Anything else counts as none, as in the upgrade of a run. */
const isVersion = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 1;

const dataOf = (node: FlowNode | null | undefined): StepData => node?.data;

/** Of steps that somebody sends. In a stored graph, such a step counts as one without a version. */
export function refuseNoVersion(nodes: readonly FlowNode[]): void {
  const errors = nodes
    .filter((node) => dataOf(node)?.componentVersion !== undefined && !isVersion(dataOf(node)?.componentVersion))
    .map(({ id }) => ({ code: 'INVALID_TYPE', nodeId: id, inputName: 'componentVersion', expected: 'a whole number of at least 1' }));
  if (errors.length > 0) throw new UnprocessableEntityException({ message: 'Flow graph invalid', errors });
}

/** While a release rolls out, a server can be older than the page that made the step. */
export function refuseNewer(open: readonly ComponentUpgradeError[], what: string): void {
  const errors = open.filter(({ status }) => status === 'newer');
  if (errors.length > 0) throw new ConflictException({ code: 'COMPONENT_VERSION_NEWER', message: `${what} ${errors[0].message}`, errors });
}

/** Which steps came without a version, though their component has one. */
const isUnversioned = (node: FlowNode): boolean => {
  const data = dataOf(node);
  return typeof data?.componentId === 'string' && data.componentVersion === undefined && MANIFEST_BY_ID.has(data.componentId);
};

/** A step as it was stored: `version` is null when it was stored without one. */
export interface KnownStep {
  id: string;
  componentId: string;
  version: number | null;
}

const keyOf = (id: string, componentId: unknown): string => JSON.stringify([id, componentId]);

/** The steps of a stored graph. */
export const knownSteps = (nodes: readonly FlowNode[] | undefined): KnownStep[] =>
  (Array.isArray(nodes) ? (nodes as readonly FlowNode[]) : []).flatMap((node) => {
    const data = dataOf(node);
    return typeof data?.componentId === 'string' ? [{ id: node.id, componentId: data.componentId, version: isVersion(data.componentVersion) ? data.componentVersion : null }] : [];
  });

/** The steps without a version that `known` does not have: new ones, as far as `known` can tell. */
export function unknownSteps(nodes: readonly FlowNode[], known: readonly KnownStep[]): FlowNode[] {
  const keys = new Set(known.map(({ id, componentId }) => keyOf(id, componentId)));
  return nodes.filter((node) => isUnversioned(node) && !keys.has(keyOf(node.id, dataOf(node)?.componentId)));
}

/**
 * The steps with the version that each one is of, where the sender left it out.
 *
 * A step that nobody has stored yet is made now, so it is of the live version: its defaults are those of the
 * published manifest. Without the version it would count as one from before versions were recorded, and a
 * Language Model step would run on a capability tier, which costs credits, without anybody having chosen one.
 *
 * A step that is in `known` already keeps the version that it was stored with. One that was stored without
 * a version stays without: nobody knows how old it is, and what it does must not change with a save.
 *
 * The same component in the same step only: another component under the id of a step is a new step.
 * One without a live version is unknown, and refused by who checks the graph.
 */
export function withVersions(nodes: FlowNode[], known: readonly KnownStep[] = []): FlowNode[] {
  if (!nodes.some(isUnversioned)) return nodes;
  const stored = new Map(known.map(({ id, componentId, version }) => [keyOf(id, componentId), version]));
  return nodes.map((node) => {
    if (!isUnversioned(node)) return node;
    const { componentId } = node.data as { componentId: string };
    const key = keyOf(node.id, componentId);
    const componentVersion = stored.has(key) ? stored.get(key) : MANIFEST_BY_ID.get(componentId)?.version;
    return componentVersion == null ? node : { ...node, data: { ...node.data, componentVersion } };
  });
}
