/**
 * Pure env-parsing helpers for the writer + read-replica connection pools.
 *
 * They live in this leaf module (rather than inline in `app.module.ts`) so a
 * unit spec can exercise them without importing the whole Nest decorator graph.
 * `app.module.ts` is the only production consumer.
 *
 * Every helper FALLS BACK on a malformed value instead of throwing (unlike
 * `requirePosIntEnv`, the fail-closed helper used for destructive config). For
 * pool knobs the fallback IS the safe direction: `pg` coerces a `NaN` `max` into
 * a pool that never opens a connection, and a `NaN` `connectionTimeoutMillis`
 * into `0` — "wait forever", the precise failure mode the timeout exists to
 * remove. A deliberate default beats propagating either.
 */

/**
 * Connection-pool sizing for the writer + read-replica DataSources.
 *
 * The original hard-coded `max: 5` was too small for production concurrency:
 * a single svc instance serves API requests AND the event-emitter consumers
 * (run-status/usage writeback) off the same writer pool, while read-heavy
 * platform/list endpoints contend on the read pool. Five connections starves
 * under modest load. Defaults are raised to 10/10 and every value is
 * env-overridable per deployment (size against Postgres `max_connections`
 * divided across svc replicas + the runner workers).
 */
export function poolMax(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

export function poolMin(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * BUG-QA-5: how long a caller may wait for a connection from the pool before
 * `pg` rejects with "timeout exceeded when trying to connect".
 *
 * `node-postgres` defaults this to `0` = WAIT FOREVER, and neither DataSource
 * set it. With `max: 10` and the health/queue-health crons holding connections,
 * a checkout could block indefinitely — which is what stalled svc's STRICTLY
 * SERIAL run-events consumer for ~80s per entry: one blocked `upsertWithCost`
 * acquire froze every later event behind it, so vertex rows sat at the payload
 * path's stub `BUILDING` and the run inspector told the user the worker had been
 * interrupted. A bounded wait turns that silent stall into a loud, retryable
 * failure (the consumer leaves the entry un-ACKed for the reaper) and keeps API
 * tail latency finite.
 *
 * 10s is generous relative to a healthy checkout (sub-millisecond) while staying
 * far below the timeouts of anything upstream. Override per deployment with
 * `DB_POOL_CONNECTION_TIMEOUT_MS` (and `DB_READ_POOL_CONNECTION_TIMEOUT_MS` for
 * the replica, which falls back to the writer knob).
 */
export const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 10_000;

export function poolConnectionTimeoutMs(raw: string | undefined, fallback: number = DEFAULT_POOL_CONNECTION_TIMEOUT_MS): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}
