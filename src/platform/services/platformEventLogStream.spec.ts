import { PlatformEventLogStream } from './platformEventLogStream.js';
import { PlatformEventLogDTO } from '@kineticflux/shared-dto';
import { FakeFanoutHub, fakeBus } from '../../../test-support/fakeFanoutBus.js';
import { PLATFORM_EVENT_LOG_FANOUT_CHANNEL } from '../../shared/eventing/fanout.constants.js';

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
  it('delivers pushed rows to a subscriber whose predicate returns true', () => {
    const stream = new PlatformEventLogStream(fakeBus());
    const received: PlatformEventLogDTO[] = [];
    const conn = stream.subscribe('c1', () => true, 10);
    conn.onLog((row) => received.push(row));

    stream.deliverLocal(makeRow({ eventName: 'a.x' }));
    stream.deliverLocal(makeRow({ eventName: 'b.x' }));

    expect(received).toHaveLength(2);
  });

  it('predicate filter drops non-matching rows', () => {
    const stream = new PlatformEventLogStream(fakeBus());
    const received: PlatformEventLogDTO[] = [];
    const conn = stream.subscribe('c1', (r) => r.eventName.startsWith('a.'), 10);
    conn.onLog((row) => received.push(row));

    stream.deliverLocal(makeRow({ eventName: 'a.x' }));
    stream.deliverLocal(makeRow({ eventName: 'b.x' }));

    expect(received).toHaveLength(1);
    expect(received[0].eventName).toBe('a.x');
  });

  it('emits gap event when buffer overflows', async () => {
    const stream = new PlatformEventLogStream(fakeBus());
    const logs: PlatformEventLogDTO[] = [];
    const gaps: number[] = [];

    const conn = stream.subscribe('c1', () => true, 3); // buffer size 3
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
    const stream = new PlatformEventLogStream(fakeBus());
    const logs: PlatformEventLogDTO[] = [];
    const gaps: number[] = [];

    const conn = stream.subscribe('c1', () => true, capacity);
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
    const stream = new PlatformEventLogStream(fakeBus());
    const logs: PlatformEventLogDTO[] = [];
    const gaps: number[] = [];

    const conn = stream.subscribe('c1', () => true, capacity);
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

  it('enforces per-user connection cap', () => {
    const stream = new PlatformEventLogStream(fakeBus());
    stream.subscribe('u1:c1', () => true, 10, 'u1');
    stream.subscribe('u1:c2', () => true, 10, 'u1');
    stream.subscribe('u1:c3', () => true, 10, 'u1');
    expect(() => stream.subscribe('u1:c4', () => true, 10, 'u1')).toThrow('PLATFORM_EVENT_LOG_SSE_MAX_PER_USER');
  });

  it('unsubscribe removes the connection', () => {
    const stream = new PlatformEventLogStream(fakeBus());
    const conn = stream.subscribe('c1', () => true, 10);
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
  it('delivers a row published by another pod to this pod tails', () => {
    const hub = new FakeFanoutHub();
    const producerPod = hub.bus();
    const stream = new PlatformEventLogStream(hub.bus());
    const received: PlatformEventLogDTO[] = [];
    const conn = stream.subscribe('c1', () => true, 10);
    conn.onLog((row) => received.push(row));

    const row = makeRow({ eventName: 'org.updated' });
    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, row);

    expect(received).toEqual([row]);
  });

  it('still applies each connection predicate locally to bus-delivered rows', () => {
    const hub = new FakeFanoutHub();
    const producerPod = hub.bus();
    const stream = new PlatformEventLogStream(hub.bus());
    const received: PlatformEventLogDTO[] = [];
    const conn = stream.subscribe('c1', (r) => r.eventName.startsWith('a.'), 10);
    conn.onLog((row) => received.push(row));

    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, makeRow({ eventName: 'a.x' }));
    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, makeRow({ eventName: 'b.x' }));

    expect(received).toHaveLength(1);
    expect(received[0].eventName).toBe('a.x');
  });

  it('subscribes to the channel only while at least one tail is connected', () => {
    const hub = new FakeFanoutHub();
    const stream = new PlatformEventLogStream(hub.bus());
    expect(hub.activeChannels()).toEqual([]);

    const first = stream.subscribe('c1', () => true, 10);
    const second = stream.subscribe('c2', () => true, 10);
    expect(hub.activeChannels()).toEqual([PLATFORM_EVENT_LOG_FANOUT_CHANNEL]);

    first.unsubscribe();
    expect(hub.activeChannels()).toEqual([PLATFORM_EVENT_LOG_FANOUT_CHANNEL]);

    // Last tail gone — an idle pod must not keep parsing the mutation feed.
    second.unsubscribe();
    expect(hub.activeChannels()).toEqual([]);
  });

  it('re-subscribes when a tail reconnects after the pod went idle', () => {
    const hub = new FakeFanoutHub();
    const producerPod = hub.bus();
    const stream = new PlatformEventLogStream(hub.bus());
    stream.subscribe('c1', () => true, 10).unsubscribe();

    const received: PlatformEventLogDTO[] = [];
    const conn = stream.subscribe('c2', () => true, 10);
    conn.onLog((row) => received.push(row));

    void producerPod.publish(PLATFORM_EVENT_LOG_FANOUT_CHANNEL, makeRow({ eventName: 'after.reconnect' }));

    expect(received).toHaveLength(1);
  });
});
