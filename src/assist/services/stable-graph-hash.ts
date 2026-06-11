import { createHash } from 'node:crypto';
import type { FlowGraph } from '@kineticflux/shared-dto';

/** Deterministic JSON: recursively sort object keys; arrays keep their (already-sorted) order. */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

const byId = (a: { id?: unknown }, b: { id?: unknown }): number => {
  // Cast to string explicitly to satisfy no-base-to-string: unknown may be an
  // object, and String(obj) produces '[object Object]'. We want the id as a
  // stable sort key regardless of shape — JSON.stringify degrades gracefully.
  const ai = typeof a.id === 'string' ? a.id : (JSON.stringify(a.id) ?? '');
  const bi = typeof b.id === 'string' ? b.id : (JSON.stringify(b.id) ?? '');
  return ai < bi ? -1 : ai > bi ? 1 : 0;
};

/**
 * Stable content hash of a flow graph for Assist-undo change-detection. Sorts
 * nodes + edges by id and canonicalizes object key order so semantically-equal
 * graphs hash identically regardless of array order. `viewport` is excluded —
 * panning/zooming the canvas is not a graph change. A null/empty graph hashes
 * the same as `{ nodes: [], edges: [] }`.
 */
export function stableGraphHash(graph: FlowGraph | null | undefined): string {
  const g = graph ?? { nodes: [], edges: [] };
  const nodes = [...((g.nodes as Array<{ id?: unknown }>) ?? [])].sort(byId);
  const edges = [...((g.edges as Array<{ id?: unknown }>) ?? [])].sort(byId);
  const canonical = stableStringify({ nodes, edges });
  return createHash('sha256').update(canonical).digest('hex');
}
