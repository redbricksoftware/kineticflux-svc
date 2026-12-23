// svc/src/assist/services/canvas-summary.service.spec.ts
import { CanvasSummaryService } from './canvas-summary.service.js';

describe('CanvasSummaryService', () => {
  const svc = new CanvasSummaryService();

  it('renders empty state', () => {
    const out = svc.summarize({ nodes: [], edges: [] });
    expect(out).toMatch(/empty/i);
  });

  // AS1 prompt-injection mitigation: output must be wrapped in XML delimiters.
  it('wraps the summary in <canvas_data> delimiters (prompt-injection mitigation)', () => {
    const out = svc.summarize({ nodes: [], edges: [] });
    expect(out).toMatch(/^<canvas_data>/);
    expect(out).toMatch(/<\/canvas_data>$/);
  });

  it('wraps non-empty flow summary in <canvas_data> delimiters', () => {
    const out = svc.summarize({
      nodes: [{ id: 'v-1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } }],
      edges: [],
    });
    expect(out).toMatch(/^<canvas_data>/);
    expect(out).toMatch(/<\/canvas_data>$/);
    expect(out).toContain('http.request');
  });

  it('lists nodes with componentId + flat data fields (excluding componentId)', () => {
    const out = svc.summarize({
      nodes: [
        {
          id: 'v-1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: 'http.request', url: 'https://example.com', method: 'GET' },
        },
      ],
      edges: [],
    });
    expect(out).toContain('http.request');
    expect(out).toContain('url=https://example.com');
    expect(out).toContain('method=GET');
    // componentId itself must not appear as a field row
    expect(out).not.toMatch(/componentId=/);
  });

  it('lists edges as `source.output -> target.input`', () => {
    const out = svc.summarize({
      nodes: [
        { id: 'v-1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'http.request' } },
        { id: 'v-2', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'slack.send' } },
      ],
      edges: [{ id: 'e-1', source: 'v-1', sourceHandle: 'body', target: 'v-2', targetHandle: 'channel' }],
    });
    expect(out).toContain('v-1.body -> v-2.channel');
  });

  it('serializes plain object values as JSON, not [object Object] (#13d)', () => {
    const out = svc.summarize({
      nodes: [
        {
          id: 'v-1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: { componentId: 'http.request', headers: { 'Content-Type': 'application/json' } },
        },
      ],
      edges: [],
    });
    expect(out).not.toContain('[object Object]');
    expect(out).toContain('"Content-Type"');
  });

  // ASMISC-8: large-graph caps prevent Anthropic context overflow (400 → 500).
  it('caps the rendered node list at 50 with a "... and N more nodes" sentinel', () => {
    const nodes = Array.from({ length: 200 }, (_, i) => ({ id: `v-${i}`, data: { componentId: 'http.request' } }));
    const out = svc.summarize({ nodes, edges: [] });
    // Header still reports the true total.
    expect(out).toContain('Vertices (200):');
    // Only the first 50 node ids are rendered.
    expect(out).toContain('v-0 ');
    expect(out).toContain('v-49 ');
    expect(out).not.toContain('v-50 ');
    expect(out).toContain('... and 150 more nodes');
  });

  it('does not add the sentinel for a small graph (≤ 50 nodes)', () => {
    const nodes = Array.from({ length: 10 }, (_, i) => ({ id: `v-${i}`, data: { componentId: 'http.request' } }));
    const out = svc.summarize({ nodes, edges: [] });
    expect(out).not.toContain('more nodes');
    expect(out).toContain('v-9 ');
  });

  it('keeps every edge of a flow of 45 steps, and drops settings instead (svc-013-10)', () => {
    const id = (i: number) => `0199a000-0000-7000-8000-${String(i).padStart(12, '0')}`;
    const nodes = Array.from({ length: 45 }, (_, i) => ({ id: id(i), data: { componentId: 'kineticflux.http_request', label: 'x'.repeat(50), url: 'https://example.com/a/b/c', method: 'POST', timeout: 30 } }));
    const edges = Array.from({ length: 44 }, (_, i) => ({ source: id(i), sourceHandle: 'body', target: id(i + 1), targetHandle: 'inputData' }));
    const out = svc.summarize({ nodes, edges });
    for (const n of nodes) expect(out).toContain(n.id);
    for (let i = 1; i < 45; i++) expect(out).toContain(`  - #${i}.body -> #${i + 1}.inputData\n`);
    expect(out).toContain('#1 0199a000-0000-7000-8000-000000000000 [kineticflux.http_request] (label=');
    expect(out).toMatch(/not shown: 0 edges, the settings of \d\d vertices/);
    expect(out.length).toBeLessThan(8200);
  });

  it('says how many edges it leaves out', () => {
    const edges = Array.from({ length: 1000 }, () => ({ source: 'a', sourceHandle: 'out', target: 'b', targetHandle: 'in' }));
    const out = svc.summarize({ nodes: [{ id: 'a' }, { id: 'b' }], edges });
    const lines = out.match(/ -> /g)!.length;
    expect(out).toContain(`not shown: ${1000 - lines} edges`);
    expect(lines).toBeGreaterThan(300);
    expect(out.length).toBeLessThan(8200);
  });

  it('clamps total output to ~8000 chars and keeps the closing delimiter well-formed', () => {
    // 50 nodes each with a long field value → assembled body would exceed 8000.
    const longVal = 'x'.repeat(300);
    const nodes = Array.from({ length: 50 }, (_, i) => ({ id: `v-${i}`, data: { componentId: 'http.request', a: longVal, b: longVal, c: longVal, d: longVal } }));
    const out = svc.summarize({ nodes, edges: [] });
    expect(out.length).toBeLessThan(8200); // 8000 body + wrapper + truncation note
    expect(out).toMatch(/<\/canvas_data>$/);
    expect(out).toContain('(canvas summary truncated)');
  });
});
