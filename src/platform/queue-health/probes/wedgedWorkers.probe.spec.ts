// svc/src/platform/queue-health/probes/wedgedWorkers.probe.spec.ts
import { WedgedWorkersProbe } from './wedgedWorkers.probe';
import type { WorkerRowDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';

const row = (overrides: Partial<WorkerRowDTO>): WorkerRowDTO => ({
  workerId: 'w-1',
  queue: 'runs-default',
  version: '0.42.1',
  startedAt: '2026-05-23T11:00:00.000Z',
  state: 'online',
  currentJob: null,
  ...overrides,
});

describe('WedgedWorkersProbe', () => {
  it('returns 0 and empty list when no rows are wedged', () => {
    const probe = new WedgedWorkersProbe();
    const out = probe.derive([
      row({ workerId: 'a', state: 'online', currentJob: { flowRunId: 'r1', flowName: 'F', runningForMs: 1000 } }),
      row({ workerId: 'b', state: 'idle' }),
    ]);
    expect(out.wedgedCount).toBe(0);
    expect(out.wedged).toEqual([]);
  });

  it('returns only wedged rows with their currentJob', () => {
    const stuck = row({
      workerId: 'ghi-14',
      state: 'wedged',
      currentJob: { flowRunId: 'fr-stuck', flowName: 'Order import', runningForMs: 600_000 },
    });
    const probe = new WedgedWorkersProbe();
    const out = probe.derive([stuck, row({ workerId: 'def', state: 'idle' })]);
    expect(out.wedgedCount).toBe(1);
    expect(out.wedged).toEqual([stuck]);
  });
});
