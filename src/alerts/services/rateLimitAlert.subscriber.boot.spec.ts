/**
 * `RateLimitAlertSubscriberService.onModuleInit` must not be able to hang boot.
 *
 * The hook runs inside `app.init()`, so an await that never settles here means
 * the HTTP port is never bound — svc does not start, and logs nothing to say
 * why. That await genuinely never settled against a down Redis: a
 * subscribe-mode client correctly carries no `commandTimeout` (it has to be
 * able to block), and `maxRetriesPerRequest: null` means ioredis never flushes
 * the offline queue with an error, so the command just sits there and the
 * `catch` around it is dead code.
 *
 * The sibling spec (`rateLimitAlert.subscriber.service.spec.ts`) deliberately
 * tests `handleMessage` only, because it cannot substitute the ioredis client.
 * This one mocks the client FACTORY, which is what makes `onModuleInit`
 * reachable at all.
 */
import { jest as jestEsm } from '@jest/globals';
import type { AlertService } from './alerts.service.js';

/** A subscribe that never settles — the down-Redis behaviour, exactly. */
let subscribeNeverSettles = true;
const subscribeCalls: string[] = [];

class FakeSubscriber {
  on(): this {
    return this;
  }
  subscribe(channel: string): Promise<void> {
    subscribeCalls.push(channel);
    return subscribeNeverSettles ? new Promise<void>(() => undefined) : Promise.resolve();
  }
  quit(): Promise<string> {
    return Promise.resolve('OK');
  }
}

jestEsm.unstable_mockModule('../../shared/redisClientFactory.js', () => ({
  makeRedisClient: () => new FakeSubscriber(),
  WITHOUT_COMMAND_TIMEOUT: {},
}));

const { RateLimitAlertSubscriberService, RATE_LIMIT_ALERT_CHANNEL, SUBSCRIBE_TIMEOUT_MS } = await import('./rateLimitAlert.subscriber.service.js');

function build(): InstanceType<typeof RateLimitAlertSubscriberService> {
  const alerts = { create: jestEsm.fn() } as unknown as AlertService;
  return new RateLimitAlertSubscriberService(alerts);
}

describe('RateLimitAlertSubscriberService — boot cannot hang on Redis', () => {
  beforeEach(() => {
    subscribeCalls.length = 0;
    subscribeNeverSettles = true;
  });

  it('completes onModuleInit even when SUBSCRIBE never settles', async () => {
    jest.useFakeTimers();
    try {
      const service = build();
      let settled = false;
      const init = service.onModuleInit().then(() => {
        settled = true;
      });

      // Before the deadline the hook is still waiting — proving the test is
      // actually exercising the pending-subscribe path and not a fast resolve.
      await jest.advanceTimersByTimeAsync(SUBSCRIBE_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await jest.advanceTimersByTimeAsync(2);
      await init;

      expect(settled).toBe(true);
      expect(subscribeCalls).toEqual([RATE_LIMIT_ALERT_CHANNEL]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('warns with a greppable marker when it gives up on the subscribe', async () => {
    jest.useFakeTimers();
    const warn = jest.spyOn(await import('@nestjs/common').then((m) => m.Logger.prototype), 'warn').mockImplementation(() => undefined);
    try {
      const init = build().onModuleInit();
      await jest.advanceTimersByTimeAsync(SUBSCRIBE_TIMEOUT_MS + 1);
      await init;

      const messages = warn.mock.calls.map((c) => String(c[0]));
      expect(messages.some((m) => m.includes('kf_rate_limit_alert_subscribe_timed_out'))).toBe(true);
    } finally {
      warn.mockRestore();
      jest.useRealTimers();
    }
  });

  it('still subscribes normally when Redis answers', async () => {
    subscribeNeverSettles = false;
    const service = build();

    await service.onModuleInit();

    expect(subscribeCalls).toEqual([RATE_LIMIT_ALERT_CHANNEL]);
  });

  it('stays idempotent — a second onModuleInit does not resubscribe', async () => {
    subscribeNeverSettles = false;
    const service = build();

    await service.onModuleInit();
    await service.onModuleInit();

    expect(subscribeCalls).toEqual([RATE_LIMIT_ALERT_CHANNEL]);
  });
});
