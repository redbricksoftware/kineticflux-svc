/**
 * `RunEventsConsumerService.onApplicationShutdown` must not be able to hang
 * `app.close()`.
 *
 * SHUTDOWN-DRAIN-HANG: `STREAM_REDIS_CLIENT` carries no `commandTimeout` (it
 * issues the BLOCKing `XREADGROUP` the read loop is built around, and the
 * reaper sweep's XCLAIM/XPENDING/XACK ride the same client) — correct for a
 * healthy connection, but it means a command stuck in the offline queue
 * during a Redis outage never settles: `maxRetriesPerRequest: null` is
 * exactly what stops ioredis ever flushing that queue with an error. Before
 * this fix, `await this.readLoop` inside `onApplicationShutdown` inherited
 * that same never-settling behaviour.
 *
 * Drives the REAL hook end-to-end: `onModuleInit` starts a genuine read loop
 * against a fake `xreadgroup` that never resolves — the down-Redis behaviour,
 * exactly — then `onApplicationShutdown` is raced against fake timers.
 */
import { jest as jestEsm } from '@jest/globals';
import type { Redis } from 'ioredis';
import { DRAIN_TIMEOUT_MS, RunEventsConsumerService } from './runEventsConsumer.service.js';

/** A read that never settles — the down-Redis behaviour, exactly. */
function makeNeverRespondingRedisMock(): jest.Mocked<Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack' | 'xadd' | 'xrange'>> {
  return {
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockImplementation(() => new Promise(() => undefined)),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
  };
}

// onModuleInit / onApplicationShutdown only touch `this.redis` + the logger;
// the other six constructor args are stored unused (see the sibling
// consumerEnabled spec), so empty stubs are sufficient.
function makeConsumer(redis: ReturnType<typeof makeNeverRespondingRedisMock>): RunEventsConsumerService {
  return new (RunEventsConsumerService as unknown as new (...args: unknown[]) => RunEventsConsumerService)(redis, {}, {}, {}, {}, {}, {});
}

describe('RunEventsConsumerService.onApplicationShutdown — bounded against a hung read loop', () => {
  let originalEnv: string | undefined;

  beforeAll(() => {
    originalEnv = process.env.RUN_EVENTS_CONSUMER_ENABLED;
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'true';
  });

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.RUN_EVENTS_CONSUMER_ENABLED;
    else process.env.RUN_EVENTS_CONSUMER_ENABLED = originalEnv;
  });

  afterEach(() => jest.useRealTimers());

  it('completes even when the read loop is stuck in a never-settling XREADGROUP', async () => {
    jest.useFakeTimers();
    try {
      const redis = makeNeverRespondingRedisMock();
      const consumer = makeConsumer(redis);
      await consumer.onModuleInit();

      let settled = false;
      const shutdown = consumer.onApplicationShutdown().then(() => {
        settled = true;
      });

      // Before the deadline: proves the test is exercising the pending path,
      // not a fast resolve that would make the assertion below vacuous.
      await jest.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await shutdown;

      expect(settled).toBe(true);
      expect(redis.xreadgroup).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('warns with a greppable marker when it gives up on the read loop', async () => {
    jest.useFakeTimers();
    const warn = jestEsm.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const redis = makeNeverRespondingRedisMock();
      const consumer = makeConsumer(redis);
      await consumer.onModuleInit();

      const shutdown = consumer.onApplicationShutdown();
      await jest.advanceTimersByTimeAsync(DRAIN_TIMEOUT_MS + 1);
      await shutdown;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_run_events_drain_timed_out'))).toBe(true);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('during an outage, ends the client so the parked read rejects and the drain is immediate', async () => {
    let rejectRead: (err: Error) => void = () => undefined;
    const redis = Object.assign(makeNeverRespondingRedisMock(), { status: 'reconnecting', connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn(() => rejectRead(new Error('Connection is closed.'))) });
    redis.xreadgroup.mockImplementation(() => new Promise((_resolve, reject) => (rejectRead = reject)));
    const consumer = makeConsumer(redis);
    await consumer.onModuleInit();

    const startedAt = Date.now();
    await consumer.onApplicationShutdown();

    expect(redis.disconnect).toHaveBeenCalled();
    // Also pins that the read loop skips its 1s error backoff once it is stopping.
    expect(Date.now() - startedAt).toBeLessThan(500);
  });

  it('still shuts down promptly when Redis answers normally', async () => {
    const redis: jest.Mocked<Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack' | 'xadd' | 'xrange'>> = {
      xgroup: jest.fn().mockResolvedValue('OK'),
      // null = no entries; the read loop keeps spinning harmlessly until `running` flips.
      xreadgroup: jest.fn().mockResolvedValue(null),
      xack: jest.fn().mockResolvedValue(1),
      xadd: jest.fn().mockResolvedValue('0-0'),
      xrange: jest.fn().mockResolvedValue([]),
    };
    const consumer = makeConsumer(redis);
    await consumer.onModuleInit();

    await expect(consumer.onApplicationShutdown()).resolves.toBeUndefined();
  });
});
