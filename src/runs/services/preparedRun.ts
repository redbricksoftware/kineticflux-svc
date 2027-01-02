import { COMPONENT_NODE_TYPE, type ComponentManifestDTO, type FlowGraph, type FlowRun, type RequiredStep } from '@kineticflux/shared-dto';
import { stopsRun, type StepUpgrade } from '@kineticflux/shared-dto/upgrade';
import type { EntityManager } from 'typeorm';
import { liveGraph, MANIFEST_BY_ID } from '../../flows/liveGraph.js';
import { sliceToUpstreamCone } from '../upstreamCone.util.js';

export type Catalog = ReadonlyMap<string, Pick<ComponentManifestDTO, 'version'>>;

/** Its tools are named in its fields, and run in the version that the worker has. */
const TOOLSET = 'kineticflux.connector_toolset';

/**
 * What a worker has to know to execute this graph.
 *
 * A step that the upgrade stopped is left out, so that some worker takes the run and ends it with the reason. Only one of a
 * newer version than this server knows is in it, in that version: during a release a worker of the new version is there, or
 * will be, and it can execute the step.
 *
 * A component that is not in the catalog is left out, too: a worker that does not have it says so in the run.
 */
export function requiredSteps(graph: FlowGraph, upgrades: readonly StepUpgrade[], catalog: Catalog = MANIFEST_BY_ID): RequiredStep[] {
  const verdicts = new Map(upgrades.map((step) => [step.nodeId, step]));
  return (Array.isArray(graph?.nodes) ? graph.nodes : []).flatMap(({ id: nodeId, type, data }) => {
    const componentId: unknown = data?.componentId;
    if (type !== COMPONENT_NODE_TYPE || typeof componentId !== 'string') return [];
    const live = catalog.get(componentId);
    if (!live) return [];
    const verdict = verdicts.get(nodeId);
    if (verdict?.status === 'newer') return [{ nodeId, componentId, version: verdict.from ?? live.version }];
    if (verdict && stopsRun(verdict)) return [];
    return [{ nodeId, componentId, version: live.version }, ...(componentId === TOOLSET ? toolsOf(nodeId, data, catalog) : [])];
  });
}

function toolsOf(nodeId: string, data: Record<string, unknown>, catalog: Catalog): RequiredStep[] {
  const actions = Array.isArray(data.actions) ? (data.actions as Array<{ componentName?: unknown } | null>) : [];
  return actions.flatMap((action) => {
    const componentId = `${String(data.vendor)}.${String(action?.componentName)}`;
    const version = catalog.get(componentId)?.version;
    return version === undefined ? [] : [{ nodeId, componentId, version }];
  });
}

export const stepKey = ({ componentId, version }: Pick<RequiredStep, 'componentId' | 'version'>): string => `${componentId}@${version}`;

export function parseStepKey(key: string): { componentId: string; version: number } {
  const at = key.lastIndexOf('@');
  return { componentId: key.slice(0, at), version: Number(key.slice(at + 1)) };
}

export interface PreparedRun {
  /** For the column of the same name. */
  preparedGraph: NonNullable<FlowRun['preparedGraph']> | null;
  /** For `runner_v1.step_set`. */
  steps: string[];
}

/**
 * What svc writes to each run of the cloud beside the graph as it was saved: that graph as the run executes it, and the steps
 * that a worker has to know for it. The worker moves nothing itself, so it needs no migrators, and the steps that it is chosen
 * by are those that it executes.
 *
 * Only the steps of this run: what the others read or lack must not stop it (D122, D137). Not for a run on an agent: no
 * worker is chosen for it, and it gets its graph when it asks (`AgentRuntimeService.getSnapshot`).
 */
export function prepareRun(flowSnapshot: FlowGraph, targetVertexId: string | null | undefined, manifests: ReadonlyMap<string, ComponentManifestDTO> = MANIFEST_BY_ID): PreparedRun {
  const own = targetVertexId ? sliceToUpstreamCone(flowSnapshot, targetVertexId) : flowSnapshot;
  const { graph, steps } = liveGraph(own, undefined, manifests);
  return { preparedGraph: steps.length > 0 ? { graph, steps } : null, steps: [...new Set(requiredSteps(graph, steps, manifests).map(stepKey))] };
}

/** The id of these steps, for `flow_runs.stepSetId`. */
export async function stepSetIdOf(em: EntityManager, steps: readonly string[]): Promise<string> {
  const [{ id }] = await em.query<[{ id: string }]>(`SELECT "runner_v1"."step_set"($1::text[]) AS id`, [steps]);
  return id;
}
