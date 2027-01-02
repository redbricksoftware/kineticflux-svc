import { DEFAULT_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_STATEMENT_TIMEOUT_MS, describePoolBudget, pgSessionExtra, poolConnectionTimeoutMs, poolMax, poolMin, statementTimeoutMs } from './dbPoolConfig.js';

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

/**
 * RES-SVC-8. The asymmetry is the point: a MALFORMED value must fall back to
 * the bounded default, while an EXPLICIT `0` is the documented escape hatch for
 * a pooler that can't take the `options` startup payload. Getting that backwards
 * silently restores the unbounded behaviour this closes.
 */
describe('statementTimeoutMs', () => {
  it('defaults to 30s when unset', () => {
    expect(statementTimeoutMs(undefined)).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    expect(DEFAULT_STATEMENT_TIMEOUT_MS).toBe(30_000);
  });

  it('honours a positive override', () => {
    expect(statementTimeoutMs('5000')).toBe(5_000);
  });

  it('treats an explicit 0 as the deliberate opt-out', () => {
    expect(statementTimeoutMs('0')).toBe(0);
  });

  it.each([
    ['a typo', '30 seconds'],
    ['an empty string', ''],
    ['whitespace only', '   '],
    ['a negative value', '-1'],
  ])('falls back to the bounded default rather than 0 for %s', (_case, raw) => {
    const result = statementTimeoutMs(raw);
    expect(result).toBe(DEFAULT_STATEMENT_TIMEOUT_MS);
    // The property that matters independent of the default's value.
    expect(result).toBeGreaterThan(0);
  });

  it('floors a fractional override', () => {
    expect(statementTimeoutMs('1500.9')).toBe(1500);
  });
});

describe('pgSessionExtra', () => {
  it('emits the libpq startup option pg forwards verbatim', () => {
    expect(pgSessionExtra(undefined)).toEqual({ options: '-c statement_timeout=30000 -c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3' });
    expect(pgSessionExtra('7500')).toEqual({ options: '-c statement_timeout=7500 -c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3' });
  });

  it('omits the key entirely when disabled, so no startup payload is sent at all', () => {
    const extra = pgSessionExtra('0');
    expect(extra).toEqual({});
    expect('options' in extra).toBe(false);
  });
});

describe('describePoolBudget', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it('sums both app pools plus the two dedicated probe connections', () => {
    delete process.env.DB_POOL_MAX;
    delete process.env.DB_READ_POOL_MAX;
    expect(describePoolBudget()).toEqual({ writerMax: 10, readMax: 10, healthMax: 2, secretStoreMax: 1, totalPerReplica: 23, statementTimeoutMs: 30_000 });
  });

  it('reflects the read pool inheriting the writer knob (single-DB deployment)', () => {
    process.env.DB_POOL_MAX = '25';
    delete process.env.DB_READ_POOL_MAX;
    const budget = describePoolBudget();
    expect(budget.writerMax).toBe(25);
    expect(budget.readMax).toBe(25);
    expect(budget.totalPerReplica).toBe(53);
  });

  it('counts the pool of the built-in secret store when that one is in use', () => {
    process.env.SECRET_STORE = 'builtin';
    expect(describePoolBudget().secretStoreMax).toBe(6);
    process.env.SECRET_STORE_POOL_MAX = '8';
    expect(describePoolBudget().secretStoreMax).toBe(9);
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
