// svc/src/platform/health/services/healthTransitionWriter.service.spec.ts
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import { FakeFanoutHub } from '../../../../test-support/fakeFanoutBus.js';
import { HEALTH_TRANSITIONS_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';
import { HealthSseBroadcasterService } from './healthSseBroadcaster.service.js';
import { HealthTransitionWriterService } from './healthTransitionWriter.service.js';
import type { ComputedTransition } from './healthState.service.js';

function transition(overrides: Partial<ComputedTransition> = {}): ComputedTransition {
  return {
    entityId: 'postgres-primary',
    fromStatus: 'up',
    toStatus: 'down',
    atTs: new Date('2026-05-21T10:00:20Z'),
    errorSummary: 'econnrefused',
    ...overrides,
  };
}

describe('HealthTransitionWriterService', () => {
  let repo: { save: jest.Mock };
  let events: { emit: jest.Mock };
  let hub: FakeFanoutHub;
  let svc: HealthTransitionWriterService;

  /** Transitions this writer fanned out, as they came off the channel. */
  const fannedOut = (): Array<Record<string, unknown>> => hub.published.filter((p) => p.channel === HEALTH_TRANSITIONS_FANOUT_CHANNEL).map((p) => p.payload as Record<string, unknown>);

  beforeEach(() => {
    repo = {
      save: jest.fn().mockImplementation((x: Partial<PlatformHealthTransition>) => Promise.resolve({ ...x, createdAt: new Date() })),
    };
    events = { emit: jest.fn() };
    hub = new FakeFanoutHub();
    svc = new HealthTransitionWriterService(repo as unknown as Repository<PlatformHealthTransition>, events as unknown as KFEventEmitterV2, hub.bus());
  });

  it('persists, emits, and broadcasts a transition on the happy path', async () => {
    await svc.write(transition());

    expect(repo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        entityId: 'postgres-primary',
        fromStatus: 'up',
        toStatus: 'down',
        errorSummary: 'econnrefused',
      }),
    );
    expect(events.emit).toHaveBeenCalledWith('platform.health.transition', expect.objectContaining({ entityId: 'postgres-primary', toStatus: 'down' }));
    expect(fannedOut()).toEqual([expect.objectContaining({ entityId: 'postgres-primary', toStatus: 'down', id: expect.any(String) as string })]);
    expect(svc.pendingDepth()).toBe(0);
  });

  it('broadcasts SSE + event even when the DB save throws (postgres-self outage)', async () => {
    repo.save = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    await svc.write(transition());

    expect(fannedOut()).toHaveLength(1);
    expect(events.emit).toHaveBeenCalledTimes(1);
    expect(svc.pendingDepth()).toBe(1);
  });

  // ADR 2026-08-02 P2: the writer only ever runs on the pod holding the sticky
  // health-poller leader lock, so publishing to the bus (rather than pushing into
  // its own pod's Subject) is the whole fix. Assert the frame reaches a
  // broadcaster living on a DIFFERENT bus instance.
  it('reaches a health broadcaster on another pod (cross-replica)', async () => {
    const podB = new HealthSseBroadcasterService(hub.bus());
    podB.onApplicationBootstrap();
    const seen: Array<{ entityId: string }> = [];
    podB.subject$.subscribe((t) => seen.push(t));

    await svc.write(transition({ entityId: 'redis' }));

    expect(seen.map((t) => t.entityId)).toEqual(['redis']);
  });

  // The payload crosses a JSON boundary now, so a Date on it would arrive as a
  // string and break every consumer. toPayload() already stringifies atTs; pin it.
  it('fans out a JSON-round-trippable payload (atTs is an ISO string, not a Date)', async () => {
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:20Z') }));

    const [payload] = fannedOut();
    expect(payload['atTs']).toBe('2026-05-21T10:00:20.000Z');
  });

  it('queues across multiple failures then drains in FIFO order on the next success, preserving original timestamps', async () => {
    repo.save = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    const downTs = new Date('2026-05-21T10:00:20Z');
    const flapTs = new Date('2026-05-21T10:00:40Z');
    await svc.write(transition({ atTs: downTs, toStatus: 'down', errorSummary: 'first' }));
    await svc.write(transition({ atTs: flapTs, toStatus: 'down', fromStatus: 'down', errorSummary: 'second' }));
    expect(svc.pendingDepth()).toBe(2);

    // DB recovers — the next write succeeds. The queued two should drain in
    // order, with the recovery write itself landing AFTER the drain.
    const upTs = new Date('2026-05-21T10:01:00Z');
    const savedRows: Array<Partial<PlatformHealthTransition>> = [];
    repo.save = jest.fn().mockImplementation((row: Partial<PlatformHealthTransition>) => {
      savedRows.push(row);
      return Promise.resolve({ ...row, createdAt: new Date() });
    });
    await svc.write(transition({ atTs: upTs, toStatus: 'up', fromStatus: 'down', errorSummary: null }));

    expect(svc.pendingDepth()).toBe(0);
    expect(savedRows).toHaveLength(3);
    // The recovery write goes first (it's the one that succeeded), then the
    // drain replays the queued FIFO entries in original order.
    expect(savedRows[0].atTs).toEqual(upTs);
    expect(savedRows[0].toStatus).toBe('up');
    expect(savedRows[1].atTs).toEqual(downTs);
    expect(savedRows[1].errorSummary).toBe('first');
    expect(savedRows[2].atTs).toEqual(flapTs);
    expect(savedRows[2].errorSummary).toBe('second');
  });

  it('caps the queue and drops the oldest entry on overflow', async () => {
    repo.save = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));

    // Drive 1001 failures — the queue cap is 1000.
    for (let i = 0; i < 1001; i++) {
      await svc.write(transition({ atTs: new Date(`2026-05-21T10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`) }));
    }
    expect(svc.pendingDepth()).toBe(1000);
  });

  // SVC-BUG-212: the queue must drain on a timer / at boot, not only by
  // piggybacking on the next successful write().
  it('retryPending() drains a queue stranded by a write-path-only outage', async () => {
    repo.save = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:00Z') }));
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:10Z') }));
    expect(svc.pendingDepth()).toBe(2);

    // No fresh write() arrives (leadership moved / write-path outage cleared).
    // The DB recovers; the timer-driven retry drains without new traffic.
    repo.save = jest.fn().mockImplementation((row: Partial<PlatformHealthTransition>) => Promise.resolve({ ...row, createdAt: new Date() }));
    await svc.retryPending();
    expect(svc.pendingDepth()).toBe(0);
  });

  it('retryPending() is a no-op (no DB call) when the queue is empty', async () => {
    repo.save = jest.fn();
    await svc.retryPending();
    expect(repo.save).not.toHaveBeenCalled();
  });

  it('onApplicationBootstrap() drains any queue reconstituted before boot completes', async () => {
    repo.save = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:00Z') }));
    expect(svc.pendingDepth()).toBe(1);

    repo.save = jest.fn().mockImplementation((row: Partial<PlatformHealthTransition>) => Promise.resolve({ ...row, createdAt: new Date() }));
    await svc.onApplicationBootstrap();
    expect(svc.pendingDepth()).toBe(0);
  });

  it('a partial drain leaves the rest in the queue if the DB fails mid-drain', async () => {
    // Queue 3 entries while DB is down.
    repo.save = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:00Z') }));
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:10Z') }));
    await svc.write(transition({ atTs: new Date('2026-05-21T10:00:20Z') }));
    expect(svc.pendingDepth()).toBe(3);

    // The 4th call (the recovery) succeeds first, then the drain succeeds
    // once, then fails — leaving the last queued entry still pending.
    let calls = 0;
    repo.save = jest.fn().mockImplementation((row: Partial<PlatformHealthTransition>) => {
      calls++;
      if (calls === 3) return Promise.reject(new Error('ECONNREFUSED'));
      return Promise.resolve({ ...row, createdAt: new Date() });
    });
    await svc.write(transition({ atTs: new Date('2026-05-21T10:01:00Z'), toStatus: 'up', fromStatus: 'down', errorSummary: null }));

    // The recovery write succeeded (call 1). Drain succeeded for one queued
    // entry (call 2). The next drain attempt failed (call 3). Two queued
    // entries remain (initial 3 - 1 successfully drained).
    expect(svc.pendingDepth()).toBe(2);
  });
});
