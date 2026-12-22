import type { FlowGraph } from '@kineticflux/shared-dto';

/**
 * The upstream cone of `targetVertexId`: the target plus every transitive ancestor
 * reachable by walking edges backwards (source ← target). Mirrors the runner
 * worker's `sliceUpstream` contract — the exact vertex set a PARTIAL run executes —
 * and the BFS `previewReuse` uses to build its reuse subgraph. A target not present
 * in the graph yields just `{targetVertexId}`.
 */
function computeUpstreamConeIds(graph: FlowGraph, targetVertexId: string): Set<string> {
  const upstream = new Map<string, string[]>();
  for (const e of graph.edges ?? []) {
    const list = upstream.get(e.target);
    if (list) list.push(e.source);
    else upstream.set(e.target, [e.source]);
  }
  const cone = new Set<string>();
  const queue: string[] = [targetVertexId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (cone.has(id)) continue;
    cone.add(id);
    for (const u of upstream.get(id) ?? []) queue.push(u);
  }
  return cone;
}

/**
 * Slice `graph` to the upstream cone of `targetVertexId` (see
 * `computeUpstreamConeIds`): nodes = cone members, edges = edges whose BOTH
 * endpoints are in the cone (the cone is closed under ancestry, so this preserves
 * every intra-cone edge). Two callers:
 *  - enqueuePartial scopes its KF-tier / artifact guards to the sub-graph that
 *    actually executes, so a violating vertex DOWNSTREAM of the target does not
 *    falsely block the partial run (runsenq-4). The whole graph is still persisted
 *    as `flowSnapshot`, and the cloud worker slices it itself.
 *  - the agent snapshot, because an on-prem agent executes every vertex it is
 *    handed (svc-003-02).
 */
export function sliceToUpstreamCone(graph: FlowGraph, targetVertexId: string): FlowGraph {
  const coneIds = computeUpstreamConeIds(graph, targetVertexId);
  return {
    ...graph,
    nodes: (graph.nodes ?? []).filter((n) => coneIds.has(n.id)),
    edges: (graph.edges ?? []).filter((e) => coneIds.has(e.source) && coneIds.has(e.target)),
  };
}
