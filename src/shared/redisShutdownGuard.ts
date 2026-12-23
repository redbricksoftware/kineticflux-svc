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
 * `disconnect()` closes the socket, or stops waiting for the next connection, and
 * rejects everything queued. (ioredis 5 needed help with a client that was waiting.)
 */
export function forceDisconnectClient(client: Redis, label: string): void {
  try {
    client.disconnect();
  } catch (err) {
    logger.warn(`kf_redis_disconnect_error: "${label}" disconnect() threw: ${(err as Error).message}`);
  }
}
