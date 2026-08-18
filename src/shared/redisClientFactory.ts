import { Logger } from '@nestjs/common';
import { Redis, type RedisOptions } from 'ioredis';

/**
 * Minimum gap between logged errors from one client, after the first.
 *
 * ioredis reconnects roughly every 2s per client while Redis is unreachable.
 * Across ~20 clients that is ~10 stack traces a second, unsampled, for the
 * whole outage — drowning the logs at exactly the moment they matter.
 */
export const REDIS_ERROR_LOG_INTERVAL_MS = 30_000;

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

/**
 * The single way to build an ioredis client in svc (RES-SVC-7).
 *
 * `options` is passed through VERBATIM, because the right options differ by
 * role and getting that wrong breaks things in opposite directions:
 *
 *  - COMMAND clients must set `commandTimeout`. With `maxRetriesPerRequest:
 *    null` and the offline queue on, a command issued during an outage
 *    otherwise never settles — it hangs instead of rejecting, and every
 *    fail-open `catch` written against it is dead code.
 *  - BLOCKING/SUBSCRIBE clients (BullMQ's connection, SUBSCRIBE clients,
 *    XREADGROUP BLOCK consumers) must NOT set one, or the timer fires
 *    mid-wait and kills a call that is behaving correctly.
 *
 * What the factory DOES guarantee for every client is the `'error'` listener.
 */
export function makeRedisClient(label: string, url: string, options: RedisOptions = {}): Redis {
  const client = new Redis(url, options);
  attachSampledErrorListener(client, label);
  return client;
}

/** `REDIS_URL` with the long-standing local default, used by most clients. */
export function defaultRedisUrl(): string {
  return process.env.REDIS_URL ?? 'redis://localhost:6379';
}

/** Stream clients prefer a dedicated `STREAM_REDIS_URL` when one is configured. */
export function streamRedisUrl(): string {
  return process.env.STREAM_REDIS_URL ?? defaultRedisUrl();
}
