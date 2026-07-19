import { removeNodeTool } from '../remove-node.tool.js';

const V1 = '11111111-1111-1111-1111-111111111111';
const V2 = '22222222-2222-2222-2222-222222222222';
const V3 = '33333333-3333-3333-3333-333333333333';
const E1 = 'e1111111-1111-1111-1111-111111111111';
const E2 = 'e2222222-2222-2222-2222-222222222222';
const E3 = 'e3333333-3333-3333-3333-333333333333';

const node = (id: string) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.http_request' } });

const ctx = (workingFlowData: unknown) => ({ workingFlowData, services: {} }) as never;

describe('remove_node', () => {
  it('removes a node and its 2 touching edges from a 3-node graph, leaving unrelated nodes/edges intact', async () => {
    const g = {
      nodes: [node(V1), node(V2), node(V3)],
      // e1: v1->v2 and e2: v2->v3 both touch v2; e3: v1->v3 does not.
      edges: [
        { id: E1, source: V1, sourceHandle: 'out', target: V2, targetHandle: 'in' },
        { id: E2, source: V2, sourceHandle: 'out', target: V3, targetHandle: 'in' },
        { id: E3, source: V1, sourceHandle: 'out', target: V3, targetHandle: 'in' },
      ],
    };
    const nodesRef = g.nodes;
    const edgesRef = g.edges;
    const out = await removeNodeTool.handler({ vertexId: V2 }, ctx(g));
    expect(out).toEqual({ removed: true, removedEdgeCount: 2 });
    expect(g.nodes.map((n) => n.id)).toEqual([V1, V3]);
    expect(g.edges.map((e) => e.id)).toEqual([E3]);
    // Object identity of the arrays must be preserved (in-place mutation).
    expect(g.nodes).toBe(nodesRef);
    expect(g.edges).toBe(edgesRef);
  });

  it('rejects an unknown vertex', async () => {
    const g = { nodes: [node(V1)], edges: [] };
    await expect(removeNodeTool.handler({ vertexId: V2 }, ctx(g))).rejects.toThrow(/vertex not found/);
  });

  it('removes a node with no touching edges, returning removedEdgeCount 0', async () => {
    const g = { nodes: [node(V1)], edges: [] };
    const out = await removeNodeTool.handler({ vertexId: V1 }, ctx(g));
    expect(out).toEqual({ removed: true, removedEdgeCount: 0 });
    expect(g.nodes).toHaveLength(0);
  });

  it('is flow-surface only (derefs workingFlowData)', () => {
    expect(removeNodeTool.surfaces).toEqual(['flow']);
  });
});
