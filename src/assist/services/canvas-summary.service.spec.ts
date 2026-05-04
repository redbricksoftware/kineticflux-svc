// svc/src/assist/services/canvas-summary.service.spec.ts
import { CanvasSummaryService } from './canvas-summary.service';

describe('CanvasSummaryService', () => {
  const svc = new CanvasSummaryService();

  it('renders empty state', () => {
    const out = svc.summarize({ vertices: [], edges: [] });
    expect(out).toMatch(/empty/i);
  });

  it('lists vertices with displayName + key configured fields', () => {
    const out = svc.summarize({
      vertices: [
        { id: 'v-1', componentId: 'http.request', data: { config: { url: 'https://example.com', method: 'GET' } } },
      ],
      edges: [],
    } as unknown);
    expect(out).toContain('http.request');
    expect(out).toContain('url=https://example.com');
  });

  it('lists edges as `source.output -> target.input`', () => {
    const out = svc.summarize({
      vertices: [
        { id: 'v-1', componentId: 'http.request' },
        { id: 'v-2', componentId: 'slack.send' },
      ],
      edges: [
        { source: 'v-1', sourceHandle: 'body', target: 'v-2', targetHandle: 'channel' },
      ],
    } as unknown);
    expect(out).toContain('v-1.body -> v-2.channel');
  });
});
