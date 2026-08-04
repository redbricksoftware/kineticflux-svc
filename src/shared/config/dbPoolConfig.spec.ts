import { DEFAULT_POOL_CONNECTION_TIMEOUT_MS, poolConnectionTimeoutMs, poolMax, poolMin } from './dbPoolConfig.js';

/**
 * BUG-QA-5. `connectionTimeoutMillis` is the only thing standing between a
 * saturated pool and an unbounded `await` in svc's strictly-serial run-events
 * consumer, so the cases that matter here are the MALFORMED ones: `pg` treats a
 * `NaN`/`0` as "wait forever", which is the exact failure being removed. A
 * fallback that quietly produces either would look configured and behave
 * unbounded.
 */
describe('poolConnectionTimeoutMs', () => {
  it('returns the configured override when it is a positive integer', () => {
    expect(poolConnectionTimeoutMs('2500')).toBe(2500);
  });

  it('defaults to 10s when unset', () => {
    expect(poolConnectionTimeoutMs(undefined)).toBe(DEFAULT_POOL_CONNECTION_TIMEOUT_MS);
    expect(DEFAULT_POOL_CONNECTION_TIMEOUT_MS).toBe(10_000);
  });

  it.each([
    ['a typo', '10 seconds'],
    ['an empty string', ''],
    ['zero — pg reads it as wait-forever', '0'],
    ['a negative value', '-1'],
  ])('falls back to the default rather than an unbounded wait for %s', (_case, raw) => {
    const result = poolConnectionTimeoutMs(raw);
    expect(result).toBe(DEFAULT_POOL_CONNECTION_TIMEOUT_MS);
    // The property that actually matters, independent of the default's value.
    expect(result).toBeGreaterThan(0);
  });

  it('honours an explicit caller-supplied fallback (the read pool inherits the writer knob)', () => {
    expect(poolConnectionTimeoutMs(undefined, 3_000)).toBe(3_000);
  });

  it('floors a fractional override rather than passing a float to pg', () => {
    expect(poolConnectionTimeoutMs('1500.9')).toBe(1500);
  });
});

describe('poolMax / poolMin', () => {
  it('parse positive overrides', () => {
    expect(poolMax('25', 10)).toBe(25);
    expect(poolMin('0', 2)).toBe(0);
  });

  // A NaN `max` yields a pool that never opens a connection at all.
  it('fall back on malformed values', () => {
    expect(poolMax('lots', 10)).toBe(10);
    expect(poolMax('0', 10)).toBe(10); // a zero-size pool is not a valid config
    expect(poolMin('-1', 2)).toBe(2);
  });
});
