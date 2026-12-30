import type { RedisFanoutBus, FanoutHandler, FanoutSubscription } from '../../shared/eventing/redisFanoutBus.service.js';
import { notificationFanoutChannel } from '../../shared/eventing/fanout.constants.js';
import { MAX_STREAMS_PER_USER, NotificationSseService, type MessageEvent, type NotificationSseEvent } from './notificationSse.service.js';

const HEARTBEAT_MS = 30_000;
const USER_ID = 'user-1';

/**
 * Minimal in-process stand-in for {@link RedisFanoutBus}: records the handler
 * registered per channel so a test can drive a "published" frame into the
 * service exactly the way the real subscription would.
 */
function makeBus(): {
  bus: RedisFanoutBus;
  publish: (channel: string, payload: NotificationSseEvent) => void;
  subscribeCount: () => number;
  unsubscribeCount: () => number;
} {
  const handlers = new Map<string, Set<FanoutHandler<never>>>();
  let subscribes = 0;
  let unsubscribes = 0;

  const bus = {
    subscribe<T>(channel: string, handler: FanoutHandler<T>): FanoutSubscription {
      subscribes += 1;
      const set = handlers.get(channel) ?? new Set<FanoutHandler<never>>();
      set.add(handler);
      handlers.set(channel, set);
      return {
        ready: Promise.resolve(),
        unsubscribe: () => {
          unsubscribes += 1;
          set.delete(handler);
        },
      };
    },
  } as unknown as RedisFanoutBus;

  return {
    bus,
    publish: (channel, payload) => {
      for (const handler of handlers.get(channel) ?? []) (handler as unknown as FanoutHandler<NotificationSseEvent>)(payload);
    },
    subscribeCount: () => subscribes,
    unsubscribeCount: () => unsubscribes,
  };
}

/** Subscribes and collects every frame the stream emits, plus its teardown. */
function open(service: NotificationSseService, userId = USER_ID): { frames: MessageEvent[]; close: () => void } {
  const frames: MessageEvent[] = [];
  const sub = service.subscribe(userId).subscribe((frame) => frames.push(frame));
  return { frames, close: () => sub.unsubscribe() };
}

const heartbeats = (frames: MessageEvent[]): MessageEvent[] => frames.filter((f) => f.data === '');
const notifications = (frames: MessageEvent[]): MessageEvent[] => frames.filter((f) => f.data !== '');

describe('NotificationSseService — heartbeat lifetime (SVC-BUG-110)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('keeps emitting the 30s keepalive AFTER the user receives a notification', () => {
    // The regression: `takeUntil(entry.subject)` completed the heartbeat on the
    // user's FIRST notification, so an ACTIVE user's stream went silent and got
    // reaped by the proxy idle timeout. Delivering one notification then waiting
    // out two more heartbeat intervals is the exact shape that failed.
    const { bus, publish } = makeBus();
    const service = new NotificationSseService(bus);
    const { frames } = open(service);

    jest.advanceTimersByTime(HEARTBEAT_MS);
    expect(heartbeats(frames)).toHaveLength(1);

    publish(notificationFanoutChannel(USER_ID), { type: 'notification.created', notification: { id: 'n1' } });
    expect(notifications(frames)).toHaveLength(1);

    jest.advanceTimersByTime(HEARTBEAT_MS * 2);
    expect(heartbeats(frames)).toHaveLength(3);
  });

  it('keeps the keepalive alive on a SECOND connection for the same user after a notification', () => {
    // The Subject is shared per user, so the old bug killed the heartbeat on
    // EVERY open connection that user had, not just the one that was delivered to.
    const { bus, publish } = makeBus();
    const service = new NotificationSseService(bus);
    const first = open(service);
    const second = open(service);
    expect(service.localConnectionCount(USER_ID)).toBe(2);

    publish(notificationFanoutChannel(USER_ID), { type: 'notification.created', notification: { id: 'n1' } });
    jest.advanceTimersByTime(HEARTBEAT_MS);

    expect(heartbeats(first.frames)).toHaveLength(1);
    expect(heartbeats(second.frames)).toHaveLength(1);
  });

  it('stops the heartbeat interval when the connection is torn down (no leaked timer)', () => {
    const { bus } = makeBus();
    const service = new NotificationSseService(bus);
    const { frames, close } = open(service);

    jest.advanceTimersByTime(HEARTBEAT_MS);
    expect(heartbeats(frames)).toHaveLength(1);

    close();
    jest.advanceTimersByTime(HEARTBEAT_MS * 3);

    expect(heartbeats(frames)).toHaveLength(1);
    // Negative control on the assertion above: if teardown had NOT stopped the
    // interval, the pending-timer count would still be non-zero.
    expect(jest.getTimerCount()).toBe(0);
  });

  it('releases the bus subscription with the last connection and re-acquires for a new one', () => {
    const { bus, subscribeCount, unsubscribeCount } = makeBus();
    const service = new NotificationSseService(bus);

    const first = open(service);
    const second = open(service);
    expect(subscribeCount()).toBe(1);

    first.close();
    expect(unsubscribeCount()).toBe(0);
    expect(service.localConnectionCount(USER_ID)).toBe(1);

    second.close();
    expect(unsubscribeCount()).toBe(1);
    expect(service.localConnectionCount(USER_ID)).toBe(0);

    open(service);
    expect(subscribeCount()).toBe(2);
  });

  it('carries the event type INSIDE the data payload as well as on the envelope (SSE wire convention)', () => {
    const { bus, publish } = makeBus();
    const service = new NotificationSseService(bus);
    const { frames } = open(service);

    publish(notificationFanoutChannel(USER_ID), { type: 'notification.created', notification: { id: 'n1' } });

    const [frame] = notifications(frames);
    expect(frame.type).toBe('notification.created');
    expect((JSON.parse(frame.data) as { type: string }).type).toBe('notification.created');
  });

  it('delivers only to the channel of the requesting user', () => {
    const { bus, publish } = makeBus();
    const service = new NotificationSseService(bus);
    const { frames } = open(service, 'user-a');

    publish(notificationFanoutChannel('user-b'), { type: 'notification.created', notification: { id: 'n-other' } });

    expect(notifications(frames)).toHaveLength(0);
  });

  it('has a limit for the streams of one user, and none is lost to it', () => {
    const { bus } = makeBus();
    const service = new NotificationSseService(bus);
    const streams = Array.from({ length: MAX_STREAMS_PER_USER }, () => open(service));
    expect(() => service.subscribe(USER_ID)).toThrow(expect.objectContaining({ status: 429 }) as Error);
    open(service, 'another').close();
    streams[0].close();
    const again = open(service);
    for (const stream of [again, ...streams.slice(1)]) stream.close();
    expect(service.localConnectionCount(USER_ID)).toBe(0);
  });
});
