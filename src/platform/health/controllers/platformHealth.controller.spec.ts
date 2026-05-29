import { PlatformHealthController } from './platformHealth.controller.js';

describe('PlatformHealthController', () => {
  it('delegates snapshot to the read service', async () => {
    const read = { snapshot: jest.fn().mockResolvedValue({ entities: [], recentTransitions: [] }) } as any;
    const sse = { subject$: { pipe: jest.fn() } } as any;
    const c = new PlatformHealthController(read, sse);
    await c.snapshot();
    expect(read.snapshot).toHaveBeenCalled();
  });
});
