import type { Provider } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { forceDisconnectClient, isRedisReady } from './redisShutdownGuard.js';
import { ShutdownCoordinator, type ShutdownCloseable } from './shutdownCoordinator.js';

/**
 * SHUTDOWN-DRAIN-HANG: shutdown for BullMQ queues and workers.
 *
 * `Worker#close()` first waits for its blocking connection to emit `'end'` and
 * for the job loop to stop. Against a dead Redis neither happens: the loop is
 * parked on an offline-queued `BZPOPMIN`, and a client in reconnect backoff
 * never emits `'end'` (see `redisShutdownGuard.ts`). `Queue#close()` has the
 * same problem whenever any command is parked ahead of its `QUIT`.
 *
 * So: close gracefully while Redis is ready — a deploy must not abandon running
 * jobs, which would come back as stalled retries (duplicate webhook deliveries)
 * — and otherwise drive the clients to `'end'`, after which BullMQ's own close
 * paths settle on their own.
 */

/** The part of BullMQ's `RedisConnection` used here. */
interface BullmqConnection {
  client: Promise<Redis>;
  close(force: boolean): Promise<void>;
}

/** BullMQ keeps both of a worker's connections protected and offers no accessor. `blockingConnection` is the `BZPOPMIN` one. */
interface WorkerConnections {
  connection: BullmqConnection;
  blockingConnection: BullmqConnection;
}

/**
 * The clients behind `promises`, or undefined if any is still unresolved — which
 * means BullMQ never got a first connection. Does not wait for one: an
 * already-resolved promise always wins this race.
 */
async function resolvedClients(promises: Array<Promise<Redis>>): Promise<Redis[] | undefined> {
  return Promise.race([Promise.all(promises), new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]).catch(() => undefined);
}

/** `Queue`'s hook as `@nestjs/bullmq` attaches it: an own property on the instance, not a declared member. */
type NestManagedQueue = Queue & { onApplicationShutdown?: () => Promise<void> };

export function queueCloseable(queue: Queue): ShutdownCloseable {
  const label = `queue:${queue.name}`;
  const clients = (): Promise<Redis[] | undefined> => resolvedClients([queue.client as unknown as Promise<Redis>]);
  const disconnect = (open: Redis[] | undefined): void => open?.forEach((client) => forceDisconnectClient(client, label));
  return {
    label,
    phase: 'producer',
    async close(): Promise<void> {
      const open = await clients();
      if (!open?.every(isRedisReady)) disconnect(open);
      await queue.close();
    },
    force(): void {
      void clients().then(disconnect);
    },
  };
}

/**
 * Takes over the closing of `worker`: from here on only the closeable closes it.
 *
 * `@nestjs/bullmq` closes every worker from `onModuleDestroy`, the first thing
 * in a shutdown. That is before the coordinator's deadline exists, and before
 * the polls in flight have been told to stop, so with Redis down it would never
 * return. Its call therefore does nothing.
 */
export function workerCloseable(worker: Worker, name: string): ShutdownCloseable {
  const label = `worker:${name}`;
  const closeWorker = worker.close.bind(worker);
  worker.close = (): Promise<void> => Promise.resolve();
  const { connection, blockingConnection } = worker as unknown as WorkerConnections;
  const clients = (): Promise<Redis[] | undefined> => resolvedClients([connection.client, blockingConnection.client]);
  const disconnect = (open: Redis[] | undefined): void => open?.forEach((client) => forceDisconnectClient(client, label));
  return {
    label,
    phase: 'consumer',
    async close(): Promise<void> {
      const open = await clients();
      if (open && isRedisReady(open[0])) {
        // Running jobs report through the main client, so they are worth waiting
        // for even if the blocking one is mid-reconnect. It only fetches new
        // work, but left in backoff it would hold the close open.
        if (!isRedisReady(open[1])) forceDisconnectClient(open[1], label);
        return closeWorker();
      }
      // No point waiting for running jobs: they cannot record a result without
      // Redis, so BullMQ will redeliver them whether or not they finish.
      disconnect(open);
      return closeWorker(true);
    },
    force(): void {
      void clients().then(async (open) => {
        disconnect(open);
        // Ending the clients is not enough. The job is still running, and when it
        // settles BullMQ tries to record the result unless its CONNECTION is
        // marked closed: it reads "Connection is closed." as transient and, on a
        // closing worker, retries with no delay and no limit. That loop never
        // leaves the microtask queue, so no timer or I/O in the process runs again.
        // After `disconnect`, because this overwrites the client status it reads.
        await Promise.allSettled([connection.close(true), blockingConnection.close(true)]);
      });
    },
  };
}

/** Same symbol in every consuming module on purpose: it is never exported, so each module resolves its own. */
const BULLMQ_QUEUE_SHUTDOWN_GUARD = Symbol('BULLMQ_QUEUE_SHUTDOWN_GUARD');

/**
 * Hands the named queues' shutdown to the `ShutdownCoordinator`. Add it to the
 * `providers` of the SAME module that calls `BullModule.registerQueue(...)` —
 * each registration creates its own `Queue` instance.
 *
 * Replaces the `onApplicationShutdown` that `@nestjs/bullmq` puts on each queue:
 * left alone, those run one module at a time with no bound. Whichever one Nest
 * reaches first now closes every queue at once, and the rest join that run.
 */
export function bullmqQueueShutdownGuardProvider(queueNames: readonly string[]): Provider {
  return {
    provide: BULLMQ_QUEUE_SHUTDOWN_GUARD,
    useFactory: (coordinator: ShutdownCoordinator, ...queues: NestManagedQueue[]): boolean => {
      for (const queue of queues) {
        coordinator.register(queueCloseable(queue));
        queue.onApplicationShutdown = (): Promise<void> => coordinator.closePhase('producer');
      }
      return true;
    },
    inject: [ShutdownCoordinator, ...queueNames.map((name) => getQueueToken(name))],
  };
}
