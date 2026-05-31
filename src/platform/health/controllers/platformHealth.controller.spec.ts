import type { HealthSseBroadcasterService } from '../services/healthSseBroadcaster.service.js';
import type { PlatformHealthReadService } from '../services/platformHealthRead.service.js';
import { PlatformHealthController } from './platformHealth.controller.js';

describe('PlatformHealthController', () => {
  it('delegates snapshot to the read service', async () => {
    const read = { snapshot: jest.fn().mockResolvedValue({ entities: [], recentTransitions: [] }) };
    const sse = { subject$: { pipe: jest.fn() } };
    const c = new PlatformHealthController(read as unknown as PlatformHealthReadService, sse as unknown as HealthSseBroadcasterService);
    await c.snapshot();
    expect(read.snapshot).toHaveBeenCalled();
  });
});
