import express from 'express';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import type { Redis } from 'ioredis';
import { OAUTH_THROTTLE_KEY_PREFIX, oauthThrottle } from './oauthThrottle.js';

const errorOf = (res: SupertestResponse): string | undefined => (res.body as { error?: string }).error;

/**
 * Map-backed ioredis fake with the exact INCR/EXPIRE surface the throttle uses
 * (svc has no ioredis-mock devDep — per-spec hand-rolled fakes are the repo
 * pattern, see redisLeaderLock.spec.ts / throttlerRedisStorage.spec.ts). No
 * window expiry is emulated: every request in a test lands inside one window.
 */
function makeRedis() {
  const store = new Map<string, number>();
  const incr = jest.fn((key: string): Promise<number> => {
    const next = (store.get(key) ?? 0) + 1;
    store.set(key, next);
    return Promise.resolve(next);
  });
  const expire = jest.fn((_key: string, _seconds: number): Promise<number> => Promise.resolve(1));
  return { store, incr, expire };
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

    // Key shape: <prefix>:<route>:<ip>; EXPIRE armed on the FIRST hit only.
    expect(redis.incr).toHaveBeenCalledWith(expect.stringContaining(`${OAUTH_THROTTLE_KEY_PREFIX}:register:`));
    expect(redis.expire).toHaveBeenCalledTimes(1);
    expect(redis.expire).toHaveBeenCalledWith(expect.stringContaining(`${OAUTH_THROTTLE_KEY_PREFIX}:register:`), 60);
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
    expect(redis.incr).not.toHaveBeenCalled();
    expect(redis.expire).not.toHaveBeenCalled();
  });
});
