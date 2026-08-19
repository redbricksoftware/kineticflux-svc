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
import { Client } from 'pg';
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
});
