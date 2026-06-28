/** Minimal structural view of a flow edge for input-handle lookups. */
export interface EdgeLike {
  id: string;
  target: string;
  targetHandle?: string | null;
}

/**
 * Returns the id of the first edge whose target is `nodeId` and whose
 * targetHandle is `inputName`, else null. Shared by the publish-time validator
 * (EDGE_CONFLICTS_WITH_INLINE_TEMPLATE) and the Assist generate_flow guard so
 * the two cannot drift.
 */
export function incomingEdgeForInput(edges: ReadonlyArray<EdgeLike>, nodeId: string, inputName: string): string | null {
  const edge = edges.find((e) => e.target === nodeId && e.targetHandle === inputName);
  return edge ? edge.id : null;
}
