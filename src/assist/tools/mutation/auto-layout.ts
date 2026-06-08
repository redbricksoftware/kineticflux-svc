import { FlowEdge, FlowNode } from '@kineticflux/shared-dto';

const COL_GAP = 320;
const ROW_GAP = 160;

/**
 * Assign each node an x/y by topological rank (longest path from a source node).
 * x = rank * COL_GAP, y = indexWithinRank * ROW_GAP. Deterministic, dependency-free.
 * Mutates `nodes[].position` in place. Cycle-safe: any unranked node falls to rank 0.
 */
export function layoutFlow(nodes: FlowNode[], edges: FlowEdge[]): void {
  const adj = new Map<string, string[]>();
  const indeg = new Map<string, number>();
  for (const n of nodes) {
    adj.set(n.id, []);
    indeg.set(n.id, 0);
  }
  for (const e of edges) {
    if (!adj.has(e.source) || !indeg.has(e.target)) continue;
    adj.get(e.source)!.push(e.target);
    indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
  }
  const rank = new Map<string, number>();
  const queue: string[] = [];
  const remaining = new Map(indeg);
  for (const n of nodes) {
    if ((remaining.get(n.id) ?? 0) === 0) {
      rank.set(n.id, 0);
      queue.push(n.id);
    }
  }
  while (queue.length > 0) {
    const u = queue.shift()!;
    for (const v of adj.get(u) ?? []) {
      rank.set(v, Math.max(rank.get(v) ?? 0, (rank.get(u) ?? 0) + 1));
      remaining.set(v, (remaining.get(v) ?? 0) - 1);
      if ((remaining.get(v) ?? 0) === 0) queue.push(v);
    }
  }
  const byRank = new Map<number, FlowNode[]>();
  for (const n of nodes) {
    const r = rank.get(n.id) ?? 0;
    if (!byRank.has(r)) byRank.set(r, []);
    byRank.get(r)!.push(n);
  }
  for (const [r, group] of byRank) {
    group.forEach((n, i) => {
      n.position = { x: r * COL_GAP, y: i * ROW_GAP };
    });
  }
}
