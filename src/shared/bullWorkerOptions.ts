/**
 * For every `@Processor` of svc.
 *
 * A worker renews the lock of a job while it works on it. With BullMQ's defaults (30 s,
 * renewed every 15 s) one renewal lost with a frozen connection is enough for another pod
 * to start the job a second time (runner-185-01): REDIS_SOCKET_TIMEOUT_MS passes before
 * the connection is replaced.
 *
 * The lock cannot be much longer either: a job whose fetch was lost with the connection
 * is active with nobody working on it, and comes back only when its lock has run out.
 */
export const BULL_WORKER_OPTIONS = {
  lockDuration: 60_000,
  lockRenewTime: 10_000,
  // How often a job may come back like that before it counts as failed. At the default of
  // 1, two lost connections would fail a job that never ran.
  maxStalledCount: 3,
  // BullMQ's wait before it repeats a call that lost its connection. ioredis holds the
  // call back until there is a new one, so there is nothing to wait for.
  runRetryDelay: 1_000,
};
