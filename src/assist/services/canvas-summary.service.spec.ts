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
});
