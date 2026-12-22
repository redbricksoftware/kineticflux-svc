/**
 * Canonicalize an incoming `req.path` into the form the OAuth route tables are
 * keyed by (SVC-SEC-132).
 *
 * WHY THIS EXISTS: Express 5 routers are, by default, **case-insensitive** and
 * **non-strict** about a trailing slash. `POST /token`, `/token/`, `/Token`,
 * `/TOKEN/` and `/ToKeN` therefore ALL reach the same `/token` handler. Any
 * middleware that decides what to do by comparing `req.path` against a literal
 * (`OAUTH_ROUTE_LIMITS[req.path]`, `req.path !== '/token'`) silently misses on
 * four of those five spellings and falls through — which, for the per-IP
 * throttle, meant the abuse control simply did not run for a request that spelled
 * the route differently.
 *
 * Verified against the pinned Express (5.3.x): `/token`, `/token/`, `/Token`,
 * `/TOKEN/` and `/ToKeN` all route; `//token`, `/token//`, `/token/.` and the
 * percent-encoded `/%74oken` do NOT (they 404). Normalizing repeated slashes is
 * therefore not required for correctness today, but is done anyway — it can only
 * make MORE requests match an OAuth route entry, i.e. it can only ever throttle
 * more, never less, so it stays fail-safe if a future Express or mount option
 * loosens matching further.
 *
 * The result is ALSO what callers must key rate-limit buckets on. Normalizing the
 * lookup alone would be a half-fix: an attacker who found the throttle now applied
 * to `/Token` could still cycle spellings for a fresh budget per spelling if the
 * Redis key kept the raw path.
 *
 * NOT a security boundary on its own and deliberately NOT a URL decoder — svc
 * never routes percent-encoded spellings, and decoding here would make this
 * function claim a normalization guarantee Express does not share, which is how
 * parser-differential bugs get created.
 */
export function normalizeOauthPath(path: string): string {
  // Lowercase (case-insensitive routing) → collapse repeated slashes → drop
  // trailing slashes (non-strict routing). '/' itself normalizes to '' rather
  // than to a bare '/', which no OAuth route table entry matches.
  return path
    .toLowerCase()
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '');
}
