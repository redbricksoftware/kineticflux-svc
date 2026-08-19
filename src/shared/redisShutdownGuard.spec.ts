/**
 * `boundedQuit` must not be able to hang `app.close()`.
 *
 * SHUTDOWN-DRAIN-HANG: `redis.quit()` only takes ioredis's immediate-disconnect
 * fast path when the client's offline queue is already empty. A client that
 * carries no `commandTimeout` (a SUBSCRIBE client, a fanout publisher sharing
 * that factory) can have `quit()` queue up behind a command still stuck there
 * from earlier in the outage and never settle — `maxRetriesPerRequest: null`
 * is exactly what stops ioredis ever flushing that queue with an error.
 *
 * Drives the never-settling path against a fake client — a real ioredis
 * instance needs a live connection to reproduce this deterministically.
 */
import { jest as jestEsm } from '@jest/globals';
import type { Redis } from 'ioredis';
import { boundedQuit } from './redisShutdownGuard.js';

function fakeRedis(quit: () => Promise<'OK'>): Redis {
  return { quit } as unknown as Redis;
}

describe('boundedQuit', () => {
  afterEach(() => jest.useRealTimers());

  it('resolves once quit() settles, before the deadline', async () => {
    const client = fakeRedis(() => Promise.resolve('OK'));
    await expect(boundedQuit(client, 'TEST_CLIENT')).resolves.toBeUndefined();
  });

  it('does not hang when quit() never settles — resolves at the deadline', async () => {
    jest.useFakeTimers();
    const client = fakeRedis(() => new Promise<'OK'>(() => undefined));

    let settled = false;
    const p = boundedQuit(client, 'TEST_CLIENT').then(() => {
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

  it('honors a custom timeout', async () => {
    jest.useFakeTimers();
    const client = fakeRedis(() => new Promise<'OK'>(() => undefined));

    let settled = false;
    const p = boundedQuit(client, 'TEST_CLIENT', 200).then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(199);
    expect(settled).toBe(false);

    await jest.advanceTimersByTimeAsync(2);
    await p;
    expect(settled).toBe(true);
  });

  it('warns with a greppable marker naming the client when the deadline is hit', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const client = fakeRedis(() => new Promise<'OK'>(() => undefined));
      const p = boundedQuit(client, 'SHARED_REDIS_CLIENT');
      await jest.advanceTimersByTimeAsync(5_001);
      await p;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_redis_quit_timed_out'))).toBe(true);
      expect(messages.some((m) => m.includes('SHARED_REDIS_CLIENT'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not throw when quit() rejects BEFORE the deadline — logs and returns', async () => {
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const client = fakeRedis(() => Promise.reject(new Error('ECONNRESET')));
      await expect(boundedQuit(client, 'TEST_CLIENT')).resolves.toBeUndefined();

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_redis_quit_error'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
