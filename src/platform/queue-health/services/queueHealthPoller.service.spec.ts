// svc/src/platform/queue-health/services/queueHealthPoller.service.spec.ts
import { QueueHealthPollerService } from './queueHealthPoller.service.js';
import { QueueHealthStateService } from './queueHealthState.service.js';
import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';
import type { QueueHealthSnapshotService } from './queueHealthSnapshot.service.js';
import type { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import type { QueueHealthSnapshotDTO, WorkerRowDTO, QueueHealthEventDTO, PlatformWorkerTransitionPayload } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { FakeFanoutHub } from '../../../../test-support/fakeFanoutBus.js';
import { FakeRedisKvStore } from '../../../../test-support/fakeRedisKv.js';

const w = (id: string): WorkerRowDTO => ({ workerId: id, queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null });
const snap = (workers: WorkerRowDTO[]): QueueHealthSnapshotDTO => ({ queues: [], workers, wedgedCount: 0, recentFailures: [], unavailable: { queues: false, workers: false, recentFailures: false }, generatedAt: '2026-05-23T00:00:00.000Z' });
const buildResult = (workers: WorkerRowDTO[], workersUnavailable = false): QueueHealthSnapshotDTO => ({ ...snap(workers), unavailable: { queues: false, workers: workersUnavailable, recentFailures: false } });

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

/**
 * Poller on the leader pod, SSE broadcaster on a DIFFERENT pod, wired over one
 * fan-out hub and one snapshot-cache store.
 *
 * Every SSE assertion below therefore reads the frames as they arrive on a pod
 * that never ran the poller — which is the ADR's P3 property, and which
 * delivered nothing before the conversion (the poller pushed straight into the
 * leader's own `Subject`).
 */
function makeRig(build: jest.Mocked<Partial<QueueHealthSnapshotService>>, lock: RedisLeaderLockService) {
  const hub = new FakeFanoutHub();
  const store = new FakeRedisKvStore();
  const leaderState = new QueueHealthStateService(store.client());
  const followerState = new QueueHealthStateService(store.client());
  const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
  const poller = new QueueHealthPollerService(build as QueueHealthSnapshotService, leaderState, hub.bus(), events as KFEventEmitterV2, lock);

  const followerSse = new QueueHealthSseBroadcasterService(hub.bus());
  followerSse.onApplicationBootstrap();
  const sseSpy = jest.fn<void, [QueueHealthEventDTO]>();
  followerSse.subject$.subscribe(sseSpy);

  const emitCalls = (): Array<[string, PlatformWorkerTransitionPayload]> => (events.emit as jest.Mock<boolean, [string, PlatformWorkerTransitionPayload]>).mock.calls;

  return { hub, store, leaderState, followerState, events, poller, sseSpy, emitCalls };
}

describe('QueueHealthPollerService', () => {
  // svc-906-03: the cron fires every 5 s, whether or not the last snapshot is done.
  describe('a snapshot that takes longer than the interval', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const slowBuilds = () => {
      const finish: Array<(r: QueueHealthSnapshotDTO) => void> = [];
      const build = jest.fn(() => new Promise<QueueHealthSnapshotDTO>((resolve) => finish.push(resolve)));
      return { build, finish };
    };
    const settle = () => jest.advanceTimersByTimeAsync(0);

    it('does not start a second one beside it, but keeps the leadership', async () => {
      const { build, finish } = slowBuilds();
      const lock = makeLeaderLock([true, true, true]);
      const { poller, emitCalls } = makeRig({ build }, lock);
      void poller.runOnce();
      await settle();
      finish[0](buildResult([w('w1')]));
      await settle();

      void poller.runOnce();
      await settle();
      const third = poller.runOnce();
      await settle();
      expect(build).toHaveBeenCalledTimes(2);
      expect(renewMock(lock)).toHaveBeenCalledTimes(3);
      finish[1](buildResult([w('w1'), w('w2')]));
      await settle();
      await third;
      expect(emitCalls().map(([, e]) => [e.workerId, e.next])).toEqual([['w2', 'online']]);
    });

    it('gives a stuck one up after a while, and ignores what it still brings', async () => {
      const { build, finish } = slowBuilds();
      const { poller, emitCalls, sseSpy } = makeRig({ build }, makeLeaderLock([true, true, true]));
      void poller.runOnce();
      await settle();
      finish[0](buildResult([w('w1')]));
      await settle();

      void poller.runOnce(); // never comes back in time
      await jest.advanceTimersByTimeAsync(20_000);
      void poller.runOnce();
      await settle();
      expect(build).toHaveBeenCalledTimes(3);
      finish[2](buildResult([w('w1'), w('w2')]));
      await settle();
      sseSpy.mockClear();
      finish[1](buildResult([w('w1')]));
      await settle();
      expect(emitCalls().map(([, e]) => [e.workerId, e.next])).toEqual([['w2', 'online']]);
      expect(sseSpy).not.toHaveBeenCalled();
    });

    it('does not compare an old worker list with a newer one when it was the store that was slow', async () => {
      const lists = [[w('w1')], [w('w1')], [w('w1'), w('w2')]];
      const build = jest.fn(() => Promise.resolve(buildResult(lists.shift()!)));
      const { poller, leaderState, emitCalls } = makeRig({ build }, makeLeaderLock([true, true, true]));
      await poller.runOnce();

      let stored!: () => void;
      jest.spyOn(leaderState, 'setLatest').mockReturnValueOnce(new Promise((resolve) => (stored = resolve)));
      void poller.runOnce();
      await jest.advanceTimersByTimeAsync(15_000);
      await poller.runOnce();
      stored();
      await settle();
      expect(emitCalls().map(([, e]) => [e.workerId, e.next])).toEqual([['w2', 'online']]);
    });

    it('goes on after a snapshot that failed', async () => {
      const build = jest
        .fn<Promise<QueueHealthSnapshotDTO>, []>()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue(buildResult([w('w1')]));
      const { poller } = makeRig({ build }, makeLeaderLock([true, true]));
      await poller.runOnce();
      await poller.runOnce();
      expect(build).toHaveBeenCalledTimes(2);
    });
  });

  it('skips the tick when the leader lock is not acquired', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const { poller } = makeRig(snapshotSvc, makeLeaderLock([false]));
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
    const { poller, sseSpy, emitCalls } = makeRig(snapshotSvc, makeLeaderLock([true, true]));

    await poller.runOnce();
    await poller.runOnce();

    expect(sseSpy.mock.calls.some(([e]) => e.type === 'snapshot')).toBe(true);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOnline' && e.worker?.workerId === 'b')).toBe(true);
    const transitionCall = emitCalls().find(([name]) => name === 'platform.worker.transition');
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
    const { poller, sseSpy, emitCalls } = makeRig(snapshotSvc, makeLeaderLock([true, true]));

    await poller.runOnce();
    await poller.runOnce();

    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOffline')).toBe(true);
    const offlineCall = emitCalls().find(([name, payload]) => name === 'platform.worker.transition' && payload.next === 'offline');
    expect(offlineCall).toBeDefined();
    expect(offlineCall![1].workerId).toBe('b');
  });

  it('renews the lock each tick and never releases mid-tick (sticky leader — SVC-BUG-210/229)', async () => {
    // The old model released after every build, churning leadership and
    // corrupting the process-local worker delta. Now the leader renews and holds.
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockResolvedValue(buildResult([w('a')])) };
    const lock = makeLeaderLock([true, true]);
    const { poller } = makeRig(snapshotSvc, lock);

    await poller.runOnce();
    await poller.runOnce();

    expect(renewMock(lock)).toHaveBeenCalledTimes(2);
    expect(releaseMock(lock)).not.toHaveBeenCalled();
  });

  it('releases the lock on application shutdown', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const lock = makeLeaderLock([]);
    const { poller } = makeRig(snapshotSvc, lock);

    await poller.onApplicationShutdown();
    expect(releaseMock(lock)).toHaveBeenCalledTimes(1);
  });

  it('skips without throwing when the leader lock rejects (Redis outage)', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const lock: RedisLeaderLockService = {
      acquire: jest.fn(),
      acquireOrRenew: jest.fn().mockRejectedValue(new Error('Redis down')),
      release: jest.fn().mockResolvedValue(undefined),
    } as unknown as RedisLeaderLockService;
    const { poller } = makeRig(snapshotSvc, lock);

    await expect(poller.runOnce()).resolves.toBeUndefined();
    expect(snapshotSvc.build).not.toHaveBeenCalled();
  });

  // svc-27-F7 (updated): when build() rejects, the poller must swallow the error
  // (no unhandled rejection), emit nothing, and — under the sticky-leader model —
  // NOT release the lock (leadership is held across ticks; next tick retries).
  it('does not push SSE, emit, or release the lock when snapshotSvc.build rejects', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockRejectedValue(new Error('build failed')) };
    const lock = makeLeaderLock([true]);
    const { poller, sseSpy, events } = makeRig(snapshotSvc, lock);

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
    const { poller, sseSpy, emitCalls } = makeRig(snapshotSvc, makeLeaderLock([true, true, true]));

    await poller.runOnce();
    await poller.runOnce();
    await poller.runOnce();

    // No offline (or any worker) transition ever fired — the degraded empty read
    // was skipped and the baseline [a,b] survived it, so tick3 is a no-op.
    expect(emitCalls().some(([name]) => name === 'platform.worker.transition')).toBe(false);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOffline')).toBe(false);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOnline')).toBe(false);
    // The degraded snapshot is still broadcast (dashboard stays live).
    expect(sseSpy.mock.calls.filter(([e]) => e.type === 'snapshot').length).toBe(3);
  });

  // ADR 2026-08-02 §2.3/P3: the snapshot the cold-GET path serves must be
  // readable from a pod that never held the poller lock.
  it('publishes its snapshot into the shared cache, readable from a non-leader pod', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockResolvedValue(buildResult([w('a')])) };
    const { poller, followerState } = makeRig(snapshotSvc, makeLeaderLock([true]));

    await expect(followerState.getLatest()).resolves.toBeNull();
    await poller.runOnce();

    await expect(followerState.getLatest()).resolves.toEqual(snap([w('a')]));
  });

  // "Cold" must track THIS pod's worker baseline, not the shared snapshot cache:
  // on a leadership handover the cache is warm while the new leader's baseline is
  // empty, and that first tick must still emit no transitions.
  it('emits no worker transitions on a new leader’s first tick even though the shared cache is warm', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockResolvedValue(buildResult([w('a')])) };
    const { poller, store, hub, sseSpy, emitCalls } = makeRig(snapshotSvc, makeLeaderLock([true]));

    // A previous leader already cached a snapshot listing a different worker set.
    const previousLeader = new QueueHealthStateService(store.client());
    await previousLeader.setLatest(snap([w('z')]));

    await poller.runOnce();

    expect(emitCalls().some(([name]) => name === 'platform.worker.transition')).toBe(false);
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'workerOnline' || e.type === 'workerOffline')).toBe(false);
    // The snapshot frame still went out on the fan-out channel.
    expect(hub.published.some((p) => (p.payload as QueueHealthEventDTO).type === 'snapshot')).toBe(true);
  });

  // Redis pub/sub is fire-and-forget and publish() never throws; a cache-write
  // fault must not abort the tick that still has transitions to fan out.
  it('still fans out frames when the snapshot cache write fails', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn().mockResolvedValue(buildResult([w('a')])) };
    const { poller, store, sseSpy } = makeRig(snapshotSvc, makeLeaderLock([true]));
    store.failing = true;

    await expect(poller.runOnce()).resolves.toBeUndefined();
    expect(sseSpy.mock.calls.some(([e]) => e.type === 'snapshot')).toBe(true);
  });
});
