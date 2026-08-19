import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { withTimeout } from './withTimeout.js';

/**
 * SHUTDOWN-DRAIN-HANG.
 *
 * `redis.quit()` is safe by construction ONLY when the client's offline queue
 * is already empty at the moment it is called: verified against ioredis's own
 * `sendCommand` (`ioredis/built/Redis.js`) — an unwritable client takes the
 * immediate `disconnect()` fast path for a `quit` command with nothing queued
 * ahead of it, but a single command still stuck there from earlier in the
 * outage (a publish under load, a subscribe issued while Redis was already
 * down) makes `quit()` queue up BEHIND it, and `maxRetriesPerRequest: null` —
 * required on every client here to avoid a DIFFERENT hang on ordinary commands
 * — is exactly what stops ioredis ever flushing that queue with an error. That
 * `quit()` then never settles, and `app.close()` never returns.
 *
 * A client built with `commandTimeout` (`redisClientFactory.ts`'s "COMMAND
 * clients must set commandTimeout" rule) is NOT subject to this: ioredis arms
 * a plain `setTimeout` on every command — `quit()` included, queued or not —
 * before it even checks writability (`Command.prototype.setTimeout`,
 * `ioredis/built/Command.js`), so it always rejects on its own schedule
 * independent of connection state. This helper is still applied uniformly to
 * every Redis-touching shutdown hook regardless of whether the client already
 * carries that bound: it costs nothing on an already-safe client, and it means
 * every such hook in this codebase looks the same at a glance instead of
 * relying on a reader to know which clients are exempt.
 */

const REDIS_QUIT_TIMEOUT_MS = 5_000;
const TIMED_OUT = Symbol('redis-quit-timed-out');

const logger = new Logger('RedisShutdownGuard');

/** Bounded `client.quit()`. Never throws — logs a greppable warn on timeout OR rejection and returns. */
export async function boundedQuit(client: Redis, label: string, timeoutMs = REDIS_QUIT_TIMEOUT_MS): Promise<void> {
  let outcome: 'OK' | typeof TIMED_OUT;
  try {
    outcome = await withTimeout<'OK' | typeof TIMED_OUT>(client.quit(), timeoutMs, () => TIMED_OUT);
  } catch (err) {
    logger.warn(`kf_redis_quit_error: "${label}" quit() rejected: ${(err as Error).message}`);
    return;
  }
  if (outcome === TIMED_OUT) {
    logger.warn(`kf_redis_quit_timed_out: "${label}" did not quit within ${timeoutMs}ms (Redis unreachable?) — continuing shutdown`);
  }
}
