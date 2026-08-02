import type { Repository } from 'typeorm';
import type { WebhookDelivery } from '@kineticflux/shared-dto';
import { OutboundDlqProbe } from './outboundDlq.probe.js';

// The probe reads raw SQL projection rows (DB column names) — model as a loose record.
type RawRow = Record<string, unknown>;
type RepoMock = { query: jest.Mock<Promise<unknown>, [string, ...unknown[]]> };

describe('OutboundDlqProbe', () => {
  function makeRepo(rows: RawRow[]): RepoMock {
    return { query: jest.fn<Promise<unknown>, [string, ...unknown[]]>().mockResolvedValue(rows) };
  }
  function asRepo(repo: RepoMock): Repository<WebhookDelivery> {
    return repo as unknown as Repository<WebhookDelivery>;
  }

  it('returns DLQ rows shaped for the DTO', async () => {
    const repo = makeRepo([
      {
        webhookDeliveryId: 'd1',
        organizationId: 'o1',
        organizationName: 'Acme',
        flowId: 'f1',
        flowName: 'My flow',
        flowRunId: 'r1',
        status: 500,
        result: 'ERROR',
        errorMessage: 'boom',
        receivedAt: new Date('2026-05-24T10:00:00Z'),
        attemptCount: '1',
      },
    ]);
    const probe = new OutboundDlqProbe(asRepo(repo));
    const result = await probe.probe();
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      webhookDeliveryId: 'd1',
      organizationId: 'o1',
      organizationName: 'Acme',
      flowId: 'f1',
      flowName: 'My flow',
      flowRunId: 'r1',
      status: 500,
      result: 'ERROR',
      errorMessage: 'boom',
      receivedAt: '2026-05-24T10:00:00.000Z',
    });
  });

  it('passes nullable joins through unchanged', async () => {
    const repo = makeRepo([
      {
        webhookDeliveryId: 'd2',
        organizationId: 'o2',
        organizationName: null,
        flowId: null,
        flowName: null,
        flowRunId: null,
        status: 502,
        result: 'ERROR',
        errorMessage: null,
        receivedAt: new Date('2026-05-24T11:00:00Z'),
        attemptCount: '1',
      },
    ]);
    const probe = new OutboundDlqProbe(asRepo(repo));
    const result = await probe.probe();
    expect(result[0].organizationName).toBeNull();
    expect(result[0].flowName).toBeNull();
    expect(result[0].flowRunId).toBeNull();
  });

  describe('SVC-BUG-230 — per-delivery rollup', () => {
    function row(overrides: RawRow = {}): RawRow {
      return {
        webhookDeliveryId: 'd1',
        organizationId: 'o1',
        organizationName: 'Acme',
        flowId: 'f1',
        flowName: 'My flow',
        flowRunId: 'r1',
        status: 503,
        result: 'ERROR',
        errorMessage: '503 Service Unavailable',
        receivedAt: new Date('2026-05-24T10:00:00Z'),
        attemptCount: '1',
        ...overrides,
      };
    }

    it('annotates a multi-attempt dead letter with the attempts it burned', async () => {
      // `pg` hands COUNT(*) back as a bigint STRING — the probe must not compare
      // it numerically without parsing (a '4' > 1 string compare is a coin flip).
      const probe = new OutboundDlqProbe(asRepo(makeRepo([row({ attemptCount: '4' })])));
      const [result] = await probe.probe();
      expect(result.errorMessage).toBe('(4 failed attempts) 503 Service Unavailable');
    });

    it('leaves a single-attempt row byte-identical to the underlying message', async () => {
      const probe = new OutboundDlqProbe(asRepo(makeRepo([row({ attemptCount: '1' })])));
      const [result] = await probe.probe();
      expect(result.errorMessage).toBe('503 Service Unavailable');
    });

    it('handles a null errorMessage on a multi-attempt delivery without emitting "null"', async () => {
      const probe = new OutboundDlqProbe(asRepo(makeRepo([row({ attemptCount: '3', errorMessage: null })])));
      const [result] = await probe.probe();
      expect(result.errorMessage).toBe('(3 failed attempts)');
    });

    it('tolerates a numeric attemptCount and a missing one', async () => {
      const probe = new OutboundDlqProbe(asRepo(makeRepo([row({ attemptCount: 2 }), row({ webhookDeliveryId: 'd2', attemptCount: undefined })])));
      const results = await probe.probe();
      expect(results[0].errorMessage).toBe('(2 failed attempts) 503 Service Unavailable');
      expect(results[1].errorMessage).toBe('503 Service Unavailable');
    });
  });

  describe('SVC-BUG-230 — SQL contract', () => {
    // The rollup lives in SQL (the LIMIT 50 must apply AFTER collapsing, so it
    // cannot move into TypeScript). These assert the clauses that carry the
    // semantics; execution against a real Postgres is the e2e tier's job
    // (`npm run test:e2e:webhook-deliverability`).
    let sql: string;

    beforeAll(async () => {
      const repo = makeRepo([]);
      await new OutboundDlqProbe(asRepo(repo)).probe();
      sql = repo.query.mock.calls[0][0];
    });

    it('still scopes to outbound, non-ACCEPTED, 7 days, newest first, capped at 50', () => {
      expect(sql).toMatch(/d\.direction\s*=\s*'outbound'/);
      expect(sql).toMatch(/result\s*<>\s*'ACCEPTED'/);
      expect(sql).toMatch(/interval\s*'7 days'/);
      expect(sql).toMatch(/ORDER BY d\."receivedAt" DESC/);
      expect(sql).toMatch(/LIMIT 50/);
    });

    it('correlates attempts of one delivery by flowRunId, falling back to the row id', () => {
      // Without the COALESCE fallback every NULL-flowRunId row would share one
      // partition and a single unrelated success could suppress all of them.
      expect(sql).toMatch(/COALESCE\(d\."flowRunId"::text, d\."webhookDeliveryId"::text\)\s+AS\s+"deliveryKey"/);
    });

    it('drops attempts that were followed by a later ACCEPTED for the same delivery', () => {
      expect(sql).toMatch(/MAX\(CASE WHEN d\.result = 'ACCEPTED' THEN d\."receivedAt" END\)/);
      expect(sql).toMatch(/"lastAcceptedAt" IS NULL OR "lastAcceptedAt" < "receivedAt"/);
    });

    it('collapses each delivery to its most recent attempt and counts the attempts', () => {
      expect(sql).toMatch(/ROW_NUMBER\(\)\s+OVER \(PARTITION BY o\."deliveryKey" ORDER BY o\."receivedAt" DESC\)/);
      expect(sql).toMatch(/COUNT\(\*\)\s+OVER \(PARTITION BY o\."deliveryKey"\)/);
      expect(sql).toMatch(/WHERE d\.rn = 1/);
    });

    it('does not fold ACCEPTED rows out before the correlation is computed', () => {
      // Negative control on the query shape: the success rows must survive into
      // the window pass, otherwise `lastAcceptedAt` is always NULL and the
      // retried-then-delivered case is "fixed" vacuously.
      const attemptsCte = /WITH attempts AS \(([\s\S]*?)\n\s*\),/.exec(sql)?.[1] ?? '';
      expect(attemptsCte).not.toMatch(/<>\s*'ACCEPTED'/);
      expect(attemptsCte).toMatch(/d\.direction\s*=\s*'outbound'/);
    });
  });
});
