import { PlatformHealthReadService } from './platformHealthRead.service.js';

describe('PlatformHealthReadService', () => {
  it('orders entities by kind then displayName', async () => {
    const registry = {
      all: () => [
        { id: 'z', kind: 'service', displayName: 'Zeta' },
        { id: 'a', kind: 'store', displayName: 'Alpha' },
        { id: 'b', kind: 'service', displayName: 'Beta' },
      ],
    } as any;
    const state = { readAllStates: jest.fn().mockResolvedValue({}) } as any;
    const repo = {
      createQueryBuilder: () => ({
        where: () => ({ orderBy: () => ({ limit: () => ({ getMany: async () => [] }) }) }),
      }),
    } as any;
    const svc = new PlatformHealthReadService(registry, state, repo);
    const snap = await svc.snapshot();
    expect(snap.entities.map((e) => e.id)).toEqual(['b', 'z', 'a']);
  });

  it('marks an entity as unknown when state is missing', async () => {
    const registry = { all: () => [{ id: 'a', kind: 'service', displayName: 'A' }] } as any;
    const state = { readAllStates: jest.fn().mockResolvedValue({}) } as any;
    const repo = {
      createQueryBuilder: () => ({
        where: () => ({ orderBy: () => ({ limit: () => ({ getMany: async () => [] }) }) }),
      }),
    } as any;
    const svc = new PlatformHealthReadService(registry, state, repo);
    const snap = await svc.snapshot();
    expect(snap.entities[0].status).toBe('unknown');
  });
});
