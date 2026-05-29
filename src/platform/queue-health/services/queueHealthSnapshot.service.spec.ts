// svc/src/platform/queue-health/services/queueHealthSnapshot.service.spec.ts
import { QueueHealthSnapshotService } from './queueHealthSnapshot.service.js';
import type { QueueDepthProbe } from '../probes/queueDepth.probe.js';
import type { LiveWorkersProbe } from '../probes/liveWorkers.probe.js';
import type { WedgedWorkersProbe } from '../probes/wedgedWorkers.probe.js';
import type { RecentFailuresProbe } from '../probes/recentFailures.probe.js';
import type { Queue } from 'bullmq';

describe('QueueHealthSnapshotService', () => {
  const fakeQueue = { name: 'q' } as unknown as Queue;

  it('composes one snapshot envelope from the four probes', async () => {
    const queueDepth: jest.Mocked<Partial<QueueDepthProbe>> = {
      probe: jest.fn().mockImplementation((name: string) =>
        Promise.resolve({ name, wait: 1, active: 2, delayed: 0, failed: 0, completedLastHour: 5, completedLastHourCappedAt500: false }),
      ),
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

    const svc = new QueueHealthSnapshotService(
      queueDepth as QueueDepthProbe,
      liveWorkers as LiveWorkersProbe,
      wedgedWorkers as WedgedWorkersProbe,
      recentFailures as RecentFailuresProbe,
      { 'runs-default': fakeQueue, 'runs-high': fakeQueue, 'runs-low': fakeQueue },
    );

    const snap = await svc.build();
    expect(snap.queues.map((q) => q.name).sort()).toEqual(['runs-default', 'runs-high', 'runs-low']);
    expect(snap.workers).toHaveLength(1);
    expect(snap.wedgedCount).toBe(1);
    expect(snap.recentFailures).toHaveLength(1);
    expect(typeof snap.generatedAt).toBe('string');
  });
});
