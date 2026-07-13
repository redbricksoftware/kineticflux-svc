import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';

/**
 * Redis key prefix for the OAuth per-IP throttle counters. Env-overridable so a
 * shared Redis can namespace it per deployment; never hardcode a Redis key
 * inline (Redis-key-constants convention). Full key: `<prefix>:<route>:<ip>`.
 */
export const OAUTH_THROTTLE_KEY_PREFIX = process.env.OAUTH_THROTTLE_KEY_PREFIX ?? 'oauth-throttle';

/** Fixed-window length for every OAuth throttle bucket. */
const WINDOW_SECONDS = 60;

/**
 * Per-route request budgets per IP per minute (spec C §11). Keyed by the exact
 * root-mounted path the mcpAuthRouter serves. `/token` is the argon2-costed
 * grant endpoint; `/register` (unauthenticated DCR) is the most abuse-sensitive
 * so it gets the tightest budget.
 */
const OAUTH_ROUTE_LIMITS: Readonly<Record<string, number>> = {
  '/token': 20,
  '/register': 5,
  '/authorize': 30,
  '/revoke': 20,
};

/**
 * Per-IP fixed-window throttle for the four OAuth 2.1 endpoints. Runs BEFORE
 * the client_credentials branch and the mcpAuthRouter (whose own built-in
 * per-endpoint rate limiting we disable at mount time in favor of this
 * cluster-shared one).
 *
 * Window mechanics: `INCR <key>`, and on the first hit of a window (`=== 1`)
 * arm a `EXPIRE <key> 60`. Over the route's limit → `429 { error: 'slow_down' }`
 * (RFC 6749-style error JSON). Any non-OAuth path is passed straight through —
 * Redis is never consulted for it.
 *
 * FAIL-OPEN on Redis errors: a throttle is a best-effort abuse control, and
 * taking the entire OAuth surface down during a Redis blip would be a
 * self-inflicted outage. On any Redis failure we log and let the request
 * proceed; the /token endpoint's intrinsic argon2 cost still bounds brute-force
 * even with the counter unavailable.
 */
export function oauthThrottle(redis: Redis): RequestHandler {
  return (req, res, next) => {
    const limit = OAUTH_ROUTE_LIMITS[req.path];
    if (limit === undefined) {
      next();
      return;
    }

    const route = req.path.slice(1); // strip the leading '/'
    const ip = req.ip ?? 'unknown';
    const key = `${OAUTH_THROTTLE_KEY_PREFIX}:${route}:${ip}`;

    void (async () => {
      const hits = await redis.incr(key);
      if (hits === 1) {
        await redis.expire(key, WINDOW_SECONDS);
      }
      if (hits > limit) {
        res.status(429).json({ error: 'slow_down', error_description: `rate limit exceeded for ${req.path}` });
        return;
      }
      next();
    })().catch((err: unknown) => {
      // No NestJS logger is injected at express-mount time (same constraint as
      // SharedModule's SHARED_REDIS_CLIENT error handler). Fail open.
      // eslint-disable-next-line no-console
      console.warn('[oauthThrottle] Redis error, failing open:', err instanceof Error ? err.message : err);
      if (!res.headersSent) next();
    });
  };
}
