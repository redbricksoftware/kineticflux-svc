/**
 * `isDbUnavailableError` — classification of a Postgres outage, pinned against
 * the errors the REAL `pg` driver produces.
 *
 * WHY REAL ERRORS AND NOT ONLY FIXTURES
 *
 * The gap this closes was invisible precisely because everyone's mental model
 * of the error was wrong. A stopped Postgres does not raise a SQLSTATE — the
 * server never answers, so there is nothing to raise one — and on a dual-stack
 * host the driver hands back an `AggregateError` whose own `message` is the
 * EMPTY STRING. Neither the SQLSTATE arm nor the pool-timeout message arm could
 * ever match it, so `docker stop postgres` produced a bare 500.
 *
 * Hand-written fixtures encode the author's belief about the shape; these tests
 * ask the driver. `127.0.0.1:1` is a closed port, so no infrastructure is
 * required — the same rationale as the ioredis closed-port test in
 * `shared.module.spec.ts`. The connection is refused immediately.
 */
import { Client, Pool } from 'pg';
import net from 'node:net';
import { isDbUnavailableError } from './infraUnavailable.js';

/** A closed port: refused instantly, needs nothing running. */
const CLOSED_PORT = 1;

async function captureConnectError(host: string): Promise<Error> {
  const client = new Client({ host, port: CLOSED_PORT, user: 'nobody', database: 'nothing', connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
  } catch (err) {
    return err as Error;
  } finally {
    // connect() failed, so there is nothing to close; end() is a no-op guard.
    await client.end().catch(() => undefined);
  }
  throw new Error(`expected a connection to ${host}:${CLOSED_PORT} to be refused`);
}

/**
 * Produces a genuine `Connection terminated due to connection timeout` — the
 * shape a Postgres that ACCEPTS TCP but never completes the startup handshake
 * produces. A local server that accepts and then says nothing reproduces it
 * without any real Postgres: `pg.Pool` arms its own `connectionTimeoutMillis`
 * timer and that fires first. Needs nothing running beyond this process, same
 * rationale as `captureConnectError` above.
 */
async function captureConnectPhaseTimeout(): Promise<Error> {
  const sockets = new Set<net.Socket>();
  const blackhole = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
  const address = blackhole.address();
  if (address === null || typeof address === 'string') throw new Error('captureConnectPhaseTimeout: expected an AddressInfo');

  const pool = new Pool({ host: '127.0.0.1', port: address.port, user: 'nobody', password: 'x', database: 'nothing', connectionTimeoutMillis: 1_000 });
  pool.on('error', () => undefined);
  try {
    await pool.query('SELECT 1');
    throw new Error('captureConnectPhaseTimeout: the blackhole answered, which should be impossible');
  } catch (err) {
    return err as Error;
  } finally {
    for (const s of sockets) s.destroy();
    void pool.end().catch(() => undefined);
    blackhole.close();
  }
}

describe('isDbUnavailableError — real pg driver shapes', () => {
  it("classifies the dual-stack 'localhost' refusal, whose message is empty", async () => {
    const err = await captureConnectError('localhost');

    // Pin the shape itself: if a future pg/Node version stops aggregating or
    // starts populating the message, this test says so rather than quietly
    // passing for a different reason than the one it was written for.
    //
    // Asserted structurally, not with toBeInstanceOf(AggregateError): under
    // jest's native-ESM VM the error is built in a different realm, so the
    // instanceof is FALSE for a genuine AggregateError. That is also why the
    // classifier itself detects the aggregate by its `errors` array.
    expect(err.constructor.name).toBe('AggregateError');
    expect(Array.isArray((err as Error & { errors?: unknown[] }).errors)).toBe(true);
    expect(err.message).toBe('');
    expect((err as Error & { code?: string }).code).toBe('ECONNREFUSED');

    expect(isDbUnavailableError(err)).toBe(true);
  }, 15_000);

  it('classifies the single-stack explicit-IP refusal', async () => {
    const err = await captureConnectError('127.0.0.1');

    expect((err as Error & { errors?: unknown[] }).errors).toBeUndefined();
    expect((err as Error & { code?: string }).code).toBe('ECONNREFUSED');

    expect(isDbUnavailableError(err)).toBe(true);
  }, 15_000);

  it('classifies the CONNECT-PHASE timeout, worded differently from the pool-slot one', async () => {
    const err = await captureConnectPhaseTimeout();

    // Pin the shape itself — no SQLSTATE, no errno, message-only — so a future
    // pg version that starts attaching a code would surface here rather than
    // this test quietly passing for a different reason.
    expect(err.message).toBe('Connection terminated due to connection timeout');
    expect((err as Error & { code?: string }).code).toBeUndefined();

    expect(isDbUnavailableError(err)).toBe(true);
  }, 15_000);
});

describe('isDbUnavailableError — classification boundaries', () => {
  it('treats connection-class SQLSTATEs as unavailable', () => {
    for (const code of ['08006', '08003', '57P01', '57P03', '53300']) {
      expect(isDbUnavailableError(Object.assign(new Error('pg failure'), { code }))).toBe(true);
    }
  });

  it('unwraps an AggregateError carrying the errno only on an inner error', () => {
    const aggregate = new AggregateError([Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' })]);
    expect(isDbUnavailableError(aggregate)).toBe(true);
  });

  it('reads the errno off TypeORM’s driverError wrapper', () => {
    expect(isDbUnavailableError(Object.assign(new Error('query failed'), { driverError: { code: 'ECONNREFUSED' } }))).toBe(true);
  });

  it('NEGATIVE CONTROL: a query error stays unclassified', () => {
    // 42P01 undefined_table and 23505 unique_violation are bugs or real data
    // conflicts. Calling them "unavailable" would tell every caller to retry
    // something that can never succeed.
    expect(isDbUnavailableError(Object.assign(new Error('relation does not exist'), { code: '42P01' }))).toBe(false);
    expect(isDbUnavailableError(Object.assign(new Error('duplicate key'), { code: '23505' }))).toBe(false);
  });

  it('NEGATIVE CONTROL: ordinary application errors stay unclassified', () => {
    expect(isDbUnavailableError(new TypeError("Cannot read properties of undefined (reading 'id')"))).toBe(false);
    expect(isDbUnavailableError(new AggregateError([new TypeError('nope')]))).toBe(false);
    expect(isDbUnavailableError(null)).toBe(false);
    expect(isDbUnavailableError('ECONNREFUSED')).toBe(false);
  });

  it('NEGATIVE CONTROL: an unrelated "Connection terminated" message stays unclassified', () => {
    // A message-substring match is only safe if it is specific enough not to
    // catch other "Connection terminated ..." wordings pg also produces (e.g.
    // a normal server-initiated close) — those are not the outage this arm
    // exists to catch.
    expect(isDbUnavailableError(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isDbUnavailableError(new Error('Connection terminated'))).toBe(false);
    expect(isDbUnavailableError(new Error('connection timeout'))).toBe(false);
  });
});
