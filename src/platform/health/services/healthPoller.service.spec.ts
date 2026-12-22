// svc/src/platform/health/services/healthPoller.service.spec.ts
import type { HealthProbe } from '../probes/healthProbe.interface.js';
import { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import { HealthPollerService } from './healthPoller.service.js';
import type { HealthStateService } from './healthState.service.js';
import type { HealthTransitionWriterService } from './healthTransitionWriter.service.js';
import type { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';

/**
 * Mock leader-lock: `acquireOrRenew` returns whatever `winner` is set to so we
 * can exercise both the leader and the contended (skip) path. The poller uses
 * the sticky hold-and-renew primitive now, not the one-shot `acquire`.
 */
type LeaderLockMock = { acquire: jest.Mock; acquireOrRenew: jest.Mock; release: jest.Mock };
function makeLeaderLock(winner: boolean): LeaderLockMock {
  return {
    acquire: jest.fn().mockResolvedValue(winner),
    acquireOrRenew: jest.fn().mockResolvedValue(winner),
    release: jest.fn().mockResolvedValue(undefined),
  };
}

function fakeProbe(id: string, status: 'up' | 'down'): HealthProbe {
  return { id, kind: 'service', displayName: id, probe: jest.fn().mockResolvedValue({ status }) };
}

// Plain jest.Mock bags so `expect(state.x)` / `expect(writer.x)` don't trip
// unbound-method; cast to the real services at the constructor boundary.
type StateMock = { recordProbe: jest.Mock };
type WriterMock = { write: jest.Mock };

describe('HealthPollerService', () => {
  let state: StateMock;
  let writer: WriterMock;

  beforeEach(() => {
    state = { recordProbe: jest.fn().mockResolvedValue(null) };
    writer = { write: jest.fn() };
  });

  it('skips the cycle when the leader lock is not acquired', async () => {
    const lock = makeLeaderLock(false);

    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);
    await svc.runOnce();

    expect((probe as unknown as { probe: jest.Mock }).probe).not.toHaveBeenCalled();
  });

  it('runs all probes in parallel when leader and forwards transitions', async () => {
    state.recordProbe.mockResolvedValueOnce({
      entityId: 'a',
      fromStatus: 'unknown',
      toStatus: 'up',
      atTs: new Date(),
      errorSummary: null,
    });

    const lock = makeLeaderLock(true);
    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);
    await svc.runOnce();

    expect((probe as unknown as { probe: jest.Mock }).probe).toHaveBeenCalled();
    expect(writer.write).toHaveBeenCalledTimes(1);
  });

  it('renews (not one-shot acquires) the lock and never releases mid-tick (SVC-BUG-210)', async () => {
    const lock = makeLeaderLock(true);
    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);

    await svc.runOnce();
    await svc.runOnce();

    // Sticky leader: every tick renews; the one-shot acquire is never used, and
    // the lock is NOT released between ticks (only on shutdown).
    expect(lock.acquireOrRenew).toHaveBeenCalledTimes(2);
    expect(lock.acquire).not.toHaveBeenCalled();
    expect(lock.release).not.toHaveBeenCalled();
  });

  it('releases the lock only on application shutdown', async () => {
    const lock = makeLeaderLock(true);
    const registry = new HealthProbeRegistry([fakeProbe('a', 'up')]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);

    await svc.onApplicationShutdown();
    expect(lock.release).toHaveBeenCalledTimes(1);
  });

  it('treats a hanging probe as down with timeout error', async () => {
    jest.useFakeTimers();

    const lock = makeLeaderLock(true);
    const hang: HealthProbe = {
      id: 'h',
      kind: 'service',
      displayName: 'h',
      probe: () => new Promise(() => {}),
    };
    const registry = new HealthProbeRegistry([hang]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);

    const p = svc.runOnce();
    await jest.advanceTimersByTimeAsync(5_500);
    await p;

    const [entityId, result, atTs] = state.recordProbe.mock.calls[0] as [string, { status?: unknown; errorSummary?: unknown }, unknown];
    expect(entityId).toBe('h');
    expect(result.status).toBe('down');
    expect(result.errorSummary).toMatch(/timed out/);
    expect(atTs).toBeInstanceOf(Date);

    jest.useRealTimers();
  });

  it('does not let a throw in recordProbe/writer.write kill the tick or skip the remaining probes (SVC-BUG-228 WS-H fast-follow)', async () => {
    const lock = makeLeaderLock(true);
    const failing = fakeProbe('fails', 'up');
    const ok = fakeProbe('ok', 'up');
    const registry = new HealthProbeRegistry([failing, ok]);

    // First probe's record path rejects (e.g. a HEALTH_REDIS commandTimeout);
    // second probe's record path resolves with a transition to write.
    state.recordProbe.mockRejectedValueOnce(new Error('HEALTH_REDIS commandTimeout')).mockResolvedValueOnce({
      entityId: 'ok',
      fromStatus: 'unknown',
      toStatus: 'up',
      atTs: new Date(),
      errorSummary: null,
    });

    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);

    // Before the fix this rejection propagated out of runOnce() into the @Cron
    // handler instead of being caught and skipped like every other failure
    // mode in this tick.
    await expect(svc.runOnce()).resolves.toBeUndefined();

    // The failing probe's rejection must not stop the loop — the second
    // probe's transition is still recorded and written.
    expect(state.recordProbe).toHaveBeenCalledTimes(2);
    expect(writer.write).toHaveBeenCalledTimes(1);
    expect(writer.write).toHaveBeenCalledWith(expect.objectContaining({ entityId: 'ok' }));
  });

  it('skips the cycle without throwing when the leader lock rejects (Redis outage — svc-26-F1)', async () => {
    // acquireOrRenew() rejects — must be caught and treated as "not leader"
    // (skip tick), not as an unhandled rejection that could crash the process.
    const lock: LeaderLockMock = {
      acquire: jest.fn(),
      acquireOrRenew: jest.fn().mockRejectedValue(new Error('Redis ECONNREFUSED')),
      release: jest.fn(),
    };
    const probe = fakeProbe('a', 'up');
    const registry = new HealthProbeRegistry([probe]);
    const svc = new HealthPollerService(registry, state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);

    // Must not throw — a Redis outage during the cron tick must be silent.
    await expect(svc.runOnce()).resolves.toBeUndefined();
    expect((probe as unknown as { probe: jest.Mock }).probe).not.toHaveBeenCalled();
  });

  describe('one cycle at a time', () => {
    const build = (probes: HealthProbe[]) => {
      const lock = makeLeaderLock(true);
      const svc = new HealthPollerService(new HealthProbeRegistry(probes), state as unknown as HealthStateService, writer as unknown as HealthTransitionWriterService, lock as unknown as RedisLeaderLockService);
      return { svc, lock };
    };
    afterEach(() => jest.useRealTimers());

    it('skips a tick while the previous cycle still runs', async () => {
      let release!: () => void;
      state.recordProbe.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve(null))));
      const { svc, lock } = build([fakeProbe('a', 'up')]);
      const first = svc.runOnce();
      await new Promise((resolve) => setImmediate(resolve));
      await svc.runOnce();
      expect(state.recordProbe).toHaveBeenCalledTimes(1);
      // The skipped tick still renews: otherwise a peer takes over in mid-cycle.
      expect(lock.acquireOrRenew).toHaveBeenCalledTimes(2);
      release();
      await first;
      await svc.runOnce();
      expect(state.recordProbe).toHaveBeenCalledTimes(2);
    });

    it('gives up a stuck cycle, and that cycle records nothing over newer results when it comes back', async () => {
      jest.useFakeTimers();
      let release!: () => void;
      state.recordProbe.mockReturnValueOnce(new Promise((resolve) => (release = () => resolve({ entityId: 'a' }))));
      const { svc } = build([fakeProbe('a', 'up'), fakeProbe('b', 'up')]);
      const stuck = svc.runOnce();
      await jest.advanceTimersByTimeAsync(60_000);
      await stuck;

      await svc.runOnce();
      expect(state.recordProbe.mock.calls.map((c: unknown[]) => c[0])).toEqual(['a', 'a', 'b']);
      release();
      await jest.advanceTimersByTimeAsync(1);
      expect(state.recordProbe).toHaveBeenCalledTimes(3);
      expect(writer.write).not.toHaveBeenCalled();
    });
  });
});
