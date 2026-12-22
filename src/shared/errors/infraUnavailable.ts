import { ServiceUnavailableException } from '@nestjs/common';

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

/**
 * `node-postgres` raises THIS bare Error (also no SQLSTATE) when a server
 * accepts the TCP connection but never completes the startup handshake — an
 * overloaded server, a wedged PgBouncer, a firewall swallowing traffic. `pg`
 * arms `connectionTimeoutMillis` in two different places and they word their
 * timeouts differently, so this is NOT a duplicate of `POOL_TIMEOUT_MESSAGE`
 * above: that one fires while waiting for a POOL SLOT; this one fires while
 * waiting for the CONNECTION itself to finish opening. Both are genuinely
 * connection-class failures — a caller told to retry should retry either.
 */
const CONNECT_PHASE_TIMEOUT_MESSAGE = 'Connection terminated due to connection timeout';

/**
 * Node errno codes for a connection that never reached Postgres.
 *
 * The SQLSTATE arm above only ever sees errors Postgres ITSELF produced, which
 * by definition requires a server that answered. A STOPPED server never
 * answers, so the driver synthesises a Node errno error instead — and that,
 * not a failover SQLSTATE, is the commonest outage shape in production. Until
 * this arm existed, `docker stop postgres` produced a bare 500 and every
 * internal caller was told "don't know" about the most diagnosable failure
 * there is.
 *
 * Mirrors token-svc's `db-infra-error.classifier.ts` (RES-TOK-3) so the two
 * services classify the same outage identically.
 */
const TRANSPORT_ERRNO_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'EAI_AGAIN']);

export function sqlState(err: object): string | undefined {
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

/** Classify ONE error object, without unwrapping an AggregateError. */
function isDbUnavailableSingle(err: object): boolean {
  const code = sqlState(err);
  if (code !== undefined) {
    // Class 08 — connection exception (08000/08003/08006/08001/08004/08007/08P01).
    if (code.length === 5 && code.startsWith('08')) return true;
    if (CONNECTION_SQLSTATES.has(code)) return true;
    // A Node errno rather than a SQLSTATE: the connection never got made.
    if (TRANSPORT_ERRNO_CODES.has(code)) return true;
  }

  const message = (err as { message?: unknown }).message;
  if (typeof message !== 'string') return false;
  return message.includes(POOL_TIMEOUT_MESSAGE) || message.includes(CONNECT_PHASE_TIMEOUT_MESSAGE);
}

/**
 * True when the error means Postgres could not be reached or refused the
 * connection, as opposed to rejecting the query (constraint violations, syntax
 * errors, and the like stay 500/mapped as today).
 *
 * Keyed off CODES — SQLSTATE or Node errno — rather than message text wherever
 * possible: codes are unambiguous and cannot be produced by an unrelated
 * library. The pool-timeout message is the one exception, because `pg` gives
 * that shape no code at all.
 *
 * AGGREGATE UNWRAPPING is load-bearing, not defensive. A host that resolves
 * dual-stack — `localhost`, the dev and default config — has Node try ::1 and
 * 127.0.0.1, and when both are refused it combines them into an
 * `AggregateError`. Verified against a real `pg` Client on a closed port, that
 * wrapper hoists `code: 'ECONNREFUSED'` but its `message` is the EMPTY STRING,
 * so a message-based check sees nothing and a SQLSTATE check sees nothing. The
 * inner errors are checked too, since nothing guarantees the hoist.
 */
export function isDbUnavailableError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false;

  if (isDbUnavailableSingle(err)) return true;

  // Detected STRUCTURALLY, not with `instanceof AggregateError`. An error that
  // crosses a realm boundary fails the instanceof — jest's native-ESM VM is
  // exactly such a boundary, and a real pg error captured there is an
  // AggregateError that `instanceof AggregateError` reports as false. A check
  // that silently stops matching inside the test harness is a check that cannot
  // be trusted to have been verified. `errors: unknown[]` is the whole contract
  // we need and it travels.
  const inner: unknown = (err as { errors?: unknown }).errors;
  if (Array.isArray(inner)) {
    return inner.some((e) => e !== null && typeof e === 'object' && isDbUnavailableSingle(e as object));
  }

  return false;
}

/** Machine-readable code on the 503 body when Redis does not answer. */
export const REDIS_UNAVAILABLE_CODE = 'REDIS_UNAVAILABLE';
export const REDIS_UNAVAILABLE_MESSAGE = 'A required service is temporarily unavailable. Try again shortly.';

/** Refused BEFORE anything was done, because Redis did not answer: safe to send again. */
export class RedisUnavailableException extends ServiceUnavailableException {
  readonly retryAfterSeconds = 5;

  constructor(cause: unknown) {
    super({ statusCode: 503, code: REDIS_UNAVAILABLE_CODE, message: REDIS_UNAVAILABLE_MESSAGE, error: 'Service Unavailable' }, { cause });
  }
}

/** ioredis gives these errors no code: a command past `commandTimeout`, a client that was closed. */
const REDIS_MESSAGES = new Set(['Command timed out', 'Connection is closed.']);

/** True when a Redis command got no answer. Whether Redis carried it out is unknown. */
export function isRedisUnavailableError(err: unknown): err is Error {
  if (err === null || typeof err !== 'object') return false;
  const { name, message } = err as { name?: unknown; message?: unknown };
  return name === 'MaxRetriesPerRequestError' || (typeof message === 'string' && REDIS_MESSAGES.has(message));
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
