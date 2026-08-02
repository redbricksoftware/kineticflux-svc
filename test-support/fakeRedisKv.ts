import type { Redis } from 'ioredis';

/**
 * Minimal in-memory stand-in for the `GET` / `SET key value EX seconds` subset of
 * `SHARED_REDIS_CLIENT` used by cross-pod snapshot caches.
 *
 * Like `FakeFanoutHub`, ONE store can back SEVERAL clients so a spec can wire
 * "pod A's writer" and "pod B's reader" over separate client objects and assert
 * the value actually crosses — the property that distinguishes a Redis-backed
 * cache from the process-local field it replaced.
 *
 * Values are stored as the JSON string the caller passed, so a payload that is
 * not round-trippable fails here exactly as it would on the wire.
 */
export class FakeRedisKvStore {
  private readonly values = new Map<string, string>();
  /** Set to make every subsequent command reject — for degrade-path coverage. */
  failing = false;

  /** Every `SET` seen, in order — for asserting the key and its TTL. */
  readonly sets: Array<{ key: string; value: string; ttlSeconds: number | null }> = [];

  /** Drop a key as if its TTL had elapsed. */
  expire(key: string): void {
    this.values.delete(key);
  }

  /** Overwrite a key directly (e.g. to plant a malformed value). */
  put(key: string, value: string): void {
    this.values.set(key, value);
  }

  /** A client backed by this store — pass one per simulated pod. */
  client(): Redis {
    const { values, sets } = this;
    const fake = {
      get: (key: string): Promise<string | null> => {
        if (this.failing) return Promise.reject(new Error('ECONNREFUSED'));
        return Promise.resolve(values.get(key) ?? null);
      },
      set: (key: string, value: string, mode?: string, ttl?: number): Promise<'OK'> => {
        if (this.failing) return Promise.reject(new Error('ECONNREFUSED'));
        values.set(key, value);
        sets.push({ key, value, ttlSeconds: mode === 'EX' && typeof ttl === 'number' ? ttl : null });
        return Promise.resolve('OK');
      },
    };
    return fake as unknown as Redis;
  }
}
