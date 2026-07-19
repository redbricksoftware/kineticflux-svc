import { QueueHealthStateService } from './queueHealthState.service.js';
import type { QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';

const baseSnap = (workers: WorkerRowDTO[]): QueueHealthSnapshotDTO => ({
  queues: [],
  workers,
  wedgedCount: 0,
  recentFailures: [],
  generatedAt: 'iso',
});

const w = (id: string): WorkerRowDTO => ({ workerId: id, queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null });

describe('QueueHealthStateService', () => {
  it('returns no transitions on the first applyWorkerDelta (cold state)', () => {
    const svc = new QueueHealthStateService();
    const r = svc.applyWorkerDelta([w('a')]);
    expect(r.online).toEqual([]);
    expect(r.offline).toEqual([]);
  });

  it('reports online transitions for new workers and offline transitions for missing ones', () => {
    const svc = new QueueHealthStateService();
    svc.applyWorkerDelta([w('a'), w('b')]);
    const r = svc.applyWorkerDelta([w('b'), w('c')]);
    expect(r.online.map((x) => x.workerId)).toEqual(['c']);
    expect(r.offline).toEqual(['a']);
  });

  it('setLatest exposes the latest snapshot via getLatest() without touching the worker baseline', () => {
    const svc = new QueueHealthStateService();
    expect(svc.getLatest()).toBeNull();
    const snap = baseSnap([w('a')]);
    svc.setLatest(snap);
    expect(svc.getLatest()).toBe(snap);
    // setLatest must NOT seed previousWorkerIds — the next delta is still cold.
    const r = svc.applyWorkerDelta([w('a'), w('b')]);
    expect(r.online).toEqual([]);
    expect(r.offline).toEqual([]);
  });

  it('does not fabricate offline transitions when a degraded tick is skipped (baseline preserved)', () => {
    const svc = new QueueHealthStateService();
    // Seed baseline with a,b.
    svc.applyWorkerDelta([w('a'), w('b')]);
    // A degraded tick would NOT call applyWorkerDelta at all — so the baseline
    // survives. The next healthy tick with a,b still present yields no delta.
    const r = svc.applyWorkerDelta([w('a'), w('b')]);
    expect(r.online).toEqual([]);
    expect(r.offline).toEqual([]);
  });
});
