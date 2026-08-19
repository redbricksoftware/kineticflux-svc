import { Logger, type BeforeApplicationShutdown, type Provider } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue, Worker } from 'bullmq';
import { withTimeout } from './withTimeout.js';

/**
 * SHUTDOWN-DRAIN-HANG.
 *
 * `@nestjs/bullmq` attaches its OWN `onApplicationShutdown` to every `Queue` it
 * creates (`createQueueAndWorkers` in `bull.providers.js`), and a SEPARATE
 * `BullExplorer.onApplicationShutdown` closes every `@Processor`-decorated
 * `Worker`. Both call the library's default (unforced) `close()`, which —
 * once the connection has been `'ready'` at least once (Redis was up when the
 * app booted, then died LATER — the realistic pod-in-Terminating case, not
 * "down since boot") — awaits `this._client.quit()` on a connection BullMQ
 * REQUIRES to carry `maxRetriesPerRequest: null` and (correctly, since it may
 * be a blocking consumer) no `commandTimeout`.
 *
 * Verified against ioredis's own `sendCommand` (`ioredis/built/Redis.js`): a
 * `quit()` issued while the socket is unwritable only takes the
 * immediate-disconnect fast path when its OWN offline queue is already empty.
 * A single command still stuck there from earlier in the outage — an `add()`
 * under load, a lock renewal — makes `quit()` queue up BEHIND it and never
 * settle, because `maxRetriesPerRequest: null` is exactly what stops ioredis
 * ever flushing that queue with an error. `app.close()` therefore never
 * returns, and a SIGTERM'd pod during a Redis outage sits in Terminating
 * until the kill deadline.
 *
 * Fix shape: race ahead of the library's hook with our OWN, registered on
 * `beforeApplicationShutdown` — an entire phase Nest runs to completion
 * BEFORE `onApplicationShutdown` even starts
 * (`NestApplicationContext.close()`: `callDestroyHook → callBeforeShutdownHook
 * → dispose → callShutdownHook`, `@nestjs/core/nest-application-context.js`).
 * Ours calls the FORCED variant — `Queue#disconnect()` / `Worker#close(true)`
 * — which, read from the same bullmq source, always takes the synchronous
 * `client.disconnect()` branch instead of `quit()`, regardless of connection
 * status (for a Worker, `force: true` also short-circuits
 * `whenCurrentJobsFinished`, and `lockManager.close()` is synchronous/in-memory
 * — nothing left in the chain touches the network). Both `Queue`/`Worker`'s
 * own `close()` guard with `if (!this.closing)`, so by the time the library's
 * ORIGINAL hook runs in the LATER phase, our forced close has already set
 * that flag and it is a fast no-op — no need to fight over hook ORDER within
 * a phase, only PHASE.
 *
 * Still wrapped in `withTimeout` + a greppable warn: belt-and-braces against
 * anything the source reading above missed, and it keeps every
 * Redis/BullMQ-touching shutdown hook in this codebase looking the same at a
 * glance.
 */

const BULLMQ_SHUTDOWN_TIMEOUT_MS = 5_000;
const TIMED_OUT = Symbol('bullmq-shutdown-timed-out');

const logger = new Logger('BullmqShutdownGuard');

/** Force-disconnects one BullMQ `Queue`'s underlying Redis connection, bounded. */
export async function forceDisconnectQueue(queue: Queue): Promise<void> {
  let outcome: void | typeof TIMED_OUT;
  try {
    outcome = await withTimeout<void | typeof TIMED_OUT>(
      queue.disconnect().then(() => undefined),
      BULLMQ_SHUTDOWN_TIMEOUT_MS,
      () => TIMED_OUT,
    );
  } catch (err) {
    logger.warn(`kf_queue_shutdown_error: Queue "${queue.name}" disconnect rejected: ${(err as Error).message}`);
    return;
  }
  if (outcome === TIMED_OUT) {
    logger.warn(`kf_queue_shutdown_timed_out: Queue "${queue.name}" did not disconnect within ${BULLMQ_SHUTDOWN_TIMEOUT_MS}ms (Redis unreachable?) — continuing shutdown`);
  }
}

/** Force-closes one BullMQ `Worker` (and its blocking connection), bounded. `label` is the queue/processor name, for the warn. */
export async function forceCloseWorker(worker: Worker, label: string): Promise<void> {
  let outcome: void | typeof TIMED_OUT;
  try {
    outcome = await withTimeout<void | typeof TIMED_OUT>(
      worker.close(true).then(() => undefined),
      BULLMQ_SHUTDOWN_TIMEOUT_MS,
      () => TIMED_OUT,
    );
  } catch (err) {
    logger.warn(`kf_worker_shutdown_error: Worker "${label}" close rejected: ${(err as Error).message}`);
    return;
  }
  if (outcome === TIMED_OUT) {
    logger.warn(`kf_worker_shutdown_timed_out: Worker "${label}" did not close within ${BULLMQ_SHUTDOWN_TIMEOUT_MS}ms (Redis unreachable?) — continuing shutdown`);
  }
}

/**
 * Module-scoped injection token for the provider `bullmqQueueShutdownGuardProvider`
 * builds. Reused as the SAME symbol across every consuming module deliberately —
 * providers are resolved per-module container, so this never collides across
 * the (non-@Global) modules that each call the factory below once.
 */
const BULLMQ_QUEUE_SHUTDOWN_GUARD = Symbol('BULLMQ_QUEUE_SHUTDOWN_GUARD');

class BullmqQueueShutdownGuard implements BeforeApplicationShutdown {
  constructor(private readonly queues: readonly Queue[]) {}
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.all(this.queues.map((q) => forceDisconnectQueue(q)));
  }
}

/**
 * Builds a `beforeApplicationShutdown` provider that force-disconnects the
 * named queues' Redis connections ahead of `@nestjs/bullmq`'s own (unbounded)
 * `onApplicationShutdown` hook. Add its return value to the SAME module's
 * `providers` array as the `BullModule.registerQueue(...)` call that creates
 * those queues, so it resolves the identical instance(s) every other injector
 * in that module gets.
 */
export function bullmqQueueShutdownGuardProvider(queueNames: readonly string[]): Provider {
  return {
    provide: BULLMQ_QUEUE_SHUTDOWN_GUARD,
    useFactory: (...queues: Queue[]): BullmqQueueShutdownGuard => new BullmqQueueShutdownGuard(queues),
    inject: queueNames.map((name) => getQueueToken(name)),
  };
}
