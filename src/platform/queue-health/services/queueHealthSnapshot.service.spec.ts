// svc/src/platform/queue-health/services/queueHealthSnapshot.service.spec.ts
import { QueueHealthSnapshotService } from './queueHealthSnapshot.service.js';
import { WedgedWorkersProbe } from '../probes/wedgedWorkers.probe.js';
import type { QueueDepthProbe } from '../probes/queueDepth.probe.js';
import type { LiveWorkersProbe } from '../probes/liveWorkers.probe.js';
import type { RecentFailuresProbe } from '../probes/recentFailures.probe.js';
import type { Queue } from 'bullmq';
import type { WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';

describe('QueueHealthSnapshotService', () => {
  const fakeQueue = { name: 'q' } as unknown as Queue;

  it('composes one snapshot envelope from the four probes', async () => {
    const queueDepth: jest.Mocked<Partial<QueueDepthProbe>> = {
      probe: jest.fn().mockImplementation((name: string) => Promise.resolve({ name, wait: 1, active: 2, delayed: 0, failed: 0, completedLastHour: 5, completedLastHourCappedAt500: false })),
    };
    const liveWorkers: jest.Mocked<Partial<LiveWorkersProbe>> = {
      probe: jest.fn().mockResolvedValue([{ workerId: 'a', queue: 'runs-default', version: '0.42.1', startedAt: 'now', state: 'wedged', currentJob: { flowRunId: 'fr', flowName: 'F', runningForMs: 1 } }]),
    };
    const wedgedWorkers: jest.Mocked<Partial<WedgedWorkersProbe>> = {
      derive: jest.fn().mockReturnValue({ wedgedCount: 1, wedged: [] }),
    };
    const recentFailures: jest.Mocked<Partial<RecentFailuresProbe>> = {
      probe: jest.fn().mockResolvedValue([{ flowRunId: 'rf', orgName: 'o', flowName: 'F', errorClass: null, failedAt: 'iso' }]),
    };

    const svc = new QueueHealthSnapshotService(queueDepth as QueueDepthProbe, liveWorkers as LiveWorkersProbe, wedgedWorkers as WedgedWorkersProbe, recentFailures as RecentFailuresProbe, {
      'runs-default': fakeQueue,
      'runs-high': fakeQueue,
      'runs-low': fakeQueue,
    });

    const snap = await svc.build();
    expect(snap.queues.map((q) => q.name).sort()).toEqual(['runs-default', 'runs-high', 'runs-low']);
    expect(snap.workers).toHaveLength(1);
    expect(snap.wedgedCount).toBe(1);
    expect(snap.recentFailures).toHaveLength(1);
    expect(typeof snap.generatedAt).toBe('string');
  });

  // svc-27-F6: assert that build() feeds the exact liveWorkers array into
  // wedgedWorkers.derive — so wiring drift (passing the wrong array or skipping
  // derive) is caught here, not only by the mock returning a predetermined count.
  it('passes the liveWorkers probe result directly into wedgedWorkers.derive', async () => {
    const liveWorkersList: WorkerRowDTO[] = [
      { workerId: 'w1', queue: 'runs-default', version: '1.0.0', startedAt: 'now', state: 'wedged', currentJob: null },
      { workerId: 'w2', queue: 'runs-high', version: '1.0.0', startedAt: 'now', state: 'idle', currentJob: null },
    ];

    const queueDepth: jest.Mocked<Partial<QueueDepthProbe>> = {
      probe: jest.fn().mockImplementation((name: string) => Promise.resolve({ name, wait: 0, active: 0, delayed: 0, failed: 0, completedLastHour: 0, completedLastHourCappedAt500: false })),
    };
    const liveWorkers: jest.Mocked<Partial<LiveWorkersProbe>> = {
      probe: jest.fn().mockResolvedValue(liveWorkersList),
    };
    // Use the REAL WedgedWorkersProbe to verify the derive wiring, not a mock.
    // This ensures wedgedCount reflects the actual worker list, not a preset value.
    const realWedgedWorkers = new WedgedWorkersProbe();
    const recentFailures: jest.Mocked<Partial<RecentFailuresProbe>> = {
      probe: jest.fn().mockResolvedValue([]),
    };

    const svc = new QueueHealthSnapshotService(queueDepth as QueueDepthProbe, liveWorkers as LiveWorkersProbe, realWedgedWorkers, recentFailures as RecentFailuresProbe, {
      'runs-default': fakeQueue,
      'runs-high': fakeQueue,
      'runs-low': fakeQueue,
    });

    const snap = await svc.build();

    // The real derive logic: only w1 is wedged → wedgedCount === 1.
    // If build() passed the wrong workers array (or skipped derive), this fails.
    expect(snap.wedgedCount).toBe(1);
    expect(snap.workers).toEqual(liveWorkersList);
  });

  // svc-27-F6: empty-workers / no-failures path — verifies the service handles
  // the zero-worker baseline without errors or incorrect field values.
  it('returns empty snapshot when no workers or failures are present', async () => {
    const queueDepth: jest.Mocked<Partial<QueueDepthProbe>> = {
      probe: jest.fn().mockImplementation((name: string) => Promise.resolve({ name, wait: 0, active: 0, delayed: 0, failed: 0, completedLastHour: 0, completedLastHourCappedAt500: false })),
    };
    const liveWorkers: jest.Mocked<Partial<LiveWorkersProbe>> = {
      probe: jest.fn().mockResolvedValue([]),
    };
    const realWedgedWorkers = new WedgedWorkersProbe();
    const recentFailures: jest.Mocked<Partial<RecentFailuresProbe>> = {
      probe: jest.fn().mockResolvedValue([]),
    };

    const svc = new QueueHealthSnapshotService(queueDepth as QueueDepthProbe, liveWorkers as LiveWorkersProbe, realWedgedWorkers, recentFailures as RecentFailuresProbe, {
      'runs-default': fakeQueue,
      'runs-high': fakeQueue,
      'runs-low': fakeQueue,
    });

    const snap = await svc.build();
    expect(snap.workers).toHaveLength(0);
    expect(snap.wedgedCount).toBe(0);
    expect(snap.recentFailures).toHaveLength(0);
    expect(snap.queues).toHaveLength(3);
  });
});
