import type { ThrottlerStorage } from '@nestjs/throttler';

type ThrottlerStorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

interface Window {
  hits: number;
  startedAt: number;
  /** End of the window, or of the block once the limit was exceeded. */
  endsAt: number;
}

/** One key is a 64-character hash with three numbers, so the counters stay around ten megabytes. */
export const MAX_LOCAL_THROTTLE_KEYS = 50_000;

/**
 * The counting rules of `ThrottlerRedisStorage`, in the memory of this server:
 * a fixed window, and a block of `blockDuration` once the limit is exceeded.
 */
export class LocalThrottleCounters {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly maxKeys: number = MAX_LOCAL_THROTTLE_KEYS) {}

  get size(): number {
    return this.windows.size;
  }

  hit(key: string, ttl: number, limit: number, blockDuration: number): ThrottlerStorageRecord & { startedAt: number } {
    const now = Date.now();
    let window = this.windows.get(key);
    if (!window || now >= window.endsAt) {
      this.windows.delete(key);
      if (this.windows.size >= this.maxKeys) this.makeRoom(now);
      window = { hits: 0, startedAt: now, endsAt: now + ttl };
      this.windows.set(key, window);
    }
    if (window.hits <= limit) {
      window.hits += 1;
      if (window.hits > limit && blockDuration > 0) window.endsAt = now + blockDuration;
    }
    const secondsLeft = Math.ceil((window.endsAt - now) / 1000);
    const isBlocked = window.hits > limit;
    return { totalHits: window.hits, timeToExpire: secondsLeft, isBlocked, timeToBlockExpire: isBlocked ? secondsLeft : 0, startedAt: window.startedAt };
  }

  /** Undoes one `hit`. */
  takeBack(key: string): void {
    const window = this.windows.get(key);
    if (window && window.hits > 0) window.hits -= 1;
  }

  /**
   * Drops the finished windows and, if that is not enough, the tenth with the
   * fewest hits. Not the oldest: otherwise a flood of made-up user names would
   * wipe the count of the account under attack. A tenth at a time, so that a
   * flood does not sort the table on every request.
   */
  private makeRoom(now: number): void {
    for (const [key, window] of this.windows) if (now >= window.endsAt) this.windows.delete(key);
    if (this.windows.size < this.maxKeys) return;
    const fewestHits = [...this.windows].sort(([, a], [, b]) => a.hits - b.hits || a.startedAt - b.startedAt).slice(0, Math.ceil(this.maxKeys / 10));
    for (const [key] of fewestHits) this.windows.delete(key);
  }
}
