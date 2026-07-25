/**
 * A per-process fixed-window rate limiter — the fallback engaged by
 * `oauthThrottle` ONLY when the shared Redis counter is unreachable
 * (SVC-SEC-008). During a Redis outage the primary per-IP throttle would
 * otherwise fail fully open, turning `/token` (an argon2 verify per attempt)
 * and `/register` (unauthenticated DCR client-row creation per attempt) into an
 * unbounded CPU / row-creation amplifier. This caps abuse to `limit`/window PER
 * POD, so N pods behind a balancer degrade to N× the budget — bounded — rather
 * than unlimited, with zero Redis dependency.
 *
 * State is in-memory and per-instance — intentionally NOT shared across pods; it
 * exists purely to bound a single process during the blip, and resets on deploy.
 * Memory is bounded two ways: expired windows are pruned lazily as keys are
 * touched, and when the map would exceed `maxKeys` it first sweeps every expired
 * window and, if still full, evicts the entry closest to expiry — so an IP-spray
 * during an outage can never grow the map without limit and the limiter never
 * silently reverts to unlimited.
 */

interface Window {
  count: number;
  /** Epoch ms at which this fixed window ends and the counter resets. */
  resetAt: number;
}

/** Default cap on distinct tracked keys (route:ip) — an outage-only safety valve. */
const DEFAULT_MAX_KEYS = 50_000;

export interface InProcessRateLimiterOptions {
  /** Max distinct keys retained; guards memory under an IP-spray during an outage. */
  maxKeys?: number;
  /** Injectable clock (ms since epoch) for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

export class InProcessRateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options: InProcessRateLimiterOptions = {}) {
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
    this.now = options.now ?? Date.now;
  }

  /** Number of currently-tracked keys — for tests/observability of the memory bound. */
  get size(): number {
    return this.windows.size;
  }

  /**
   * Records one hit against `key` and returns whether it exceeded `limit` within
   * the current `windowMs` fixed window. A brand-new or expired window resets the
   * counter to 1; a hit inside a live window increments it.
   */
  hit(key: string, limit: number, windowMs: number): boolean {
    const now = this.now();
    const existing = this.windows.get(key);

    if (!existing || now >= existing.resetAt) {
      this.evictIfNeeded(key, now);
      this.windows.set(key, { count: 1, resetAt: now + windowMs });
      return 1 > limit;
    }

    existing.count += 1;
    return existing.count > limit;
  }

  /**
   * Keeps the map bounded before inserting a NEW key. Sweeps every expired window
   * first (cheap, self-healing); if still at capacity, evicts the entry closest to
   * expiring so a fresh key always has room — the limiter never fails open on a
   * full table.
   */
  private evictIfNeeded(incomingKey: string, now: number): void {
    if (this.windows.has(incomingKey) || this.windows.size < this.maxKeys) return;

    for (const [k, w] of this.windows) {
      if (now >= w.resetAt) this.windows.delete(k);
    }
    if (this.windows.size < this.maxKeys) return;

    let soonestKey: string | undefined;
    let soonestResetAt = Infinity;
    for (const [k, w] of this.windows) {
      if (w.resetAt < soonestResetAt) {
        soonestResetAt = w.resetAt;
        soonestKey = k;
      }
    }
    if (soonestKey !== undefined) this.windows.delete(soonestKey);
  }
}
