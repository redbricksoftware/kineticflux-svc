import { FlowEdge, FlowNode } from '@kineticflux/shared-dto';
import { layoutFlow } from '../auto-layout.js';

function node(id: string): FlowNode {
  return { id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'c' } };
}

describe('layoutFlow', () => {
  it('ranks a linear chain left-to-right with distinct x', () => {
    const nodes = [node('a'), node('b'), node('c')];
    const edges: FlowEdge[] = [
      { id: 'e1', source: 'a', sourceHandle: 'o', target: 'b', targetHandle: 'i' },
      { id: 'e2', source: 'b', sourceHandle: 'o', target: 'c', targetHandle: 'i' },
    ];
    layoutFlow(nodes, edges);
    expect(nodes[0].position.x).toBeLessThan(nodes[1].position.x);
    expect(nodes[1].position.x).toBeLessThan(nodes[2].position.x);
  });
  it('places sibling targets of one source in the same column, different rows', () => {
    const nodes = [node('a'), node('b'), node('c')];
    const edges: FlowEdge[] = [
      { id: 'e1', source: 'a', sourceHandle: 'o', target: 'b', targetHandle: 'i' },
      { id: 'e2', source: 'a', sourceHandle: 'o', target: 'c', targetHandle: 'i' },
    ];
    layoutFlow(nodes, edges);
    expect(nodes[1].position.x).toBe(nodes[2].position.x);
    expect(nodes[1].position.y).not.toBe(nodes[2].position.y);
  });
  it('gives every node a distinct position (no overlap)', () => {
    const nodes = [node('a'), node('b'), node('c'), node('d')];
    const edges: FlowEdge[] = [
      { id: 'e1', source: 'a', sourceHandle: 'o', target: 'b', targetHandle: 'i' },
      { id: 'e2', source: 'a', sourceHandle: 'o', target: 'c', targetHandle: 'i' },
      { id: 'e3', source: 'b', sourceHandle: 'o', target: 'd', targetHandle: 'i' },
    ];
    layoutFlow(nodes, edges);
    const seen = new Set(nodes.map((n) => `${n.position.x},${n.position.y}`));
    expect(seen.size).toBe(nodes.length);
  });
});
