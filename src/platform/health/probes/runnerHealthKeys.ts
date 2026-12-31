import type { Redis } from 'ioredis';
import { REAPER_HEALTH_KEY_PREFIX, REAPER_HEALTH_SCAN_PATTERN } from '@kineticflux/shared-dto/runner-contracts/health-keys';

export { REAPER_HEALTH_KEY_PREFIX, REAPER_HEALTH_SCAN_PATTERN };

/**
 * The key prefix lives in `@kineticflux/shared-dto/runner-contracts/health-keys` so `runner` and `svc`
 * read the exact same env var and default. Only the reaper has such keys: workers register in the
 * database, see `liveWorkers`.
 */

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
