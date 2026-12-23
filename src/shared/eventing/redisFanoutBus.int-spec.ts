/**
 * Integration tests for `RedisFanoutBus` against a REAL Redis (testcontainer).
 *
 * The unit spec mocks ioredis, so it can pin the bookkeeping but proves nothing
 * about the property the bus exists for: that a message published on one pod
 * reaches a handler on a DIFFERENT pod. A mocked pub/sub pair would hide
 * exactly the bugs this is meant to catch — publisher and subscriber landing on
 * different instances, subscribe-mode command restrictions, whether ioredis
 * really restores subscriptions after a reconnect. The ADR (2026-08-02, step
 * B0) makes real-Redis coverage the gate for this service specifically.
 *
 * Each `bus()` here stands in for one svc pod: its own publish connection, its
 * own subscribe connection, its own channel bookkeeping — the only thing shared
 * is the Redis instance, exactly as in a deployed cluster.
 *
 * HOW TO RUN (needs Docker; self-contained otherwise — no DB, no Vault):
 *   cd svc && KF_E2E_VAULT=skip NODE_OPTIONS=--experimental-vm-modules NODE_ENV=test \
 *     npx jest --config ./jest-integration.cjs --runTestsByPath src/shared/eventing/redisFanoutBus.int-spec.ts
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { makeRedisClient, WITHOUT_COMMAND_TIMEOUT } from '../redisClientFactory.js';
import { RedisFanoutBus } from './redisFanoutBus.service.js';

let container: StartedTestContainer;
let url: string;
let opened: Redis[] = [];
let buses: RedisFanoutBus[] = [];
let channelSeq = 0;
let channel: string;

interface Pod {
  bus: RedisFanoutBus;
  publisher: Redis;
  subscriber: Redis;
}

/** One simulated pod: two dedicated connections + a bus over them. */
function pod(): Pod {
  const publisher = new Redis(url, { maxRetriesPerRequest: null });
  const subscriber = new Redis(url, { maxRetriesPerRequest: null });
  opened.push(publisher, subscriber);
  const bus = new RedisFanoutBus(publisher, subscriber);
  buses.push(bus);
  return { bus, publisher, subscriber };
}

/** Resolves with the first payload delivered on `ch`, or rejects on timeout. */
function nextPayload(bus: RedisFanoutBus, ch: string, timeoutMs = 3_000): { received: Promise<unknown>; ready: Promise<void> } {
  let settle!: (v: unknown) => void;
  let fail!: (e: Error) => void;
  const received = new Promise<unknown>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const timer = setTimeout(() => fail(new Error(`no message on ${ch} within ${timeoutMs}ms`)), timeoutMs);
  const sub = bus.subscribe(ch, (p: unknown) => {
    clearTimeout(timer);
    settle(p);
  });
  void received.finally(() => {
    clearTimeout(timer);
    sub.unsubscribe();
  });
  return { received, ready: sub.ready };
}

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  url = `redis://${container.getHost()}:${container.getMappedPort(6379)}`;
}, 120_000);

afterAll(async () => {
  await container?.stop();
});

beforeEach(() => {
  channel = `kf:test:fanout:${channelSeq++}`;
});

afterEach(() => {
  buses.forEach((b) => b.onApplicationShutdown());
  buses = [];
  for (const c of opened) c.disconnect();
  opened = [];
});

describe('RedisFanoutBus (real Redis)', () => {
  it('delivers a message published on one pod to a handler on a DIFFERENT pod', async () => {
    const producer = pod();
    const consumer = pod();
    const { received, ready } = nextPayload(consumer.bus, channel);
    await ready;

    await producer.bus.publish(channel, { type: 'notification.created', notification: { notificationId: 'n1' } });

    await expect(received).resolves.toEqual({ type: 'notification.created', notification: { notificationId: 'n1' } });
  });

  it('delivers to EVERY subscribed pod, not just the first', async () => {
    const producer = pod();
    const a = nextPayload(pod().bus, channel);
    const b = nextPayload(pod().bus, channel);
    await Promise.all([a.ready, b.ready]);

    await producer.bus.publish(channel, { n: 7 });

    await expect(Promise.all([a.received, b.received])).resolves.toEqual([{ n: 7 }, { n: 7 }]);
  });

  it('delivers a pod its OWN publish — producers rely on this instead of short-circuiting to the local sink', async () => {
    const solo = pod();
    const { received, ready } = nextPayload(solo.bus, channel);
    await ready;

    await solo.bus.publish(channel, { n: 1 });

    await expect(received).resolves.toEqual({ n: 1 });
  });

  it('does not leak one channel into another pod subscribed elsewhere', async () => {
    const producer = pod();
    const other = pod();
    const seen: unknown[] = [];
    const sub = other.bus.subscribe(`${channel}:other`, (p: unknown) => seen.push(p));
    await sub.ready;

    await producer.bus.publish(channel, { n: 1 });
    await new Promise((r) => setTimeout(r, 300));

    expect(seen).toEqual([]);
    sub.unsubscribe();
  });

  it('stops delivering after the last handler unsubscribes — the real UNSUBSCRIBE lands', async () => {
    const producer = pod();
    const consumer = pod();
    const seen: unknown[] = [];
    const sub = consumer.bus.subscribe(channel, (p: unknown) => seen.push(p));
    await sub.ready;

    await producer.bus.publish(channel, { n: 1 });
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toEqual([{ n: 1 }]);

    sub.unsubscribe();
    await new Promise((r) => setTimeout(r, 300));
    await producer.bus.publish(channel, { n: 2 });
    await new Promise((r) => setTimeout(r, 300));

    expect(seen).toEqual([{ n: 1 }]);
  });

  it('keeps a surviving handler fed when a sibling on the same channel unsubscribes', async () => {
    const producer = pod();
    const consumer = pod();
    const kept: unknown[] = [];
    const leaving = consumer.bus.subscribe(channel, () => {});
    const staying = consumer.bus.subscribe(channel, (p: unknown) => kept.push(p));
    await Promise.all([leaving.ready, staying.ready]);

    leaving.unsubscribe();
    await producer.bus.publish(channel, { n: 1 });
    await new Promise((r) => setTimeout(r, 300));

    expect(kept).toEqual([{ n: 1 }]);
    staying.unsubscribe();
  });

  it('multiplexes many channels over the ONE subscribe connection per pod', async () => {
    const producer = pod();
    const consumer = pod();
    const seen: Record<string, unknown[]> = { a: [], b: [], c: [] };
    const subs = await Promise.all(
      (['a', 'b', 'c'] as const).map(async (k) => {
        const s = consumer.bus.subscribe(`${channel}:${k}`, (p: unknown) => seen[k].push(p));
        await s.ready;
        return s;
      }),
    );

    await Promise.all((['a', 'b', 'c'] as const).map((k) => producer.bus.publish(`${channel}:${k}`, { k })));
    await new Promise((r) => setTimeout(r, 400));

    expect(seen).toEqual({ a: [{ k: 'a' }], b: [{ k: 'b' }], c: [{ k: 'c' }] });
    expect(consumer.bus.subscribedChannels().sort()).toEqual([`${channel}:a`, `${channel}:b`, `${channel}:c`]);
    for (const s of subs) s.unsubscribe();
  });

  it('a message published with nobody subscribed is LOST — the fire-and-forget contract the poll fallbacks exist for', async () => {
    const producer = pod();
    const consumer = pod();

    await producer.bus.publish(channel, { n: 'missed' });

    const seen: unknown[] = [];
    const sub = consumer.bus.subscribe(channel, (p: unknown) => seen.push(p));
    await sub.ready;
    await new Promise((r) => setTimeout(r, 300));

    expect(seen).toEqual([]);
    sub.unsubscribe();
  });

  it('resumes delivery after the subscribe connection drops and reconnects (ioredis autoResubscribe)', async () => {
    const producer = pod();
    const consumer = pod();
    const seen: unknown[] = [];
    const sub = consumer.bus.subscribe(channel, (p: unknown) => seen.push(p));
    await sub.ready;

    // `disconnect(true)` tears the socket down and lets the retry strategy
    // reconnect — the same path a Redis failover or a network blip takes. The
    // bus deliberately does NOT re-issue SUBSCRIBE itself; this pins the
    // ioredis behaviour it delegates that to.
    const reconnected = new Promise<void>((resolve) => consumer.subscriber.once('ready', () => resolve()));
    consumer.subscriber.disconnect(true);
    await reconnected;
    await new Promise((r) => setTimeout(r, 300));

    await producer.bus.publish(channel, { n: 'after-reconnect' });
    await new Promise((r) => setTimeout(r, 400));

    expect(seen).toEqual([{ n: 'after-reconnect' }]);
    sub.unsubscribe();
  }, 30_000);

  // The first viewer of a channel used to be subscribed on a connection that ioredis gave
  // up right after. The channel stayed in the map, so no later viewer subscribed it again.
  it('feeds the first and the later viewers of a channel that was opened while the connection came back (svc-932-01)', async () => {
    const producer = pod();
    const subscriber = makeRedisClient('fanout', url, { ...WITHOUT_COMMAND_TIMEOUT, maxRetriesPerRequest: null });
    opened.push(subscriber);
    const bus = new RedisFanoutBus(new Redis(url), subscriber);
    buses.push(bus);
    const seen: Record<string, unknown[]> = { before: [], first: [], later: [] };
    await bus.subscribe(`${channel}:before`, (p) => seen.before.push(p)).ready;

    subscriber.stream.destroy();
    await new Promise<void>((resolve) => subscriber.once('connect', () => resolve()));
    const first = bus.subscribe(channel, (p) => seen.first.push(p));
    await new Promise<void>((resolve) => subscriber.once('ready', () => resolve()));
    await first.ready;
    await bus.subscribe(channel, (p) => seen.later.push(p)).ready;
    await new Promise((r) => setTimeout(r, 200));

    await producer.bus.publish(`${channel}:before`, 1);
    await producer.bus.publish(channel, 2);
    await new Promise((r) => setTimeout(r, 300));
    expect(seen).toEqual({ before: [1], first: [2], later: [2] });
  });

  it('publish resolves without throwing when Redis is unreachable', async () => {
    const dead = new Redis('redis://127.0.0.1:1', { maxRetriesPerRequest: 1, retryStrategy: () => null, lazyConnect: true, enableOfflineQueue: false });
    const deadSub = new Redis('redis://127.0.0.1:1', { maxRetriesPerRequest: 1, retryStrategy: () => null, lazyConnect: true, enableOfflineQueue: false });
    dead.on('error', () => {});
    deadSub.on('error', () => {});
    opened.push(dead, deadSub);
    const bus = new RedisFanoutBus(dead, deadSub);
    buses.push(bus);

    await expect(bus.publish(channel, { n: 1 })).resolves.toBeUndefined();
  });
});
