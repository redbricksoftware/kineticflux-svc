import { QueueHealthStateService } from './queueHealthState.service.js';
import type { QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { FakeRedisKvStore } from '../../../../test-support/fakeRedisKv.js';
import { QUEUE_HEALTH_SNAPSHOT_REDIS_KEY, QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS } from '../queueHealth.constants.js';

const baseSnap = (workers: WorkerRowDTO[]): QueueHealthSnapshotDTO => ({
  queues: [],
  workers,
  wedgedCount: 0,
  recentFailures: [],
  unavailable: { queues: false, workers: false, recentFailures: false },
  generatedAt: 'iso',
});

const w = (id: string): WorkerRowDTO => ({ workerId: id, queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null });

describe('QueueHealthStateService', () => {
  let store: FakeRedisKvStore;
  let svc: QueueHealthStateService;

  beforeEach(() => {
    store = new FakeRedisKvStore();
    svc = new QueueHealthStateService(store.client());
  });

  describe('worker delta (process-local by design — SVC-BUG-229)', () => {
    it('returns no transitions on the first applyWorkerDelta (cold state)', () => {
      const r = svc.applyWorkerDelta([w('a')]);
      expect(r.online).toEqual([]);
      expect(r.offline).toEqual([]);
      expect(svc.hasWorkerBaseline()).toBe(true);
    });

    it('reports online transitions for new workers and offline transitions for missing ones', () => {
      svc.applyWorkerDelta([w('a'), w('b')]);
      const r = svc.applyWorkerDelta([w('b'), w('c')]);
      expect(r.online.map((x) => x.workerId)).toEqual(['c']);
      expect(r.offline).toEqual(['a']);
    });

    it('does not fabricate offline transitions when a degraded tick is skipped (baseline preserved)', () => {
      // Seed baseline with a,b.
      svc.applyWorkerDelta([w('a'), w('b')]);
      // A degraded tick would NOT call applyWorkerDelta at all — so the baseline
      // survives. The next healthy tick with a,b still present yields no delta.
      const r = svc.applyWorkerDelta([w('a'), w('b')]);
      expect(r.online).toEqual([]);
      expect(r.offline).toEqual([]);
    });

    it('hasWorkerBaseline() is false until the first delta, and is NOT seeded by setLatest', async () => {
      expect(svc.hasWorkerBaseline()).toBe(false);
      await svc.setLatest(baseSnap([w('a')]));
      expect(svc.hasWorkerBaseline()).toBe(false);

      // ...so the next delta is still cold and emits nothing.
      const r = svc.applyWorkerDelta([w('a'), w('b')]);
      expect(r.online).toEqual([]);
      expect(r.offline).toEqual([]);
    });
  });

  describe('snapshot cache (cluster-wide, in Redis — ADR 2026-08-02 §2.3/P3)', () => {
    it('returns null when nothing has been cached', async () => {
      await expect(svc.getLatest()).resolves.toBeNull();
    });

    it('round-trips the snapshot through Redis under the shared key, with a TTL', async () => {
      const snap = baseSnap([w('a')]);
      await svc.setLatest(snap);

      expect(store.sets).toEqual([{ key: QUEUE_HEALTH_SNAPSHOT_REDIS_KEY, value: JSON.stringify(snap), ttlSeconds: QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS }]);
      await expect(svc.getLatest()).resolves.toEqual(snap);
    });

    // The actual P3 fix: the leader writes, a pod that has never been leader
    // reads. Held in a process field this was permanently null off the leader,
    // so `GET /admin/platform/queue-health` had no working warm path at all.
    it('serves the leader pod snapshot from a pod that never polled (cross-replica)', async () => {
      const leader = new QueueHealthStateService(store.client());
      const follower = new QueueHealthStateService(store.client());

      const snap = baseSnap([w('a')]);
      await leader.setLatest(snap);

      await expect(follower.getLatest()).resolves.toEqual(snap);
    });

    // Negative control for the test above — a follower with no cache entry must
    // report null rather than inheriting anything from the leader object.
    it('a follower reads null once the cached key has lapsed', async () => {
      const leader = new QueueHealthStateService(store.client());
      const follower = new QueueHealthStateService(store.client());
      await leader.setLatest(baseSnap([w('a')]));

      store.expire(QUEUE_HEALTH_SNAPSHOT_REDIS_KEY);

      await expect(follower.getLatest()).resolves.toBeNull();
    });

    it('falls back to this pod own last write when Redis is unreachable (degrade to slow, not wrong)', async () => {
      const snap = baseSnap([w('a')]);
      await svc.setLatest(snap);

      store.failing = true;
      await expect(svc.getLatest()).resolves.toEqual(snap);
    });

    it('reports null on a Redis fault when this pod has never written (so the caller rebuilds)', async () => {
      store.failing = true;
      await expect(svc.getLatest()).resolves.toBeNull();
    });

    it('never throws when the cache write fails — the tick still has SSE frames to fan out', async () => {
      store.failing = true;
      await expect(svc.setLatest(baseSnap([w('a')]))).resolves.toBeUndefined();
    });

    it('treats a malformed cached value as absent rather than propagating a parse error', async () => {
      store.put(QUEUE_HEALTH_SNAPSHOT_REDIS_KEY, '{not json');
      await expect(svc.getLatest()).resolves.toBeNull();
    });
  });
});
