import { EstimateService, DEFAULT_MINUTES_LOW, DEFAULT_MINUTES_HIGH } from './estimate.service.js';

describe('EstimateService.aggregateMinutes', () => {
  const svc = new EstimateService();

  // ASMISC-13: the component kind is read from node.data.componentId, not .type.
  it('uses the per-component override when present (keyed by componentId)', () => {
    const nodes = [{ data: { componentId: 'http.request' } }, { data: { componentId: 'http.request' } }];
    const overrides = new Map([['http.request', { low: 10, high: 20 }]]);
    const result = svc.aggregateMinutes(nodes, overrides);
    expect(result.low).toBe(20);
    expect(result.high).toBe(40);
    expect(result.breakdown).toEqual([{ type: 'http.request', minutesLow: 20, minutesHigh: 40 }]);
  });

  it('falls back to defaults when no override exists', () => {
    const nodes = [{ data: { componentId: 'unknown.component' } }];
    const result = svc.aggregateMinutes(nodes, new Map());
    expect(result.low).toBe(DEFAULT_MINUTES_LOW);
    expect(result.high).toBe(DEFAULT_MINUTES_HIGH);
  });

  it('skips non-object nodes and missing componentIds', () => {
    const nodes = [null, undefined, {}, { data: {} }, { data: { componentId: '' } }, { data: { componentId: 'X' } }];
    const result = svc.aggregateMinutes(nodes, new Map([['X', { low: 5, high: 10 }]]));
    expect(result.low).toBe(5);
    expect(result.high).toBe(10);
  });

  // ASMISC-13 regression: ReactFlow's data.type must NOT be used as the key —
  // a node with data.type set but componentId absent yields no minutes; with
  // componentId set, that override wins regardless of data.type.
  it('keys off componentId and ignores the ReactFlow data.type field', () => {
    const overrides = new Map([['http.request', { low: 7, high: 9 }]]);
    // type='component' (ReactFlow classification) must be ignored; componentId drives.
    const result = svc.aggregateMinutes([{ data: { type: 'component', componentId: 'http.request' } }], overrides);
    expect(result.breakdown).toEqual([{ type: 'http.request', minutesLow: 7, minutesHigh: 9 }]);
    // A node carrying only data.type (no componentId) contributes nothing.
    const noComponentId = svc.aggregateMinutes([{ data: { type: 'http.request' } }], overrides);
    expect(noComponentId.low).toBe(0);
    expect(noComponentId.high).toBe(0);
  });
});

describe('EstimateService.computeCost', () => {
  const svc = new EstimateService();
  it('computes cost = (minutes / 60) * rate, rounded to 2 dp', () => {
    expect(svc.computeCost(60, '10.00')).toBe('10.00');
    expect(svc.computeCost(90, '10.00')).toBe('15.00');
    expect(svc.computeCost(45, '13.33')).toBe('10.00');
  });
  it('returns null when rate is null', () => {
    expect(svc.computeCost(60, null)).toBeNull();
  });
});
