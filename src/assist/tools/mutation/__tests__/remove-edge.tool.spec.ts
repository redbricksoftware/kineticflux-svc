import { removeEdgeTool } from '../remove-edge.tool.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const E1 = 'e1111111-1111-1111-1111-111111111111';
const E2 = 'e2222222-2222-2222-2222-222222222222';

const ctx = (workingFlowData: unknown) => ({ workingFlowData, services: {} }) as never;

describe('remove_edge', () => {
  it('with only sourceVertexId + targetVertexId, removes EVERY edge between that pair', async () => {
    const g = {
      nodes: [],
      edges: [
        { id: E1, source: A, sourceHandle: 'body', target: B, targetHandle: 'url' },
        { id: E2, source: A, sourceHandle: 'headers', target: B, targetHandle: 'meta' },
      ],
    };
    const edgesRef = g.edges;
    const out = await removeEdgeTool.handler({ sourceVertexId: A, targetVertexId: B }, ctx(g));
    expect(out).toEqual({ removedEdgeCount: 2 });
    expect(g.edges).toHaveLength(0);
    expect(g.edges).toBe(edgesRef);
  });

  it('with sourceOutput/targetInput specified, removes exactly the matching edge and leaves the other', async () => {
    const g = {
      nodes: [],
      edges: [
        { id: E1, source: A, sourceHandle: 'body', target: B, targetHandle: 'url' },
        { id: E2, source: A, sourceHandle: 'headers', target: B, targetHandle: 'meta' },
      ],
    };
    const out = await removeEdgeTool.handler({ sourceVertexId: A, targetVertexId: B, sourceOutput: 'body', targetInput: 'url' }, ctx(g));
    expect(out).toEqual({ removedEdgeCount: 1 });
    expect(g.edges.map((e) => e.id)).toEqual([E2]);
  });

  it('rejects when no matching edge exists', async () => {
    const g = { nodes: [], edges: [] };
    await expect(removeEdgeTool.handler({ sourceVertexId: A, targetVertexId: B }, ctx(g))).rejects.toThrow(/no edge found/);
  });

  it('is flow-surface only (derefs workingFlowData)', () => {
    expect(removeEdgeTool.surfaces).toEqual(['flow']);
  });
});
