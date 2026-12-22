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

/** `SET statement_timeout = 0` or `set_config('statement_timeout', '0', …)`: see app.module.ts, migrations. */
const LIFTS_STATEMENT_TIMEOUT = /statement_timeout'?\s*(?:=|,|\bto\b)\s*'?0\b/i;

/**
 * pg's `query_timeout` rejects the query but keeps the connection. TypeORM would
 * put it back into the pool, dead, with the query still active, and everyone who
 * gets it next would wait for the timeout again. So the socket goes too, and the
 * pool opens a new connection.
 */
class DeadlineClient extends pg.Client {
  // pg's overloads (config, values, callback, submittable) are passed through.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override query(...args: any[]): any {
    const { connectionParameters } = this as unknown as { connectionParameters: { query_timeout: number | false } };
    const text = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: unknown } | null)?.text;
    if (typeof text === 'string' && LIFTS_STATEMENT_TIMEOUT.test(text)) connectionParameters.query_timeout = false;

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
