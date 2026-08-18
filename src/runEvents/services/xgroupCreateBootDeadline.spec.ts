/**
 * RES-SVC-2 — the boot-time `XGROUP CREATE` in both stream consumers is bounded.
 *
 * Why this matters more than it looks: Nest runs `onModuleInit` inside
 * `app.init()`, which `listen()` calls BEFORE binding the port. `STREAM_REDIS_CLIENT`
 * carries `maxRetriesPerRequest: null` + the default offline queue and (correctly,
 * because its read loop issues a BLOCKing XREADGROUP) no `commandTimeout`, so with
 * Redis unreachable an XGROUP CREATE on it never settles. Unbounded, that means svc
 * never serves, never logs a fatal, and gets restart-looped with no diagnostic.
 *
 * Bounding it is only safe because BOTH loops self-heal NOGROUP on their first tick
 * (`runEventsConsumer.runReadLoop`, `StreamToPubSubBridge.poll`) — so the cost of
 * skipping the boot-time create is one recovery lap, not a dead pipeline.
 */
import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RunEventsConsumerService } from './runEventsConsumer.service.js';
import { StreamToPubSubBridge } from './streamToPubSubBridge.service.js';
import { XGROUP_CREATE_TIMEOUT_MS } from '../runEvents.constants.js';

jest.mock('@opentelemetry/api', () => ({
  metrics: {
    getMeter: jest.fn().mockReturnValue({
      createCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createObservableGauge: jest.fn().mockReturnValue({ addCallback: jest.fn() }),
      createUpDownCounter: jest.fn().mockReturnValue({ add: jest.fn() }),
      createHistogram: jest.fn().mockReturnValue({ record: jest.fn() }),
    }),
  },
}));

const NEVER = (): Promise<never> => new Promise<never>(() => {});

/**
 * `readLoop: 'parked'` makes `xreadgroup` never settle — the real behaviour when
 * Redis is down, and it keeps the background loop from spinning the microtask
 * queue. The trade-off is that `RunEventsConsumerService.onApplicationShutdown`
 * AWAITS that loop, so a parked test must not await shutdown (each test builds a
 * fresh service, so setting `running = false` synchronously is enough isolation).
 * `'idle'` resolves null instead, which lets the loop observe `running = false`
 * and exit, so those tests can await shutdown normally.
 */
function makeRedis(xgroup: jest.Mock, readLoop: 'parked' | 'idle' = 'idle'): jest.Mocked<Pick<Redis, 'xgroup' | 'xreadgroup' | 'xack'>> {
  return {
    xgroup,
    xreadgroup: readLoop === 'parked' ? jest.fn().mockImplementation(NEVER) : jest.fn().mockResolvedValue(null),
    xack: jest.fn().mockResolvedValue(1),
  };
}

function makeConsumer(redis: unknown): RunEventsConsumerService {
  // onModuleInit touches only `this.redis` + the logger; the other constructor
  // args are stored unused (same shortcut as runEventsConsumer.consumerEnabled.spec).
  return new (RunEventsConsumerService as unknown as new (...args: unknown[]) => RunEventsConsumerService)(redis, {}, {}, {}, {}, {});
}

describe('RES-SVC-2: boot-time XGROUP CREATE is bounded', () => {
  let warn: jest.SpyInstance;
  let savedFlag: string | undefined;

  beforeAll(() => {
    savedFlag = process.env.RUN_EVENTS_CONSUMER_ENABLED;
  });

  afterAll(() => {
    if (savedFlag === undefined) delete process.env.RUN_EVENTS_CONSUMER_ENABLED;
    else process.env.RUN_EVENTS_CONSUMER_ENABLED = savedFlag;
  });

  beforeEach(() => {
    delete process.env.RUN_EVENTS_CONSUMER_ENABLED; // default ON
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    jest.useRealTimers();
  });

  describe('RunEventsConsumerService', () => {
    it('resolves onModuleInit instead of hanging when XGROUP CREATE never settles', async () => {
      jest.useFakeTimers();
      const redis = makeRedis(jest.fn().mockImplementation(NEVER), 'parked');
      const consumer = makeConsumer(redis);

      const init = consumer.onModuleInit();
      let settled = false;
      void init.then(() => (settled = true));

      // Before the deadline it is still waiting — this is the half that proves
      // the test would actually catch a regression to an unbounded await.
      await jest.advanceTimersByTimeAsync(XGROUP_CREATE_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await expect(init).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith('kf_xgroup_create_timed_out', expect.objectContaining({ timeoutMs: XGROUP_CREATE_TIMEOUT_MS }));

      // Parked read loop — see makeRedis: stop it without awaiting.
      void consumer.onApplicationShutdown();
    });

    it('starts the read loop anyway, so the NOGROUP self-heal can run', async () => {
      jest.useFakeTimers();
      const redis = makeRedis(jest.fn().mockImplementation(NEVER), 'parked');
      const consumer = makeConsumer(redis);

      const init = consumer.onModuleInit();
      await jest.advanceTimersByTimeAsync(XGROUP_CREATE_TIMEOUT_MS + 1);
      await init;

      expect(redis.xreadgroup).toHaveBeenCalled();

      void consumer.onApplicationShutdown();
    });

    it('does not warn on the happy path', async () => {
      const redis = makeRedis(jest.fn().mockResolvedValue('OK'));
      const consumer = makeConsumer(redis);

      await consumer.onModuleInit();

      expect(redis.xgroup).toHaveBeenCalledWith('CREATE', expect.any(String), expect.any(String), '$', 'MKSTREAM');
      expect(warn).not.toHaveBeenCalledWith('kf_xgroup_create_timed_out', expect.anything());

      await consumer.onApplicationShutdown();
    });

    it('still throws a real Redis error that lands before the deadline (boot must fail loudly)', async () => {
      const redis = makeRedis(jest.fn().mockRejectedValue(new Error('WRONGTYPE Operation against a key holding the wrong kind of value')));
      const consumer = makeConsumer(redis);

      await expect(consumer.onModuleInit()).rejects.toThrow('WRONGTYPE');

      await consumer.onApplicationShutdown();
    });

    it('still swallows BUSYGROUP (normal restart)', async () => {
      const redis = makeRedis(jest.fn().mockRejectedValue(new Error('BUSYGROUP Consumer Group name already exists')));
      const consumer = makeConsumer(redis);

      await expect(consumer.onModuleInit()).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalledWith('kf_xgroup_create_timed_out', expect.anything());

      await consumer.onApplicationShutdown();
    });
  });

  describe('StreamToPubSubBridge', () => {
    const makeBridge = (redis: unknown): StreamToPubSubBridge => new StreamToPubSubBridge(redis as Redis, { publish: jest.fn().mockResolvedValue(1) } as unknown as Redis);

    it('resolves onModuleInit instead of hanging when XGROUP CREATE never settles', async () => {
      jest.useFakeTimers();
      const redis = makeRedis(jest.fn().mockImplementation(NEVER), 'parked');
      const bridge = makeBridge(redis);

      const init = bridge.onModuleInit();
      let settled = false;
      void init.then(() => (settled = true));

      await jest.advanceTimersByTimeAsync(XGROUP_CREATE_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await expect(init).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith('kf_xgroup_create_timed_out', expect.objectContaining({ timeoutMs: XGROUP_CREATE_TIMEOUT_MS }));

      bridge.onModuleDestroy();
    });

    it('does not warn on the happy path', async () => {
      const redis = makeRedis(jest.fn().mockResolvedValue('OK'));
      const bridge = makeBridge(redis);

      await bridge.onModuleInit();

      expect(redis.xgroup).toHaveBeenCalledWith('CREATE', 'kf:run-events', 'sse-bridge', '$', 'MKSTREAM');
      expect(warn).not.toHaveBeenCalledWith('kf_xgroup_create_timed_out', expect.anything());

      bridge.onModuleDestroy();
    });

    it('still throws a real Redis error that lands before the deadline', async () => {
      const redis = makeRedis(jest.fn().mockRejectedValue(new Error('WRONGTYPE Operation against a key holding the wrong kind of value')));
      const bridge = makeBridge(redis);

      await expect(bridge.onModuleInit()).rejects.toThrow('WRONGTYPE');

      bridge.onModuleDestroy();
    });
  });
});
