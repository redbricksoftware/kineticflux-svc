// svc/src/platform/queue-health/probes/liveWorkers.probe.spec.ts
import { LiveWorkersProbe } from './liveWorkers.probe.js';
import type { Redis } from 'ioredis';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';

function makeRedis(payloads: Record<string, string>): Redis {
  const keys = Object.keys(payloads);
  return {
    scan: jest.fn().mockImplementation((cursor: string) => {
      if (cursor === '0') return Promise.resolve(['0', keys]);
      return Promise.resolve(['0', []]);
    }),
    mget: jest.fn().mockImplementation((...ks: string[]) => Promise.resolve(ks.map((k) => payloads[k] ?? null))),
  } as unknown as Redis;
}

function makeFlowRunRepo(rows: Array<Partial<FlowRun>>): Repository<FlowRun> {
  return {
    createQueryBuilder: jest.fn().mockReturnValue({
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rows),
    }),
  } as unknown as Repository<FlowRun>;
}

describe('LiveWorkersProbe', () => {
  const now = Date.UTC(2026, 4, 23, 12, 0, 0);
  beforeAll(() => jest.useFakeTimers().setSystemTime(now));
  afterAll(() => jest.useRealTimers());

  it('joins heartbeats with currently-RUNNING flow_runs and tags each worker state', async () => {
    const redis = makeRedis({
      'kf:health:worker:abc-12-1700000000000': JSON.stringify({
        startedAt: '2026-05-23T11:30:00.000Z',
        version: '0.42.1',
        pid: 12,
        queue: 'runs-default',
      }),
      'kf:health:worker:def-13-1700000000001': JSON.stringify({
        startedAt: '2026-05-23T11:31:00.000Z',
        version: '0.42.1',
        pid: 13,
        queue: 'runs-high',
      }),
    });
    const flowRuns = makeFlowRunRepo([
      {
        workerId: 'abc-12-1700000000000',
        flowRunId: 'fr-1',
        flowName: 'Lead sync',
        startedAt: new Date(now - 15_000) as unknown as FlowRun['startedAt'],
        heartbeatAt: new Date(now - 5_000) as unknown as FlowRun['heartbeatAt'],
      } as Partial<FlowRun>,
    ] as unknown as Array<Partial<FlowRun>>);

    const probe = new LiveWorkersProbe(redis, flowRuns, 120);
    const rows = await probe.probe();

    expect(rows).toHaveLength(2);
    const abc = rows.find((r) => r.workerId === 'abc-12-1700000000000')!;
    expect(abc.queue).toBe('runs-default');
    expect(abc.state).toBe('online');
    expect(abc.currentJob).toEqual({ flowRunId: 'fr-1', flowName: 'Lead sync', runningForMs: 15_000 });

    const def = rows.find((r) => r.workerId === 'def-13-1700000000001')!;
    expect(def.state).toBe('idle');
    expect(def.currentJob).toBeNull();
  });

  it('renders queue=null for legacy heartbeats missing the queue field', async () => {
    const redis = makeRedis({
      'kf:health:worker:legacy-1': JSON.stringify({ startedAt: '2026-05-23T11:30:00.000Z', version: '0.41.0', pid: 99 }),
    });
    const probe = new LiveWorkersProbe(redis, makeFlowRunRepo([]), 120);
    const rows = await probe.probe();

    expect(rows[0].queue).toBeNull();
    expect(rows[0].state).toBe('idle');
  });

  it('marks state=wedged when the matched run has stale heartbeatAt', async () => {
    const redis = makeRedis({
      'kf:health:worker:ghi-14-1700000000002': JSON.stringify({
        startedAt: '2026-05-23T11:00:00.000Z',
        version: '0.42.0',
        pid: 14,
        queue: 'runs-default',
      }),
    });
    const flowRuns = makeFlowRunRepo([
      {
        workerId: 'ghi-14-1700000000002',
        flowRunId: 'fr-stuck',
        flowName: 'Order import',
        startedAt: new Date(now - 600_000) as unknown as FlowRun['startedAt'],
        heartbeatAt: new Date(now - 240_000) as unknown as FlowRun['heartbeatAt'],
      } as Partial<FlowRun>,
    ] as unknown as Array<Partial<FlowRun>>);

    const probe = new LiveWorkersProbe(redis, flowRuns, 120);
    const rows = await probe.probe();

    expect(rows[0].state).toBe('wedged');
    expect(rows[0].currentJob?.flowRunId).toBe('fr-stuck');
  });
});
