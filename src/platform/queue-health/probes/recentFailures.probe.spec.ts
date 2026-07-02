// svc/src/platform/queue-health/probes/recentFailures.probe.spec.ts
import { RecentFailuresProbe } from './recentFailures.probe.js';
import type { Repository } from 'typeorm';
import type { FlowRun } from '@kineticflux/shared-dto';

type RawRow = { flowRunId: string; orgName: string; flowName: string; errorClass: string | null; failedAt: Date };

function makeRepo(rows: RawRow[]): Repository<FlowRun> {
  const qb = {
    innerJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
  return { createQueryBuilder: jest.fn().mockReturnValue(qb) } as unknown as Repository<FlowRun>;
}

describe('RecentFailuresProbe', () => {
  it('returns up to 10 cross-org failures, ISO-stringified', async () => {
    const rows: RawRow[] = Array.from({ length: 12 }, (_, i) => ({
      flowRunId: `fr-${i}`,
      orgName: `org-${i}`,
      flowName: `Flow ${i}`,
      errorClass: i % 2 ? 'RateLimitError' : null,
      failedAt: new Date(Date.UTC(2026, 4, 23, 12, 0, i)),
    }));
    const probe = new RecentFailuresProbe(makeRepo(rows));
    const out = await probe.probe();
    expect(out).toHaveLength(10);
    expect(out[0].flowRunId).toBe('fr-0');
    expect(out[0].failedAt).toBe('2026-05-23T12:00:00.000Z');
    expect(out[1].errorClass).toBe('RateLimitError');
  });

  it('returns an empty array when there are no failed runs', async () => {
    const probe = new RecentFailuresProbe(makeRepo([]));
    const out = await probe.probe();
    expect(out).toEqual([]);
  });

  it("SVC-BUG-005: selects error->>'type', not error->>'class' (FlowRun.error is written as {type,message})", async () => {
    const repo = makeRepo([]);
    const probe = new RecentFailuresProbe(repo);
    await probe.probe();

    const qb = (repo.createQueryBuilder as jest.Mock).mock.results[0].value as { addSelect: jest.Mock };
    const errorClassCall = (qb.addSelect.mock.calls as unknown[][]).find((call) => call[1] === 'errorClass');
    expect(errorClassCall?.[0]).toBe(`r.error->>'type'`);
  });
});
