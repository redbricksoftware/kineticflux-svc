/**
 * Feature-flag tests for RUN_EVENTS_CONSUMER_ENABLED.
 *
 * Default ON: onModuleInit creates the consumer group and starts the
 * XREADGROUP read loop. Explicit `false`/`0`: onModuleInit returns early —
 * no group is created and no read loop runs, so the replica/test never drains
 * the shared run-events stream (see runEventsConsumer.service for why this
 * matters to route-level e2e suites like budget.e2e).
 *
 * The flag is read at call time so a suite can flip process.env before booting.
 */
import type { Redis } from 'ioredis';
import { RunEventsConsumerService } from './runEventsConsumer.service.js';

function makeRedisMock(): jest.Mocked<Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack' | 'xadd' | 'xrange'>> {
  return {
    // null = no entries; keeps the read loop spinning harmlessly until shutdown.
    xgroup: jest.fn().mockResolvedValue('OK'),
    xreadgroup: jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
    xadd: jest.fn().mockResolvedValue('0-0'),
    xrange: jest.fn().mockResolvedValue([]),
  };
}

// onModuleInit / onApplicationShutdown only touch `this.redis` + the logger; the
// other five constructor args are stored unused, so empty stubs are sufficient.
function makeConsumer(redis: ReturnType<typeof makeRedisMock>): RunEventsConsumerService {
  return new (RunEventsConsumerService as unknown as new (...args: unknown[]) => RunEventsConsumerService)(redis, {}, {}, {}, {}, {});
}

describe('RUN_EVENTS_CONSUMER_ENABLED feature flag', () => {
  let originalEnv: string | undefined;
  let redis: ReturnType<typeof makeRedisMock>;
  let consumer: RunEventsConsumerService;

  beforeAll(() => {
    originalEnv = process.env.RUN_EVENTS_CONSUMER_ENABLED;
  });

  afterAll(() => {
    if (originalEnv === undefined) delete process.env.RUN_EVENTS_CONSUMER_ENABLED;
    else process.env.RUN_EVENTS_CONSUMER_ENABLED = originalEnv;
  });

  beforeEach(() => {
    redis = makeRedisMock();
    consumer = makeConsumer(redis);
  });

  afterEach(async () => {
    // Stop any read loop a test started so it can't leak into the next test.
    await consumer.onApplicationShutdown();
    jest.clearAllMocks();
  });

  it('when false, does NOT create the consumer group or start the read loop', async () => {
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'false';

    await consumer.onModuleInit();

    expect(redis.xgroup).not.toHaveBeenCalled();
    expect(redis.xreadgroup).not.toHaveBeenCalled();
  });

  it('when set to "0", also disables the consumer', async () => {
    process.env.RUN_EVENTS_CONSUMER_ENABLED = '0';

    await consumer.onModuleInit();

    expect(redis.xgroup).not.toHaveBeenCalled();
    expect(redis.xreadgroup).not.toHaveBeenCalled();
  });

  it('defaults to ON when unset — creates the consumer group', async () => {
    delete process.env.RUN_EVENTS_CONSUMER_ENABLED;

    await consumer.onModuleInit();

    // ensureGroupExists ran → the read loop is live (xreadgroup will fire).
    expect(redis.xgroup).toHaveBeenCalledWith('CREATE', expect.any(String), expect.any(String), '$', 'MKSTREAM');
  });

  it('treats "true" (explicit) as ON', async () => {
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'true';

    await consumer.onModuleInit();

    expect(redis.xgroup).toHaveBeenCalled();
  });
});
