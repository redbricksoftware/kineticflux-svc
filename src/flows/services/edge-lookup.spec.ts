import { incomingEdgeForInput } from './edge-lookup.js';

describe('incomingEdgeForInput', () => {
  const edges = [
    { id: 'e1', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'text' },
    { id: 'e2', source: 'a', target: 'c', sourceHandle: 'out', targetHandle: 'body' },
  ];

  it('returns the edge id when an incoming edge targets the input handle', () => {
    expect(incomingEdgeForInput(edges, 'b', 'text')).toBe('e1');
  });

  it('returns null when no edge targets that handle', () => {
    expect(incomingEdgeForInput(edges, 'b', 'channel')).toBeNull();
    expect(incomingEdgeForInput(edges, 'c', 'text')).toBeNull();
  });

  it('returns null on an empty edge list', () => {
    expect(incomingEdgeForInput([], 'b', 'text')).toBeNull();
  });
});
