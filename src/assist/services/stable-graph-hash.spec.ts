import { stableGraphHash } from './stable-graph-hash.js';
import type { FlowGraph } from '@kineticflux/shared-dto';

const g = (nodes: unknown[], edges: unknown[], viewport?: unknown): FlowGraph => ({ nodes, edges, ...(viewport ? { viewport } : {}) }) as unknown as FlowGraph;

describe('stableGraphHash', () => {
  it('is stable across node/edge array ORDER', () => {
    const a = g(
      [
        { id: 'n1', data: { x: 1 } },
        { id: 'n2', data: { x: 2 } },
      ],
      [{ id: 'e1' }, { id: 'e2' }],
    );
    const b = g(
      [
        { id: 'n2', data: { x: 2 } },
        { id: 'n1', data: { x: 1 } },
      ],
      [{ id: 'e2' }, { id: 'e1' }],
    );
    expect(stableGraphHash(a)).toBe(stableGraphHash(b));
  });

  it('is stable across object KEY order', () => {
    const a = g([{ id: 'n1', data: { x: 1, y: 2 } }], []);
    const b = g([{ data: { y: 2, x: 1 }, id: 'n1' }], []);
    expect(stableGraphHash(a)).toBe(stableGraphHash(b));
  });

  it('ignores viewport (camera position is not a graph change)', () => {
    const a = g([{ id: 'n1' }], [], { x: 0, y: 0, zoom: 1 });
    const b = g([{ id: 'n1' }], [], { x: 999, y: 50, zoom: 2 });
    expect(stableGraphHash(a)).toBe(stableGraphHash(b));
  });

  it('CHANGES when a node field value changes', () => {
    const a = g([{ id: 'n1', data: { label: 'A' } }], []);
    const b = g([{ id: 'n1', data: { label: 'B' } }], []);
    expect(stableGraphHash(a)).not.toBe(stableGraphHash(b));
  });

  it('CHANGES when a node or edge is added/removed', () => {
    const base = g([{ id: 'n1' }], []);
    expect(stableGraphHash(base)).not.toBe(stableGraphHash(g([{ id: 'n1' }, { id: 'n2' }], [])));
    expect(stableGraphHash(base)).not.toBe(stableGraphHash(g([{ id: 'n1' }], [{ id: 'e1' }])));
  });

  it('treats null/missing nodes+edges as an empty graph', () => {
    expect(stableGraphHash({ nodes: [], edges: [] })).toBe(stableGraphHash(null));
  });
});
