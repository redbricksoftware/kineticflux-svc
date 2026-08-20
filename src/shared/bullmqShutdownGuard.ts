import { Logger, type Provider } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { withTimeout } from './withTimeout.js';
import { ShutdownCoordinator } from './shutdownCoordinator.js';

/**
 * SHUTDOWN-DRAIN-HANG, defect 1 — the real root cause, found by instrumenting
 * a real chaos run (`shutdownHangDiagnostic.ts`) and reading it back to source
 * rather than trusting the earlier (WRONG) claim that `Queue#disconnect()` /
 * `Worker#close(true)` take a synchronous path.
 *
 * They do NOT. `bullmq`'s `RedisConnection.prototype.disconnect(wait = true)`
 * (`bullmq/dist/cjs/classes/redis-connection.js`) does:
 *
 * ```js
 * async disconnect(wait = true) {
 *   const client = await this.client;               // pre-resolved, fine
 *   if (client.status !== 'end') {
 *     if (!wait) return client.disconnect();          // fire-and-forget — fine
 *     const disconnecting = new Promise((resolve, reject) => {
 *       client.once('end', resolve);
 *       client.once('error', reject);
 *     });
 *     client.disconnect();
 *     await disconnecting;                             // <-- THE HANG
 *   }
 * }
 * ```
 *
 * `QueueBase#disconnect()` — what `Queue#disconnect()` calls, and what the
 * previous version of this file called — hardcodes `wait: true`, so it always
 * takes the awaiting branch. And ioredis's own `client.disconnect()`
 * (`ioredis/built/connectors/AbstractConnector.js`) is a NO-OP when there is no
 * active stream:
 *
 * ```js
 * disconnect() {
 *   this.connecting = false;
 *   if (this.stream) { ... stream.end(); }   // only fires 'close'/'end' if a stream exists
 * }
 * ```
 *
 * A client mid-reconnect-backoff against a down Redis — the realistic steady
 * state this fix exists for, verified by a `sleep(1_000)` after taking the
 * chaos Redis down before closing — has NO active stream: the previous
 * connection attempt already failed and the next one is still pending on a
 * timer. `disconnect()` does nothing, `'end'` never fires, and bullmq's
 * `await disconnecting` — inherited by BOTH `Queue#disconnect()` (unforced
 * `close()`'s library-attached hook, AND the `force: true` variant this file
 * called) and `Worker#close()`'s two internal connections — hangs forever.
 * `Worker#close(true)` only skips `whenCurrentJobsFinished`; it does not touch
 * this. Confirmed empirically: the chaos diagnostic showed EVERY
 * BullMQ-touching hook pegging its exact configured ceiling instead of
 * resolving quickly, which is precisely what "silently blocked on an event
 * that never fires, only saved by our own withTimeout" looks like.
 *
 * Fix: skip bullmq's `disconnect()`/`close()` wrapper for the FORCED path
 * entirely. `QueueBase#client` (public, `Promise<RedisClient>`, inherited by
 * both `Queue` and `Worker`) resolves to the underlying ioredis instance —
 * already-settled once the connection has been `'ready'`, the same
 * precondition documented on `shutdownCoordinator.ts`. ioredis's OWN
 * `Redis.prototype.disconnect()` (`ioredis/built/Redis.js`) is genuinely
 * synchronous: it clears any pending reconnect timer and tears down the
 * stream IF one exists — no promise, no event wait, cannot hang. Calling it
 * DIRECTLY is what "forced" was always supposed to mean.
 *
 * `Worker` carries a SECOND connection (`blockingConnection`, for the
 * BLOCKing read loop) that `Worker#close()` also has to close and that
 * `QueueBase#client` does not reach — bullmq exposes no public accessor for
 * it, so this reaches the field directly (defensive: falls back to the old
 * `close(true)` path, still bounded, if a future bullmq version renames it).
 *
 * Both `defect 2` (bounds serialized across per-module hooks summing to the
 * whole ceiling) is what `shutdownCoordinator.ts` exists to fix: every guard
 * below REGISTERS with the shared coordinator instead of implementing its own
 * `beforeApplicationShutdown`, so all of them close in parallel under ONE
 * global deadline regardless of how many modules independently own a queue.
 */

/** Exported for the boot-spec-style fake-timer tests. */
export const RAW_DISCONNECT_TIMEOUT_MS = 2_000;
const TIMED_OUT = Symbol('bullmq-raw-disconnect-timed-out');

const logger = new Logger('BullmqShutdownGuard');

/** `queue.client` / `connection.client` should already be resolved (see module doc); bounded defensively in case a connection never reached 'ready'. */
async function resolveClient(clientPromise: Promise<unknown>): Promise<Redis | undefined> {
  const outcome = await withTimeout<unknown>(clientPromise, RAW_DISCONNECT_TIMEOUT_MS, () => TIMED_OUT);
  return outcome === TIMED_OUT ? undefined : (outcome as Redis);
}

/** Force-disconnects one BullMQ `Queue`'s underlying Redis connection — synchronous ioredis `disconnect()`, not bullmq's hangable wrapper. */
export async function forceDisconnectQueue(queue: Queue): Promise<void> {
  const client = await resolveClient(queue.client);
  if (client === undefined) {
    logger.warn(`kf_queue_shutdown_client_unresolved: Queue "${queue.name}" — client promise did not resolve within ${RAW_DISCONNECT_TIMEOUT_MS}ms`);
    return;
  }
  try {
    client.disconnect();
  } catch (err) {
    logger.warn(`kf_queue_shutdown_error: Queue "${queue.name}" disconnect() threw: ${(err as Error).message}`);
  }
}

/** Structural shape of bullmq's private `Worker#blockingConnection` field — see module doc. */
interface HasBlockingConnection {
  blockingConnection?: { client?: Promise<unknown> };
}

/** Force-closes one BullMQ `Worker`'s two Redis connections (main + blocking) directly. `label` is the queue/processor name, for warns. */
export async function forceCloseWorker(worker: Worker, label: string): Promise<void> {
  const blockingClientPromise = (worker as unknown as HasBlockingConnection).blockingConnection?.client;
  if (blockingClientPromise === undefined) {
    // Internal shape assumption failed (bullmq internals renamed) — fall back
    // to the library's own forced close rather than silently leaking the
    // blocking connection. Still bounded; still better than the unforced path.
    logger.warn(`kf_worker_blocking_connection_not_found: Worker "${label}" — falling back to worker.close(true)`);
    const outcome = await withTimeout<void | typeof TIMED_OUT>(
      worker.close(true).then(() => undefined),
      RAW_DISCONNECT_TIMEOUT_MS,
      () => TIMED_OUT,
    ).catch((err: unknown) => {
      logger.warn(`kf_worker_shutdown_error: Worker "${label}" close(true) fallback rejected: ${(err as Error).message}`);
      return undefined;
    });
    if (outcome === TIMED_OUT) {
      logger.warn(`kf_worker_shutdown_timed_out: Worker "${label}" close(true) fallback did not settle within ${RAW_DISCONNECT_TIMEOUT_MS}ms`);
    }
    return;
  }

  const [mainClient, blockingClient] = await Promise.all([resolveClient(worker.client), resolveClient(blockingClientPromise)]);
  for (const [client, connLabel] of [
    [mainClient, 'main'],
    [blockingClient, 'blocking'],
  ] as const) {
    if (client === undefined) {
      logger.warn(`kf_worker_shutdown_client_unresolved: Worker "${label}" ${connLabel} connection — client promise did not resolve within ${RAW_DISCONNECT_TIMEOUT_MS}ms`);
      continue;
    }
    try {
      client.disconnect();
    } catch (err) {
      logger.warn(`kf_worker_shutdown_error: Worker "${label}" ${connLabel} connection disconnect() threw: ${(err as Error).message}`);
    }
  }
}

/**
 * Module-scoped injection token for the provider `bullmqQueueShutdownGuardProvider`
 * builds. Reused as the SAME symbol across every consuming module deliberately —
 * providers are resolved per-module container, so this never collides across
 * the (non-@Global) modules that each call the factory below once.
 */
const BULLMQ_QUEUE_SHUTDOWN_GUARD = Symbol('BULLMQ_QUEUE_SHUTDOWN_GUARD');

/**
 * Builds a provider that REGISTERS the named queues with the shared
 * `ShutdownCoordinator` (see its doc for why registration, not a per-module
 * hook). Add its return value to the SAME module's `providers` array as the
 * `BullModule.registerQueue(...)` call that creates those queues, so it
 * resolves the identical instance(s) every other injector in that module gets.
 */
export function bullmqQueueShutdownGuardProvider(queueNames: readonly string[]): Provider {
  return {
    provide: BULLMQ_QUEUE_SHUTDOWN_GUARD,
    useFactory: (coordinator: ShutdownCoordinator, ...queues: Queue[]): void => {
      for (const queue of queues) {
        coordinator.register({ label: `queue:${queue.name}`, close: () => forceDisconnectQueue(queue) });
      }
    },
    inject: [ShutdownCoordinator, ...queueNames.map((name) => getQueueToken(name))],
  };
}
