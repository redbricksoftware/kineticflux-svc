import { COMPONENT_NODE_TYPE, type ComponentManifestDTO } from '@kineticflux/shared-dto';
import { stepReadsOnly } from '@kineticflux/shared-dto/engine-helpers';
import { runInputsProblem } from '../mutation/config-secrets.js';
import { cardName } from '../card-name.js';
import type { AssistToolContext, AssistToolWorkingFlowData } from '../types.js';

type Graph = Pick<AssistToolWorkingFlowData, 'nodes' | 'edges'>;
type Manifest = Pick<ComponentManifestDTO, 'componentId' | 'displayName' | 'readsOnly'>;

/** Of the steps whose component is not known. Those that are known to change something are all named. */
const MAX_UNKNOWN = 10;

/** One draft for the question, the card and the run of a call, so that all three are about the same one. */
const drafts = new WeakMap<AssistToolContext, Map<string, Promise<{ flowVersionId: string; graph: Graph } | null>>>();

/** The saved draft of a flow that the conversation does not work on, as this call read it first. */
export function draftOfCall(ctx: AssistToolContext, flowId: string): Promise<{ flowVersionId: string; graph: Graph } | null> {
  const known = drafts.get(ctx) ?? new Map<string, Promise<{ flowVersionId: string; graph: Graph } | null>>();
  drafts.set(ctx, known);
  const flows = ctx.services.flows as { currentVersion: (organizationId: string, flowId: string, which: 'draft') => Promise<{ flowVersionId: string; graph: Graph } | null> };
  if (!known.has(flowId)) known.set(flowId, flows.currentVersion(ctx.organizationId, flowId, 'draft'));
  return known.get(flowId)!;
}

/** The steps that a run may change something with, outside the run. Whatever is not known counts (svc-016-05). */
function changingSteps(graph: Graph, ctx: AssistToolContext): Array<{ node: Graph['nodes'][number]; manifest?: Manifest }> {
  const manifests = new Map((ctx.services.components as { listManifests: () => Manifest[] }).listManifests().map((m) => [m.componentId, m]));
  return graph.nodes
    .filter((node) => node.type === COMPONENT_NODE_TYPE)
    .map((node) => ({ node, manifest: manifests.get(node.data?.componentId as string) }))
    .filter(({ node, manifest }) => {
      // What comes over a wire is known in the run only.
      const wired = graph.edges.filter((e) => e.target === node.id && e.targetHandle).map((e) => [e.targetHandle!, null]);
      return !stepReadsOnly(manifest, { ...node.data, ...(Object.fromEntries(wired) as Record<string, null>) }, (id) => manifests.get(id));
    });
}

/** Whether a person has to say yes to a test run of this draft. The call runs from its stored arguments afterwards, which hold no credentials. */
export function testRunConsequence(graph: Graph, inputs: Record<string, unknown> | undefined, ctx: AssistToolContext): 'confirm' | undefined {
  if (changingSteps(graph, ctx).length === 0) return undefined;
  const problem = runInputsProblem('prod', inputs);
  if (problem) throw new Error(problem);
  return 'confirm';
}

const idsIn = (node: Graph['nodes'][number]): string[] => [...new Set((JSON.stringify(node.data ?? {}).match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi) ?? []).map((id) => id.toLowerCase()))];

/** What the steps that change something may use as a connection: the yes is for these as they are now. */
export const connectionsOfTestRun = (graph: Graph, ctx: AssistToolContext): string[] => [...new Set(changingSteps(graph, ctx).flatMap(({ node }) => idsIn(node)))].sort();

/** For the card: which steps, and with which connections. */
export async function describeTestRun(graph: Graph, ctx: AssistToolContext): Promise<string> {
  const steps = changingSteps(graph, ctx);
  if (steps.length === 0) return '';
  const instances = await (ctx.services.connectorInstances as { listForOrg: (organizationId: string) => Promise<Array<{ connectorInstanceId: string; name: string }>> }).listForOrg(ctx.organizationId);
  const connections = new Map(instances.map((i) => [i.connectorInstanceId, i.name]));
  // A step has no name of its own: the canvas shows that of its component.
  const known = new Map<string, number>();
  const unknown = new Map<string, number>();
  for (const { node, manifest } of steps) {
    const componentId = node.data?.componentId;
    const own = cardName(manifest?.displayName ?? (typeof componentId === 'string' ? componentId : node.id));
    const used = [...new Set(idsIn(node).flatMap((id) => connections.get(id) ?? []))];
    const text = used.length > 0 ? `${own} with the connection ${used.map((name) => cardName(name)).join(' and ')}` : own;
    const count = manifest ? known : unknown;
    count.set(text, (count.get(text) ?? 0) + 1);
  }
  const named = [...known, ...[...unknown].slice(0, MAX_UNKNOWN)].map(([text, n]) => (n > 1 ? `${text} (${n} steps)` : text));
  const more = Math.max(unknown.size - MAX_UNKNOWN, 0);
  return ` It is a real run with the live connections. These steps can send, create, change or delete something: ${named.join('; ')}${more > 0 ? `; and ${more} more that are not known here` : ''}.`;
}
