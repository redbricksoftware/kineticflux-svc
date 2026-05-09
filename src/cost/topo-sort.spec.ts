import { topoSortVertices, GraphCycleError } from './topo-sort';
import type { FlowGraph } from '@kineticflux/shared-dto/dist/runs/flow.entity';

function graph(nodes: string[], edges: Array<[string, string]>): FlowGraph {
  return {
    nodes: nodes.map((id) => ({ id, position: { x: 0, y: 0 }, data: {} as any })),
    edges: edges.map(([s, t], i) => ({ id: `e${i}`, source: s, target: t })),
    viewport: { x: 0, y: 0, zoom: 1 },
  } as FlowGraph;
}

describe('topoSortVertices', () => {
  it('sorts a linear chain', () => {
    const out = topoSortVertices(graph(['a', 'b', 'c'], [['a', 'b'], ['b', 'c']]));
    expect(out).toEqual(['a', 'b', 'c']);
  });

  it('places independent vertices in a stable order', () => {
    const out = topoSortVertices(graph(['a', 'b'], []));
    expect(new Set(out)).toEqual(new Set(['a', 'b']));
    expect(out).toHaveLength(2);
  });

  it('handles a diamond', () => {
    const out = topoSortVertices(graph(['a', 'b', 'c', 'd'], [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']]));
    expect(out.indexOf('a')).toBeLessThan(out.indexOf('b'));
    expect(out.indexOf('a')).toBeLessThan(out.indexOf('c'));
    expect(out.indexOf('b')).toBeLessThan(out.indexOf('d'));
    expect(out.indexOf('c')).toBeLessThan(out.indexOf('d'));
  });

  it('throws GraphCycleError on a cycle', () => {
    expect(() =>
      topoSortVertices(graph(['a', 'b'], [['a', 'b'], ['b', 'a']])),
    ).toThrow(GraphCycleError);
  });
});
