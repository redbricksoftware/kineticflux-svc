import pg from 'pg';
import { statementTimeoutMs } from './dbPoolConfig.js';

/**
 * Client-side bound for Postgres connections that stop answering.
 *
 * After a failover, or when a NAT entry is dropped, a connection can stay open
 * and never deliver another byte. `statement_timeout` runs on the server and
 * cannot end that wait. Whoever holds such a connection waits for good, and a
 * poller that skips its tick while the last one runs never runs again.
 */

/** The server's own limit must answer first: its error says more. */
const MARGIN_MS = 5_000;

/** Time without traffic before the kernel asks whether the peer is still there. */
const KEEPALIVE_IDLE_MS = 10_000;

const TIMEOUT_MESSAGE = 'Query read timeout';

const SET_LIMIT = /\b(?:set\s+(?:(local)|session)?\s*statement_timeout\s*(?:=|\bto\b)\s*('[^']*'|\w+)|(reset)\s+statement_timeout\b)/i;
const SET_CONFIG_LIMIT = /\bset_config\(\s*'statement_timeout'\s*,\s*(?:'([^']*)'|\$(\d+))\s*,\s*(true|false)\s*\)/i;
/** At the start only: `; END` also closes the block of a DO statement. */
const ENDS_TRANSACTION = /^\s*(?:commit|end|abort|rollback(?!\s+(?:work\s+|transaction\s+)?to\b))\b/i;

const UNIT_MS: Record<string, number> = { us: 0.001, ms: 1, s: 1_000, min: 60_000, h: 3_600_000, d: 86_400_000 };

/** `ms` undefined means back to the default; the whole result undefined: this sets no limit we can read. */
export function statementTimeoutIn(sql: string, values: unknown): { ms: number | undefined; local: boolean } | undefined {
  let value: unknown;
  let local: boolean;
  const call = SET_CONFIG_LIMIT.exec(sql);
  if (call) {
    value = call[2] ? (values as unknown[] | undefined)?.[Number(call[2]) - 1] : call[1];
    local = call[3].toLowerCase() === 'true';
  } else {
    const set = SET_LIMIT.exec(sql);
    if (!set) return undefined;
    value = set[3] ? 'default' : set[2].replaceAll("'", '');
    local = set[1] !== undefined;
  }
  if (typeof value === 'number') return { ms: value, local };
  if (typeof value !== 'string') return undefined;
  if (value.toLowerCase() === 'default') return { ms: undefined, local };
  const parts = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/.exec(value);
  return parts ? { ms: Number(parts[1]) * UNIT_MS[parts[2] ?? 'ms'], local } : undefined;
}

/**
 * Follows the limit that the session gives itself. A transaction that may take 60 s is
 * not cut off at the pool's 35 s, and one that lifted the limit does not leave the
 * connection without one (svc-115 follow-up).
 *
 * pg's `query_timeout` rejects the query but keeps the connection. TypeORM would
 * put it back into the pool, dead, with the query still active, and everyone who
 * gets it next would wait for the timeout again. So the socket goes too, and the
 * pool opens a new connection.
 */
class DeadlineClient extends pg.Client {
  /** What the pool was configured with. */
  private poolLimit: number | false | undefined;
  /** Until the connection is released, and until the transaction ends. Undefined: not set. */
  private sessionLimit: number | false | undefined;
  private localLimit: number | false | undefined;
  private releaseToPool: unknown;

  /**
   * pg-pool assigns this at every checkout and every release; the client has no other
   * sign of either. What one user set for the session is not the next one's limit.
   */
  get release(): unknown {
    return this.releaseToPool;
  }
  set release(fn: unknown) {
    this.releaseToPool = fn;
    this.sessionLimit = this.localLimit = undefined;
  }

  private followLimit(text: string, values: unknown): void {
    const { connectionParameters } = this as unknown as { connectionParameters: { query_timeout: number | false } };
    this.poolLimit ??= connectionParameters.query_timeout;
    const set = statementTimeoutIn(text, values);
    if (set) {
      const limit = set.ms === undefined ? this.poolLimit : set.ms > 0 && set.ms + MARGIN_MS;
      if (set.local) this.localLimit = limit;
      else [this.sessionLimit, this.localLimit] = [limit, undefined];
    }
    connectionParameters.query_timeout = this.localLimit ?? this.sessionLimit ?? this.poolLimit;
    // The COMMIT itself still has the transaction's limit.
    if (ENDS_TRANSACTION.test(text)) this.localLimit = undefined;
  }

  // pg's overloads (config, values, callback, submittable) are passed through.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override query(...args: any[]): any {
    const config = args[0] as string | { text?: unknown; values?: unknown } | null;
    const text = typeof config === 'string' ? config : config?.text;
    if (typeof text === 'string') this.followLimit(text, Array.isArray(args[1]) ? args[1] : typeof config === 'object' ? config?.values : undefined);

    const onError = (err: unknown): void => {
      // end() destroys the socket when a query is active, and marks the client at
      // once, so the pool drops it on release.
      if (err instanceof Error && err.message === TIMEOUT_MESSAGE) void this.end().catch(() => undefined);
    };
    const last = args.length - 1;
    if (typeof args[last] === 'function') {
      const callback = args[last] as (err: unknown, ...rest: unknown[]) => void;
      args[last] = (err: unknown, ...rest: unknown[]) => {
        onError(err);
        callback(err, ...rest);
      };
    }
    const result: unknown = (super.query as (...a: unknown[]) => unknown).apply(this, args);
    if (result instanceof Promise) result.catch(onError);
    return result;
  }
}

/**
 * Spreadable into a DataSource's `extra`. The limit follows
 * `DB_STATEMENT_TIMEOUT_MS` plus a margin. Where that is 0 there is none, unless
 * `DB_QUERY_DEADLINE_MS` names one: set it when a pooler forbids the former.
 */
export function pgPoolGuards(rawStatementTimeout: string | undefined, rawQueryDeadline: string | undefined): Record<string, unknown> {
  const statementMs = statementTimeoutMs(rawStatementTimeout);
  const deadlineMs = statementTimeoutMs(rawQueryDeadline, statementMs > 0 ? statementMs + MARGIN_MS : 0);
  return {
    keepAlive: true,
    keepAliveInitialDelayMillis: KEEPALIVE_IDLE_MS,
    ...(deadlineMs > 0 ? { Client: DeadlineClient, query_timeout: deadlineMs } : {}),
  };
}
