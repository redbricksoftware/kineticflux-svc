/**
 * CHAOS scenario 3 — **Postgres goes away under a running svc.**
 *
 * Two distinct things are pinned here, because a "DB outage" is not one error
 * shape:
 *
 *  1. **The taxonomy (RES-SVC-5).** Before it, a failover, a pool timeout and a
 *     null-deref all reached the caller as the same `500 Internal server error`
 *     — and 500 is the one status that means "don't know", the worst possible
 *     answer to "should I retry?". The filter now maps connection-class failures
 *     to `503 DB_UNAVAILABLE` + `Retry-After: 5`. Asserted against REAL Postgres
 *     errors captured from a live server (a genuine `57P01` from
 *     `pg_terminate_backend`, a genuine pool-slot timeout), not hand-rolled
 *     objects — a mocked error can be made to satisfy any classifier.
 *  2. **Survivability + recovery.** With the container really stopped, a
 *     repo-backed route still ANSWERS (bounded, no hang), and once the container
 *     is back the same route works again with no app restart — `pg.Pool`
 *     reconnects lazily per checkout.
 *
 * This spec owns its OWN Postgres container precisely because it stops it; the
 * other scenarios must not be sharing it.
 *
 * ## Known gap this spec documents (see test/chaos/README.md)
 *
 * `isDbUnavailableError` keys off SQLSTATE, so it classifies what the SERVER
 * reports (`08*`, `57P01/02/03`, `53300/53400`), plus ONE pg timeout message.
 * It classifies neither of the two shapes a genuinely absent Postgres produces:
 * connection-refused (an `AggregateError`, `code: 'ECONNREFUSED'`, EMPTY
 * message, when the host is a name) and the connect-phase timeout (worded
 * `Connection terminated due to connection timeout`, not the pool-slot wording
 * the classifier looks for).
 *
 * That is why the container-stopped test below asserts "answers with a 5xx,
 * bounded" rather than "answers 503" — and why the gap itself gets its own
 * explicit pin, so it shows up in the test output instead of only in prose.
 */
import type { INestApplication } from '@nestjs/common';
import pg from 'pg';
import request from 'supertest';
import { CHAOS_PG_DB, CHAOS_PG_PASSWORD, CHAOS_PG_USER, pointAppAtChaosPostgres, pointAppAtChaosRedis, sleep, startChaosPostgres, startChaosRedis, type ChaosContainer } from './helpers/chaosInfra.js';
import { httpServer } from '../helpers/http.js';
import { closeChaosApp, createChaosApp } from './helpers/chaosApp.js';
import { captureRealConnectPhaseTimeout, captureRealEconnrefused, captureRealPgError, captureRealPoolSlotTimeout, filterResponseFor } from './helpers/pgErrorShapes.js';

/**
 * A DB-down request must not hang. `connectionTimeoutMillis` on both app pools
 * is 10s, so 15s is the outer bound even in the slowest classified shape;
 * ECONNREFUSED is far quicker.
 */
const DB_DOWN_BUDGET_MS = 15_000;

describe('chaos: Postgres goes away under a running svc', () => {
  let pgc: ChaosContainer;
  let redis: ChaosContainer;
  let app: INestApplication;

  beforeAll(async () => {
    [pgc, redis] = await Promise.all([startChaosPostgres(), startChaosRedis()]);

    pointAppAtChaosPostgres(pgc);
    pointAppAtChaosRedis(redis);

    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = await createChaosApp(moduleRef);
  });

  afterAll(async () => {
    try {
      await closeChaosApp(app);
    } finally {
      await Promise.allSettled([pgc?.stop(), redis?.stop()]);
    }
  });

  /** A `@Public()`, repo-backed route: it reaches the users table on every call. */
  const login = (): request.Test => request(httpServer(app)).post('/auth/login').send({ emailOrUserName: 'nobody@chaos.test', password: 'not-a-real-password' });

  it('serves a repo-backed route normally before the outage', async () => {
    const res = await login();
    // 401 (or 400 on validation) — the point is that it REACHED the database and
    // came back with a decided answer rather than a 5xx.
    expect(res.status).toBeLessThan(500);
  });

  describe('RES-SVC-5 taxonomy, against REAL Postgres errors', () => {
    it('maps a genuine 57P01 (admin shutdown — the failover shape) to 503 + Retry-After: 5', async () => {
      const err = await captureRealPgError(pgc);

      // Sanity-check the fixture itself: if Postgres ever stopped producing
      // 57P01 here, the mapping assertion below would be vacuous.
      expect((err as { code?: string }).code).toBe('57P01');

      const mapped = await filterResponseFor(err);
      expect(mapped.status).toBe(503);
      expect(mapped.headers['Retry-After']).toBe('5');
      expect(mapped.body).toMatchObject({ statusCode: 503, code: 'DB_UNAVAILABLE' });
    });

    it('maps a genuine pool-SLOT timeout to 503 + Retry-After: 5', async () => {
      const err = await captureRealPoolSlotTimeout(pgc);

      expect((err as Error).message).toContain('timeout exceeded when trying to connect');

      const mapped = await filterResponseFor(err);
      expect(mapped.status).toBe(503);
      expect(mapped.headers['Retry-After']).toBe('5');
      expect(mapped.body).toMatchObject({ statusCode: 503, code: 'DB_UNAVAILABLE' });
    });

    /**
     * GAP PIN — asserts what the classifier does NOT cover today, so the hole is
     * visible in the test output instead of living only in a doc comment.
     *
     * Both shapes below are real Postgres outages that a caller should retry,
     * and both currently reach the caller as a bare 500 — the exact
     * "500 means don't know" problem RES-SVC-5 set out to remove.
     *
     * DELETE THIS TEST when `isDbUnavailableError` grows the transport arm
     * (add `ECONNREFUSED`/`ECONNRESET`/`ETIMEDOUT`/`EHOSTUNREACH` — unwrapping
     * `AggregateError.errors[0].code`, since the aggregate carries `code` but no
     * message — and the second pg timeout string), and move both shapes up into
     * the 503 assertions above. It is written to go RED on that fix on purpose.
     */
    it('GAP: does NOT yet classify ECONNREFUSED or a connect-phase timeout — both still 500', async () => {
      // (a) Postgres process gone, addressed by NAME — which is how every real
      //     deployment addresses it. Node races A/AAAA and aggregates, so the
      //     object is an AggregateError: `code` is set, `message` is the EMPTY
      //     STRING. That defeats the SQLSTATE check (not 5 chars) and the
      //     message fallback (nothing to match) at once.
      const refusedByName = await captureRealEconnrefused('localhost');
      expect((refusedByName as { code?: string }).code).toBe('ECONNREFUSED');
      expect((refusedByName as Error).message).toBe('');
      expect((await filterResponseFor(refusedByName)).status).toBe(500);

      // (b) The same outage addressed by literal IP is a PLAIN Error with a
      //     populated message. Pinned alongside (a) so a fix keys off `code`
      //     rather than the message text, which varies by host form.
      const refusedByIp = await captureRealEconnrefused('127.0.0.1');
      expect((refusedByIp as { code?: string }).code).toBe('ECONNREFUSED');
      expect((refusedByIp as Error).message).toMatch(/connect ECONNREFUSED/);
      expect((await filterResponseFor(refusedByIp)).status).toBe(500);

      // (c) Postgres accepting TCP but never completing the handshake. pg words
      //     this timeout DIFFERENTLY from the pool-slot one above — same
      //     `connectionTimeoutMillis` option, two different messages, and only
      //     the pool-slot wording is in the classifier.
      const stalled = await captureRealConnectPhaseTimeout();
      expect((stalled as Error).message).toBe('Connection terminated due to connection timeout');
      expect((await filterResponseFor(stalled)).status).toBe(500);
    });

    it('leaves an ordinary QUERY error at 500 — only CONNECTION failures are retryable', async () => {
      // A negative control. Without it, a classifier that returned true for
      // everything would pass every mapping test above.
      const client = new pg.Client({ host: pgc.host, port: pgc.hostPort, user: CHAOS_PG_USER, password: CHAOS_PG_PASSWORD, database: CHAOS_PG_DB });
      await client.connect();
      let queryErr: unknown;
      try {
        await client.query('SELECT * FROM a_table_that_does_not_exist');
      } catch (err) {
        queryErr = err;
      } finally {
        await client.end();
      }

      expect((queryErr as { code?: string }).code).toBe('42P01');
      const mapped = await filterResponseFor(queryErr);
      expect(mapped.status).toBe(500);
      expect(mapped.headers['Retry-After']).toBeUndefined();
    });
  });

  describe('with the Postgres container stopped', () => {
    beforeAll(async () => {
      await pgc.down();
    });

    afterAll(async () => {
      await pgc.up();
    });

    it('answers a repo-backed route with a bounded 5xx instead of hanging', async () => {
      const startedAt = Date.now();
      const res = await login();
      const elapsedMs = Date.now() - startedAt;

      // The request COMPLETES — that is the invariant. A hung pool checkout
      // would blow the budget; a leaked promise would blow the test timeout.
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(elapsedMs).toBeLessThan(DB_DOWN_BUDGET_MS);
    });

    it('never serves a 2xx off a database it cannot reach', async () => {
      const res = await login();
      expect(res.status).not.toBeLessThan(400);
    });
  });

  it('recovers on its own once Postgres is back — no app restart', async () => {
    // pg.Pool reconnects lazily per checkout, so recovery needs no intervention;
    // the loop only absorbs the container's own startup beat.
    const deadline = Date.now() + 60_000;
    let lastStatus: number;
    for (;;) {
      const res = await login();
      lastStatus = res.status;
      if (lastStatus < 500 || Date.now() > deadline) break;
      await sleep(500);
    }
    expect(lastStatus).toBeLessThan(500);
  });
});
