import { TimeRangeENUM } from '@kineticflux/shared-dto';
import { resolveDashboardWindow } from './dashboardWindow.util.js';

describe('resolveDashboardWindow', () => {
  const NOW = new Date('2026-05-09T12:00:00.000Z');

  it('LAST_1H produces a 1h window with 5-minute buckets', () => {
    const w = resolveDashboardWindow(TimeRangeENUM.LAST_1H, NOW);
    expect(w.windowEnd).toEqual(NOW);
    expect(w.windowEnd.getTime() - w.windowStart.getTime()).toBe(60 * 60 * 1000);
    expect(w.bucketSeconds).toBe(300);
    expect(w.bucketInterval).toBe('5 minutes');
  });

  it('LAST_24H produces a 24h window with 1-hour buckets', () => {
    const w = resolveDashboardWindow(TimeRangeENUM.LAST_24H, NOW);
    expect(w.windowEnd.getTime() - w.windowStart.getTime()).toBe(24 * 60 * 60 * 1000);
    expect(w.bucketSeconds).toBe(3600);
  });

  it('LAST_7D produces a 7d window with 6-hour buckets', () => {
    const w = resolveDashboardWindow(TimeRangeENUM.LAST_7D, NOW);
    expect(w.windowEnd.getTime() - w.windowStart.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
    expect(w.bucketSeconds).toBe(6 * 60 * 60);
  });

  it('LAST_30D produces a 30d window with 1-day buckets', () => {
    const w = resolveDashboardWindow(TimeRangeENUM.LAST_30D, NOW);
    expect(w.windowEnd.getTime() - w.windowStart.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
    expect(w.bucketSeconds).toBe(86400);
  });

  it('previous window is contiguous and equal-length', () => {
    const w = resolveDashboardWindow(TimeRangeENUM.LAST_24H, NOW);
    expect(w.prevWindowEnd).toEqual(w.windowStart);
    expect(w.prevWindowEnd.getTime() - w.prevWindowStart.getTime()).toBe(w.windowEnd.getTime() - w.windowStart.getTime());
  });

  it('throws on unknown range value', () => {
    expect(() => resolveDashboardWindow('NOPE' as TimeRangeENUM, NOW)).toThrow(/Unknown TimeRangeENUM/);
  });
});
