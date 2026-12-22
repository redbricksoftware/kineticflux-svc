/**
 * Decision logic only — which close path is taken for which connection state.
 * That those paths settle against a real Redis outage is pinned by
 * `test/chaos/shutdown-drain.chaos-spec.ts`, with real BullMQ objects.
 */
import type { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { bullmqQueueShutdownGuardProvider, queueCloseable, workerCloseable } from './bullmqShutdownGuard.js';
import { ShutdownCoordinator } from './shutdownCoordinator.js';

const client = (status: string) => ({ status, disconnect: jest.fn(), connect: jest.fn().mockResolvedValue(undefined) });
const unresolved = new Promise<Redis>(() => undefined);
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

function makeWorker(main: unknown, blocking: unknown) {
  const close = jest.fn().mockResolvedValue(undefined);
  return { close, worker: { client: main, blockingConnection: { client: blocking }, close } as unknown as Worker };
}

describe('workerCloseable', () => {
  it('drains gracefully while Redis is ready — running jobs are not abandoned', async () => {
    const main = client('ready');
    const blocking = client('ready');
    const { worker, close } = makeWorker(Promise.resolve(main), Promise.resolve(blocking));

    await workerCloseable(worker, 'w').close();

    expect(close).toHaveBeenCalledWith();
    expect(main.disconnect).not.toHaveBeenCalled();
    expect(blocking.disconnect).not.toHaveBeenCalled();
  });

  it.each([
    ['main', 'reconnecting', 'ready'],
    ['blocking', 'ready', 'reconnecting'],
  ])('forces when the %s connection is down, ending both clients first', async (_which, mainStatus, blockingStatus) => {
    const main = client(mainStatus);
    const blocking = client(blockingStatus);
    const { worker, close } = makeWorker(Promise.resolve(main), Promise.resolve(blocking));

    await workerCloseable(worker, 'w').close();

    expect(main.disconnect).toHaveBeenCalled();
    expect(blocking.disconnect).toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(true);
  });

  it('forces when a connection was never established, without waiting for it', async () => {
    const { worker, close } = makeWorker(unresolved, unresolved);
    await workerCloseable(worker, 'w').close();
    expect(close).toHaveBeenCalledWith(true);
  });

  it('force() detaches close(), so a later hook does not wait on the overrunning job', async () => {
    const main = client('ready');
    const { worker, close } = makeWorker(Promise.resolve(main), Promise.resolve(client('ready')));
    close.mockReturnValue(new Promise(() => undefined));
    const closeable = workerCloseable(worker, 'w');
    void closeable.close();
    await flush();

    closeable.force();
    await flush();

    await expect(worker.close()).resolves.toBeUndefined();
    expect(main.disconnect).toHaveBeenCalled();
  });
});

describe('queueCloseable', () => {
  const makeQueue = (c: unknown) => {
    const close = jest.fn().mockResolvedValue(undefined);
    return { close, queue: { name: 'q', client: c, close } as unknown as Queue };
  };

  it('closes gracefully while Redis is ready', async () => {
    const c = client('ready');
    const { queue, close } = makeQueue(Promise.resolve(c));
    await queueCloseable(queue).close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(c.disconnect).not.toHaveBeenCalled();
  });

  it('ends the client first when Redis is down', async () => {
    const c = client('reconnecting');
    const { queue, close } = makeQueue(Promise.resolve(c));
    await queueCloseable(queue).close();
    expect(c.disconnect).toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe('bullmqQueueShutdownGuardProvider', () => {
  it("replaces every queue's own shutdown hook with the shared producer phase", async () => {
    const coordinator = new ShutdownCoordinator();
    const libraryHook = jest.fn();
    const queues = ['a', 'b'].map((name) => ({ name, client: Promise.resolve(client('ready')), close: jest.fn().mockResolvedValue(undefined), onApplicationShutdown: libraryHook as () => Promise<void> }));
    const provider = bullmqQueueShutdownGuardProvider(['a', 'b']) as unknown as { useFactory: (...args: unknown[]) => unknown };
    provider.useFactory(coordinator, ...queues);

    await queues[0].onApplicationShutdown();

    expect(libraryHook).not.toHaveBeenCalled();
    for (const q of queues) expect(q.close).toHaveBeenCalledTimes(1);
  });
});
