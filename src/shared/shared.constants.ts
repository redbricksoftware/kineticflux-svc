/**
 * DI token for the process-wide shared ioredis client used by cross-cutting
 * infrastructure (the cluster-global throttler storage and the leader-lock
 * util). Reuses the same `REDIS_URL` config + `assertRedisNotPublic` boot gate
 * as every other Redis client in svc — see `sharedRedisProvider`.
 */
export const SHARED_REDIS_CLIENT = Symbol('SHARED_REDIS_CLIENT');
