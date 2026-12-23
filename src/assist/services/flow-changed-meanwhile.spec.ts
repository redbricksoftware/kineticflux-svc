import type { FlowGraph } from '@kineticflux/shared-dto';
import { changesMissing, isSameFlow } from './flow-changed-meanwhile.js';

/** `{ a: { url: 1 } }` with the connections `a>b`. */
const flow = (steps: Record<string, Record<string, unknown>>, ...wires: string[]): FlowGraph => ({
  nodes: Object.entries(steps).map(([id, data]) => ({ id, type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'c', ...data } })),
  edges: wires.map((w, i) => ({ id: `e${i}`, source: w.split('>')[0], target: w.split('>')[1] })),
  viewport: { x: 0, y: 0, zoom: 1 },
});

describe('changesMissing (svc-956-01)', () => {
  const from = flow({ a: { url: 'old' }, b: {} }, 'a>b');
  const missing = (shown: FlowGraph[], ...saved: FlowGraph[]) => changesMissing({ from, shown, saved });

  it.each<[string, FlowGraph[], FlowGraph[], string]>([
    ['nothing of the turn was saved', [flow({ a: { url: 'new' }, c: {} })], [flow({ a: { url: 'old', x: 1 }, b: {} }, 'a>b')], 'changed "c" (url); added "c"; removed "c"; changed the connections between steps'],
    ['all of it was saved, and more', [flow({ a: { url: 'new' }, c: {} }, 'a>c')], [flow({ a: { x: 1, url: 'new' }, c: {}, d: {} }, 'a>c')], ''],
    ['the person set another value', [flow({ a: { url: 'new' }, b: {} }, 'a>b')], [flow({ a: { url: 'mine' }, b: {} }, 'a>b')], ''],
    ['the person saved it and then set it back', [flow({ a: { url: 'new' }, b: {} }, 'a>b')], [flow({ a: { url: 'new' }, b: {} }, 'a>b'), from], ''],
    ['the turn set a field twice, and the first value was saved', [flow({ a: { url: 'one' }, b: {} }, 'a>b'), flow({ a: { url: 'two' }, b: {} }, 'a>b')], [flow({ a: { url: 'one' }, b: {} }, 'a>b')], 'changed "c" (url)'],
    ['a field of a new step came after the save', [flow({ a: { url: 'old' }, b: {}, c: {} }, 'a>b'), flow({ a: { url: 'old' }, b: {}, c: { url: 'x' } }, 'a>b')], [flow({ a: { url: 'old' }, b: {}, c: {} }, 'a>b')], 'changed "c" (url)'],
    ['a new step was saved with its connection and then deleted', [flow({ a: { url: 'old' }, b: {}, c: {} }, 'a>b', 'b>c')], [flow({ a: { url: 'old' }, b: {}, c: {} }, 'a>b'), from], ''],
    ['a connection came after the save', [flow({ a: { url: 'old' }, b: {}, c: {} }, 'a>b', 'b>c')], [flow({ a: { url: 'old' }, b: {}, c: {} }, 'a>b')], 'changed the connections between steps'],
    ['a deleted step is still there', [flow({ a: { url: 'old' } })], [from], 'removed "c"; changed the connections between steps'],
  ])('%s', (_name, shown, saved, expected) => {
    expect(missing(shown, ...saved)).toBe(expected);
  });

  it('two flows are the same wherever their steps stand', () => {
    const moved = { ...from, nodes: from.nodes.map((n) => ({ ...n, position: { x: 9, y: 9 } })).reverse() };
    expect(isSameFlow(from, moved)).toBe(true);
    expect(isSameFlow(from, flow({ a: { url: 'old' }, b: {} }))).toBe(false);
  });
});
