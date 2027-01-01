import type { Repository } from 'typeorm';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { RecentVendorFailuresProbe } from './recentVendorFailures.probe.js';

// The probe reads raw SQL projection rows (DB column names) — model as a loose record.
type RawRow = Record<string, unknown>;
type RepoMock = { query: jest.Mock<Promise<unknown>, [string, ...unknown[]]> };

describe('RecentVendorFailuresProbe', () => {
  function makeRepo(rows: RawRow[]): RepoMock {
    return { query: jest.fn<Promise<unknown>, [string, ...unknown[]]>().mockResolvedValue(rows) };
  }
  function asRepo(repo: RepoMock): Repository<FlowRunVertexResult> {
    return repo as unknown as Repository<FlowRunVertexResult>;
  }

  it('shapes rows for the DTO with ISO createdAt', async () => {
    const repo = makeRepo([
      {
        flowRunVertexResultId: 'r1',
        organizationId: 'o1',
        organizationName: 'Acme',
        flowId: 'f1',
        flowName: 'My flow',
        flowRunId: 'fr1',
        vendor: 'slack',
        componentId: 'slack.postMessage',
        status: 'FAILED',
        errorCode: 'RATE_LIMIT',
        errorType: 'ComponentExecutionError',
        errorMessage: 'too many requests',
        createdAt: new Date('2026-05-24T10:00:00Z'),
      },
    ]);
    const probe = new RecentVendorFailuresProbe(asRepo(repo));
    const result = await probe.probe();
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      flowRunVertexResultId: 'r1',
      organizationId: 'o1',
      organizationName: 'Acme',
      flowId: 'f1',
      flowName: 'My flow',
      flowRunId: 'fr1',
      vendor: 'slack',
      componentId: 'slack.postMessage',
      status: 'FAILED',
      errorCode: 'RATE_LIMIT',
      errorType: 'ComponentExecutionError',
      errorMessage: 'too many requests',
      createdAt: '2026-05-24T10:00:00.000Z',
    });
  });

  it('shows no part of a credential in a message (svc-954-01)', async () => {
    const errorMessage = `${'word '.repeat(97)}ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)} was refused`;
    const [row] = await new RecentVendorFailuresProbe(asRepo(makeRepo([{ errorMessage, createdAt: new Date() }]))).probe();
    expect(row.errorMessage).toMatch(/^word /);
    expect(row.errorMessage).not.toContain('ghp_');
  });

  it('passes null joins through unchanged', async () => {
    const repo = makeRepo([
      {
        flowRunVertexResultId: 'r2',
        organizationId: 'o2',
        organizationName: null,
        flowId: null,
        flowName: null,
        flowRunId: null,
        vendor: 'stripe',
        componentId: 'stripe.charges.create',
        status: 'TIMED_OUT',
        errorCode: null,
        errorType: 'TimeoutError',
        errorMessage: null,
        createdAt: new Date('2026-05-24T11:00:00Z'),
      },
    ]);
    const probe = new RecentVendorFailuresProbe(asRepo(repo));
    const result = await probe.probe();
    expect(result[0].organizationName).toBeNull();
    expect(result[0].flowName).toBeNull();
    expect(result[0].flowRunId).toBeNull();
    expect(result[0].errorCode).toBeNull();
  });

  it('sends the right SQL with 7d filter, failed-set predicate, ORDER + LIMIT 50', async () => {
    const repo = makeRepo([]);
    await new RecentVendorFailuresProbe(asRepo(repo)).probe();
    const sql = repo.query.mock.calls[0][0];
    expect(sql).toMatch(/r\."vendor" <> ALL\(\$1\)/);
    expect(repo.query.mock.calls[0][1]).toEqual([['core', 'kineticflux', 'generic']]);
    expect(sql).toMatch(/r\."status" IN \('FAILED', 'FAILED_HANDLED', 'TIMED_OUT'\)/);
    expect(sql).toMatch(/interval\s*'7 days'/);
    expect(sql).toMatch(/ORDER BY r\."createdAt" DESC/);
    expect(sql).toMatch(/LIMIT 50/);
    expect(sql).toMatch(/ JOIN flow_runs fr .* AND fr\."triggeredBy" <> 'TEMPLATE_TEST'/);
    expect(sql).toMatch(/LEFT JOIN flows f/);
    expect(sql).toMatch(/LEFT JOIN organizations o/);
  });
});
