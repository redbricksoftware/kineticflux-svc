/**
 * `forceDisconnectQueue` / `forceCloseWorker` must not be able to hang
 * `app.close()`.
 *
 * SHUTDOWN-DRAIN-HANG: `@nestjs/bullmq` attaches its own `onApplicationShutdown`
 * to every Queue (and a `BullExplorer` closes every Worker) that calls the
 * library's default, UNFORCED `close()` — which, once a connection has been
 * `'ready'`, awaits `redis.quit()` on a client that (correctly) carries
 * `maxRetriesPerRequest: null` and no `commandTimeout`. If this pod issued any
 * command while Redis was already down, that `quit()` never settles.
 *
 * These specs drive the never-settling path directly against fakes — the
 * production classes (`Queue`, `Worker`) are heavyweight and require a live
 * Redis to even construct, so the fakes stand in for "disconnect()/close()
 * hung against a dead Redis" exactly the way `Queue`/`Worker`'s own dead-Redis
 * behaviour would look from a caller's perspective.
 */
import { jest as jestEsm } from '@jest/globals';
import type { Queue, Worker } from 'bullmq';
import { forceDisconnectQueue, forceCloseWorker } from './bullmqShutdownGuard.js';

function fakeQueue(disconnect: () => Promise<void>): Queue {
  return { name: 'fake-queue', disconnect } as unknown as Queue;
}

function fakeWorker(close: (force?: boolean) => Promise<void>): Worker {
  return { close } as unknown as Worker;
}

describe('forceDisconnectQueue — bounded against a hung disconnect()', () => {
  afterEach(() => jest.useRealTimers());

  it('resolves once disconnect() settles, before the deadline', async () => {
    const queue = fakeQueue(() => Promise.resolve());
    await expect(forceDisconnectQueue(queue)).resolves.toBeUndefined();
  });

  it('does not hang when disconnect() never settles — resolves at the deadline', async () => {
    jest.useFakeTimers();
    const queue = fakeQueue(() => new Promise<void>(() => undefined));

    let settled = false;
    const p = forceDisconnectQueue(queue).then(() => {
      settled = true;
    });

    // Before the deadline: proves the test is exercising the pending path,
    // not a fast resolve that would make the assertion below vacuous.
    await jest.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toBe(true);
  });

  it('warns with a greppable marker when the deadline is hit', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const queue = fakeQueue(() => new Promise<void>(() => undefined));
      const p = forceDisconnectQueue(queue);
      await jest.advanceTimersByTimeAsync(5_001);
      await p;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_queue_shutdown_timed_out'))).toBe(true);
      expect(messages.some((m) => m.includes('fake-queue'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not throw when disconnect() rejects — logs and returns', async () => {
    const queue = fakeQueue(() => Promise.reject(new Error('boom')));
    await expect(forceDisconnectQueue(queue)).resolves.toBeUndefined();
  });
});

describe('forceCloseWorker — bounded against a hung close(true)', () => {
  afterEach(() => jest.useRealTimers());

  it('resolves once close() settles, before the deadline', async () => {
    const worker = fakeWorker(() => Promise.resolve());
    await expect(forceCloseWorker(worker, 'trigger-poll')).resolves.toBeUndefined();
  });

  it('always calls close with force=true — never the unforced (hangable) path', async () => {
    const seen: Array<boolean | undefined> = [];
    const worker = fakeWorker((force) => {
      seen.push(force);
      return Promise.resolve();
    });
    await forceCloseWorker(worker, 'usage-retry');
    expect(seen).toEqual([true]);
  });

  it('does not hang when close() never settles — resolves at the deadline', async () => {
    jest.useFakeTimers();
    const worker = fakeWorker(() => new Promise<void>(() => undefined));

    let settled = false;
    const p = forceCloseWorker(worker, 'webhooks-delivery').then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(4_999);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toBe(true);
  });

  it('warns with a greppable marker naming the worker when the deadline is hit', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const worker = fakeWorker(() => new Promise<void>(() => undefined));
      const p = forceCloseWorker(worker, 'trigger-poll');
      await jest.advanceTimersByTimeAsync(5_001);
      await p;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_worker_shutdown_timed_out'))).toBe(true);
      expect(messages.some((m) => m.includes('trigger-poll'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not throw when close() rejects — logs and returns', async () => {
    const worker = fakeWorker(() => Promise.reject(new Error('boom')));
    await expect(forceCloseWorker(worker, 'usage-retry')).resolves.toBeUndefined();
  });
});
