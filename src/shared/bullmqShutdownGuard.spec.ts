/**
 * `forceDisconnectQueue` / `forceCloseWorker` must reach the RAW ioredis
 * client and call its synchronous `disconnect()` — not bullmq's own
 * `Queue#disconnect()` / `Worker#close()`, which a real chaos run proved hang
 * indefinitely against a Redis mid-reconnect-backoff (see the module doc for
 * the full trace: `AbstractConnector.disconnect()` is a no-op when there is no
 * active stream, so bullmq's `await disconnecting` — waiting on an `'end'`
 * event — never settles).
 *
 * These specs drive fakes shaped like bullmq's `Queue`/`Worker` — a `client`
 * getter resolving to the raw ioredis instance (mirroring `QueueBase#client`),
 * plus `blockingConnection.client` for the Worker case (bullmq's private
 * second connection) — rather than the real classes, which need a live Redis
 * to construct.
 */
import { jest as jestEsm } from '@jest/globals';
import type { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { forceDisconnectQueue, forceCloseWorker, RAW_DISCONNECT_TIMEOUT_MS } from './bullmqShutdownGuard.js';

function fakeRedisClient(disconnect: () => void): Redis {
  return { disconnect } as unknown as Redis;
}

function fakeQueue(clientPromise: Promise<unknown>): Queue {
  return { name: 'fake-queue', client: clientPromise } as unknown as Queue;
}

/**
 * Returns the fake `Worker` AND its `close` mock as a SEPARATE reference —
 * asserting via `worker.close` directly trips `@typescript-eslint/unbound-method`
 * (the property access is typed against bullmq's real `Worker.close`, which
 * has `this` semantics, even though the runtime value is a plain jest mock).
 */
function fakeWorker(mainClientPromise: Promise<unknown>, blockingClientPromise: Promise<unknown> | undefined) {
  const closeMock = jestEsm.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const worker = {
    client: mainClientPromise,
    blockingConnection: blockingClientPromise === undefined ? undefined : { client: blockingClientPromise },
    close: closeMock,
  } as unknown as Worker;
  return { worker, closeMock };
}

describe('forceDisconnectQueue', () => {
  afterEach(() => jest.useRealTimers());

  it('calls disconnect() on the resolved raw client', async () => {
    const disconnect = jest.fn();
    await forceDisconnectQueue(fakeQueue(Promise.resolve(fakeRedisClient(disconnect))));
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not hang when the client promise never resolves — gives up at the deadline', async () => {
    jest.useFakeTimers();
    try {
      let settled = false;
      const p = forceDisconnectQueue(fakeQueue(new Promise(() => undefined))).then(() => {
        settled = true;
      });

      // Before the deadline: proves the test is exercising the pending path.
      await jest.advanceTimersByTimeAsync(RAW_DISCONNECT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await p;
      expect(settled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('warns with a greppable marker naming the queue when the client never resolves', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const p = forceDisconnectQueue(fakeQueue(new Promise(() => undefined)));
      await jest.advanceTimersByTimeAsync(RAW_DISCONNECT_TIMEOUT_MS + 1);
      await p;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_queue_shutdown_client_unresolved'))).toBe(true);
      expect(messages.some((m) => m.includes('fake-queue'))).toBe(true);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('does not throw when disconnect() itself throws', async () => {
    const client = fakeRedisClient(() => {
      throw new Error('boom');
    });
    await expect(forceDisconnectQueue(fakeQueue(Promise.resolve(client)))).resolves.toBeUndefined();
  });
});

describe('forceCloseWorker', () => {
  afterEach(() => jest.useRealTimers());

  it('calls disconnect() on BOTH the main and blocking raw clients', async () => {
    const mainDisconnect = jest.fn();
    const blockingDisconnect = jest.fn();
    const { worker, closeMock } = fakeWorker(Promise.resolve(fakeRedisClient(mainDisconnect)), Promise.resolve(fakeRedisClient(blockingDisconnect)));

    await forceCloseWorker(worker, 'trigger-poll');

    expect(mainDisconnect).toHaveBeenCalledTimes(1);
    expect(blockingDisconnect).toHaveBeenCalledTimes(1);
    // The library's own (hangable) close() must NOT be the path taken.
    expect(closeMock).not.toHaveBeenCalled();
  });

  it('does not hang when a client promise never resolves — gives up at the deadline', async () => {
    jest.useFakeTimers();
    try {
      const { worker } = fakeWorker(new Promise(() => undefined), Promise.resolve(fakeRedisClient(() => undefined)));

      let settled = false;
      const p = forceCloseWorker(worker, 'usage-retry').then(() => {
        settled = true;
      });

      await jest.advanceTimersByTimeAsync(RAW_DISCONNECT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await p;
      expect(settled).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('falls back to worker.close(true), bounded, when blockingConnection is not found', async () => {
    const { worker, closeMock } = fakeWorker(Promise.resolve(fakeRedisClient(() => undefined)), undefined);

    await forceCloseWorker(worker, 'webhooks-delivery');

    expect(closeMock).toHaveBeenCalledWith(true);
  });

  it('warns with a greppable marker naming the worker when a client never resolves', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const { worker } = fakeWorker(new Promise(() => undefined), Promise.resolve(fakeRedisClient(() => undefined)));
      const p = forceCloseWorker(worker, 'trigger-poll');
      await jest.advanceTimersByTimeAsync(RAW_DISCONNECT_TIMEOUT_MS + 1);
      await p;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_worker_shutdown_client_unresolved'))).toBe(true);
      expect(messages.some((m) => m.includes('trigger-poll'))).toBe(true);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('does not throw when disconnect() itself throws on either connection', async () => {
    const throwing = fakeRedisClient(() => {
      throw new Error('boom');
    });
    const { worker } = fakeWorker(Promise.resolve(throwing), Promise.resolve(throwing));
    await expect(forceCloseWorker(worker, 'usage-retry')).resolves.toBeUndefined();
  });
});
