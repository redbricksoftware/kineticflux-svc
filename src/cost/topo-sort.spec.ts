import { topoSortVertices, GraphCycleError } from './topo-sort';
import type { FlowGraph } from '@kineticflux/shared-dto/dist/runs/flow.entity';

function graph(nodes: string[], edges: Array<[string, string]>): FlowGraph {
  return {
    nodes: nodes.map((id) => ({ id, position: { x: 0, y: 0 }, data: {} as any })),
    edges: edges.map(([s, t], i) => ({ id: `e${i}`, source: s, target: t })),
    viewport: { x: 0, y: 0, zoom: 1 },
  };
}

describe('topoSortVertices', () => {
  it('sorts a linear chain', () => {
    const out = topoSortVertices(
      graph(
        ['a', 'b', 'c'],
        [
          ['a', 'b'],
          ['b', 'c'],
        ],
      ),
    );
    expect(out).toEqual(['a', 'b', 'c']);
  });

  it('places independent vertices in a stable order', () => {
    const out = topoSortVertices(graph(['a', 'b'], []));
    expect(new Set(out)).toEqual(new Set(['a', 'b']));
    expect(out).toHaveLength(2);
  });

  it('handles a diamond', () => {
    const out = topoSortVertices(
      graph(
        ['a', 'b', 'c', 'd'],
        [
          ['a', 'b'],
          ['a', 'c'],
          ['b', 'd'],
          ['c', 'd'],
        ],
      ),
    );
    expect(out.indexOf('a')).toBeLessThan(out.indexOf('b'));
    expect(out.indexOf('a')).toBeLessThan(out.indexOf('c'));
    expect(out.indexOf('b')).toBeLessThan(out.indexOf('d'));
    expect(out.indexOf('c')).toBeLessThan(out.indexOf('d'));
  });

  it('throws GraphCycleError on a cycle', () => {
    expect(() =>
      topoSortVertices(
        graph(
          ['a', 'b'],
          [
            ['a', 'b'],
            ['b', 'a'],
          ],
        ),
      ),
    ).toThrow(GraphCycleError);
  });

  it('returns empty array for empty graph', () => {
    expect(topoSortVertices(graph([], []))).toEqual([]);
  });

  it('returns single vertex with no edges', () => {
    expect(topoSortVertices(graph(['a'], []))).toEqual(['a']);
  });

  it('throws GraphCycleError on self-loop', () => {
    expect(() => topoSortVertices(graph(['a'], [['a', 'a']]))).toThrow(GraphCycleError);
  });

  it('skips dangling edges (source or target not in nodes)', () => {
    const out = topoSortVertices({
      nodes: [{ id: 'a', position: { x: 0, y: 0 }, data: {} }],
      edges: [
        { id: 'e1', source: 'a', target: 'b' }, // target b not in nodes
        { id: 'e2', source: 'c', target: 'a' }, // source c not in nodes
      ],
      viewport: { x: 0, y: 0, zoom: 1 },
    });
    expect(out).toEqual(['a']);
  });

  it('GraphCycleError carries the unprocessed vertex ids', () => {
    try {
      topoSortVertices(
        graph(
          ['a', 'b', 'c'],
          [
            ['a', 'b'],
            ['b', 'c'],
            ['c', 'a'],
          ],
        ),
      );
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(GraphCycleError);
      expect((e as GraphCycleError).cycleVertexIds.sort()).toEqual(['a', 'b', 'c']);
    }
  });
});
