// svc/src/platform/cost-usage-rollup/probes/runnerCompute.probe.spec.ts
import { RunnerComputeProbe } from './runnerCompute.probe.js';

describe('RunnerComputeProbe', () => {
  it('issues the SUM(durationMs) FILTER query and folds rows', async () => {
    const repo = {
      query: jest.fn().mockResolvedValue([
        { organizationId: 'a', compute_24h: '8000', compute_7d: '15000' },
        { organizationId: 'b', compute_24h: '12000', compute_7d: '12000' },
      ]),
    } as any;
    const out = await new RunnerComputeProbe(repo).probe();
    expect(out).toEqual([
      { organizationId: 'a', computeMs24h: '8000', computeMs7d: '15000' },
      { organizationId: 'b', computeMs24h: '12000', computeMs7d: '12000' },
    ]);
    expect(repo.query).toHaveBeenCalledTimes(1);
    const sql = (repo.query as jest.Mock).mock.calls[0][0] as string;
    expect(sql).toMatch(/SUM\("durationMs"\) FILTER \(WHERE "createdAt" >= now\(\) - interval '24 hours'\)/);
    expect(sql).toMatch(/SUM\("durationMs"\) FILTER \(WHERE "createdAt" >= now\(\) - interval '7 days'\)/);
    expect(sql).toMatch(/"durationMs" IS NOT NULL/);
    expect(sql).toMatch(/GROUP BY "organizationId"/);
  });

  it('returns null compute values as "0"', async () => {
    const repo = {
      query: jest.fn().mockResolvedValue([
        { organizationId: 'a', compute_24h: null, compute_7d: '500' },
      ]),
    } as any;
    const out = await new RunnerComputeProbe(repo).probe();
    expect(out[0].computeMs24h).toBe('0');
    expect(out[0].computeMs7d).toBe('500');
  });
});
