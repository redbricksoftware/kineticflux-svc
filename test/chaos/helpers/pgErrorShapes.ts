/**
 * Captures REAL Postgres failure objects and runs them through svc's REAL
 * `GlobalExceptionFilter`.
 *
 * Why not hand-write the error objects: `isDbUnavailableError` reads `code` off
 * the error, or off `driverError` when TypeORM has wrapped it. A fabricated
 * `{ code: '57P01' }` proves only that the classifier matches the shape the test
 * author imagined. These helpers make Postgres itself produce the error, so the
 * assertion is against the object the production path would actually see. (The
 * ECONNREFUSED shape a stopped container produces is deliberately NOT here — see
 * the gap note in postgres-down.chaos-spec.ts.)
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
 * pool-exhaustion / unreachable-server shape, which carries NO SQLSTATE and is
 * therefore matched on message text by `isDbUnavailableError`.
 *
 * A local TCP server that ACCEPTS and then never speaks the startup protocol is
 * the reliable way to get it: the socket connects, the handshake never
 * completes, and `connectionTimeoutMillis` fires. (A refused port would give
 * ECONNREFUSED instead, which is a different shape.)
 */
export async function captureRealPoolCheckoutTimeout(): Promise<unknown> {
  const port = await reserveFreePort();
  const blackhole = net.createServer((socket) => {
    // Accept and hold. Never respond, never close — this is the "server is
    // reachable but not answering" case.
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => blackhole.listen(port, '127.0.0.1', resolve));

  const pool = new pg.Pool({ host: '127.0.0.1', port, user: 'postgres', password: 'x', database: 'x', connectionTimeoutMillis: 1_000 });
  pool.on('error', () => undefined);
  try {
    await pool.query('SELECT 1');
    throw new Error('captureRealPoolCheckoutTimeout: the blackhole answered, which should be impossible');
  } catch (err) {
    return err;
  } finally {
    await pool.end().catch(() => undefined);
    await new Promise<void>((resolve) => blackhole.close(() => resolve()));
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
