import { PlatformQueueHealthController } from './platformQueueHealth.controller';
import type { QueueHealthSnapshotService } from '../services/queueHealthSnapshot.service';
import type { QueueHealthStateService } from '../services/queueHealthState.service';
import type { QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';

const snap: QueueHealthSnapshotDTO = { queues: [], workers: [], wedgedCount: 0, recentFailures: [], generatedAt: 'iso' };

describe('PlatformQueueHealthController', () => {
  it('returns the cached snapshot when one exists', async () => {
    const state = { getLatest: jest.fn().mockReturnValue(snap) } as unknown as QueueHealthStateService;
    const svc = { build: jest.fn() } as unknown as QueueHealthSnapshotService;
    const c = new PlatformQueueHealthController(svc, state);
    await expect(c.snapshot()).resolves.toBe(snap);
    expect(svc.build).not.toHaveBeenCalled();
  });

  it('builds one synchronously when the cache is cold', async () => {
    const state = { getLatest: jest.fn().mockReturnValue(null), applySnapshot: jest.fn() } as unknown as QueueHealthStateService;
    const svc = { build: jest.fn().mockResolvedValue(snap) } as unknown as QueueHealthSnapshotService;
    const c = new PlatformQueueHealthController(svc, state);
    const got = await c.snapshot();
    expect(got).toBe(snap);
    expect(svc.build).toHaveBeenCalled();
  });
});
