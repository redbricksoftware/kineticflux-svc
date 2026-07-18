import type { Repository } from 'typeorm';
import type { WebhookDelivery } from '@kineticflux/shared-dto';
import { InboundRollupProbe } from './inboundRollup.probe.js';

describe('InboundRollupProbe', () => {
  function makeRepo(rows: Array<{ hour: Date; isAccepted: boolean; n: string }>): Repository<WebhookDelivery> {
    return {
      query: jest.fn().mockResolvedValue(rows),
    } as unknown as Repository<WebhookDelivery>;
  }

  it('zero-fills 24 buckets and aggregates KPI', async () => {
    const now = new Date();
    const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000);
    const repo = makeRepo([
      { hour: oneHourAgo, isAccepted: true, n: '5' },
      { hour: oneHourAgo, isAccepted: false, n: '2' },
    ]);
    const probe = new InboundRollupProbe(repo);

    const result = await probe.probe();

    expect(result.kpi).toEqual({ total: 7, accepted: 5, rejected: 2 });
    expect(result.hourly).toHaveLength(24);
    const filledBucket = result.hourly.find((b) => b.accepted === 5);
    expect(filledBucket).toBeDefined();
    expect(filledBucket!.rejected).toBe(2);
    const emptyBuckets = result.hourly.filter((b) => b.accepted === 0 && b.rejected === 0);
    expect(emptyBuckets.length).toBe(23);
  });

  it('returns zeroed KPI + 24 empty buckets when no rows', async () => {
    const probe = new InboundRollupProbe(makeRepo([]));
    const result = await probe.probe();
    expect(result.kpi).toEqual({ total: 0, accepted: 0, rejected: 0 });
    expect(result.hourly).toHaveLength(24);
    expect(result.hourly.every((b) => b.accepted === 0 && b.rejected === 0)).toBe(true);
  });

  // ── SVC-BUG-014: the truncated hour must be returned as a timestamptz ─────
  // (absolute instant) via a SECOND `AT TIME ZONE 'UTC'`, so node-postgres does
  // not parse a timestamp-without-tz using the Node process's LOCAL timezone and
  // shift the JS bucket key on a non-UTC process.
  it('emits SQL that re-applies AT TIME ZONE UTC so the hour is a timestamptz', async () => {
    const repo = makeRepo([]);
    const probe = new InboundRollupProbe(repo);
    await probe.probe();
    const sql = ((repo.query as jest.Mock).mock.calls[0] as unknown[])[0] as string;
    expect(sql).toContain(`date_trunc('hour', "receivedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
  });
});
