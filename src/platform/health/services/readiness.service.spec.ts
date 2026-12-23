import { Logger } from '@nestjs/common';
import { ReadinessService, READINESS_POSTGRES_TIMEOUT_MS } from './readiness.service.js';
import type { HealthStateService, EntityState } from './healthState.service.js';
import type { HealthProbe } from '../probes/healthProbe.interface.js';
import type { HealthProbeRegistry } from '../probes/healthProbeRegistry.js';

function probe(id: string, displayName: string): HealthProbe {
  return { id, kind: 'store', displayName, probe: () => Promise.resolve({ status: 'up' as const }) };
}

const PROBES: HealthProbe[] = [probe('postgres-primary', 'Postgres (primary)'), probe('vault', 'Vault'), probe('token-svc', 'token-svc'), probe('reaper', 'Run reaper')];

function state(status: EntityState['status'], errorSummary: string | null = null): EntityState {
  return {
    status,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastCheckAt: new Date().toISOString(),
    lastTransitionAt: null,
    lastErrorSummary: errorSummary,
  };
}

const REDIS_DOWN = 'redis is unreachable from this pod';

/** `postgres`: what this pod sees itself. */
function makeService(readAllStates: jest.Mock, postgres: HealthProbe['probe'] = () => Promise.resolve({ status: 'up' })): ReadinessService {
  const probes = PROBES.map((p) => (p.id === 'postgres-primary' ? { ...p, probe: postgres } : p));
  const registry = { all: () => probes } as unknown as HealthProbeRegistry;
  const stateSvc = { readAllStates } as unknown as HealthStateService;
  const svc = new ReadinessService(registry, stateSvc);
  jest.spyOn((svc as unknown as { log: Logger }).log, 'warn').mockImplementation(() => {});
  return svc;
}

describe('ReadinessService', () => {
  it('reports not_ready until boot completes, even with everything up', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({}));

    const before = await svc.check();
    expect(before.status).toBe('not_ready');
    expect(before.bootComplete).toBe(false);
    expect(before.reasons).toContain('boot has not completed');

    svc.onApplicationBootstrap();
    const after = await svc.check();
    expect(after.status).toBe('ready');
    expect(after.reasons).toEqual([]);
    expect(after.degraded).toEqual([]);
  });

  it('is ready when critical deps are up, and reports non-critical deps without shedding', async () => {
    // A Vault outage disables credential reads but must NOT take the pod out
    // of rotation — flow CRUD, run history and auth all keep working.
    const svc = makeService(jest.fn().mockResolvedValue({ vault: state('down', 'connect ECONNREFUSED') }));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('ready');
    expect(report.degraded).toEqual(['Vault is down: connect ECONNREFUSED']);
    expect(report.dependencies.vault).toMatchObject({ status: 'down', critical: false, lastErrorSummary: 'connect ECONNREFUSED' });
  });

  /** Only the reaper ends or repeats the run of a lost worker (svc-920-02), so its absence has to be seen. */
  it('stays ready but says that it is degraded when no reaper runs', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('up'), vault: state('up'), reaper: state('down', 'no live reapers') }));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report).toMatchObject({ status: 'ready', reasons: [], degraded: ['Run reaper is down: no live reapers'] });
  });

  it('is not_ready when this pod cannot reach the Postgres writer, whatever the others see', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('up') }), () => Promise.resolve({ status: 'down', errorSummary: 'terminating connection due to administrator command' }));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('not_ready');
    expect(report.reasons).toEqual(['Postgres (primary) is down: terminating connection due to administrator command']);
    expect(report.dependencies['postgres-primary']).toMatchObject({ status: 'down', critical: true });
  });

  it('shows no credential from the error of the Postgres check, since the endpoint is public (svc-963-01)', async () => {
    const key = `ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)}`;
    const svc = makeService(jest.fn().mockResolvedValue({}), () => Promise.reject(new Error(`refused with ${key}, ${'so '.repeat(500)}`)));
    svc.onApplicationBootstrap();
    const { reasons, dependencies } = await svc.check();
    expect(reasons).toEqual([expect.stringContaining('is down: refused with [REDACTED], so')]);
    expect(dependencies['postgres-primary'].lastErrorSummary?.length).toBeLessThanOrEqual(200);
  });

  it('stays ready when only the pod that polls for all cannot reach Postgres', async () => {
    // Every pod reads the same state: a local fault of that one would empty the fleet.
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('down', 'connect ETIMEDOUT') }));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('ready');
    expect(report.dependencies['postgres-primary']).toMatchObject({ status: 'up' });
  });

  // svc-911-01: Redis is down for all pods at once, and people can still sign in and work (D42).
  it('stays ready, and says that Redis is down, when the health-state read REJECTS', async () => {
    const svc = makeService(jest.fn().mockRejectedValue(new Error('Command timed out')));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('ready');
    expect(report.reasons).toEqual([]);
    expect(report.degraded).toEqual([REDIS_DOWN]);
    expect(report.dependencies.redis).toMatchObject({ status: 'down', critical: false });
  });

  it('still answers promptly when both reads HANG: Redis only degrades, Postgres makes it not_ready', async () => {
    jest.useFakeTimers();
    try {
      const postgres = jest.fn(() => new Promise<never>(() => {}));
      const svc = makeService(jest.fn().mockReturnValue(new Promise<never>(() => {})), postgres);
      svc.onApplicationBootstrap();

      const pending = Promise.all([svc.check(), svc.check()]);
      await jest.advanceTimersByTimeAsync(READINESS_POSTGRES_TIMEOUT_MS + 50);
      const [report] = await pending;

      expect(report.status).toBe('not_ready');
      expect(report.reasons).toEqual([`Postgres (primary) is down: no answer within ${READINESS_POSTGRES_TIMEOUT_MS}ms`]);
      expect(report.degraded).toEqual([REDIS_DOWN]);
      // The endpoint is public and the probe has one connection: callers share a query.
      expect(postgres).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks Postgres again for the next check', async () => {
    const postgres = jest.fn<ReturnType<HealthProbe['probe']>, []>().mockResolvedValueOnce({ status: 'down', errorSummary: 'x' }).mockResolvedValue({ status: 'up' });
    const svc = makeService(jest.fn().mockResolvedValue({}), postgres);
    svc.onApplicationBootstrap();
    expect((await svc.check()).status).toBe('not_ready');
    expect((await svc.check()).status).toBe('ready');
  });

  it('stays ready when probe state is merely MISSING (fresh boot / leader handover)', async () => {
    // An empty hash means "nobody has polled yet", not "everything is down".
    const svc = makeService(jest.fn().mockResolvedValue({}));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('ready');
    expect(report.dependencies.vault).toMatchObject({ status: 'unknown', lastCheckAt: null });
  });
});
