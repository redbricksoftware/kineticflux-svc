// svc/src/platform/queue-health/services/queueHealthPoller.service.spec.ts
import { QueueHealthPollerService } from './queueHealthPoller.service.js';
import { QueueHealthStateService } from './queueHealthState.service.js';
import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';
import type { QueueHealthSnapshotService } from './queueHealthSnapshot.service.js';
import type { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import type { QueueHealthSnapshotDTO, WorkerRowDTO, QueueHealthEventDTO, PlatformWorkerTransitionPayload } from '@kineticflux/shared-dto/health/queueHealth.dto';

const w = (id: string): WorkerRowDTO => ({ workerId: id, queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null });
const snap = (workers: WorkerRowDTO[]): QueueHealthSnapshotDTO => ({ queues: [], workers, wedgedCount: 0, recentFailures: [], generatedAt: '2026-05-23T00:00:00.000Z' });

// Mock leader lock whose `acquire` returns the next queued boolean per tick.
function makeLeaderLock(acquireResults: boolean[]): RedisLeaderLockService {
  const calls = [...acquireResults];
  return { acquire: jest.fn().mockImplementation(() => Promise.resolve(calls.shift() ?? false)), release: jest.fn().mockResolvedValue(undefined) } as unknown as RedisLeaderLockService;
}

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
        .mockResolvedValueOnce(snap([w('a')]))
        .mockResolvedValueOnce(snap([w('a'), w('b')])),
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
        .mockResolvedValueOnce(snap([w('a'), w('b')]))
        .mockResolvedValueOnce(snap([w('a')])),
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

  it('releases the leader lock after a successful snapshot build (svc-27-F1)', async () => {
    // Without release() the 12s TTL blocks re-acquisition for the next two 5s ticks.
    // Each runOnce() MUST call release() so the snapshot refreshes at ~5s cadence.
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = {
      build: jest.fn().mockResolvedValue(snap([w('a')])),
    };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock = makeLeaderLock([true]);
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    await poller.runOnce();

    expect((lock as unknown as { release: jest.Mock }).release).toHaveBeenCalled();
  });

  it('skips without throwing when the leader lock rejects (Redis outage)', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = { build: jest.fn() };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock: RedisLeaderLockService = {
      acquire: jest.fn().mockRejectedValue(new Error('Redis down')),
      release: jest.fn().mockResolvedValue(undefined),
    } as unknown as RedisLeaderLockService;
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    await expect(poller.runOnce()).resolves.toBeUndefined();
    expect(snapshotSvc.build).not.toHaveBeenCalled();
  });

  // svc-27-F7: snapshot build-failure path — when build() rejects, the poller
  // must swallow the error (no unhandled rejection), emit nothing, and release
  // the lock so the next tick can re-acquire and retry at the correct cadence.
  it('releases the lock and does not push SSE when snapshotSvc.build rejects', async () => {
    const snapshotSvc: jest.Mocked<Partial<QueueHealthSnapshotService>> = {
      build: jest.fn().mockRejectedValue(new Error('build failed')),
    };
    const state = new QueueHealthStateService();
    const sse = new QueueHealthSseBroadcasterService();
    const sseSpy = jest.fn<void, [QueueHealthEventDTO]>();
    sse.subject$.subscribe(sseSpy);
    const events: jest.Mocked<Partial<KFEventEmitterV2>> = { emit: jest.fn().mockReturnValue(true) };
    const lock = makeLeaderLock([true]);
    const poller = new QueueHealthPollerService(snapshotSvc as QueueHealthSnapshotService, state, sse, events as KFEventEmitterV2, lock);

    // Must resolve without throwing despite build() rejecting.
    await expect(poller.runOnce()).resolves.toBeUndefined();

    // No SSE event must have been pushed.
    expect(sseSpy).not.toHaveBeenCalled();

    // No platform event must have been emitted.
    expect(events.emit).not.toHaveBeenCalled();

    // The lock MUST be released so the next 5s tick can re-acquire and retry.
    // Without release(), the 12s TTL blocks all subsequent snapshots for two ticks.
    expect((lock as unknown as { release: jest.Mock }).release).toHaveBeenCalled();
  });
});

