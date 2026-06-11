import type { Repository } from 'typeorm';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import type { PostAdminUsageDTO } from '../../token-svc/dto/index.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { UsageEventRetrySchedule } from './usage-event-retry.schedule.js';

interface RepoMock {
  query: jest.Mock;
  update: jest.Mock<Promise<{ affected: number }>, [Record<string, unknown>, Record<string, unknown>]>;
}
interface TokenSvcMock {
  recordUsageAdmin: jest.Mock<Promise<{ id: string; replayed: boolean; costCents: string; costUsd: string }>, [PostAdminUsageDTO]>;
}
const asRepo = (m: RepoMock): Repository<FlowRunVertexResult> => m as unknown as Repository<FlowRunVertexResult>;
const asTokenSvc = (m: TokenSvcMock): TokenSvcClientService => m as unknown as TokenSvcClientService;

/** Build a minimal row as the raw query would return it. */
function makeRow(overrides: Partial<ReturnType<typeof baseRow>> = {}) {
  return { ...baseRow(), ...overrides };
}

function baseRow(): {
  flowRunVertexResultId: string;
  organizationId: string;
  flowRunId: string;
  vertexId: string;
  inputTokens: string;
  outputTokens: string;
  cacheCreationTokens: string;
  cacheReadTokens: string;
  modelSlug: string | null;
  providerSlug: string | null;
  usageOccurredAt: Date | null;
  createdAt: Date;
  appliedEventSeqs: string[];
} {
  return {
    flowRunVertexResultId: 'result-1',
    organizationId: 'org-1',
    flowRunId: 'run-1',
    vertexId: 'vertex-1',
    inputTokens: '600',
    outputTokens: '300',
    cacheCreationTokens: '0',
    cacheReadTokens: '0',
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    usageOccurredAt: new Date('2026-05-21T10:00:00Z'),
    createdAt: new Date('2026-05-21T10:00:00Z'),
    appliedEventSeqs: ['evt-seq-1'],
  };
}

describe('UsageEventRetrySchedule', () => {
  function makeSchedule(rows: ReturnType<typeof baseRow>[] = []) {
    const repo: RepoMock = {
      query: jest.fn().mockResolvedValue(rows),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockResolvedValue({ id: 'event-id-abc', replayed: false, costCents: '100', costUsd: '0.01' }),
    };
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc));
    return { sched, repo, tokenSvc };
  }

  it('picks rows where usageEventId IS NULL AND tokens > 0', async () => {
    const { sched, repo } = makeSchedule([makeRow()]);
    await sched.sweep();

    expect(repo.query).toHaveBeenCalledTimes(1);
    const [sql, params] = repo.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('"usageEventId" IS NULL');
    expect(sql).toContain('("inputTokens" + "outputTokens") > 0');
    expect(params).toEqual([200]); // BATCH constant
  });

  it('reconstructs PostAdminUsageDTO from row + calls recordUsageAdmin per appliedEventSeq', async () => {
    const row = makeRow({
      inputTokens: '600',
      outputTokens: '300',
      cacheCreationTokens: '60',
      cacheReadTokens: '30',
      appliedEventSeqs: ['seq-1', 'seq-2'],
    });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();

    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(2);

    // Tokens must be divided equally across 2 seqs; integer division
    const firstCall = tokenSvc.recordUsageAdmin.mock.calls[0][0];
    expect(firstCall.orgId).toBe('org-1');
    expect(firstCall.llm).toBe('anthropic');
    expect(firstCall.model).toBe('claude-sonnet-4-6');
    expect(firstCall.inputTokens).toBe('300'); // 600 / 2
    expect(firstCall.outputTokens).toBe('150'); // 300 / 2
    expect(firstCall.cacheWriteTokens).toBe('30'); // 60 / 2
    expect(firstCall.cacheReadTokens).toBe('15'); // 30 / 2
    expect(firstCall.idempotencyKey).toBe('run-1:vertex-1:seq-1');
    expect(firstCall.metadata).toMatchObject({ flowRunId: 'run-1', vertexId: 'vertex-1', retried: true });

    const secondCall = tokenSvc.recordUsageAdmin.mock.calls[1][0];
    expect(secondCall.idempotencyKey).toBe('run-1:vertex-1:seq-2');
  });

  it('writes back usageEventId from the most recent successful response', async () => {
    let callCount = 0;
    const row = makeRow({ appliedEventSeqs: ['seq-a', 'seq-b', 'seq-c'] });
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockImplementation(() => {
        callCount++;
        return Promise.resolve({ id: `event-id-${callCount}`, replayed: false, costCents: '10', costUsd: '0.001' });
      }),
    };
    const repo: RepoMock = {
      query: jest.fn().mockResolvedValue([row]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc));
    await sched.sweep();

    expect(repo.update).toHaveBeenCalledTimes(1);
    const [where, set] = repo.update.mock.calls[0];
    // Org-scoped writeback (tenant-scoped table — no bare PK-only update).
    expect(where).toEqual({ flowRunVertexResultId: 'result-1', organizationId: 'org-1' });
    expect(set).toEqual({ usageEventId: 'event-id-3' }); // last of 3 calls
  });

  it('skips rows older than 24h (caps retries)', async () => {
    // The SQL WHERE clause itself handles the 24h cap — verify the query includes it.
    const { sched, repo } = makeSchedule([]);
    await sched.sweep();

    const [sql] = repo.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("INTERVAL '24 hours'");
  });

  it('skips row entirely when modelSlug or providerSlug is missing', async () => {
    const row = makeRow({ modelSlug: null });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
  });

  it('skips row when appliedEventSeqs is empty', async () => {
    const row = makeRow({ appliedEventSeqs: [] });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
  });

  it('does not write back usageEventId when all recordUsageAdmin calls fail', async () => {
    const row = makeRow({ appliedEventSeqs: ['seq-1'] });
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockRejectedValue(new Error('token-svc down')),
    };
    const repo: RepoMock = {
      query: jest.fn().mockResolvedValue([row]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc));
    await sched.sweep();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('does NOT write back usageEventId when only some seqs succeed (svc-18-F2 partial-success fix)', async () => {
    // seq-1 succeeds, seq-2 fails. The old code set usageEventId from seq-1's
    // response and marked the row complete — silently abandoning seq-2 forever.
    // The fix: only mark complete when ALL seqs succeed; a partial failure must
    // leave usageEventId NULL so the next sweep retries the remaining seqs.
    const row = makeRow({ appliedEventSeqs: ['seq-1', 'seq-2'] });
    let callN = 0;
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockImplementation(() => {
        callN++;
        if (callN === 1) return Promise.resolve({ id: 'event-ok', replayed: false, costCents: '5', costUsd: '0.00005' });
        return Promise.reject(new Error('intermittent token-svc failure'));
      }),
    };
    const repo: RepoMock = {
      query: jest.fn().mockResolvedValue([row]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc));
    await sched.sweep();
    // Both seqs were attempted.
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(2);
    // Row must NOT be marked complete — one seq still unrecorded.
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('falls back to createdAt when usageOccurredAt is null', async () => {
    const row = makeRow({ usageOccurredAt: null, createdAt: new Date('2026-05-21T09:00:00Z') });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();

    const call = tokenSvc.recordUsageAdmin.mock.calls[0][0];
    expect(call.occurredAt).toBe('2026-05-21T09:00:00.000Z');
  });
});
