/**
 * Unit tests for the bus's BOOKKEEPING — refcounting, dispatch routing,
 * envelope handling, and the never-throw contract.
 *
 * These mock ioredis, so they deliberately do NOT prove the pub/sub wire works:
 * a mocked `publish`/`subscribe` pair would hide exactly the class of bug the
 * bus exists to prevent (publisher and subscriber landing on different
 * instances, subscribe-mode command restrictions, reconnect resubscription).
 * That coverage lives in `redisFanoutBus.int-spec.ts` against a real Redis.
 */
import type { Redis } from 'ioredis';
import { RedisFanoutBus } from './redisFanoutBus.service.js';
import { FANOUT_MAX_PAYLOAD_BYTES } from './fanout.constants.js';

interface FakeRedis {
  client: Redis;
  published: Array<{ channel: string; body: string }>;
  subscribed: string[];
  unsubscribed: string[];
  /** Feed a raw frame in as if Redis delivered it. */
  deliver(channel: string, raw: string): void;
  /** Deliver a well-formed envelope for `payload`. */
  deliverPayload(channel: string, payload: unknown): void;
  failPublish?: Error;
  failSubscribe?: Error;
}

function makeFakeRedis(): FakeRedis {
  let onMessage: ((channel: string, raw: string) => void) | undefined;
  const fake: FakeRedis = {
    published: [],
    subscribed: [],
    unsubscribed: [],
    deliver: (channel, raw) => onMessage?.(channel, raw),
    deliverPayload: (channel, payload) => onMessage?.(channel, JSON.stringify({ v: 1, d: payload })),
    client: undefined as unknown as Redis,
  };
  fake.client = {
    on: (event: string, cb: (channel: string, raw: string) => void) => {
      if (event === 'message') onMessage = cb;
    },
    publish: (channel: string, body: string) => {
      if (fake.failPublish) return Promise.reject(fake.failPublish);
      fake.published.push({ channel, body });
      return Promise.resolve(1);
    },
    subscribe: (channel: string) => {
      if (fake.failSubscribe) return Promise.reject(fake.failSubscribe);
      fake.subscribed.push(channel);
      return Promise.resolve(1);
    },
    unsubscribe: (channel: string) => {
      fake.unsubscribed.push(channel);
      return Promise.resolve(1);
    },
    quit: () => Promise.resolve('OK'),
    disconnect: () => undefined,
  } as unknown as Redis;
  return fake;
}

function build() {
  const pub = makeFakeRedis();
  const sub = makeFakeRedis();
  const bus = new RedisFanoutBus(pub.client, sub.client);
  return { bus, pub, sub };
}

describe('RedisFanoutBus — publish', () => {
  it('publishes a versioned envelope wrapping the payload', async () => {
    const { bus, pub } = build();
    await bus.publish('kf:test:a', { hello: 'world' });

    expect(pub.published).toHaveLength(1);
    expect(pub.published[0].channel).toBe('kf:test:a');
    expect(JSON.parse(pub.published[0].body)).toEqual({ v: 1, d: { hello: 'world' } });
  });

  it('NEVER throws when Redis rejects — the producing mutation is already committed', async () => {
    const { bus, pub } = build();
    pub.failPublish = new Error('ECONNREFUSED');
    await expect(bus.publish('kf:test:a', { hello: 'world' })).resolves.toBeUndefined();
  });

  it('drops an unserializable payload instead of throwing', async () => {
    const { bus, pub } = build();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(bus.publish('kf:test:a', circular)).resolves.toBeUndefined();
    expect(pub.published).toHaveLength(0);
  });

  it('drops a payload over the size cap rather than fanning it into every pod', async () => {
    const { bus, pub } = build();
    await bus.publish('kf:test:a', { blob: 'x'.repeat(FANOUT_MAX_PAYLOAD_BYTES + 1) });
    expect(pub.published).toHaveLength(0);
  });

  it('publishes on the publish connection, never the subscribe-mode one', async () => {
    const { bus, pub, sub } = build();
    await bus.publish('kf:test:a', { hello: 'world' });
    expect(pub.published).toHaveLength(1);
    expect(sub.published).toHaveLength(0);
  });
});

describe('RedisFanoutBus — subscribe/dispatch', () => {
  it('SUBSCRIBEs once and routes delivered payloads to the handler', async () => {
    const { bus, sub } = build();
    const seen: unknown[] = [];
    const s = bus.subscribe('kf:test:a', (p) => seen.push(p));
    await s.ready;

    expect(sub.subscribed).toEqual(['kf:test:a']);
    sub.deliverPayload('kf:test:a', { n: 1 });
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('does not deliver a channel to a handler registered on a different channel', async () => {
    const { bus, sub } = build();
    const a: unknown[] = [];
    const b: unknown[] = [];
    await bus.subscribe('kf:test:a', (p) => a.push(p)).ready;
    await bus.subscribe('kf:test:b', (p) => b.push(p)).ready;

    sub.deliverPayload('kf:test:a', { which: 'a' });
    expect(a).toEqual([{ which: 'a' }]);
    expect(b).toEqual([]);
  });

  it('multiplexes many handlers on ONE connection — a second subscriber does not re-SUBSCRIBE', async () => {
    const { bus, sub } = build();
    const first: unknown[] = [];
    const second: unknown[] = [];
    await bus.subscribe('kf:test:a', (p) => first.push(p)).ready;
    await bus.subscribe('kf:test:a', (p) => second.push(p)).ready;

    expect(sub.subscribed).toEqual(['kf:test:a']);
    sub.deliverPayload('kf:test:a', { n: 1 });
    expect(first).toEqual([{ n: 1 }]);
    expect(second).toEqual([{ n: 1 }]);
  });

  it('UNSUBSCRIBEs only when the LAST handler for a channel leaves', async () => {
    const { bus, sub } = build();
    const kept: unknown[] = [];
    const leaving = bus.subscribe('kf:test:a', () => {});
    const staying = bus.subscribe('kf:test:a', (p) => kept.push(p));
    await Promise.all([leaving.ready, staying.ready]);

    leaving.unsubscribe();
    expect(sub.unsubscribed).toEqual([]);
    sub.deliverPayload('kf:test:a', { n: 1 });
    expect(kept).toEqual([{ n: 1 }]);

    staying.unsubscribe();
    expect(sub.unsubscribed).toEqual(['kf:test:a']);
    expect(bus.subscribedChannels()).toEqual([]);
  });

  it('stops delivering to an unsubscribed handler', async () => {
    const { bus, sub } = build();
    const seen: unknown[] = [];
    const s = bus.subscribe('kf:test:a', (p) => seen.push(p));
    await s.ready;
    s.unsubscribe();

    sub.deliverPayload('kf:test:a', { n: 1 });
    expect(seen).toEqual([]);
  });

  it('is idempotent on repeated unsubscribe — a double teardown cannot drop a sibling subscription', async () => {
    const { bus, sub } = build();
    const first = bus.subscribe('kf:test:a', () => {});
    await first.ready;
    first.unsubscribe();
    first.unsubscribe();

    const seen: unknown[] = [];
    const second = bus.subscribe('kf:test:a', (p) => seen.push(p));
    await second.ready;
    first.unsubscribe(); // stale handle from the previous generation

    sub.deliverPayload('kf:test:a', { n: 1 });
    expect(seen).toEqual([{ n: 1 }]);
    expect(bus.subscribedChannels()).toEqual(['kf:test:a']);
  });

  it('re-SUBSCRIBEs when a channel is subscribed again after its last handler left', async () => {
    const { bus, sub } = build();
    bus.subscribe('kf:test:a', () => {}).unsubscribe();
    await bus.subscribe('kf:test:a', () => {}).ready;
    expect(sub.subscribed).toEqual(['kf:test:a', 'kf:test:a']);
  });

  it('survives a handler that throws and still delivers to the others', async () => {
    const { bus, sub } = build();
    const seen: unknown[] = [];
    await bus.subscribe('kf:test:a', () => {
      throw new Error('consumer blew up');
    }).ready;
    await bus.subscribe('kf:test:a', (p) => seen.push(p)).ready;

    expect(() => sub.deliverPayload('kf:test:a', { n: 1 })).not.toThrow();
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('lets a handler unsubscribe itself from inside delivery', async () => {
    const { bus, sub } = build();
    const seen: unknown[] = [];
    const s: { current?: { unsubscribe(): void } } = {};
    s.current = bus.subscribe('kf:test:a', (p) => {
      seen.push(p);
      s.current?.unsubscribe();
    });
    await bus.subscribe('kf:test:a', () => {}).ready;

    expect(() => sub.deliverPayload('kf:test:a', { n: 1 })).not.toThrow();
    sub.deliverPayload('kf:test:a', { n: 2 });
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('drops a malformed frame without disturbing later delivery', async () => {
    const { bus, sub } = build();
    const seen: unknown[] = [];
    await bus.subscribe('kf:test:a', (p) => seen.push(p)).ready;

    expect(() => sub.deliver('kf:test:a', 'not json')).not.toThrow();
    sub.deliverPayload('kf:test:a', { n: 1 });
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('drops an unknown envelope version rather than handing a future shape to the handler', async () => {
    const { bus, sub } = build();
    const seen: unknown[] = [];
    await bus.subscribe('kf:test:a', (p) => seen.push(p)).ready;

    sub.deliver('kf:test:a', JSON.stringify({ v: 2, d: { n: 1 } }));
    expect(seen).toEqual([]);
  });

  it('keeps the local sink usable when SUBSCRIBE fails — ready settles, nothing throws', async () => {
    const { bus, sub } = build();
    sub.failSubscribe = new Error('ECONNREFUSED');
    const s = bus.subscribe('kf:test:a', () => {});
    await expect(s.ready).resolves.toBeUndefined();
  });

  it('round-trips a producer DTO unchanged — both call sites publish pre-serialized DTOs', async () => {
    const { bus, pub, sub } = build();
    const dto = { id: 'e1', occurredAt: '2026-08-02T00:00:00.000Z', payload: { nested: [1, 'two', null] }, actorUserId: null };
    const seen: unknown[] = [];
    await bus.subscribe('kf:test:a', (p) => seen.push(p)).ready;

    await bus.publish('kf:test:a', dto);
    sub.deliver('kf:test:a', pub.published[0].body);
    expect(seen).toEqual([dto]);
  });
});

describe('RedisFanoutBus — shutdown', () => {
  it('force-disconnects both connections and forgets its channels', async () => {
    const { bus, pub, sub } = build();
    const pubDisconnect = jest.spyOn(pub.client, 'disconnect');
    const subDisconnect = jest.spyOn(sub.client, 'disconnect');
    await bus.subscribe('kf:test:a', () => {}).ready;

    bus.onApplicationShutdown();

    expect(pubDisconnect).toHaveBeenCalled();
    expect(subDisconnect).toHaveBeenCalled();
    expect(bus.subscribedChannels()).toEqual([]);
  });

  it('does not throw when a connection is already gone', () => {
    const { bus, pub } = build();
    jest.spyOn(pub.client, 'disconnect').mockImplementation(() => {
      throw new Error('Connection is closed.');
    });
    expect(() => bus.onApplicationShutdown()).not.toThrow();
  });
});
