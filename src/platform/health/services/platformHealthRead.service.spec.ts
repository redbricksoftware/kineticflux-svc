import type { Repository } from 'typeorm';
import type { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { PlatformHealthReadService } from './platformHealthRead.service.js';
import type { HealthProbe } from '../probes/healthProbe.interface.js';
import type { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';
import type { HealthStateService } from './healthState.service.js';

interface RegistryMock {
  all: () => readonly HealthProbe[];
}
interface StateMock {
  readAllStates: jest.Mock;
}
interface RepoMock {
  createQueryBuilder: () => {
    where: () => { orderBy: () => { limit: () => { getMany: () => Promise<PlatformHealthTransition[]> } } };
  };
}

const asRegistry = (m: RegistryMock): HealthProbeRegistry => m as unknown as HealthProbeRegistry;
const asState = (m: StateMock): HealthStateService => m as unknown as HealthStateService;
const asRepo = (m: RepoMock): Repository<PlatformHealthTransition> => m as unknown as Repository<PlatformHealthTransition>;

const emptyChain: RepoMock = {
  createQueryBuilder: () => ({
    where: () => ({ orderBy: () => ({ limit: () => ({ getMany: () => Promise.resolve([]) }) }) }),
  }),
};

// Minimal stub for HealthProbe.probe(); it is never called by PlatformHealthReadService.snapshot()
// (snapshot reads from healthState, not by invoking probes directly).
const stubProbe = (): Promise<{ status: 'up' }> => Promise.resolve({ status: 'up' });

describe('PlatformHealthReadService', () => {
  it('orders entities by kind then displayName', async () => {
    const registry: RegistryMock = {
      all: () => [
        { id: 'z', kind: 'service', displayName: 'Zeta', probe: stubProbe },
        { id: 'a', kind: 'store', displayName: 'Alpha', probe: stubProbe },
        { id: 'b', kind: 'service', displayName: 'Beta', probe: stubProbe },
      ],
    };
    const state: StateMock = { readAllStates: jest.fn().mockResolvedValue({}) };
    const svc = new PlatformHealthReadService(asRegistry(registry), asState(state), asRepo(emptyChain));
    const snap = await svc.snapshot();
    expect(snap.entities.map((e) => e.id)).toEqual(['b', 'z', 'a']);
  });

  it('marks an entity as unknown when state is missing', async () => {
    const registry: RegistryMock = { all: () => [{ id: 'a', kind: 'service', displayName: 'A', probe: stubProbe }] };
    const state: StateMock = { readAllStates: jest.fn().mockResolvedValue({}) };
    const svc = new PlatformHealthReadService(asRegistry(registry), asState(state), asRepo(emptyChain));
    const snap = await svc.snapshot();
    expect(snap.entities[0].status).toBe('unknown');
  });

  // SVC-BUG-211: a health-Redis outage that hangs hgetall must NOT hang the
  // admin HTTP read — the read path degrades to all-'unknown' within the bound.
  it('degrades to unknown (never hangs) when readAllStates never resolves', async () => {
    jest.useFakeTimers();
    try {
      const registry: RegistryMock = {
        all: () => [
          { id: 'a', kind: 'service', displayName: 'A', probe: stubProbe },
          { id: 'b', kind: 'store', displayName: 'B', probe: stubProbe },
        ],
      };
      // Never-resolving read — simulates a wedged HEALTH_REDIS hgetall.
      const state: StateMock = { readAllStates: jest.fn().mockReturnValue(new Promise(() => {})) };
      const svc = new PlatformHealthReadService(asRegistry(registry), asState(state), asRepo(emptyChain));

      const p = svc.snapshot();
      await jest.advanceTimersByTimeAsync(3_000);
      const snap = await p;

      // Both entities fall back to 'unknown' — the read resolved (did not hang).
      expect(snap.entities.map((e) => e.id)).toEqual(['a', 'b']);
      expect(snap.entities.every((e) => e.status === 'unknown')).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
