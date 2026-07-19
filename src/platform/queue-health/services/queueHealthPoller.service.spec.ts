// svc/src/platform/queue-health/services/queueHealthPoller.service.spec.ts
import { QueueHealthPollerService } from './queueHealthPoller.service.js';
import { QueueHealthStateService } from './queueHealthState.service.js';
import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';
import type { QueueHealthSnapshotService, QueueHealthBuildResult } from './queueHealthSnapshot.service.js';
import type { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import type { QueueHealthSnapshotDTO, WorkerRowDTO, QueueHealthEventDTO, PlatformWorkerTransitionPayload } from '@kineticflux/shared-dto/health/queueHealth.dto';

const w = (id: string): WorkerRowDTO => ({ workerId: id, queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null });
const snap = (workers: WorkerRowDTO[]): QueueHealthSnapshotDTO => ({ queues: [], workers, wedgedCount: 0, recentFailures: [], generatedAt: '2026-05-23T00:00:00.000Z' });
const buildResult = (workers: WorkerRowDTO[], degradedWorkers = false): QueueHealthBuildResult => ({
  snapshot: snap(workers),
  degraded: { queues: false, workers: degradedWorkers, recentFailures: false },
});

// Mock leader lock whose `acquireOrRenew` returns the next queued boolean per
// tick (the poller uses the sticky hold-and-renew primitive, not one-shot acquire).
function makeLeaderLock(results: boolean[]): RedisLeaderLockService {
  const calls = [...results];
  return {
    acquire: jest.fn(),
    acquireOrRenew: jest.fn().mockImplementation(() => Promise.resolve(calls.shift() ?? false)),
    release: jest.fn().mockResolvedValue(undefined),
  } as unknown as RedisLeaderLockService;
}
const releaseMock = (lock: RedisLeaderLockService): jest.Mock => (lock as unknown as { release: jest.Mock }).release;
const renewMock = (lock: RedisLeaderLockService): jest.Mock => (lock as unknown as { acquireOrRenew: jest.Mock }).acquireOrRenew;

describe('QueueHealthPollerService', () => {
  it('skips the tick when the leader lock is not acquired', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, makeLeaderLock([false]));
    await poller.runOnce();
    expect(snapshotSvc.build).not.toHaveBeenCalled();
  });

  it('emits workerOnline + platform.worker.transition on a new worker appearing across ticks', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = {
      build: jest
        .fn()
        .mockResolvedValueOnce(buildResult([w('a')]))
        .mockResolvedValueOnce(buildResult([w('a'), w('b')])),
    };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const sseSpy = jest.fn<void, [QueueHealthEventDTO]>();
    sse.subject$.subscribe(sseSpy);
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, makeLeaderLock([true, true]));

    await poller.runOnce();
    await poller.runOnce();

    expect(sseSpy.mock.calls.some(([e]) => e.type === 'snapshot')).toBe(true);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOnline' && e.worker?.workerId === 'b')).toBe(true);
    const emitCalls = (events.emit as jest.Mock<boolean, [string, PlatformWorkerTransitionPayload]>).mock.calls;
    const transitionCall = emitCalls.find(([name]) => name === 'platform.worker.transition');
    expect(transitionCall).toBeDefined();
    expect(transitionCall![1].workerId).toBe('b');
    expect(transitionCall![1].next).toBe('online');
  });

  it('emits workerOffline + platform.worker.transition when a worker disappears', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = {
      build: jest
        .fn()
        .mockResolvedValueOnce(buildResult([w('a'), w('b')]))
        .mockResolvedValueOnce(buildResult([w('a')])),
    };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const sseSpy = jest.fn<void, [QueueHealthEventDTO]>();
    sse.subject$.subscribe(sseSpy);
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, makeLeaderLock([true, true]));

    await poller.runOnce();
    await poller.runOnce();

    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOffline')).toBe(true);
    const emitCalls = (events.emit as jest.Mock<boolean, [string, PlatformWorkerTransitionPayload]>).mock.calls;
    const offlineCall = emitCalls.find(([name, payload]) => name === 'platform.worker.transition' && payload.next === 'offline');
    expect(offlineCall).toBeDefined();
    expect(offlineCall![1].workerId).toBe('b');
  });

  it('renews the lock each tick and never releases mid-tick (sticky leader — SVC-BUG-210/229)', async () => {
    // The old model released after every build, churning leadership and
    // corrupting the process-local worker delta. Now the leader renews and holds.
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockResolvedValue(buildResult([w('a')])) };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock = makeLeaderLock([true, true]);
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    await poller.runOnce();
    await poller.runOnce();

    expect(renewMock(lock)).toHaveBeenCalledTimes(2);
    expect(releaseMock(lock)).not.toHaveBeenCalled();
  });

  it('releases the lock on application shutdown', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock = makeLeaderLock([]);
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    await poller.onApplicationShutdown();
    expect(releaseMock(lock)).toHaveBeenCalledTimes(1);
  });

  it('skips without throwing when the leader lock rejects (Redis outage)', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock: RedisLeaderLockService = {
      acquire: jest.fn(),
      acquireOrRenew: jest.fn().mockRejectedValue(new Error('Redis down')),
      release: jest.fn().mockResolvedValue(undefined),
    } as unknown as RedisLeaderLockService;
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    await expect(poller.runOnce()).resolves.toBeUndefined();
    expect(snapshotSvc.build).not.toHaveBeenCalled();
  });

  // svc-27-F7 (updated): when build() rejects, the poller must swallow the error
  // (no unhandled rejection), emit nothing, and — under the sticky-leader model —
  // NOT release the lock (leadership is held across ticks; next tick retries).
  it('does not push SSE, emit, or release the lock when snapshotSvc.build rejects', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockRejectedValue(new Error('build failed')) };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const sseSpy = jest.fn<void, [QueueHealthEventDTO]>();
    sse.subject$.subscribe(sseSpy);
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock = makeLeaderLock([true]);
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    await expect(poller.runOnce()).resolves.toBeUndefined();

    expect(sseSpy).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    // Sticky leader keeps the lock — the next tick renews and retries.
    expect(releaseMock(lock)).not.toHaveBeenCalled();
  });

  // SVC-BUG-229: a degraded (empty) workers read must never look like "all
  // workers offline". It must not emit transitions AND must not corrupt the
  // rolling baseline (so a later healthy tick with the same workers is a no-op).
  it('emits no worker transitions on a degraded workers tick and preserves the baseline', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = {
      build: jest
        .fn()
        .mockResolvedValueOnce(buildResult([w('a'), w('b')])) // tick1: healthy (cold → seeds baseline)
        .mockResolvedValueOnce(buildResult([], true)) // tick2: DEGRADED empty read
        .mockResolvedValueOnce(buildResult([w('a'), w('b')])), // tick3: healthy again, same workers
    };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const sseSpy = jest.fn<void, [QueueHealthEventDTO]>();
    sse.subject$.subscribe(sseSpy);
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, makeLeaderLock([true, true, true]));

    await poller.runOnce();
    await poller.runOnce();
    await poller.runOnce();

    // No offline (or any worker) transition ever fired — the degraded empty read
    // was skipped and the baseline [a,b] survived it, so tick3 is a no-op.
    const emitCalls = (events.emit as jest.Mock<boolean, [string, PlatformWorkerTransitionPayload]>).mock.calls;
    expect(emitCalls.some(([name]) => name === 'platform.worker.transition')).toBe(false);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOffline')).toBe(false);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOnline')).toBe(false);
    // The degraded snapshot is still broadcast (dashboard stays live).
    expect(sseSpy.mock.calls.filter(([e]) => e.type === 'snapshot').length).toBe(3);
  });
});
