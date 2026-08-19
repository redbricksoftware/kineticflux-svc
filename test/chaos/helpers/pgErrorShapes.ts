/**
 * Captures REAL Postgres failure objects and runs them through svc's REAL
 * `GlobalExceptionFilter`.
 *
 * Why not hand-write the error objects: `isDbUnavailableError` reads `code` off
 * the error, or off `driverError` when TypeORM has wrapped it. A fabricated
 * `{ code: '57P01' }` proves only that the classifier matches the shape the test
 * author imagined. These helpers make Postgres itself produce the error, so the
 * assertion is against the object the production path would actually see.
 *
 * Four shapes, because "the database is unavailable" is four different objects
 * and the classifier treats them differently: a server-reported `57P01`, a
 * pool-SLOT timeout, a CONNECT-PHASE timeout (differently worded, same option),
 * and connection-refused (whose shape depends on whether the host is a name or
 * a literal IP). Two of the four are currently unclassified — see the gap-pin
 * test in postgres-down.chaos-spec.ts.
 */
import pg from 'pg';
import type { ArgumentsHost } from '@nestjs/common';
import { CHAOS_PG_DB, CHAOS_PG_PASSWORD, CHAOS_PG_USER, reserveFreePort, type ChaosContainer } from './chaosInfra.js';
import net from 'node:net';

/**
 * Produces a genuine `57P01 terminating connection due to administrator
 * command` — the shape a Postgres failover (or any `pg_ctl stop -m fast`)
 * delivers to a connection with a query in flight.
 *
 * Deterministic: one client parks in `pg_sleep`, a second terminates its backend
 * by pid, and the sleeping query rejects with the real server error.
 */
export async function captureRealPgError(pgc: ChaosContainer): Promise<unknown> {
  const conn = { host: pgc.host, port: pgc.hostPort, user: CHAOS_PG_USER, password: CHAOS_PG_PASSWORD, database: CHAOS_PG_DB };
  const victim = new pg.Client(conn);
  const killer = new pg.Client(conn);
  await victim.connect();
  await killer.connect();
  try {
    const pidRows = await victim.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const victimPid = pidRows.rows[0].pid;

    const inFlight = victim.query('SELECT pg_sleep(10)').then(
      () => undefined,
      (err: unknown) => err,
    );
    // Poll until the victim is actually parked in pg_sleep — terminating it
    // before the query starts would produce a clean disconnect, not 57P01.
    await waitUntil(async () => {
      const r = await killer.query<{ state: string }>(`SELECT state FROM pg_stat_activity WHERE pid = $1`, [victimPid]);
      return r.rows[0]?.state === 'active';
    });
    await killer.query('SELECT pg_terminate_backend($1)', [victimPid]);

    const err = await inFlight;
    if (err === undefined) throw new Error('captureRealPgError: pg_sleep completed instead of being terminated');
    return err;
  } finally {
    await victim.end().catch(() => undefined);
    await killer.end().catch(() => undefined);
  }
}

/**
 * Produces a genuine `timeout exceeded when trying to connect` — pg's
 * POOL-SLOT exhaustion shape. It carries no SQLSTATE, so `isDbUnavailableError`
 * matches it on message text.
 *
 * Deterministic without any fault injection: a pool of `max: 1` with its single
 * client checked out and never released. The next query waits for a slot that
 * will not come and trips the pool's own timer.
 *
 * NOTE this is a DIFFERENT error from {@link captureRealConnectPhaseTimeout},
 * despite both being "a timeout from `connectionTimeoutMillis`". pg forwards
 * that option to two places and they word their errors differently — the
 * distinction is load-bearing for the classifier. See the coverage-boundary test
 * in postgres-down.chaos-spec.ts.
 */
export async function captureRealPoolSlotTimeout(pgc: ChaosContainer): Promise<unknown> {
  const pool = new pg.Pool({
    host: pgc.host,
    port: pgc.hostPort,
    user: CHAOS_PG_USER,
    password: CHAOS_PG_PASSWORD,
    database: CHAOS_PG_DB,
    max: 1,
    connectionTimeoutMillis: 1_000,
  });
  pool.on('error', () => undefined);
  const hog = await pool.connect();
  try {
    await pool.query('SELECT 1');
    throw new Error('captureRealPoolSlotTimeout: a second client got a slot, which should be impossible at max:1');
  } catch (err) {
    return err;
  } finally {
    hog.release();
    await pool.end().catch(() => undefined);
  }
}

/**
 * Produces a genuine `Connection terminated due to connection timeout` — the
 * shape a Postgres that ACCEPTS TCP but never completes the startup handshake
 * produces (an overloaded server, a firewall swallowing traffic, a wedged
 * PgBouncer).
 *
 * A local TCP server that accepts and then says nothing is the reliable way to
 * get it. Note the message differs from the pool-slot case above: pg's Client
 * arms its own `connectionTimeoutMillis` timer and it fires first.
 */
export async function captureRealConnectPhaseTimeout(): Promise<unknown> {
  const port = await reserveFreePort();
  // Every accepted socket is tracked so teardown can destroy it. Both
  // `server.close()` and `pool.end()` WAIT for open connections to finish, and
  // a blackholed socket never finishes — leaving either of them un-forced hangs
  // the test until the jest timeout rather than failing it.
  const sockets = new Set<net.Socket>();
  const blackhole = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // Accept and hold. Never respond, never close — the "server is reachable
    // but not answering" case, which is what produces a pool-checkout timeout
    // rather than an ECONNREFUSED.
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => blackhole.listen(port, '127.0.0.1', resolve));

  const pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', password: 'x', database: 'x', connectionTimeoutMillis: 1_000 });
  pool.on('error', () => undefined);
  try {
    await pool.query('SELECT 1');
    throw new Error('captureRealConnectPhaseTimeout: the blackhole answered, which should be impossible');
  } catch (err) {
    return err;
  } finally {
    for (const s of sockets) s.destroy();
    // Fire-and-forget: pg keeps the timed-out client in its internal list, so
    // `end()` can still outlive the sockets we just destroyed.
    void pool.end().catch(() => undefined);
    blackhole.close();
  }
}

/**
 * Produces a genuine connection-refused error — what `pool.connect()` rejects
 * with when the Postgres process is simply not running.
 *
 * Worth capturing rather than fabricating, because the object differs by HOST
 * form and only one of the two is intuitive:
 *
 *  - a literal IP (`127.0.0.1`) gives a plain `Error`, `code: 'ECONNREFUSED'`,
 *    message `connect ECONNREFUSED 127.0.0.1:<port>`;
 *  - a NAME (`localhost`, and every real `DB_HOST`) makes Node race the A and
 *    AAAA records and aggregate the failures, so the object is an
 *    `AggregateError` — `code: 'ECONNREFUSED'`, `message: ''`.
 *
 * The empty message is the trap: any classifier with a message-text fallback
 * silently stops working in exactly the deployment shape that matters, since
 * production connects by hostname.
 */
export async function captureRealEconnrefused(host: string): Promise<unknown> {
  const port = await reserveFreePort(); // reserved, then deliberately not bound
  const client = new pg.Client({ host, port, user: 'postgres', password: 'x', database: 'x' });
  try {
    await client.connect();
    throw new Error('captureRealEconnrefused: an unbound port accepted a connection');
  } catch (err) {
    return err;
  }
}

export interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Runs an error through the REAL `GlobalExceptionFilter` and reports what it put
 * on the wire.
 *
 * Driving the filter directly rather than over HTTP is deliberate: getting a
 * SPECIFIC pg error shape to arise inside a route handler on demand is a race,
 * while the mapping contract (status + `Retry-After` + `code`) is what actually
 * needs pinning, and it is entirely the filter's job.
 */
export async function filterResponseFor(exception: unknown): Promise<CapturedResponse> {
  const { GlobalExceptionFilter } = await import('../../../src/exception.filter.js');

  const captured: CapturedResponse = { status: 0, headers: {}, body: undefined };
  const response = {
    setHeader(name: string, value: string): void {
      captured.headers[name] = value;
    },
    status(code: number) {
      captured.status = code;
      return this;
    },
    json(payload: unknown): void {
      captured.body = payload;
    },
  };
  const request = { method: 'POST', originalUrl: '/chaos/probe' };
  const host = {
    switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
  } as unknown as ArgumentsHost;

  new GlobalExceptionFilter().catch(exception, host);
  return captured;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('waitUntil: predicate never became true');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
