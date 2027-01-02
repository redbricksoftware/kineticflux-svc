import { secretStoreKind } from '../../secretRefs/secretStore.config.js';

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

/**
 * RES-SVC-8: server-side `statement_timeout` applied to every session opened by
 * the app pools.
 *
 * `connectionTimeoutMillis` above bounds how long a caller waits to GET a
 * connection; nothing bounded how long a query could hold one once it had it.
 * Only three call sites set a statement timeout (the vertex-upsert transaction,
 * the internal-artifact batch transaction, and the health probes' client-side
 * `query_timeout`), leaving ~271 read-repo sites and every write path unbounded:
 * one lock-blocked query pins 1 of 10 pool slots until Postgres decides
 * otherwise, and ten of them take the pool down.
 *
 * 30s is deliberately generous — it is a backstop against a pathological query,
 * not a latency SLO. Statement-scoped `SET LOCAL statement_timeout` inside a
 * transaction still wins locally (Postgres applies the innermost setting), so
 * the two existing tighter overrides are unaffected.
 *
 * `DB_STATEMENT_TIMEOUT_MS=0` is the explicit escape hatch — it restores
 * Postgres' unbounded default by omitting the startup option entirely, which
 * also matters for poolers (PgBouncer in transaction mode rejects some startup
 * `options` payloads). A MALFORMED value falls back to the default rather than
 * to 0, for the same reason as every helper above: the fallback must not be the
 * unbounded direction.
 */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;

export function statementTimeoutMs(raw: string | undefined, fallback: number = DEFAULT_STATEMENT_TIMEOUT_MS): number {
  const n = Number(raw);
  // `raw === ''` would coerce to 0 and read as a deliberate opt-out; require a
  // non-empty value so an empty env var behaves like an unset one.
  if (raw === undefined || raw.trim() === '') return fallback;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * The server notices within a minute that this client is gone, instead of after
 * its default of about two hours. Until then the session of a lost connection
 * keeps its row locks, and the schedule poller skips a trigger that is locked.
 */
const SERVER_KEEPALIVE = '-c tcp_keepalives_idle=30 -c tcp_keepalives_interval=10 -c tcp_keepalives_count=3';

/**
 * Spreadable fragment for a DataSource's `extra` block, carrying the `options`
 * startup parameter `pg` forwards verbatim in the connection packet
 * (`pg/lib/connection-parameters.js:151`; TypeORM merges `extra` into the pool
 * config at `PostgresDriver.js:1381`).
 *
 * Returns an EMPTY object when the timeout is disabled so the key is absent
 * rather than `undefined` — a pooler that inspects the startup packet then sees
 * no `options` payload at all.
 */
export function pgSessionExtra(raw: string | undefined): { options?: string } {
  const ms = statementTimeoutMs(raw);
  return ms > 0 ? { options: `-c statement_timeout=${ms} ${SERVER_KEEPALIVE}` } : {};
}

/** The pool of the built-in secret store. Small: each use holds a connection for a few short queries. */
export const builtinStorePoolMax = (): number => poolMax(process.env.SECRET_STORE_POOL_MAX, 5);

/**
 * Effective per-replica connection budget, logged once at boot.
 *
 * `max: 10` × 2 app pools × N svc replicas + the runner workers has to fit
 * inside Postgres' `max_connections`, and nothing in the system asserted — or
 * even printed — that total. One line at boot makes the budget visible in the
 * same place an operator is already looking when they size the database.
 */
export function describePoolBudget(): {
  writerMax: number;
  readMax: number;
  healthMax: number;
  secretStoreMax: number;
  totalPerReplica: number;
  statementTimeoutMs: number;
} {
  const writerMax = poolMax(process.env.DB_POOL_MAX, 10);
  const readMax = poolMax(process.env.DB_READ_POOL_MAX ?? process.env.DB_POOL_MAX, 10);
  // Two dedicated 1-connection probe pools (health-primary, health-replica).
  const healthMax = 2;
  // One that says that svc runs, and the pool of the built-in store.
  const secretStoreMax = 1 + (secretStoreKind() === 'builtin' ? builtinStorePoolMax() : 0);
  return {
    writerMax,
    readMax,
    healthMax,
    secretStoreMax,
    totalPerReplica: writerMax + readMax + healthMax + secretStoreMax,
    statementTimeoutMs: statementTimeoutMs(process.env.DB_STATEMENT_TIMEOUT_MS),
  };
}
