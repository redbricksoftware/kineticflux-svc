import type { Redis } from 'ioredis';

/** Redis keeps its numbered databases apart, so whatever a test deletes or takes from a queue is its own. */
const TEST_REDIS_DB = 15;

function inTestDb(redisUrl: string): string {
  const url = new URL(redisUrl);
  url.pathname = `/${TEST_REDIS_DB}`;
  return url.href;
}

/** For every client. Those with a URL of their own too, or the app would take that from `.env`. */
export function setRedisUrl(env: NodeJS.ProcessEnv, redisUrl: string | undefined): void {
  for (const name of ['REDIS_URL', 'STREAM_REDIS_URL', 'HEALTH_REDIS_URL', 'FANOUT_REDIS_URL']) env[name] = redisUrl;
}

/**
 * Keeps the tests away from the streams and queues of the developer, whose `.env` is loaded
 * before this. So everything here is assigned, and not only filled in when it is missing.
 * (svc-022-03)
 *
 * `worker` keeps parallel jest workers apart from each other.
 */
export function useTestRedis(env: NodeJS.ProcessEnv, worker?: string): void {
  setRedisUrl(env, inTestDb(env.REDIS_URL || 'redis://localhost:6379'));

  const suffix = worker ? `:w${worker}` : '';
  env.RUN_EVENTS_STREAM_KEY = `kf:run-events:e2e-test${suffix}`;
  env.RUN_EVENTS_CONSUMER_GROUP = `vertex-results-persistence:e2e-test${suffix}`;
  env.RUN_EVENTS_DLQ_STREAM_KEY = `kf:run-events:dlq:e2e-test${suffix}`;
}

/** Deletes the run events and the usage-retry queue that an earlier test file left. */
export async function deleteTestRunEvents(redis: Redis, env: NodeJS.ProcessEnv): Promise<void> {
  const streams = [env.RUN_EVENTS_STREAM_KEY, env.RUN_EVENTS_DLQ_STREAM_KEY].filter((key) => key?.includes('e2e-test')) as string[];
  if (redis.options.db !== TEST_REDIS_DB || streams.length !== 2) {
    throw new Error(`Refusing to delete run events outside the Redis of the tests (database ${redis.options.db}, ${env.RUN_EVENTS_STREAM_KEY}, ${env.RUN_EVENTS_DLQ_STREAM_KEY})`);
  }
  // DEL removes the consumer groups too; ensureGroupExists() makes them again.
  const queue = await redis.keys(`${env.BULL_QUEUE_PREFIX ?? 'bull'}:usage-retry:*`);
  await redis.del(...streams, ...queue);
}
