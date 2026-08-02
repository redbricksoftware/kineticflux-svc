import { PlatformQueueHealthController } from './platformQueueHealth.controller.js';
import type { QueueHealthSnapshotService } from '../services/queueHealthSnapshot.service.js';
import type { QueueHealthStateService } from '../services/queueHealthState.service.js';
import type { QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';

const snap: QueueHealthSnapshotDTO = { queues: [], workers: [], wedgedCount: 0, recentFailures: [], generatedAt: 'iso' };

describe('PlatformQueueHealthController', () => {
  it('returns the cached snapshot when one exists', async () => {
    const state = { getLatest: jest.fn().mockResolvedValue(snap) } as unknown as QueueHealthStateService;
    const build = jest.fn();
    const svc = { build } as unknown as QueueHealthSnapshotService;
    const c = new PlatformQueueHealthController(svc, state);
    await expect(c.snapshot()).resolves.toBe(snap);
    expect(build).not.toHaveBeenCalled();
  });

  it('builds one synchronously when the cache is cold, unwrapping the build envelope', async () => {
    const state = { getLatest: jest.fn().mockResolvedValue(null) } as unknown as QueueHealthStateService;
    // build() now returns the { snapshot, degraded } envelope; the controller
    // unwraps and returns just the snapshot (SVC-BUG-228).
    const build = jest.fn().mockResolvedValue({ snapshot: snap, degraded: { queues: false, workers: false, recentFailures: false } });
    const svc = { build } as unknown as QueueHealthSnapshotService;
    const c = new PlatformQueueHealthController(svc, state);
    const got = await c.snapshot();
    expect(got).toBe(snap);
    expect(build).toHaveBeenCalled();
  });
});
