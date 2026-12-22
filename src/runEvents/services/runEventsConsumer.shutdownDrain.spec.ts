/**
 * `RunEventsConsumerService.onApplicationShutdown` must not be able to hang
 * `app.close()`.
 *
 * SHUTDOWN-DRAIN-HANG: `RUN_EVENTS_CONSUMER_REDIS_CLIENT` carries no `commandTimeout` (it
 * issues the BLOCKing `XREADGROUP` the read loop is built around, and the
 * reaper sweep's XCLAIM/XPENDING/XACK ride the same client) — correct for a
 * healthy connection, but it means a command stuck in the offline queue
 * during a Redis outage never settles: `maxRetriesPerRequest: null` is
 * exactly what stops ioredis ever flushing that queue with an error. So the
 * drain waits only for work that can still finish, and ending the client
 * (`abandonDrain`, which ShutdownCoordinator calls at its deadline) must release
 * whatever is left.
 *
 * Drives the REAL hook end-to-end: `onModuleInit` starts a genuine read loop
 * against a fake `xreadgroup` that settles only when the client is disconnected,
 * as ioredis does.
 */
import type { Redis } from 'ioredis';
import { RunEventsConsumerService } from './runEventsConsumer.service.js';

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

  /** Like ioredis: a parked read rejects when its client is ended, and not before. */
  function makeParkedRedis(status: string) {
    let rejectRead: (err: Error) => void = () => undefined;
    const redis = Object.assign(makeNeverRespondingRedisMock(), { status, connect: jest.fn().mockResolvedValue(undefined), disconnect: jest.fn(() => rejectRead(new Error('Connection is closed.'))) });
    redis.xreadgroup.mockImplementation(() => new Promise((_resolve, reject) => (rejectRead = reject)));
    return redis;
  }

  it('Redis healthy: waits for the read in flight, until abandonDrain() releases it', async () => {
    const redis = makeParkedRedis('ready');
    const consumer = makeConsumer(redis);
    await consumer.onModuleInit();

    let settled = false;
    const shutdown = consumer.onApplicationShutdown().then(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(settled).toBe(false);
    expect(redis.disconnect).not.toHaveBeenCalled();

    consumer.abandonDrain();
    await shutdown;
    expect(redis.xreadgroup).toHaveBeenCalledTimes(1);
  });

  it('during an outage, ends the client so the parked read rejects and the drain is immediate', async () => {
    const redis = makeParkedRedis('reconnecting');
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
