import type { Redis } from 'ioredis';

/**
 * svc-side mirror of the runner's process-liveness key prefixes.
 *
 * CROSS-PACKAGE CONTRACT (RUN-ARCH-001). The runner owns these prefixes in
 * `runner/src/worker/redisKeys.ts`, but svc cannot import that symbol — it may
 * reach into `runner/dist` only through the ENGINE entry, never
 * `dist/worker/...`. So the shared contract is the ENV VAR: both sides read the
 * same variable with the same default, exactly as `RUN_EVENTS_STREAM_KEY`
 * already works. Never re-inline the literal at a call site.
 *
 * The prefixes are deliberately SEPARATE, not one prefix with a role suffix:
 * {@link RunnerPoolProbe} counts everything matching the worker pattern as the
 * worker pool, so a reaper sharing that prefix would inflate the pool size by
 * one per reaper and make the queue-health board lie.
 */

/** Must match the runner's `WORKER_HEALTH_KEY_PREFIX`. */
export const WORKER_HEALTH_KEY_PREFIX = process.env.WORKER_HEALTH_KEY_PREFIX ?? 'kf:health:worker';

/** Must match the runner's `REAPER_HEALTH_KEY_PREFIX`. */
export const REAPER_HEALTH_KEY_PREFIX = process.env.REAPER_HEALTH_KEY_PREFIX ?? 'kf:health:reaper';

export const WORKER_HEALTH_SCAN_PATTERN = `${WORKER_HEALTH_KEY_PREFIX}:*`;
export const REAPER_HEALTH_SCAN_PATTERN = `${REAPER_HEALTH_KEY_PREFIX}:*`;

/**
 * SCAN a health-key prefix and return the process ids behind it.
 *
 * SCAN rather than KEYS: KEYS blocks the Redis event loop for the whole
 * keyspace, and this runs on the leader pod every 10s.
 */
export async function scanHealthKeyIds(redis: Pick<Redis, 'scan'>, prefix: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor = '0';
  do {
    const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${prefix}:*`, 'COUNT', 100);
    cursor = nextCursor;
    // slice past the prefix and its ':' — `replace` would also strip a
    // second occurrence if a process id ever embedded the prefix string.
    for (const k of keys) ids.push(k.slice(prefix.length + 1));
  } while (cursor !== '0');
  return ids;
}
