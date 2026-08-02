import type { DataSource } from 'typeorm';
import type { Pool } from 'pg';

/**
 * SVC-PERF-056: a bare `ds.query('SELECT 1')` has no client-side timeout.
 * Under a blackhole-class DB failure (a silently-dropped packet / half-open
 * TCP, not a clean connection-refused reject) the query never returns. The
 * promise-level `withTimeout` wrapper in healthPoller.service.ts abandons the
 * PROBE at PROBE_TIMEOUT_MS (5s), but that only stops awaiting the promise —
 * the underlying pg PoolClient stays checked out. One abandoned checkout per
 * tick fully consumes the shared writer pool (max 10, shared with all API
 * writes) in ~100s, after which every other write checkout queues
 * indefinitely.
 *
 * Server-side `statement_timeout` cannot fix this — if the packet never
 * reaches the server, the server never starts a clock. pg's per-query
 * `query_timeout` option is client-side: it aborts the query from the
 * client's side AND destroys the connection (rather than returning a
 * possibly-still-in-flight connection to the pool), which is exactly the
 * "abandoned probe leaks a pool slot forever" failure this closes.
 *
 * Set below PROBE_TIMEOUT_MS so pg's own client-side abort — which properly
 * evicts the connection — fires before the promise-level wrapper gives up on
 * the probe.
 */
export const PROBE_QUERY_TIMEOUT_MS = 4_000;

/**
 * TypeORM's PostgresDriver holds the live `pg.Pool` on `.master`, but the base
 * `Driver` interface doesn't declare it. Narrow structurally to reach it —
 * TypeORM's high-level `DataSource.query()` doesn't expose pg's per-query
 * `query_timeout` option, so the probe must go straight to the pool.
 * (Same pattern as ConnectionPoolProbe / agentDispatcher's LISTEN client.)
 */
export function getMasterPool(ds: DataSource): Pool | null {
  const master: unknown = (ds.driver as { master?: unknown }).master;
  if (master && typeof (master as Pool).query === 'function') {
    return master as Pool;
  }
  return null;
}
