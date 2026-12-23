// svc/src/platform/queue-health/services/queueHealthSnapshot.service.spec.ts
import { Logger } from '@nestjs/common';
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
    expect(snap.unavailable).toEqual({ queues: false, workers: false, recentFailures: false });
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

  // SVC-BUG-228: a probe that never resolves must degrade ONLY its own section
  // within the timeout, not hang the whole build — and the other (resolving)
  // probes must still populate. Proves per-probe isolation + the bound.
  it('degrades only the workers section when its probe never resolves', async () => {
    jest.useFakeTimers();
    try {
      const queueDepth: jest.Mocked<Partial<QueueDepthProbe>> = {
        probe: jest.fn().mockImplementation((name: string) => Promise.resolve({ name, wait: 2, active: 1, delayed: 0, failed: 0, completedLastHour: 3, completedLastHourCappedAt500: false })),
      };
      // liveWorkers hangs forever (simulates a wedged HEALTH_REDIS scan/mget).
      const liveWorkers: jest.Mocked<Partial<LiveWorkersProbe>> = { probe: jest.fn().mockReturnValue(new Promise(() => {})) };
      const realWedgedWorkers = new WedgedWorkersProbe();
      const recentFailures: jest.Mocked<Partial<RecentFailuresProbe>> = {
        probe: jest.fn().mockResolvedValue([{ flowRunId: 'rf', orgName: 'o', flowName: 'F', errorClass: null, failedAt: 'iso' }]),
      };

      const svc = new QueueHealthSnapshotService(queueDepth as QueueDepthProbe, liveWorkers as LiveWorkersProbe, realWedgedWorkers, recentFailures as RecentFailuresProbe, {
        'runs-default': fakeQueue,
        'runs-high': fakeQueue,
        'runs-low': fakeQueue,
      });

      const p = svc.build();
      await jest.advanceTimersByTimeAsync(3_000);
      const snap = await p;

      // workers section empty + flagged degraded...
      expect(snap.workers).toEqual([]);
      expect(snap.wedgedCount).toBe(0);
      expect(snap.unavailable.workers).toBe(true);
      // ...but queues + recentFailures still populated from their resolving probes.
      expect(snap.unavailable.queues).toBe(false);
      expect(snap.unavailable.recentFailures).toBe(false);
      expect(snap.queues).toHaveLength(3);
      expect(snap.queues[0].wait).toBe(2);
      expect(snap.recentFailures).toHaveLength(1);
    } finally {
      jest.useRealTimers();
    }
  });

  // Zeros alone look like an idle system. (svc-086-11)
  it('says which parts could not be read, and logs why once per outage', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const probe = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
    const svc = new QueueHealthSnapshotService(
      { probe } as unknown as QueueDepthProbe,
      { probe: jest.fn().mockResolvedValue([]) } as unknown as LiveWorkersProbe,
      new WedgedWorkersProbe(),
      { probe: jest.fn().mockResolvedValue([]) } as unknown as RecentFailuresProbe,
      { 'runs-default': fakeQueue, 'runs-high': fakeQueue, 'runs-low': fakeQueue },
    );
    try {
      for (let i = 0; i < 2; i++) expect((await svc.build()).unavailable).toEqual({ queues: true, workers: false, recentFailures: false });
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/queues.*ECONNREFUSED/)]]);

      probe.mockResolvedValue({ name: 'runs-default', wait: 0 });
      expect((await svc.build()).unavailable.queues).toBe(false);
      expect(log.mock.calls).toEqual([[expect.stringContaining('queues')]]);
      probe.mockRejectedValue(new Error('again'));
      await svc.build();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
