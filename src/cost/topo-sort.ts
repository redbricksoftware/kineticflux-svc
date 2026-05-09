// svc/src/cost/topo-sort.ts
import type { FlowGraph } from '@kineticflux/shared-dto/dist/runs/flow.entity';

export class GraphCycleError extends Error {
  constructor(public readonly cycleVertexIds: string[]) {
    super(`cost-estimator: cycle detected in flow graph (vertices: ${cycleVertexIds.join(', ')})`);
    this.name = 'GraphCycleError';
  }
}

export function topoSortVertices(flowData: FlowGraph): string[] {
  const inbound = new Map<string, number>();
  const outbound = new Map<string, string[]>();

  for (const n of flowData.nodes ?? []) {
    inbound.set(n.id, 0);
    outbound.set(n.id, []);
  }
  for (const e of flowData.edges ?? []) {
    if (!inbound.has(e.target) || !outbound.has(e.source)) continue;
    inbound.set(e.target, (inbound.get(e.target) ?? 0) + 1);
    outbound.get(e.source)!.push(e.target);
  }

  // O(n²) due to Array.shift; flows are <100 vertices, so fine.
  const ready: string[] = [];
  for (const [id, n] of inbound) if (n === 0) ready.push(id);

  const ordered: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    ordered.push(id);
    for (const next of outbound.get(id) ?? []) {
      const newCount = (inbound.get(next) ?? 0) - 1;
      inbound.set(next, newCount);
      if (newCount === 0) ready.push(next);
    }
  }

  if (ordered.length !== inbound.size) {
    const orderedSet = new Set(ordered);
    const unprocessed = [...inbound.keys()].filter((id) => !orderedSet.has(id));
    throw new GraphCycleError(unprocessed);
  }
  return ordered;
}
