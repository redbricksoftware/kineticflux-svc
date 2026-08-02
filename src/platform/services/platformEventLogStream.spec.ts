import { PlatformEventLogStream } from './platformEventLogStream.js';
import { PlatformEventLogDTO } from '@kineticflux/shared-dto';
import { FakeFanoutHub, fakeBus } from '../../../test-support/fakeFanoutBus.js';
import { PLATFORM_EVENT_LOG_FANOUT_CHANNEL } from '../../shared/eventing/fanout.constants.js';
import { SseSlotAccountingService } from '../../shared/sse/sseSlotAccounting.service.js';
import { platformEventLogSseSlotsKey } from '../../shared/sse/sseSlots.constants.js';
import { FakeRedisZSetStore } from '../../../test-support/fakeRedisZSet.js';
import type { RedisFanoutBus } from '../../shared/eventing/redisFanoutBus.service.js';

/**
 * ADR B3: the per-user cap is now backed by a Redis ZSET, so the stream needs a
 * SseSlotAccountingService too. The default store is a fresh in-memory one per
 * stream — i.e. "one pod, its own Redis" — so every pre-existing test keeps its
 * original semantics; the cross-pod tests pass a SHARED store explicitly.
 */
function makeStream(bus: RedisFanoutBus, store = new FakeRedisZSetStore()): PlatformEventLogStream {
  return new PlatformEventLogStream(bus, new SseSlotAccountingService(store.client()));
}

function makeRow(partial: Partial<PlatformEventLogDTO> = {}): PlatformEventLogDTO {
  return {
    id: 'row-' + Math.random().toString(36).slice(2),
    occurredAt: new Date().toISOString(),
    eventName: 'demo.event',
    organizationId: null,
    organization: null,
    actorUserId: null,
    actor: null,
    redactionStatus: 'redacted',
    payload: {},
    impersonationSessionId: null,
    ...partial,
  };
}

describe('PlatformEventLogStream', () => {
  it('delivers pushed rows to a subscriber whose predicate returns true', async () => {
    const stream = makeStream(fakeBus());
    const received: PlatformEventLogDTO[] = [];
    const conn = await stream.subscribe('c1', () => true, 10);
    conn.onLog((row) => received.push(row));

    stream.deliverLocal(makeRow({ eventName: 'a.x' }));
    stream.deliverLocal(makeRow({ eventName: 'b.x' }));

    expect(received).toHaveLength(2);
  });

  it('predicate filter drops non-matching rows', async () => {
    const stream = makeStream(fakeBus());
    const received: PlatformEventLogDTO[] = [];
    const conn = await stream.subscribe('c1', (r) => r.eventName.startsWith('a.'), 10);
    conn.onLog((row) => received.push(row));

    stream.deliverLocal(makeRow({ eventName: 'a.x' }));
    stream.deliverLocal(makeRow({ eventName: 'b.x' }));

    expect(received).toHaveLength(1);
    expect(received[0].eventName).toBe('a.x');
  });

  it('emits gap event when buffer overflows', async () => {
    const stream = makeStream(fakeBus());
    const logs: PlatformEventLogDTO[] = [];
    const gaps: number[] = [];

    const conn = await stream.subscribe('c1', () => true, 3); // buffer size 3
    conn.onGap((g) => gaps.push(g.droppedCount));
    conn.onLog((row) => logs.push(row));

    // Push 5 rows; buffer holds at most 3 in-flight. Two will be dropped.
    // Note: actual drop behavior depends on the drain path; this test verifies the wire signal.
    for (let i = 0; i < 5; i++) stream.deliverLocal(makeRow({ eventName: 'e.' + i }));

    // Allow microtasks to flush.
    await new Promise((r) => setImmediate(r));

    expect(logs.length + gaps.reduce((a, b) => a + b, 0)).toBe(5);
    expect(gaps.length).toBeGreaterThan(0);
  });

  // svc-28-F8: capacity-boundary assertions — the old test only checked the
  // aggregate conservation invariant (logs + sum(gaps) === pushed). This test
  // pins the exact per-tick capacity: a synchronous burst of exactly `capacity`
  // rows must ALL be delivered; one more row in the same tick must be dropped
  // and reported as a gap event after the setImmediate boundary.
  it('delivers exactly capacity rows synchronously before dropping begins', async () => {
    const capacity = 3;
    const stream = makeStream(fakeBus());
    const logs: PlatformEventLogDTO[] = [];
    const gaps: number[] = [];

    const conn = await stream.subscribe('c1', () => true, capacity);
    conn.onGap((g) => gaps.push(g.droppedCount));
    conn.onLog((row) => logs.push(row));

    // Push exactly capacity rows — all must be delivered synchronously; no gap yet.
    for (let i = 0; i < capacity; i++) stream.deliverLocal(makeRow({ eventName: 'e.' + i }));

    // Before setImmediate: all rows delivered, no gap callback fired yet.
    expect(logs).toHaveLength(capacity);
    expect(gaps).toHaveLength(0);

    // Push two more rows in the same tick — both exceed capacity and must be dropped.
    stream.deliverLocal(makeRow({ eventName: 'overflow.1' }));
    stream.deliverLocal(makeRow({ eventName: 'overflow.2' }));

    // Still synchronously no new logs.
    expect(logs).toHaveLength(capacity);

    // After the setImmediate boundary the gap event fires with the exact drop count.
    await new Promise((r) => setImmediate(r));

    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toBe(2); // exactly the two overflowed rows
  });

  // svc-28-F8: tick reset — after the setImmediate boundary the delivery window
  // reopens, so rows pushed in the next tick are delivered normally again.
  it('reopens the delivery window after setImmediate boundary', async () => {
    const capacity = 2;
    const stream = makeStream(fakeBus());
    const logs: PlatformEventLogDTO[] = [];
    const gaps: number[] = [];

    const conn = await stream.subscribe('c1', () => true, capacity);
    conn.onGap((g) => gaps.push(g.droppedCount));
    conn.onLog((row) => logs.push(row));

    // First tick: fill to capacity.
    stream.deliverLocal(makeRow({ eventName: 'tick1.1' }));
    stream.deliverLocal(makeRow({ eventName: 'tick1.2' }));

    // Drain the setImmediate to reset tickDeliveryCount.
    await new Promise((r) => setImmediate(r));

    // Second tick: capacity is reset — these must be delivered.
    stream.deliverLocal(makeRow({ eventName: 'tick2.1' }));
    stream.deliverLocal(makeRow({ eventName: 'tick2.2' }));

    await new Promise((r) => setImmediate(r));

    // All four rows delivered; no drops.
    expect(logs).toHaveLength(4);
    expect(gaps).toHaveLength(0);
  });

  it('enforces per-user connection cap', async () => {
    const stream = makeStream(fakeBus());
    await stream.subscribe('u1:c1', () => true, 10, 'u1');
    await stream.subscribe('u1:c2', () => true, 10, 'u1');
    await stream.subscribe('u1:c3', () => true, 10, 'u1');
    await expect(stream.subscribe('u1:c4', () => true, 10, 'u1')).rejects.toThrow('PLATFORM_EVENT_LOG_SSE_MAX_PER_USER');
  });

  it('enforces the per-user cap ACROSS pods (ADR B3)', async () => {
    // One store, two streams = two pods sharing one Redis. Pre-B3 each pod had
    // its own Map, so this user held 3 tails PER POD (N × 3).
    const store = new FakeRedisZSetStore();
    const podA = makeStream(fakeBus(), store);
    const podB = makeStream(fakeBus(), store);

    await podA.subscribe('u1:a1', () => true, 10, 'u1');
    await podA.subscribe('u1:a2', () => true, 10, 'u1');
    await podB.subscribe('u1:b1', () => true, 10, 'u1');

    // podB holds only ONE connection locally, so its local check passes — only
    // the shared ZSET knows the user is already at 3.
    await expect(podB.subscribe('u1:b2', () => true, 10, 'u1')).rejects.toThrow('PLATFORM_EVENT_LOG_SSE_MAX_PER_USER');
  });

  it('unsubscribe frees the slot on the OTHER pod too', async () => {
    const store = new FakeRedisZSetStore();
    const podA = makeStream(fakeBus(), store);
    const podB = makeStream(fakeBus(), store);

    const a1 = await podA.subscribe('u1:a1', () => true, 10, 'u1');
    await podA.subscribe('u1:a2', () => true, 10, 'u1');
    await podB.subscribe('u1:b1', () => true, 10, 'u1');
    await expect(podB.subscribe('u1:b2', () => true, 10, 'u1')).rejects.toThrow();

    a1.unsubscribe();
    // unsubscribe releases fire-and-forget; let the microtask settle.
    await Promise.resolve();

    await expect(podB.subscribe('u1:b2', () => true, 10, 'u1')).resolves.toBeDefined();
    expect(store.count(platformEventLogSseSlotsKey('u1'))).toBe(3);
  });

  it('falls back to the per-pod cap when Redis is down instead of rejecting every tail', async () => {
    const store = new FakeRedisZSetStore();
    store.failing = true;
    const stream = makeStream(fakeBus(), store);

    // Still admitted — a Redis outage must not lock ops out of the log tail
    // during exactly the incident they need it for.
    await expect(stream.subscribe('u1:c1', () => true, 10, 'u1')).resolves.toBeDefined();
    await stream.subscribe('u1:c2', () => true, 10, 'u1');
    await stream.subscribe('u1:c3', () => true, 10, 'u1');
    // ...but the local cap still applies, so the degrade is to per-pod, not to
    // "no cap at all".
    await expect(stream.subscribe('u1:c4', () => true, 10, 'u1')).rejects.toThrow('PLATFORM_EVENT_LOG_SSE_MAX_PER_USER');
  });

  it('does not account anonymous connections — the cap is per identity', async () => {
    const store = new FakeRedisZSetStore();
    const stream = makeStream(fakeBus(), store);

    await stream.subscribe('anon-1', () => true, 10);
    await stream.subscribe('anon-2', () => true, 10);

    expect(store.count(platformEventLogSseSlotsKey('null'))).toBe(0);
    expect(stream.activeConnectionCount()).toBe(2);
  });

  it('touch refreshes a live tail’s slot and no-ops for an unknown connection', async () => {
    const store = new FakeRedisZSetStore();
    const stream = makeStream(fakeBus(), store);
    const key = platformEventLogSseSlotsKey('u1');

    await stream.subscribe('u1:c1', () => true, 10, 'u1');
    store.put(key, 'u1:c1', 1); // simulate a long-stale score

    stream.touch('u1:c1');
    await Promise.resolve();
    expect(store.score(key, 'u1:c1')).toBeGreaterThan(1);

    // Negative control: an id this pod never registered must not create a slot.
    expect(() => stream.touch('u1:ghost')).not.toThrow();
    expect(store.members(key)).toEqual(['u1:c1']);
  });

  it('unsubscribe removes the connection', async () => {
    const stream = makeStream(fakeBus());
    const conn = await stream.subscribe('c1', () => true, 10);
    expect(stream.activeConnectionCount()).toBe(1);
    conn.unsubscribe();
    expect(stream.activeConnectionCount()).toBe(0);
  });
});

/**
 * ADR 2026-08-02 (P5): a row published by the pod that handled the mutation
 * must reach tails parked on OTHER pods. Before the bus, an ops user saw only
 * the ~1/N of events their own pod happened to process — and saw no gap event
 * saying so.
 */
describe('PlatformEventLogStream — cross-replica fan-in', () => {
  it('delivers a row published by another pod to this pod tails', async () => {
    const hub = new FakeFanoutHub();
    const producerPod = hub.bus();
    const stream = makeStream(hub.bus());
    const received: PlatformEventLogDTO[] = [];
    const conn = await stream.subscribe('c1', () => true, 10);
    conn.onLog((row) => received.push(row));

    const row = makeRow({ eventName: 'org.updated' });
    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, row);

    expect(received).toEqual([row]);
  });

  it('still applies each connection predicate locally to bus-delivered rows', async () => {
    const hub = new FakeFanoutHub();
    const producerPod = hub.bus();
    const stream = makeStream(hub.bus());
    const received: PlatformEventLogDTO[] = [];
    const conn = await stream.subscribe('c1', (r) => r.eventName.startsWith('a.'), 10);
    conn.onLog((row) => received.push(row));

    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, makeRow({ eventName: 'a.x' }));
    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, makeRow({ eventName: 'b.x' }));

    expect(received).toHaveLength(1);
    expect(received[0].eventName).toBe('a.x');
  });

  it('subscribes to the channel only while at least one tail is connected', async () => {
    const hub = new FakeFanoutHub();
    const stream = makeStream(hub.bus());
    expect(hub.activeChannels()).toEqual([]);

    const first = await stream.subscribe('c1', () => true, 10);
    const second = await stream.subscribe('c2', () => true, 10);
    expect(hub.activeChannels()).toEqual([PLATFORM_EVENT_LOG_FANOUT_CHANNEL]);

    first.unsubscribe();
    expect(hub.activeChannels()).toEqual([PLATFORM_EVENT_LOG_FANOUT_CHANNEL]);

    // Last tail gone — an idle pod must not keep parsing the mutation feed.
    second.unsubscribe();
    expect(hub.activeChannels()).toEqual([]);
  });

  it('re-subscribes when a tail reconnects after the pod went idle', async () => {
    const hub = new FakeFanoutHub();
    const producerPod = hub.bus();
    const stream = makeStream(hub.bus());
    (await stream.subscribe('c1', () => true, 10)).unsubscribe();

    const received: PlatformEventLogDTO[] = [];
    const conn = await stream.subscribe('c2', () => true, 10);
    conn.onLog((row) => received.push(row));

    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, makeRow({ eventName: 'after.reconnect' }));

    expect(received).toHaveLength(1);
  });
});
