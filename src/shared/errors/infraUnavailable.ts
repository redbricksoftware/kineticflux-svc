/**
 * Classification of "the dependency is not available right now" failures, and
 * the `Retry-After` contract the global exception filter applies to them.
 *
 * The distinction matters to every internal caller. A runner worker or the
 * sse-gateway seeing a bare 500 cannot tell a Postgres failover from a
 * null-deref, and 500 is the one status that means "don't know" — the worst
 * possible answer to "should I retry?".
 */

/** How long a caller should wait before retrying a datastore-unavailable 503. */
export const DB_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

/** Machine-readable code on the 503 body, so callers don't string-match. */
export const DB_UNAVAILABLE_CODE = 'DB_UNAVAILABLE';

/**
 * SQLSTATEs that mean the connection — not the query — failed.
 *
 * Class `08` (connection exception) is matched by prefix; the rest are the
 * operator/administrative causes that present identically to a caller:
 * `57P01` admin shutdown (the failover case), `57P02` crash shutdown, `57P03`
 * cannot connect now (recovery), `53300` too many connections, `53400`
 * configuration limit exceeded.
 */
const CONNECTION_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300', '53400']);

/**
 * `node-postgres` raises this bare Error (no SQLSTATE) when a checkout waits
 * past `connectionTimeoutMillis` — the pool-exhaustion shape.
 */
const POOL_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

function sqlState(err: object): string | undefined {
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') return code;
  // TypeORM's QueryFailedError keeps the pg error under `driverError`.
  const driverError = (err as { driverError?: unknown }).driverError;
  if (driverError !== null && typeof driverError === 'object') {
    const driverCode = (driverError as { code?: unknown }).code;
    if (typeof driverCode === 'string') return driverCode;
  }
  return undefined;
}

/**
 * True when the error means Postgres could not be reached or refused the
 * connection, as opposed to rejecting the query (constraint violations, syntax
 * errors, and the like stay 500/mapped as today).
 *
 * Deliberately keyed off SQLSTATE rather than message text: those codes are
 * unambiguous and cannot be produced by an unrelated library.
 */
export function isDbUnavailableError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;

  const code = sqlState(err);
  if (code !== undefined) {
    // Class 08 — connection exception (08000/08003/08006/08001/08004/08007/08P01).
    if (code.length === 5 && code.startsWith('08')) return true;
    if (CONNECTION_SQLSTATES.has(code)) return true;
  }

  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && message.includes(POOL_TIMEOUT_MESSAGE);
}

/**
 * Any exception may opt into a `Retry-After` header by exposing a numeric
 * `retryAfterSeconds`. One property, honoured centrally — so a new 503 does not
 * have to reach for the response object to say "come back in 30s".
 */
export function retryAfterSecondsOf(err: unknown): number | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  const value = (err as { retryAfterSeconds?: unknown }).retryAfterSeconds;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  // Retry-After is expressed in whole seconds.
  return Math.ceil(value);
}
