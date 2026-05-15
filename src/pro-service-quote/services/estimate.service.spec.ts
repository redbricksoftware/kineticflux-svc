import { EstimateService, DEFAULT_MINUTES_LOW, DEFAULT_MINUTES_HIGH } from './estimate.service';

describe('EstimateService.aggregateMinutes', () => {
  const svc = new EstimateService();

  it('uses the per-component override when present', () => {
    const nodes = [{ data: { type: 'HttpRequest' } }, { data: { type: 'HttpRequest' } }];
    const overrides = new Map([['HttpRequest', { low: 10, high: 20 }]]);
    const result = svc.aggregateMinutes(nodes, overrides);
    expect(result.low).toBe(20);
    expect(result.high).toBe(40);
    expect(result.breakdown).toEqual([{ type: 'HttpRequest', minutesLow: 20, minutesHigh: 40 }]);
  });

  it('falls back to defaults when no override exists', () => {
    const nodes = [{ data: { type: 'Unknown' } }];
    const result = svc.aggregateMinutes(nodes, new Map());
    expect(result.low).toBe(DEFAULT_MINUTES_LOW);
    expect(result.high).toBe(DEFAULT_MINUTES_HIGH);
  });

  it('skips non-object nodes and missing types', () => {
    const nodes = [null, undefined, {}, { data: {} }, { data: { type: '' } }, { data: { type: 'X' } }];
    const result = svc.aggregateMinutes(nodes as any, new Map([['X', { low: 5, high: 10 }]]));
    expect(result.low).toBe(5);
    expect(result.high).toBe(10);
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
