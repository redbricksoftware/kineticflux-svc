import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';

const logger = new Logger('RedisShutdownGuard');

/** Whether `client` can answer a command right now. Anything else is an outage as far as shutdown is concerned. */
export function isRedisReady(client: Pick<Redis, 'status'>): boolean {
  return client.status === 'ready';
}

/**
 * SHUTDOWN-DRAIN-HANG: drives one ioredis client to its terminal `'end'` state.
 * Synchronous to call, never throws, and safe on an already-ended client.
 *
 * Why not `quit()`: against a dead Redis it queues behind whatever is already
 * parked in the offline queue, and `maxRetriesPerRequest: null` means that
 * queue is never flushed with an error — so it never settles.
 *
 * Why not a bare `disconnect()`: it only reaches `'end'` when there is a live
 * socket whose `'close'` event can fire. A client in reconnect backoff has
 * none, so `disconnect()` cancels the retry timer and leaves the client in
 * `'reconnecting'` FOREVER. Every parked command, and everyone awaiting `'end'`
 * (BullMQ's `Worker#close()` does), then hangs with nothing left to wake it —
 * strictly worse than not disconnecting at all.
 *
 * `connect()` followed synchronously by `disconnect()` closes that gap through
 * public API: the connector sees it was cancelled before opening a socket, and
 * ioredis runs its own terminal path — reject everything queued, then `'end'`.
 */
export function forceDisconnectClient(client: Redis, label: string): void {
  try {
    const inReconnectBackoff = client.status === 'reconnecting';
    client.disconnect();
    if (inReconnectBackoff) {
      // Rejects with "Connection is closed." by design — that IS the flush.
      client.connect().catch(() => undefined);
      client.disconnect();
    }
  } catch (err) {
    logger.warn(`kf_redis_disconnect_error: "${label}" disconnect() threw: ${(err as Error).message}`);
  }
}
