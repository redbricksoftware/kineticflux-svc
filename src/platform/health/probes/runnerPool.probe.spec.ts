/**
 * RunnerPoolProbe spec — uses a hand-written Redis scan mock because
 * ioredis-mock is not installed in svc. The mock implements the SCAN
 * cursor protocol: returns all matching keys in a single page (cursor '0'
 * in → cursor '0' out means done).
 */
import { RunnerPoolProbe } from './runnerPool.probe';
import type Redis from 'ioredis';

function makeScanRedis(keys: string[]): Redis {
  return {
    scan: jest.fn().mockImplementation(
      (_cursor: string, _match: string, _pattern: string, _count: string, _n: number) =>
        Promise.resolve(['0', keys.filter((k) => k.startsWith('kf:health:worker:'))]),
    ),
  } as unknown as Redis;
}

describe('RunnerPoolProbe', () => {
  it('reports up with workersAlive count when keys exist', async () => {
    const r = makeScanRedis(['kf:health:worker:a', 'kf:health:worker:b']);
    const p = new RunnerPoolProbe(r);
    const res = await p.probe();
    expect(res.status).toBe('up');
    expect(res.detail?.workersAlive).toBe(2);
    expect(res.detail?.workerIds).toEqual(expect.arrayContaining(['a', 'b']));
  });

  it('reports down with workersAlive=0 when no keys', async () => {
    const r = makeScanRedis([]);
    const p = new RunnerPoolProbe(r);
    const res = await p.probe();
    expect(res.status).toBe('down');
    expect(res.detail?.workersAlive).toBe(0);
  });

  it('reports down with truncated errorSummary when scan throws', async () => {
    const r = {
      scan: jest.fn().mockRejectedValue(new Error('x'.repeat(250))),
    } as unknown as Redis;
    const p = new RunnerPoolProbe(r);
    const res = await p.probe();
    expect(res.status).toBe('down');
    expect(res.errorSummary?.length).toBe(200);
  });
});
