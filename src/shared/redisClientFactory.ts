import { Logger } from '@nestjs/common';
import { createIORedisClient, RedisConnection } from 'bullmq';
import type { Redis, RedisOptions } from 'ioredis';
import { GuardedRedis } from './guardedRedis.js';
import { redisAddress } from './redisAddress.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from './shared.constants.js';

/**
 * Minimum gap between logged errors from one client, after the first.
 *
 * ioredis reconnects roughly every 2s per client while Redis is unreachable.
 * Across ~20 clients that is ~10 stack traces a second, unsampled, for the
 * whole outage — drowning the logs at exactly the moment they matter.
 */
export const REDIS_ERROR_LOG_INTERVAL_MS = 30_000;

/**
 * How long a command may be outstanding before the connection counts as dead: the
 * socket is destroyed and ioredis connects anew (svc-906-01). Without it a connection that is
 * lost without a FIN or RST stays "ready" and never answers again, and `commandTimeout`
 * only rejects the commands on it, one after the other.
 *
 * What happens to the commands on it is decided in guardedRedis.ts.
 *
 * The time runs from the last byte received, so it has to be longer than the longest
 * BLOCKING read of a client: 10 s for BullMQ, 5 s for the stream consumers.
 *
 * ioredis's `blockingTimeout` is left off on purpose. It answers a blocking read with
 * `null` 100 ms after its time is up and keeps the connection. An XREADGROUP reply that
 * comes later than that would leave its entries pending, with nobody working on them.
 */
export const REDIS_SOCKET_TIMEOUT_MS = 20_000;

/** See `startHeartbeat`. */
const HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * The time runs only while an answer is due. A subscriber sends nothing after its
 * SUBSCRIBE, so its messages would just stop, and any other idle client would notice the
 * dead connection only from its next command on. A PING from time to time (allowed in
 * subscriber mode, and queued behind a blocking read) gives every client one to miss.
 */
function startHeartbeat(client: Redis, intervalMs: number): void {
  const timer = setInterval(() => {
    if (client.status === 'end') clearInterval(timer);
    else if (client.status === 'ready') client.ping().catch(() => undefined);
  }, intervalMs);
  timer.unref();
}

/**
 * Attaches a SAMPLED `'error'` listener: the first error is logged
 * immediately, then at most one per interval, carrying the count suppressed in
 * between so the volume is still visible.
 *
 * Attaching *something* is the load-bearing part. Without a listener ioredis'
 * `silentEmit` falls back to `console.error("[ioredis] Unhandled error event:",
 * error.stack)` — a raw, unstructured, unsampled stack flood that bypasses the
 * logger's credential redaction entirely.
 */
export function attachSampledErrorListener(client: Redis, label: string, intervalMs: number = REDIS_ERROR_LOG_INTERVAL_MS): void {
  // Instantiated here, resolved at call time: by the time an error fires, the
  // app logger (KFLogger) is installed and this routes through it.
  const logger = new Logger('RedisClient');
  let lastLoggedAtMs = 0;
  let suppressed = 0;

  client.on('error', (err: Error) => {
    const now = Date.now();
    if (lastLoggedAtMs !== 0 && now - lastLoggedAtMs < intervalMs) {
      suppressed++;
      return;
    }
    const sinceLastSec = Math.round((now - lastLoggedAtMs) / 1_000);
    const tail = suppressed > 0 ? ` (${suppressed} further error(s) suppressed in the last ${sinceLastSec}s)` : '';
    logger.warn(`${label}: redis client error: ${err.message}${tail}`);
    lastLoggedAtMs = now;
    suppressed = 0;
  });
}

/** Every client of svc is made here, those of BullMQ as well. What it reports does not show its address. (svc-973-01) */
function newClient(label: string, address: string, options: RedisOptions): Redis {
  const url = redisAddress(address, label);
  const client = new GuardedRedis(url, options);
  const { hostname, password } = new URL(url);
  const secrets = [password, decodeURIComponent(password), hostname].filter(Boolean);
  const hide = (text: string): string => secrets.reduce((rest, secret) => rest.replaceAll(secret, '***'), text);
  // The first listener, so that all others get it like this.
  client.on('error', (err: Error & { hostname?: string }) => {
    err.message = hide(err.message);
    if (err.stack) err.stack = hide(err.stack);
    if (err.hostname) err.hostname = hide(err.hostname);
  });
  return client;
}

/**
 * For a client that blocks or subscribes, and for one whose commands nobody waits for:
 * those are sent when Redis is back.
 */
export const WITHOUT_COMMAND_TIMEOUT = { commandTimeout: undefined };

/**
 * The single way to build an ioredis client in svc (RES-SVC-7).
 *
 * `options` win over the factory's own, because the right options differ by
 * role and getting that wrong breaks things in opposite directions:
 *
 *  - COMMAND clients need a `commandTimeout`, and have one by default. With `maxRetriesPerRequest:
 *    null` and the offline queue on, a command issued during an outage
 *    otherwise never settles — it hangs instead of rejecting, and every
 *    fail-open `catch` written against it is dead code.
 *  - BLOCKING/SUBSCRIBE clients (BullMQ's connection, SUBSCRIBE clients,
 *    XREADGROUP BLOCK consumers) must NOT have one, or the timer fires
 *    mid-wait and kills a call that is behaving correctly: `WITHOUT_COMMAND_TIMEOUT`.
 *
 * What the factory DOES guarantee for every client is the `'error'` listener, that it
 * makes a new connection after any outage (svc-913-01), and that it
 * recovers from a connection that froze: `socketTimeout`, which a client with a
 * blocking read longer than 10 s must raise, and a heartbeat.
 */
export function makeRedisClient(label: string, url: string, options: Omit<RedisOptions, 'enableReadyCheck'> = {}, heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS): Redis {
  const client = newClient(label, url, { socketTimeout: REDIS_SOCKET_TIMEOUT_MS, commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS, ...options });
  attachSampledErrorListener(client, label);
  startHeartbeat(client, heartbeatIntervalMs);
  return client;
}

/** `REDIS_URL` with the long-standing local default, used by most clients. */
export function defaultRedisUrl(): string {
  return process.env.REDIS_URL ?? 'redis://localhost:6379';
}

/**
 * The connection of every BullMQ queue and worker. BullMQ makes a client of its own for
 * each, by the factory that is set here: they need the same care as ours.
 */
export function bullRedisConnection(): RedisOptions & { url: string } {
  RedisConnection.clientFactory = (merged) => {
    const { url, ...options } = merged as RedisOptions & { url: string };
    const client = newClient('REDIS_URL of BullMQ', url, options);
    startHeartbeat(client, HEARTBEAT_INTERVAL_MS);
    return createIORedisClient(client);
  };
  return {
    url: defaultRedisUrl(),
    // BullMQ requires this when sharing a connection across producers.
    maxRetriesPerRequest: null,
    socketTimeout: REDIS_SOCKET_TIMEOUT_MS,
  };
}

/** Stream clients prefer a dedicated `STREAM_REDIS_URL` when one is configured. */
export function streamRedisUrl(): string {
  return process.env.STREAM_REDIS_URL?.trim() || defaultRedisUrl();
}
