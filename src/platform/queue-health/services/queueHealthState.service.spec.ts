import { QueueHealthStateService } from './queueHealthState.service';
import type { QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';

const baseSnap = (workers: WorkerRowDTO[]): QueueHealthSnapshotDTO => ({
  queues: [],
  workers,
  wedgedCount: 0,
  recentFailures: [],
  generatedAt: 'iso',
});

const w = (id: string): WorkerRowDTO => ({ workerId: id, queue: 'runs-default', version: '0.42.1', startedAt: 'iso', state: 'idle', currentJob: null });

describe('QueueHealthStateService', () => {
  it('returns no transitions on first apply (cold state)', () => {
    const svc = new QueueHealthStateService();
    const r = svc.applySnapshot(baseSnap([w('a')]));
    expect(r.online).toEqual([]);
    expect(r.offline).toEqual([]);
  });

  it('reports online transitions for new workers and offline transitions for missing ones', () => {
    const svc = new QueueHealthStateService();
    svc.applySnapshot(baseSnap([w('a'), w('b')]));
    const r = svc.applySnapshot(baseSnap([w('b'), w('c')]));
    expect(r.online.map((x) => x.workerId)).toEqual(['c']);
    expect(r.offline).toEqual(['a']);
  });

  it('exposes the latest snapshot via getLatest()', () => {
    const svc = new QueueHealthStateService();
    expect(svc.getLatest()).toBeNull();
    const snap = baseSnap([w('a')]);
    svc.applySnapshot(snap);
    expect(svc.getLatest()).toBe(snap);
  });
});
