import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { InProcessRateLimiter } from './inProcessRateLimiter.js';
import { normalizeOauthPath } from './normalizeOauthPath.js';

/**
 * Redis key prefix for the OAuth per-IP throttle counters. Env-overridable so a
 * shared Redis can namespace it per deployment; never hardcode a Redis key
 * inline (Redis-key-constants convention). Full key: `<prefix>:<route>:<ip>`.
 */
export const OAUTH_THROTTLE_KEY_PREFIX = process.env.OAUTH_THROTTLE_KEY_PREFIX ?? 'oauth-throttle';

/** Fixed-window length for every OAuth throttle bucket. */
const WINDOW_SECONDS = 60;

/**
 * Per-route request budgets per IP per minute (spec C §11). Keyed by the
 * NORMALIZED root-mounted path the mcpAuthRouter serves (see
 * `normalizeOauthPath` — lowercase, no trailing slash), NOT the raw `req.path`.
 * Every key here must therefore be lowercase and slash-free at the end, or it
 * can never match. `/token` is the argon2-costed grant endpoint; `/register`
 * (unauthenticated DCR) is the most abuse-sensitive so it gets the tightest
 * budget.
 */
const OAUTH_ROUTE_LIMITS: Readonly<Record<string, number>> = {
  '/token': 20,
  '/register': 5,
  '/authorize': 30,
  '/revoke': 20,
};

/**
 * Atomic INCR-then-conditional-EXPIRE. A plain `INCR` followed by a separate
 * `EXPIRE` call is NOT atomic: if the process crashes (or the EXPIRE call
 * itself fails/drops) between the two, the key survives with an incremented
 * count and NO TTL — that IP/route bucket is then throttled FOREVER with no
 * self-heal. Running both inside one Lua script makes Redis execute them as a
 * single atomic step, so an orphaned no-TTL key is impossible. Mirrors the
 * check-and-del pattern in `RedisLeaderLockService`.
 */
const INCR_AND_EXPIRE_LUA = `
  local n = redis.call('INCR', KEYS[1])
  if n == 1 then
    redis.call('EXPIRE', KEYS[1], ARGV[1])
  end
  return n
`;

/**
 * Per-IP fixed-window throttle for the four OAuth 2.1 endpoints. Runs BEFORE
 * the client_credentials branch and the mcpAuthRouter (whose own built-in
 * per-endpoint rate limiting we disable at mount time in favor of this
 * cluster-shared one).
 *
 * Window mechanics: a single atomic `INCR_AND_EXPIRE_LUA` eval per request —
 * increments the window counter and, on the first hit of a window (`=== 1`),
 * arms a 60s `EXPIRE` in the same Redis step. Over the route's limit → `429
 * { error: 'slow_down' }` (RFC 6749-style error JSON). Any non-OAuth path is
 * passed straight through — Redis is never consulted for it.
 *
 * REDIS-DOWN → PER-POD FALLBACK (SVC-SEC-008): taking the entire OAuth surface
 * down during a Redis blip would be a self-inflicted outage, so we do NOT
 * fail-closed. But failing FULLY open turned the primary abuse control into an
 * amplifier — unbounded argon2 on `/token` and unbounded unauthenticated
 * client-row creation on `/register` for the duration of the outage. Instead,
 * on any Redis failure we degrade to an in-process `InProcessRateLimiter` (same
 * per-route limits, same 60s window, per POD): a transient single-request blip
 * still passes, but a sustained flood is bounded to `limit`/window/pod rather
 * than unlimited. The fallback is consulted ONLY on the Redis error path, so it
 * stays empty while Redis is healthy.
 */
export function oauthThrottle(redis: Redis): RequestHandler {
  // One per-pod fallback limiter for the lifetime of this mount (SVC-SEC-008).
  const fallback = new InProcessRateLimiter();

  return (req, res, next) => {
    // SVC-SEC-132: look up (and bucket) by the NORMALIZED path. Express routes
    // `/token`, `/token/`, `/Token` and `/TOKEN/` to the same handler, so an
    // exact-match lookup on the raw `req.path` missed on every spelling but the
    // canonical one — `limit` came back undefined and the request passed with
    // neither the Redis counter nor the per-pod fallback consulted, disabling the
    // control on all four routes (including unauthenticated `/register`, a DB row
    // per request, and `/token`, an argon2 verify per attempt).
    const normalizedPath = normalizeOauthPath(req.path);
    const limit = OAUTH_ROUTE_LIMITS[normalizedPath];
    if (limit === undefined) {
      next();
      return;
    }

    // Bucket on the normalized route too, so cycling spellings cannot mint a
    // fresh budget per spelling.
    const route = normalizedPath.slice(1); // strip the leading '/'
    const ip = req.ip ?? 'unknown';
    const key = `${OAUTH_THROTTLE_KEY_PREFIX}:${route}:${ip}`;

    void (async () => {
      const hits = (await redis.eval(INCR_AND_EXPIRE_LUA, 1, key, WINDOW_SECONDS)) as number;
      if (hits > limit) {
        res.status(429).json({ error: 'slow_down', error_description: `rate limit exceeded for ${normalizedPath}` });
        return;
      }
      next();
    })().catch((err: unknown) => {
      // No NestJS logger is injected at express-mount time (same constraint as
      // SharedModule's SHARED_REDIS_CLIENT error handler). Redis is unreachable:
      // degrade to per-pod limiting instead of unlimited.
      // eslint-disable-next-line no-console
      console.warn('[oauthThrottle] Redis error, degrading to per-pod limiting:', err instanceof Error ? err.message : err);
      if (res.headersSent) return;
      const limited = fallback.hit(`${route}:${ip}`, limit, WINDOW_SECONDS * 1000);
      if (limited) {
        res.status(429).json({ error: 'slow_down', error_description: `rate limit exceeded for ${normalizedPath}` });
        return;
      }
      next();
    });
  };
}
