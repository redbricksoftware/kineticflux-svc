/**
 * DI token for the process-wide shared ioredis client used by cross-cutting
 * infrastructure (the cluster-global throttler storage and the leader-lock
 * util). Reuses the same `REDIS_URL` config + `assertRedisNotPublic` boot gate
 * as every other Redis client in svc — see `sharedRedisProvider`.
 */
export const SHARED_REDIS_CLIENT = Symbol('SHARED_REDIS_CLIENT');

/**
 * Whole-command deadline for `SHARED_REDIS_CLIENT` (RES-SVC-1).
 *
 * `maxRetriesPerRequest: null` disables ioredis' only other queue-flush
 * mechanism, so without a `commandTimeout` a command issued while Redis is
 * unreachable sits in the offline queue and its promise NEVER settles. That
 * hang propagates into the global `ThrottlerGuard` (every request, including
 * `@Public()` liveness) and turns a Redis blip into a total svc outage.
 *
 * 2s is comfortably above a healthy round-trip (sub-ms local, single-digit ms
 * cross-AZ) and below every caller's own patience budget.
 */
export const SHARED_REDIS_COMMAND_TIMEOUT_MS = 2_000;
