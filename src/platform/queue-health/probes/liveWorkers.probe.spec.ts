// svc/src/platform/queue-health/probes/liveWorkers.probe.spec.ts
import { LiveWorkersProbe } from './liveWorkers.probe.js';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';

type Worker = { workerId: string; tiers: string[]; version: string | null; startedAt: Date };

/** The registered workers, and the runs that they have. */
function makeFlowRunRepo(workers: Worker[], rows: Array<Partial<FlowRun>>): Repository<FlowRun> {
  const chain = { getRawMany: jest.fn().mockResolvedValue(rows) } as Record<string, jest.Mock>;
  for (const method of ['innerJoin', 'select', 'addSelect', 'where', 'andWhere']) chain[method] = jest.fn().mockReturnThis();
  return { createQueryBuilder: jest.fn().mockReturnValue(chain), manager: { query: jest.fn().mockResolvedValue(workers) } } as unknown as Repository<FlowRun>;
}

describe('LiveWorkersProbe', () => {
  const now = Date.UTC(2026, 4, 23, 12, 0, 0);
  beforeAll(() => jest.useFakeTimers().setSystemTime(now));
  afterAll(() => jest.useRealTimers());

  const worker = (workerId: string, tiers = ['DEFAULT'], version: string | null = '0.42.1'): Worker => ({ workerId, tiers, version, startedAt: new Date('2026-05-23T11:30:00.000Z') });

  it('joins the registered workers with currently-RUNNING flow_runs and tags each worker state', async () => {
    const flowRuns = makeFlowRunRepo(
      [worker('abc'), worker('def', ['HIGH', 'DEFAULT', 'LOW'], null)],
      [{ workerId: 'abc', flowRunId: 'fr-1', flowName: 'Lead sync', startedAt: new Date(now - 15_000), heartbeatAt: new Date(now - 5_000) } as Partial<FlowRun>],
    );
    await expect(new LiveWorkersProbe(flowRuns, 120).probe()).resolves.toEqual([
      { workerId: 'abc', queue: 'runs-default', version: '0.42.1', startedAt: '2026-05-23T11:30:00.000Z', state: 'online', currentJob: { flowRunId: 'fr-1', flowName: 'Lead sync', runningForMs: 15_000 } },
      { workerId: 'def', queue: 'runs-high, runs-default, runs-low', version: 'unknown', startedAt: '2026-05-23T11:30:00.000Z', state: 'idle', currentJob: null },
    ]);
  });

  it('marks state=wedged when the matched run has stale heartbeatAt', async () => {
    const flowRuns = makeFlowRunRepo([worker('ghi')], [{ workerId: 'ghi', flowRunId: 'fr-stuck', flowName: 'Order import', startedAt: new Date(now - 600_000), heartbeatAt: new Date(now - 240_000) } as Partial<FlowRun>]);
    const [row] = await new LiveWorkersProbe(flowRuns, 120).probe();
    expect(row.state).toBe('wedged');
    expect(row.currentJob?.flowRunId).toBe('fr-stuck');
  });
});
