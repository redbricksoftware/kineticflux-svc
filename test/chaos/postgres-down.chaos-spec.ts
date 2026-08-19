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
 * `isDbUnavailableError` now covers server SQLSTATEs (`08*`, `57P01/02/03`,
 * `53300/53400`), the transport errnos, and the pool-slot timeout wording. ONE
 * shape is still unclassified: the CONNECT-PHASE timeout, worded `Connection
 * terminated due to connection timeout` — a different string from the pool-slot
 * timeout, with no code at all. It gets its own gap-pin test below so the hole
 * shows up in the test output rather than only in prose.
 *
 * The container-stopped test still asserts "a bounded 5xx" rather than a
 * specific status: which shape a given request sees depends on whether it was
 * mid-checkout, holding a dead pooled connection, or opening a fresh one, and
 * pinning one of those would be pinning a race. The status CONTRACT is pinned
 * per-shape above, where it is deterministic.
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

    it('maps a genuine ECONNREFUSED to 503 + Retry-After: 5 — by hostname AND by IP', async () => {
      // The commonest real outage: the Postgres process is simply gone. This was
      // a bare 500 until `d7bb1213` added the transport-errno arm; this tier is
      // what surfaced it.
      //
      // Both host forms, because they produce DIFFERENT objects and only one is
      // obvious. A NAME (every real DB_HOST) makes Node race A/AAAA and combine
      // the failures into an AggregateError whose `code` is hoisted but whose
      // `message` is the EMPTY STRING — so a message-based classifier sees
      // nothing at all. A literal IP gives a plain Error with a populated
      // message. A fix that keyed off the message would pass the IP case and
      // fail in production.
      for (const host of ['localhost', '127.0.0.1']) {
        const err = await captureRealEconnrefused(host);
        expect((err as { code?: string }).code).toBe('ECONNREFUSED');

        const mapped = await filterResponseFor(err);
        expect(mapped.status).toBe(503);
        expect(mapped.headers['Retry-After']).toBe('5');
        expect(mapped.body).toMatchObject({ statusCode: 503, code: 'DB_UNAVAILABLE' });
      }
    });

    /**
     * GAP PIN — the last unclassified infra shape.
     *
     * A Postgres that ACCEPTS TCP but never finishes the startup handshake (an
     * overloaded server, a wedged PgBouncer, a firewall swallowing traffic) makes
     * pg reject with `Connection terminated due to connection timeout` — no
     * SQLSTATE, no errno, and a DIFFERENT wording from the pool-slot timeout the
     * classifier matches on. So it is still a bare 500.
     *
     * Narrow but real: it is the "database is hung" case, which is exactly when
     * a caller most needs to be told to back off rather than to treat the
     * failure as permanent.
     *
     * DELETE THIS TEST when the second wording joins `POOL_TIMEOUT_MESSAGE` in
     * `isDbUnavailableError`, and fold the shape into the 503 assertions above.
     * It is written to go RED on that fix on purpose.
     */
    it('GAP: a connect-phase timeout is still a bare 500 — different wording from the pool-slot one', async () => {
      const stalled = await captureRealConnectPhaseTimeout();
      expect((stalled as Error).message).toBe('Connection terminated due to connection timeout');
      expect((stalled as { code?: string }).code).toBeUndefined();

      const mapped = await filterResponseFor(stalled);
      expect(mapped.status).toBe(500);
      expect(mapped.headers['Retry-After']).toBeUndefined();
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
