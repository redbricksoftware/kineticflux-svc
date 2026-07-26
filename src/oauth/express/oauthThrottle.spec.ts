import express from 'express';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import type { Redis } from 'ioredis';
import { OAUTH_THROTTLE_KEY_PREFIX, oauthThrottle } from './oauthThrottle.js';

const errorOf = (res: SupertestResponse): string | undefined => (res.body as { error?: string }).error;

/**
 * Map-backed ioredis fake with the exact `eval` surface the throttle uses (svc
 * has no ioredis-mock devDep — per-spec hand-rolled fakes are the repo
 * pattern, see redisLeaderLock.spec.ts / throttlerRedisStorage.spec.ts). The
 * throttle issues ONE atomic INCR+conditional-EXPIRE Lua eval per request (see
 * INCR_AND_EXPIRE_LUA in oauthThrottle.ts) — this fake hand-emulates that
 * script's semantics rather than interpreting Lua. `hasTtl` records whether an
 * expiry was armed on the same call as the first increment, so a test can
 * prove no request can ever leave a hit-count with no TTL armed. No window
 * expiry is emulated: every request in a test lands inside one window.
 */
function makeRedis() {
  const store = new Map<string, { hits: number; hasTtl: boolean }>();
  const evalFn = jest.fn((_script: string, _numKeys: number, key: string, ttlSeconds: number): Promise<number> => {
    const entry = store.get(key) ?? { hits: 0, hasTtl: false };
    entry.hits += 1;
    if (entry.hits === 1) {
      entry.hasTtl = true; // armed atomically, in the same "call", as the increment
    }
    store.set(key, entry);
    void ttlSeconds;
    return Promise.resolve(entry.hits);
  });
  return { store, eval: evalFn };
}

describe('oauthThrottle', () => {
  let redis: ReturnType<typeof makeRedis>;
  let app: express.Express;

  beforeEach(() => {
    redis = makeRedis();
    app = express();
    app.use(oauthThrottle(redis as unknown as Redis));
    app.post('/register', (_req, res) => res.status(200).json({ ok: true }));
    app.post('/token', (_req, res) => res.status(200).json({ ok: true }));
    app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
  });

  it('lets the first 5 POST /register through, 429 slow_down on the 6th (limit 5/min)', async () => {
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/register').type('form').send({});
      expect(r.status).toBe(200);
    }

    const sixth = await request(app).post('/register').type('form').send({});
    expect(sixth.status).toBe(429);
    expect(errorOf(sixth)).toBe('slow_down');

    // Key shape: <prefix>:<route>:<ip>; one eval per request, TTL arg is 60.
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, expect.stringContaining(`${OAUTH_THROTTLE_KEY_PREFIX}:register:`), 60);
    expect(redis.eval).toHaveBeenCalledTimes(6);
  });

  it('keys /token independently from /register with its own 20/min limit', async () => {
    // 20 token hits are allowed even though the register bucket is separate.
    for (let i = 0; i < 20; i++) {
      const r = await request(app).post('/token').type('form').send({});
      expect(r.status).toBe(200);
    }
    const twentyFirst = await request(app).post('/token').type('form').send({});
    expect(twentyFirst.status).toBe(429);
    expect(errorOf(twentyFirst)).toBe('slow_down');
  });

  it('passes non-OAuth paths through untouched (Redis never consulted)', async () => {
    const r = await request(app).get('/healthz');
    expect(r.status).toBe(200);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('self-heals the window atomically: a single eval call always arms the TTL on the first hit, so no key can be left orphaned with a hit-count but no expiry', async () => {
    await request(app).post('/register').type('form').send({});

    // Exactly ONE Redis round-trip for the whole increment+expire operation —
    // there is no separate INCR-then-EXPIRE pair that could partially fail.
    expect(redis.eval).toHaveBeenCalledTimes(1);
    const [key] = redis.eval.mock.calls[0].slice(2) as [string];
    const entry = redis.store.get(key);
    expect(entry?.hits).toBe(1);
    expect(entry?.hasTtl).toBe(true);
  });

  it('fails open on a transient Redis error: a single request still reaches the route handler', async () => {
    redis.eval.mockRejectedValueOnce(new Error('ECONNRESET'));

    const r = await request(app).post('/register').type('form').send({});
    expect(r.status).toBe(200);
  });

  it('degrades to per-pod limiting (NOT fully open) while Redis is unreachable (SVC-SEC-008)', async () => {
    // Sustained outage: every eval rejects. Without the fallback this would let
    // unbounded /register (unauthenticated client creation) through.
    redis.eval.mockRejectedValue(new Error('ECONNREFUSED'));

    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/register').type('form').send({});
      expect(r.status).toBe(200);
    }
    const sixth = await request(app).post('/register').type('form').send({});
    expect(sixth.status).toBe(429);
    expect(errorOf(sixth)).toBe('slow_down');
  });

  it('the per-pod fallback window is independent of the Redis counter (healthy hits do not pre-consume it)', async () => {
    // Three healthy hits are counted only in Redis; the in-memory fallback stays empty.
    for (let i = 0; i < 3; i++) {
      const r = await request(app).post('/register').type('form').send({});
      expect(r.status).toBe(200);
    }

    // Redis then goes down; the per-pod fallback starts fresh, so a full limit's
    // worth still passes before the 429 — the 3 healthy hits did not charge it.
    redis.eval.mockRejectedValue(new Error('ECONNREFUSED'));
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/register').type('form').send({});
      expect(r.status).toBe(200);
    }
    const over = await request(app).post('/register').type('form').send({});
    expect(over.status).toBe(429);
    expect(errorOf(over)).toBe('slow_down');
  });

  it('keys the throttle on req.ip, not a spoofable X-Forwarded-For header', async () => {
    // trust proxy is NOT configured on this app, so Express derives req.ip
    // from the socket and ignores X-Forwarded-For entirely. Rotating the
    // header on every request must NOT let a client dodge the bucket.
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/register').type('form').set('X-Forwarded-For', `10.0.0.${i}`).send({});
      expect(r.status).toBe(200);
    }

    const sixth = await request(app).post('/register').type('form').set('X-Forwarded-For', '10.0.0.99').send({});
    expect(sixth.status).toBe(429);
    expect(errorOf(sixth)).toBe('slow_down');
  });

  // -------------------------------------------------------------------------
  // Path normalization (SVC-SEC-132)
  //
  // Express 5 routers are non-strict and case-INsensitive, so `/token/`,
  // `/Token` and `/TOKEN/` all reach the same handler. A throttle that looks
  // its limit up by EXACT `req.path` misses on every one of those, leaving
  // `limit` undefined and calling next() with neither the Redis counter nor
  // the SVC-SEC-008 per-pod fallback consulted — the control is off.
  // -------------------------------------------------------------------------

  describe('path normalization (SVC-SEC-132)', () => {
    // Every variant Express 5.2 actually routes to the `/register` handler.
    // (`//register` and `/%72egister` are NOT routed — they 404 — so they are
    // not bypasses and are deliberately absent.)
    const VARIANTS = ['/register', '/register/', '/Register', '/REGISTER/', '/ReGiStEr'];

    it.each(VARIANTS)('enforces the limit on %s', async (path) => {
      for (let i = 0; i < 5; i++) {
        expect((await request(app).post(path).type('form').send({})).status).toBe(200);
      }
      const sixth = await request(app).post(path).type('form').send({});
      expect(sixth.status).toBe(429);
      expect(errorOf(sixth)).toBe('slow_down');
    });

    it('shares ONE bucket across all casing/trailing-slash variants — rotating them must not multiply the budget', async () => {
      // The load-bearing case: if normalization fixed only the LOOKUP but kept
      // keying the Redis bucket on the raw path, an attacker would simply cycle
      // spellings for a fresh 5-request budget each. 5 requests spread across 5
      // spellings must exhaust the single shared bucket.
      for (const path of VARIANTS) {
        expect((await request(app).post(path).type('form').send({})).status).toBe(200);
      }

      const sixth = await request(app).post('/register').type('form').send({});
      expect(sixth.status).toBe(429);

      // One bucket, not five.
      expect([...redis.store.keys()]).toEqual([`${OAUTH_THROTTLE_KEY_PREFIX}:register:::ffff:127.0.0.1`]);
    });

    it('still passes genuinely non-OAuth paths straight through without consulting Redis', async () => {
      for (let i = 0; i < 10; i++) {
        expect((await request(app).get('/healthz')).status).toBe(200);
      }
      expect(redis.eval).not.toHaveBeenCalled();
    });
  });
});
