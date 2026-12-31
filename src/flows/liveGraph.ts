import type { ComponentManifestDTO, FlowGraph } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '../catalog/catalog.js';
import { type GraphUpgrade, type StepUpgrade, stopsRun, upgradeGraph, type UpgradeOptions } from '@kineticflux/shared-dto/upgrade';

export const MANIFEST_BY_ID: ReadonlyMap<string, ComponentManifestDTO> = new Map(ALL_MANIFESTS.map((m) => [m.componentId, m]));

/**
 * The graph as a run has it: every step moved to the live version of its component, by the function that worker and
 * agent use. The stored graph stays as it was saved. Who checks a graph, or reads what a run will use, takes this
 * one, or a step that runs well is refused (D122). A step that needs a person is in it as it was: `openUpgrades`.
 */
export function liveGraph(graph: FlowGraph, options?: UpgradeOptions, manifests: ReadonlyMap<string, ComponentManifestDTO> = MANIFEST_BY_ID): GraphUpgrade<FlowGraph> {
  // Such a graph is refused by those who check it.
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph.edges)) return { graph, steps: [] };
  return upgradeGraph(graph, manifests, options);
}

/** A step that stops a run before it begins. Not one of the ValidationErrors of shared-dto: it comes from svc only. */
export interface ComponentUpgradeError {
  code: 'COMPONENT_UPGRADE';
  nodeId: string;
  componentId: string;
  from: number | null;
  to: number;
  status: StepUpgrade['status'];
  /** Without the values, which can be anything that somebody typed. */
  questions: { input: string; about: string; reason: string }[];
  message: string;
}

const MESSAGE: Partial<Record<StepUpgrade['status'], string>> = {
  decide: 'The step was made with an older version of its component, and its update needs an answer.',
  failed: 'The step was made with an older version of its component and could not be updated.',
  newer: 'The step was made with a newer version of its component than this server knows. Reload the page and try again.',
};

export const openUpgrades = (steps: readonly StepUpgrade[]): ComponentUpgradeError[] =>
  steps.filter(stopsRun).map(({ nodeId, componentId, from, to, status, questions }) => ({
    code: 'COMPONENT_UPGRADE',
    nodeId,
    componentId,
    from,
    to,
    status,
    questions: questions.map(({ input, about, reason }) => ({ input, about, reason })),
    message: [MESSAGE[status], ...questions.map(({ input, reason }) => `${input}: ${reason}`)].join(' '),
  }));
