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
  const connection = { client: main, close: jest.fn().mockResolvedValue(undefined) };
  const blockingConnection = { client: blocking, close: jest.fn().mockResolvedValue(undefined) };
  return { close, connection, blockingConnection, worker: { getBackend: () => ({ connection, blockingConnection }), close } as unknown as Worker };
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

  it('forces when the main connection is down, ending both clients first', async () => {
    const main = client('reconnecting');
    const blocking = client('ready');
    const { worker, close } = makeWorker(Promise.resolve(main), Promise.resolve(blocking));

    await workerCloseable(worker, 'w').close();

    expect(main.disconnect).toHaveBeenCalled();
    expect(blocking.disconnect).toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith(true);
  });

  it('still drains gracefully when only the blocking connection is down, ending just that one', async () => {
    const main = client('ready');
    const blocking = client('reconnecting');
    const { worker, close } = makeWorker(Promise.resolve(main), Promise.resolve(blocking));

    await workerCloseable(worker, 'w').close();

    expect(main.disconnect).not.toHaveBeenCalled();
    expect(blocking.disconnect).toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith();
  });

  it('forces when a connection was never established, without waiting for it', async () => {
    const { worker, close } = makeWorker(unresolved, unresolved);
    await workerCloseable(worker, 'w').close();
    expect(close).toHaveBeenCalledWith(true);
  });

  it("the library's own hook, which comes first, neither closes the worker nor waits for it", async () => {
    const { worker, close } = makeWorker(unresolved, unresolved);
    close.mockReturnValue(new Promise(() => undefined));
    workerCloseable(worker, 'w');
    await expect(worker.close()).resolves.toBeUndefined();
    expect(close).not.toHaveBeenCalled();
  });

  it('force() ends the connections under an overrunning job', async () => {
    const main = client('ready');
    const { worker, close, connection, blockingConnection } = makeWorker(Promise.resolve(main), Promise.resolve(client('ready')));
    close.mockReturnValue(new Promise(() => undefined));
    const closeable = workerCloseable(worker, 'w');
    void closeable.close();
    await flush();

    closeable.force();
    await flush();

    expect(main.disconnect).toHaveBeenCalled();
    // Without this BullMQ spins forever once the abandoned job settles (see force()).
    expect(connection.close).toHaveBeenCalledWith(true);
    expect(blockingConnection.close).toHaveBeenCalledWith(true);
  });
});

describe('queueCloseable', () => {
  const makeQueue = (c: unknown) => {
    const close = jest.fn().mockResolvedValue(undefined);
    return { close, queue: { name: 'q', getBackend: () => ({ client: c }), close } as unknown as Queue };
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
    const queues = ['a', 'b'].map((name) => ({ name, getBackend: () => ({ client: Promise.resolve(client('ready')) }), close: jest.fn().mockResolvedValue(undefined), onApplicationShutdown: libraryHook as () => Promise<void> }));
    const provider = bullmqQueueShutdownGuardProvider(['a', 'b']) as unknown as { useFactory: (...args: unknown[]) => unknown };
    provider.useFactory(coordinator, ...queues);

    await queues[0].onApplicationShutdown();

    expect(libraryHook).not.toHaveBeenCalled();
    for (const q of queues) expect(q.close).toHaveBeenCalledTimes(1);
  });
});
