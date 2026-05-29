import { TtlCache } from './ttl-cache.js';

describe('TtlCache', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-05-09T00:00:00Z') }));
  afterEach(() => jest.useRealTimers());

  it('returns a stored value before TTL elapses', () => {
    const cache = new TtlCache<string, string>(60_000);
    cache.set('a', 'A');
    expect(cache.get('a')).toBe('A');
  });

  it('returns undefined after TTL elapses', () => {
    const cache = new TtlCache<string, string>(60_000);
    cache.set('a', 'A');
    jest.advanceTimersByTime(60_001);
    expect(cache.get('a')).toBeUndefined();
  });

  it('overwrites the expiry on a re-set', () => {
    const cache = new TtlCache<string, string>(60_000);
    cache.set('a', 'A');
    jest.advanceTimersByTime(30_000);
    cache.set('a', 'A2');
    jest.advanceTimersByTime(30_001);
    expect(cache.get('a')).toBe('A2');
  });

  it('delete() removes the key', () => {
    const cache = new TtlCache<string, string>(60_000);
    cache.set('a', 'A');
    cache.delete('a');
    expect(cache.get('a')).toBeUndefined();
  });
});
