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

  describe('maxEntries bound (W13)', () => {
    it('evicts the oldest-inserted entry when cap is reached', () => {
      const cache = new TtlCache<string, string>(60_000, 2);
      cache.set('a', 'A');
      cache.set('b', 'B');
      // Adding 'c' must evict 'a' (oldest by insertion order).
      cache.set('c', 'C');
      expect(cache.get('a')).toBeUndefined();
      expect(cache.get('b')).toBe('B');
      expect(cache.get('c')).toBe('C');
      expect(cache.size).toBe(2);
    });

    it('does not evict when updating an existing key within cap', () => {
      const cache = new TtlCache<string, string>(60_000, 2);
      cache.set('a', 'A');
      cache.set('b', 'B');
      // Re-setting 'a' is an update, not a new entry — no eviction.
      cache.set('a', 'A2');
      expect(cache.get('a')).toBe('A2');
      expect(cache.get('b')).toBe('B');
      expect(cache.size).toBe(2);
    });

    it('has no cap when maxEntries is 0 (default)', () => {
      const cache = new TtlCache<string, number>(60_000);
      for (let i = 0; i < 200; i++) cache.set(String(i), i);
      expect(cache.size).toBe(200);
    });
  });
});
