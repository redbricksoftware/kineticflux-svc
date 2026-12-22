import { Logger } from '@nestjs/common';
import { ReadinessService, READINESS_STATE_TIMEOUT_MS } from './readiness.service.js';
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

function makeService(readAllStates: jest.Mock): ReadinessService {
  const registry = { all: () => PROBES } as unknown as HealthProbeRegistry;
  const stateSvc = { readAllStates } as unknown as HealthStateService;
  const svc = new ReadinessService(registry, stateSvc);
  jest.spyOn((svc as unknown as { log: Logger }).log, 'warn').mockImplementation(() => {});
  return svc;
}

describe('ReadinessService', () => {
  it('reports not_ready until boot completes, even with everything up', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('up') }));

    const before = await svc.check();
    expect(before.status).toBe('not_ready');
    expect(before.bootComplete).toBe(false);
    expect(before.reasons).toContain('boot has not completed');

    svc.onApplicationBootstrap();
    const after = await svc.check();
    expect(after.status).toBe('ready');
    expect(after.reasons).toEqual([]);
  });

  it('is ready when critical deps are up, and reports non-critical deps without shedding', async () => {
    const svc = makeService(
      jest.fn().mockResolvedValue({
        'postgres-primary': state('up'),
        // A Vault outage disables credential reads but must NOT take the pod out
        // of rotation — flow CRUD, run history and auth all keep working.
        vault: state('down', 'connect ECONNREFUSED'),
      }),
    );
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('ready');
    expect(report.dependencies.vault).toMatchObject({ status: 'down', critical: false, lastErrorSummary: 'connect ECONNREFUSED' });
  });

  /** Only the reaper ends or repeats the run of a lost worker (svc-920-02), so its absence has to be seen. */
  it('stays ready but says that it is degraded when no reaper runs', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('up'), vault: state('up'), reaper: state('down', 'no live reapers') }));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report).toMatchObject({ status: 'ready', reasons: [], degraded: ['Run reaper is down: no live reapers'] });
  });

  it('is not degraded by what nobody has observed, and names a critical dependency only as a reason', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('down', 'gone') }));
    svc.onApplicationBootstrap();
    expect((await svc.check()).degraded).toEqual([]);
  });

  it('is not_ready when the Postgres writer is observed down', async () => {
    const svc = makeService(jest.fn().mockResolvedValue({ 'postgres-primary': state('down', 'terminating connection due to administrator command') }));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('not_ready');
    expect(report.reasons.join(' ')).toContain('Postgres (primary) is down');
    expect(report.dependencies['postgres-primary']).toMatchObject({ status: 'down', critical: true });
  });

  it('is not_ready when the health-state read REJECTS (Redis unreachable, first-hand)', async () => {
    const svc = makeService(jest.fn().mockRejectedValue(new Error('Command timed out')));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('not_ready');
    expect(report.reasons).toContain('redis is unreachable from this pod');
    expect(report.dependencies.redis).toMatchObject({ status: 'down', critical: true });
  });

  it('is not_ready — and still answers promptly — when the health-state read HANGS', async () => {
    jest.useFakeTimers();
    try {
      const svc = makeService(jest.fn().mockReturnValue(new Promise<never>(() => {})));
      svc.onApplicationBootstrap();

      const pending = svc.check();
      await jest.advanceTimersByTimeAsync(READINESS_STATE_TIMEOUT_MS + 50);
      const report = await pending;

      expect(report.status).toBe('not_ready');
      expect(report.dependencies.redis.status).toBe('down');
    } finally {
      jest.useRealTimers();
    }
  });

  it('stays ready when probe state is merely MISSING (fresh boot / leader handover)', async () => {
    // An empty hash means "nobody has polled yet", not "everything is down".
    // Failing readiness on absent information would let a stalled health poller
    // — or the 60s state TTL lapsing — take the entire fleet out of rotation.
    const svc = makeService(jest.fn().mockResolvedValue({}));
    svc.onApplicationBootstrap();

    const report = await svc.check();
    expect(report.status).toBe('ready');
    expect(report.dependencies['postgres-primary']).toMatchObject({ status: 'unknown', critical: true, lastCheckAt: null });
  });
});
