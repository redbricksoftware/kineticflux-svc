import type { DataSource } from 'typeorm';
import { RunnerPoolProbe } from './runnerPool.probe.js';

const probe = (query: jest.Mock) => new RunnerPoolProbe({ manager: { query } } as unknown as DataSource).probe();

/** Which workers count as alive: src/runs/services/waitingRuns.int-spec.ts, with a real Postgres. */
describe('RunnerPoolProbe', () => {
  it('reports up with the workers that are registered', async () => {
    await expect(probe(jest.fn().mockResolvedValue([{ workerId: 'a' }, { workerId: 'b' }]))).resolves.toEqual({ status: 'up', detail: { workersAlive: 2, workerIds: ['a', 'b'] } });
  });

  it('reports down with workersAlive=0 when there is none', async () => {
    await expect(probe(jest.fn().mockResolvedValue([]))).resolves.toMatchObject({ status: 'down', detail: { workersAlive: 0 } });
  });

  it('reports down with truncated errorSummary when the database does not answer', async () => {
    const res = await probe(jest.fn().mockRejectedValue(new Error('word '.repeat(50))));
    expect(res.status).toBe('down');
    expect(res.errorSummary?.length).toBe(200);
  });
});
