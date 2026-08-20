import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';

/**
 * SHUTDOWN-DRAIN-HANG.
 *
 * Was `boundedQuit` — raced `client.quit()` against a timeout. Replaced after
 * a real chaos run showed EVERY such hook pegging its exact configured
 * ceiling instead of resolving quickly (see `bullmqShutdownGuard.ts`'s module
 * doc for the full trace). The mechanism is the SAME class of bug there and
 * here: `quit()`'s ioredis-internal fast path
 * (`ioredis/built/Redis.js` `sendCommand`) only fires when the client's OWN
 * offline queue is EMPTY at the moment `quit()` is called — and in a real app,
 * that is not a safe assumption. A `@Cron` health poller detecting the outage
 * and firing off a best-effort `RedisFanoutBus.publish()` in the background
 * during the SAME window this hook runs in is enough to leave one command
 * queued, and `maxRetriesPerRequest: null` (required on every client here to
 * avoid a DIFFERENT hang on ordinary commands) is exactly what stops that
 * queue ever flushing with an error. `quit()` then queues up BEHIND it and
 * never settles on its own — the timeout was doing all the work, every time.
 *
 * There is no upside to attempting a graceful `QUIT` here anyway: the process
 * is exiting regardless of whether Redis got a polite goodbye. `disconnect()`
 * (`ioredis/built/Redis.js`) is genuinely synchronous — it clears any pending
 * reconnect timer and tears down the stream if one exists, no promise
 * involved, cannot hang by construction. Forcing it directly, unconditionally,
 * removes the failure mode instead of racing it.
 */
const logger = new Logger('RedisShutdownGuard');

/** Force-disconnects one ioredis client. Synchronous — cannot hang by construction. Never throws. */
export function forceDisconnectClient(client: Redis, label: string): void {
  try {
    client.disconnect();
  } catch (err) {
    logger.warn(`kf_redis_disconnect_error: "${label}" disconnect() threw: ${(err as Error).message}`);
  }
}
