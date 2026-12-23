import { BadRequestException, Logger } from '@nestjs/common';
import * as opentelemetry from '@opentelemetry/api';
import type { Repository } from 'typeorm';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import type { PostAdminUsageDTO } from '../../token-svc/dto/index.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { DroppedLlmUsageService } from './droppedLlmUsage.service.js';
import type { FlowRunVertexResultService } from './flowRunVertexResult.service.js';
import { UsageEventRetrySchedule } from './usage-event-retry.schedule.js';

interface RepoMock {
  query: jest.Mock<Promise<unknown>, [string, unknown[]?]>;
  update: jest.Mock<Promise<{ affected: number }>, [Record<string, unknown>, Record<string, unknown>]>;
}
interface TokenSvcMock {
  recordUsageAdmin: jest.Mock<Promise<{ id: string; replayed: boolean; costCents: string; costUsd: string }>, [PostAdminUsageDTO]>;
}
const asRepo = (m: RepoMock): Repository<FlowRunVertexResult> => m as unknown as Repository<FlowRunVertexResult>;
const asTokenSvc = (m: TokenSvcMock): TokenSvcClientService => m as unknown as TokenSvcClientService;
function makeVertexResults() {
  return { parkEventSeq: jest.fn().mockResolvedValue(undefined) };
}
const asVertexResults = (m: ReturnType<typeof makeVertexResults>): FlowRunVertexResultService => m as unknown as FlowRunVertexResultService;

/** Build a minimal row as the raw query would return it. */
function makeRow(overrides: Partial<ReturnType<typeof baseRow>> = {}) {
  return { ...baseRow(), ...overrides };
}

function baseRow(): {
  flowRunVertexResultId: string;
  organizationId: string;
  flowRunId: string;
  flowId: string | null;
  vertexId: string;
  inputTokens: string;
  outputTokens: string;
  cacheCreationTokens: string;
  cacheReadTokens: string;
  modelSlug: string | null;
  providerSlug: string | null;
  providerSource: string | null;
  tierKey: string | null;
  tierVersion: string | null;
  usageOccurredAt: Date | null;
  createdAt: Date;
  appliedEventSeqs: string[];
  parkedEventSeqs: string[];
  recordCount: number;
} {
  return {
    flowRunVertexResultId: 'result-1',
    organizationId: 'org-1',
    flowRunId: 'run-1',
    flowId: 'flow-1',
    vertexId: 'vertex-1',
    inputTokens: '600',
    outputTokens: '300',
    cacheCreationTokens: '0',
    cacheReadTokens: '0',
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    providerSource: 'BYO',
    tierKey: null,
    tierVersion: null,
    usageOccurredAt: new Date('2026-05-21T10:00:00Z'),
    createdAt: new Date('2026-05-21T10:00:00Z'),
    appliedEventSeqs: ['evt-seq-1'],
    parkedEventSeqs: [],
    // One record per applied seq ⇒ per-record replayable (ROULETTE-2B-FU(e)).
    // Overriding tests that lengthen appliedEventSeqs must raise this in step.
    recordCount: 1,
  };
}

/** A row whose seq count and recordCount agree — the replayable shape. */
function makeReplayableRow(seqs: string[], overrides: Partial<ReturnType<typeof baseRow>> = {}) {
  return makeRow({ appliedEventSeqs: seqs, recordCount: seqs.length, ...overrides });
}

describe('UsageEventRetrySchedule', () => {
  // The schedule builds its OTEL counter from the global meter in its
  // CONSTRUCTOR, so the meter has to be stubbed before makeSchedule() runs
  // (ROULETTE-2B-FU(d)). jest.mock is not usable here — this suite runs as
  // native ESM.
  let counterAdd: jest.Mock;
  beforeEach(() => {
    counterAdd = jest.fn();
    jest.spyOn(opentelemetry.metrics, 'getMeter').mockReturnValue({ createCounter: () => ({ add: counterAdd }) } as unknown as ReturnType<typeof opentelemetry.metrics.getMeter>);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function makeSchedule(retryRows: ReturnType<typeof baseRow>[] = [], ageOutRows: ReturnType<typeof baseRow>[] = []) {
    const repo: RepoMock = {
      // First query = retry window; second query = age-out band (Task 8).
      query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValueOnce(retryRows).mockResolvedValueOnce(ageOutRows),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockResolvedValue({ id: 'event-id-abc', replayed: false, costCents: '100', costUsd: '0.01' }),
    };
    const droppedUsage = { insertRejection: jest.fn<Promise<boolean>, [Record<string, unknown>]>().mockResolvedValue(true), resolveBilled: jest.fn().mockResolvedValue(undefined) };
    const vertexResults = makeVertexResults();
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc), droppedUsage as unknown as DroppedLlmUsageService, asVertexResults(vertexResults));
    return { sched, repo, tokenSvc, droppedUsage, vertexResults };
  }

  it('settles the record that the retry queue left when it gave up, once the usage is billed (svc-090-01)', async () => {
    const { sched, droppedUsage, repo } = makeSchedule([makeRow()]);
    droppedUsage.resolveBilled.mockRejectedValue(new Error('db'));
    await sched.sweep();
    expect(droppedUsage.resolveBilled).toHaveBeenCalledWith('org-1', 'run-1:vertex-1:evt-seq-1', 'event-id-abc');
    expect(repo.update).toHaveBeenCalled();
  });

  // svc-055-03: with metering off token-svc accepts usage without an event. That was sent again for 24 hours and then recorded as lost.
  it('parks what token-svc accepted without an event, and keeps no reject record of it', async () => {
    const { sched, tokenSvc, droppedUsage, vertexResults, repo } = makeSchedule([makeReplayableRow(['seq-1', 'seq-2'])]);
    tokenSvc.recordUsageAdmin.mockResolvedValue({ id: null, replayed: false, costCents: '0', costUsd: '$0.00' } as never);
    await sched.sweep();
    expect(vertexResults.parkEventSeq.mock.calls).toEqual([
      ['org-1', 'run-1', 'vertex-1', 'seq-1'],
      ['org-1', 'run-1', 'vertex-1', 'seq-2'],
    ]);
    expect(droppedUsage.insertRejection).not.toHaveBeenCalled();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('on a permanent token-svc 4xx for a seq, persists a reject record and does not keep looping the row', async () => {
    const { sched, tokenSvc, droppedUsage, repo } = makeSchedule([makeRow()]);
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new BadRequestException('Unknown model'));

    await sched.sweep();

    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ flowRunId: 'run-1', vertexId: 'vertex-1', idempotencyKey: 'run-1:vertex-1:evt-seq-1', reason: 'upstream_catalog_miss' }));
    // Row not marked complete (no real usageEventId) → usageEventId stays null.
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('age-out belt: an aged-out still-null row gets a retry_age_out reject record', async () => {
    const aged = makeReplayableRow(['seq-a'], { flowRunVertexResultId: 'result-aged', flowRunId: 'run-aged', vertexId: 'vertex-aged' });
    const { sched, droppedUsage } = makeSchedule([], [aged]);

    await sched.sweep();

    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ flowRunId: 'run-aged', vertexId: 'vertex-aged', idempotencyKey: 'run-aged:vertex-aged:seq-a', reason: 'retry_age_out' }));
  });

  it("age-out belt is idempotent across two consecutive cron ticks: both ticks actually run the age-out SELECT, and submit the identical idempotencyKey (dedup is enforced by insertRejection's DB-level ON CONFLICT DO NOTHING — see droppedLlmUsage.insertRejection.spec.ts — not by this schedule skipping a tick)", async () => {
    const aged = makeReplayableRow(['seq-x'], { flowRunVertexResultId: 'result-aged2', flowRunId: 'run-aged2', vertexId: 'vertex-aged2' });
    const repo: RepoMock = {
      // No lease/lock in this schedule (unlike the sibling prune cron) — a real
      // DB keeps returning this row on every tick until it's traced, so the mock
      // does the same: tick 1 retry=[] age-out=[aged], tick 2 retry=[] age-out=[aged].
      query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValueOnce([]).mockResolvedValueOnce([aged]).mockResolvedValueOnce([]).mockResolvedValueOnce([aged]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockResolvedValue({ id: 'unused', replayed: false, costCents: '0', costUsd: '0' }),
    };
    // Simulates the DB-level ON CONFLICT DO NOTHING: tick 1 inserts (true), tick 2
    // hits the existing row and no-ops (false) — the schedule doesn't branch on
    // this return value either way (fire-and-forget), so behavior is identical.
    const droppedUsage = { insertRejection: jest.fn<Promise<boolean>, [Record<string, unknown>]>().mockResolvedValueOnce(true).mockResolvedValueOnce(false) };
    const vertexResults = makeVertexResults();
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc), droppedUsage as unknown as DroppedLlmUsageService, asVertexResults(vertexResults));

    await sched.sweep(); // tick 1
    await sched.sweep(); // tick 2

    // Both ticks actually issued both queries — nothing short-circuited tick 2.
    expect(repo.query).toHaveBeenCalledTimes(4);
    expect(droppedUsage.insertRejection).toHaveBeenCalledTimes(2);
    const tick1 = droppedUsage.insertRejection.mock.calls[0][0] as { idempotencyKey: string; reason: string };
    const tick2 = droppedUsage.insertRejection.mock.calls[1][0] as { idempotencyKey: string; reason: string };
    expect(tick1.idempotencyKey).toBe('run-aged2:vertex-aged2:seq-x');
    expect(tick2.idempotencyKey).toBe(tick1.idempotencyKey);
    expect(tick2.reason).toBe(tick1.reason);
  });

  it('picks rows where usageEventId IS NULL AND tokens > 0', async () => {
    const { sched, repo } = makeSchedule([makeRow()]);
    await sched.sweep();

    // Two queries per sweep: the retry-window SELECT, then the age-out belt's
    // SELECT (Task 8) — the belt always runs, even with no age-out rows.
    expect(repo.query).toHaveBeenCalledTimes(2);
    const [sql, params] = repo.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('"usageEventId" IS NULL');
    expect(sql).toContain('("inputTokens" + "outputTokens") > 0');
    expect(params?.slice(0, 3)).toEqual([200, 24, 40]); // BATCH, MAX_AGE_HOURS, QUIET_MINUTES (svc-18-F8: parameterized)
    expect(sql).toContain('COALESCE("updatedAt", "createdAt") < NOW() - make_interval(mins => $3)');
  });

  it('reconstructs PostAdminUsageDTO from row + calls recordUsageAdmin per appliedEventSeq', async () => {
    const row = makeRow({
      inputTokens: '600',
      outputTokens: '300',
      cacheCreationTokens: '60',
      cacheReadTokens: '30',
      appliedEventSeqs: ['seq-1', 'seq-2'],
      recordCount: 2,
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
    expect(firstCall.metadata).toEqual({ flowRunId: 'run-1', flowId: 'flow-1', vertexId: 'vertex-1', retried: true });

    const secondCall = tokenSvc.recordUsageAdmin.mock.calls[1][0];
    expect(secondCall.idempotencyKey).toBe('run-1:vertex-1:seq-2');
  });

  it('writes back usageEventId from the most recent successful response', async () => {
    let callCount = 0;
    const row = makeReplayableRow(['seq-a', 'seq-b', 'seq-c']);
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockImplementation(() => {
        callCount++;
        return Promise.resolve({ id: `event-id-${callCount}`, replayed: false, costCents: '10', costUsd: '0.001' });
      }),
    };
    const repo: RepoMock = {
      query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([row]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const droppedUsage = { insertRejection: jest.fn<Promise<boolean>, [Record<string, unknown>]>().mockResolvedValue(true), resolveBilled: jest.fn().mockResolvedValue(undefined) };
    const vertexResults = makeVertexResults();
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc), droppedUsage as unknown as DroppedLlmUsageService, asVertexResults(vertexResults));
    await sched.sweep();

    expect(repo.update).toHaveBeenCalledTimes(1);
    const [where, set] = repo.update.mock.calls[0];
    // Org-scoped writeback (tenant-scoped table — no bare PK-only update).
    expect(where).toEqual({ flowRunVertexResultId: 'result-1', organizationId: 'org-1' });
    expect(set).toEqual({ usageEventId: 'event-id-3' }); // last of 3 calls
  });

  it('skips rows older than 24h (caps retries)', async () => {
    // The SQL WHERE clause handles the 24h cap via a bound parameter ($2 bound
    // to MAX_AGE_HOURS=24) so the value never reaches SQL as raw text (svc-18-F8).
    const { sched, repo } = makeSchedule([]);
    await sched.sweep();

    const [sql, params] = repo.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('make_interval(hours => $2)');
    // $1 = BATCH, $2 = MAX_AGE_HOURS
    expect(params).toEqual(expect.arrayContaining([24]));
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
    const row = makeReplayableRow(['seq-1']);
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockRejectedValue(new Error('token-svc down')),
    };
    const repo: RepoMock = {
      query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([row]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const droppedUsage = { insertRejection: jest.fn<Promise<boolean>, [Record<string, unknown>]>().mockResolvedValue(true), resolveBilled: jest.fn().mockResolvedValue(undefined) };
    const vertexResults = makeVertexResults();
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc), droppedUsage as unknown as DroppedLlmUsageService, asVertexResults(vertexResults));
    await sched.sweep();
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('does NOT write back usageEventId when only some seqs succeed (svc-18-F2 partial-success fix)', async () => {
    // seq-1 succeeds, seq-2 fails. The old code set usageEventId from seq-1's
    // response and marked the row complete — silently abandoning seq-2 forever.
    // The fix: only mark complete when ALL seqs succeed; a partial failure must
    // leave usageEventId NULL so the next sweep retries the remaining seqs.
    const row = makeReplayableRow(['seq-1', 'seq-2']);
    let callN = 0;
    const tokenSvc: TokenSvcMock = {
      recordUsageAdmin: (jest.fn() as TokenSvcMock['recordUsageAdmin']).mockImplementation(() => {
        callN++;
        if (callN === 1) return Promise.resolve({ id: 'event-ok', replayed: false, costCents: '5', costUsd: '0.00005' });
        return Promise.reject(new Error('intermittent token-svc failure'));
      }),
    };
    const repo: RepoMock = {
      query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([row]),
      update: (jest.fn() as RepoMock['update']).mockResolvedValue({ affected: 1 }),
    };
    const droppedUsage = { insertRejection: jest.fn<Promise<boolean>, [Record<string, unknown>]>().mockResolvedValue(true), resolveBilled: jest.fn().mockResolvedValue(undefined) };
    const vertexResults = makeVertexResults();
    const sched = new UsageEventRetrySchedule(asRepo(repo), asTokenSvc(tokenSvc), droppedUsage as unknown as DroppedLlmUsageService, asVertexResults(vertexResults));
    await sched.sweep();
    // Both seqs were attempted.
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(2);
    // Row must NOT be marked complete — one seq still unrecorded.
    expect(repo.update).not.toHaveBeenCalled();
  });

  // SEC-B-01 (security review, Flux B Task 21): the read-side masking added
  // in FlowRunVertexResultService.toDTO (which nulls modelSlug/providerSlug
  // for a KF_TIER row) must NEVER affect this retry path — the retry POST to
  // token-svc requires full-fidelity billing identity regardless of whether
  // the row's providerSource is KF_TIER or BYO. This schedule reads
  // modelSlug/providerSlug via its own raw SQL SELECT (it does not select
  // providerSource and does not call toDTO at all), so masking cannot reach
  // it structurally — this test pins that invariant against regression.
  it('SEC-B-01 pin: forwards the REAL (unmasked) modelSlug/providerSlug to token-svc even for a row that would be masked on read (providerSource=KF_TIER)', async () => {
    const row = makeRow({ modelSlug: 'claude-sonnet-4-6', providerSlug: 'anthropic', providerSource: 'KF_TIER' });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();

    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
    const call = tokenSvc.recordUsageAdmin.mock.calls[0][0];
    expect(call.llm).toBe('anthropic');
    expect(call.model).toBe('claude-sonnet-4-6');
  });

  it('falls back to createdAt when usageOccurredAt is null', async () => {
    const row = makeRow({ usageOccurredAt: null, createdAt: new Date('2026-05-21T09:00:00Z') });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();

    const call = tokenSvc.recordUsageAdmin.mock.calls[0][0];
    expect(call.occurredAt).toBe('2026-05-21T09:00:00.000Z');
  });

  // ─── ROULETTE-2B Task 8b: belt drain + parked-seq exclusion ───────────────

  it('retry + belt SELECTs both carry the drain filter (fully-parked rows leave the candidate set)', async () => {
    const { sched, repo } = makeSchedule([], []);
    await sched.sweep();
    const retrySql = String(repo.query.mock.calls[0][0]);
    const beltSql = String(repo.query.mock.calls[1][0]);
    expect(retrySql).toMatch(/NOT \("appliedEventSeqs" <@ "parkedEventSeqs"\)/);
    expect(beltSql).toMatch(/NOT \("appliedEventSeqs" <@ "parkedEventSeqs"\)/);
  });

  it('belt SELECT has NO upper bound (drain replaces the 48h cap)', async () => {
    const { sched, repo } = makeSchedule([], []);
    await sched.sweep();
    const beltSql = String(repo.query.mock.calls[1][0]);
    const beltParams = repo.query.mock.calls[1][1] as unknown[];
    // One bound on the age. The third parameter is how long the row must have been left alone.
    expect(beltSql.match(/make_interval\(hours => /g)).toHaveLength(1);
    expect(beltSql).toContain('COALESCE("updatedAt", "createdAt") < NOW() - make_interval(mins => $3)');
    expect(beltParams).toEqual([200, 24, 40]);
  });

  it('retry loop skips an already-parked seq (no re-POST) and still retries the unparked seq', async () => {
    const row = makeReplayableRow(['seq-a', 'seq-b'], { parkedEventSeqs: ['seq-a'] });
    const { sched, tokenSvc } = makeSchedule([row]);
    await sched.sweep();
    // Only seq-b is POSTed; seq-a (parked) is skipped.
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'run-1:vertex-1:seq-b' }));
  });

  it('on a permanent 4xx the cron parks the seq (stops future re-POSTs)', async () => {
    const { sched, tokenSvc, vertexResults } = makeSchedule([makeRow()]);
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new (await import('@nestjs/common')).BadRequestException('Unknown model'));
    await sched.sweep();
    expect(vertexResults.parkEventSeq).toHaveBeenCalledWith('org-1', 'run-1', 'vertex-1', 'evt-seq-1');
  });

  it('belt traces AND parks every unparked seq of an aged row so it drains', async () => {
    const aged = makeReplayableRow(['seq-x'], { parkedEventSeqs: [] });
    const { sched, droppedUsage, vertexResults } = makeSchedule([], [aged]);
    await sched.sweep();
    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: 'run-1:vertex-1:seq-x', reason: 'retry_age_out' }));
    expect(vertexResults.parkEventSeq).toHaveBeenCalledWith('org-1', 'run-1', 'vertex-1', 'seq-x');
  });

  it('cron permanent branch: does NOT park when insertRejection fails (no park-without-trace — the seq stays unparked so the next tick re-traces it)', async () => {
    const { sched, tokenSvc, droppedUsage, vertexResults } = makeSchedule([makeRow()]);
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new (await import('@nestjs/common')).BadRequestException('Unknown model'));
    droppedUsage.insertRejection.mockRejectedValueOnce(new Error('trace insert failed'));
    await sched.sweep();
    expect(vertexResults.parkEventSeq).not.toHaveBeenCalled();
  });

  it('belt: does NOT park when insertRejection fails (no park-without-trace — the seq stays unparked so the next tick re-traces it)', async () => {
    const aged = makeReplayableRow(['seq-x'], { parkedEventSeqs: [] });
    const { sched, droppedUsage, vertexResults } = makeSchedule([], [aged]);
    droppedUsage.insertRejection.mockRejectedValueOnce(new Error('trace insert failed'));
    await sched.sweep();
    expect(vertexResults.parkEventSeq).not.toHaveBeenCalled();
  });

  // ─── ROULETTE-2B-FU(e): BYO waiver parity between cron retry and live ingress ──
  //
  // token-svc waives Flux Credits only when the submission SAYS providerSource=BYO
  // (UsageService.record: BYO ⇒ billable=false, waivedReason=BYO). The cron used to
  // omit the field, so token-svc applied its no-context default — billable, no
  // waiver — and an org running on its OWN API key was re-billed on the retry path
  // for usage the live path had waived. The stored reject body carried the field
  // but the live POST did not, so the two disagreed about the same money.

  it('BYO waiver parity: the cron live-POST body carries providerSource=BYO, exactly as live ingress does', async () => {
    const { sched, tokenSvc } = makeSchedule([makeRow({ providerSource: 'BYO' })]);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
    expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ providerSource: 'BYO' });
  });

  it('BYO waiver parity: the stored reject body is the SAME body that was POSTed (one shape, no drift)', async () => {
    const { sched, tokenSvc, droppedUsage } = makeSchedule([makeRow({ providerSource: 'BYO' })]);
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new (await import('@nestjs/common')).BadRequestException('Unknown model'));
    await sched.sweep();
    const posted = tokenSvc.recordUsageAdmin.mock.calls[0][0];
    const stored = droppedUsage.insertRejection.mock.calls[0][0].submissionBody as Record<string, unknown>;
    expect(stored).toEqual(posted);
    expect(stored).toMatchObject({ providerSource: 'BYO' });
  });

  it('KF_TIER parity: the live POST carries providerSource + tierKey + tierVersion, so the tier credit charge actually lands', async () => {
    const { sched, tokenSvc } = makeSchedule([makeRow({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' })]);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
  });

  it('served identity: a row carrying KF_TIER + tierKey/tierVersion stores the FULL identity for faithful replay', async () => {
    const { sched, tokenSvc, droppedUsage } = makeSchedule([makeRow({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' })]);
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new (await import('@nestjs/common')).BadRequestException('Unknown model'));
    await sched.sweep();
    const storedBody = droppedUsage.insertRejection.mock.calls[0][0].submissionBody as Record<string, unknown>;
    expect(storedBody).toMatchObject({ providerSource: 'KF_TIER', tierKey: 'FOCUS', tierVersion: '1.0' });
  });

  it('a row with NO recorded providerSource omits the field rather than inventing a BYO waiver', async () => {
    // Null here means "svc never persisted a billing source" (legacy row), which
    // is NOT the same as live ingress's "the runner did not tier-route ⇒ BYO".
    // Claiming a waiver we have no record of would be a revenue leak, so the row
    // falls through to token-svc's billable default instead.
    const { sched, tokenSvc } = makeSchedule([makeRow({ providerSource: null })]);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).not.toHaveProperty('providerSource');
  });

  it('a BYO row with no tier identity does not smuggle empty tierKey/tierVersion into the body', async () => {
    const { sched, tokenSvc } = makeSchedule([makeRow({ providerSource: 'BYO', tierKey: null, tierVersion: null })]);
    await sched.sweep();
    const call = tokenSvc.recordUsageAdmin.mock.calls[0][0];
    expect(call).not.toHaveProperty('tierKey');
    expect(call).not.toHaveProperty('tierVersion');
  });

  // The waiver is scoped to the LLM/agent usage charge ONLY. Flow-run compute
  // credits (token-svc's flow_compute_events, charged per run from the run's own
  // duration) are a separate ledger this path must never reach into: a retry or
  // replay of dropped LLM usage must not extend, re-charge, or re-time the run
  // that produced it. Structurally pinned here — the sweep's ONLY outbound call
  // is recordUsageAdmin, and its ONLY write is the usageEventId writeback.
  it('waiver is LLM-usage-only: the sweep never touches flow-run compute billing', async () => {
    const { sched, tokenSvc, repo } = makeSchedule([makeRow()]);
    await sched.sweep();

    // Only the LLM usage endpoint is called — no run-level/compute submission.
    const tokenSvcCalls = Object.entries(tokenSvc).filter(([, v]) => typeof v === 'function' && (v as jest.Mock).mock.calls.length > 0);
    expect(tokenSvcCalls.map(([name]) => name)).toEqual(['recordUsageAdmin']);
    // The POST prices the ORIGINAL LLM call time, never a retry wall-clock — so
    // replaying cannot append time to the run it came from.
    expect(tokenSvc.recordUsageAdmin.mock.calls[0][0].occurredAt).toBe('2026-05-21T10:00:00.000Z');
    // The single write is the vertex-result writeback; flow_runs duration/cost
    // columns are untouched by this path.
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update.mock.calls[0][1]).toEqual({ usageEventId: 'event-id-abc' });
  });

  // ─── ROULETTE-2B-FU(b): honest marking of rows the belt cannot reconstruct ──

  /** The DroppedUsageRejectionInput a mocked insertRejection was called with. */
  const tracedArg = (m: { mock: { calls: unknown[][] } }, i = 0): { reason: string; idempotencyKey: string } => m.mock.calls[i][0] as { reason: string; idempotencyKey: string };

  it('belt marks a multi-record aggregate row non-replayable — still traced (durability), but not passed off as a per-record submission', async () => {
    // Two billable calls behind ONE applied seq: the row's tokens are a SUM
    // across distinct models, so there is no per-record body to reconstruct.
    // aggregateUsageResults also nulls modelSlug/providerSlug for such a row.
    const aged = makeRow({ modelSlug: null, providerSlug: null, appliedEventSeqs: ['4242'], recordCount: 2 });
    const { sched, droppedUsage, vertexResults } = makeSchedule([], [aged]);

    await sched.sweep();

    // Durability is unchanged — silently skipping the row would reintroduce the
    // untraced billing loss this campaign closed.
    expect(droppedUsage.insertRejection).toHaveBeenCalledTimes(1);
    const traced = tracedArg(droppedUsage.insertRejection);
    expect(traced.reason).toBe('retry_age_out_unreplayable');
    // Its own key namespace: replaying it AND a surviving per-record trace is
    // the double-bill this closes, so it must not claim record 0's key.
    expect(traced.idempotencyKey).toBe('run-1:vertex-1:4242:aggregate');
    expect(traced.idempotencyKey).not.toBe('run-1:vertex-1:4242');
    // Still parked, so the row drains off the belt.
    expect(vertexResults.parkEventSeq).toHaveBeenCalledWith('org-1', 'run-1', 'vertex-1', '4242');
  });

  it('belt keeps the plain retry_age_out reason and the per-record key for a row it CAN reconstruct', async () => {
    const { sched, droppedUsage } = makeSchedule([], [makeReplayableRow(['4242'])]);
    await sched.sweep();
    expect(droppedUsage.insertRejection).toHaveBeenCalledWith(expect.objectContaining({ reason: 'retry_age_out', idempotencyKey: 'run-1:vertex-1:4242' }));
  });

  // ─── ROULETTE-2B-FU(e): replayability comes from recordCount, not inference ──
  //
  // The old signal was `!modelSlug || !providerSlug`, which could not tell a real
  // aggregate apart from a legacy row or a non-LLM vertex. These pin that the
  // decision now reads the stored count, so a trace says WHY it was refused.

  it('recordCount is the signal, not the model columns: a row WITH a model but 2 records for 1 seq is still refused', async () => {
    const aged = makeRow({ modelSlug: 'claude-sonnet-4-6', providerSlug: 'anthropic', appliedEventSeqs: ['4242'], recordCount: 2 });
    const { sched, droppedUsage } = makeSchedule([], [aged]);
    await sched.sweep();
    const traced = tracedArg(droppedUsage.insertRejection);
    expect(traced.reason).toBe('retry_age_out_unreplayable');
    expect(traced.idempotencyKey).toBe('run-1:vertex-1:4242:aggregate');
  });

  it('recordCount is the signal, not the model columns: several seqs each contributing ONE record stay replayable', async () => {
    const { sched, droppedUsage } = makeSchedule([], [makeReplayableRow(['s1', 's2'])]);
    await sched.sweep();
    expect(droppedUsage.insertRejection).toHaveBeenCalledTimes(2);
    expect(tracedArg(droppedUsage.insertRejection, 0).reason).toBe('retry_age_out');
    expect(tracedArg(droppedUsage.insertRejection, 1).reason).toBe('retry_age_out');
  });

  it('a row predating the column (recordCount=0) is treated as NOT replayable — traced durably rather than re-billed on a guess', async () => {
    const legacy = makeRow({ appliedEventSeqs: ['4242'], recordCount: 0 });
    const { sched, tokenSvc } = makeSchedule([legacy]);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
  });

  it('the retry window refuses an aggregate row before it can live-POST a summed body under record 0s key', async () => {
    const row = makeRow({ modelSlug: 'claude-sonnet-4-6', providerSlug: 'anthropic', appliedEventSeqs: ['seq-1'], recordCount: 3 });
    const { sched, tokenSvc } = makeSchedule([row]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
    // The log names the actual reason and the two numbers behind it, so the skip
    // is readable without re-deriving it from the row.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not per-record replayable (recordCount=3, appliedEventSeqs=1)'));
  });

  it('a replayable row with no model is skipped for the DISTINCT missing-model reason', async () => {
    const row = makeRow({ modelSlug: null, appliedEventSeqs: ['seq-1'], recordCount: 1 });
    const { sched, tokenSvc } = makeSchedule([row]);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await sched.sweep();
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing model/provider'));
  });

  // ─── ROULETTE-2B-FU(d): trace-persist failure is metered, not log-only ─────
  //
  // A failed trace INSERT is the one remaining state where billing can still be
  // lost, so it has to be alertable on the same metric ops already watch.

  it('increments kf_metering_failures_total when the retry-window trace INSERT fails', async () => {
    const { sched, tokenSvc, droppedUsage } = makeSchedule([makeRow()]);
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new BadRequestException('Unknown model'));
    droppedUsage.insertRejection.mockRejectedValueOnce(new Error('trace insert failed'));
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await sched.sweep();

    expect(counterAdd).toHaveBeenCalledWith(1, { reason: 'reject_persist_failed', type: 'llm', org_id: 'org-1' });
    // The warn stays — the counter tells ops it happened, the log says which row.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reject-record persist failed row result-1'));
  });

  it('increments kf_metering_failures_total with a distinguishing reason when the age-out trace INSERT fails', async () => {
    const { sched, droppedUsage } = makeSchedule([], [makeRow()]);
    droppedUsage.insertRejection.mockRejectedValueOnce(new Error('trace insert failed'));

    await sched.sweep();

    expect(counterAdd).toHaveBeenCalledWith(1, { reason: 'age_out_persist_failed', type: 'llm', org_id: 'org-1' });
  });

  it('does not increment the failure counter when traces persist normally', async () => {
    const { sched } = makeSchedule([makeRow()], []);
    await sched.sweep();
    expect(counterAdd).not.toHaveBeenCalled();
  });

  // ─── svc-18-F1: billing-conservation invariant ────────────────────────────
  //
  // splitTokens must distribute the remainder so that SUM(per-seq) == total
  // exactly for every combination of (total, n).  These tests exercise the
  // closure indirectly via sweep() + recordUsageAdmin call args so no internal
  // refactoring breaks the money-conservation property.

  describe('svc-18-F1 billing conservation: sum(per-seq tokens) == total for all edge cases', () => {
    /**
     * Helper: run sweep() with a single row whose inputTokens=total and
     * n=seqs.length, then return the per-seq inputTokens values that were
     * forwarded to recordUsageAdmin.
     */
    async function collectInputSplits(total: string, seqs: string[]): Promise<string[]> {
      const row = makeRow({
        inputTokens: total,
        outputTokens: '0',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        appliedEventSeqs: seqs,
        recordCount: seqs.length,
      });
      const { sched, tokenSvc } = makeSchedule([row]);
      await sched.sweep();
      return tokenSvc.recordUsageAdmin.mock.calls.map((c) => c[0].inputTokens);
    }

    it('non-divisible split (10 / 3): first (10 % 3 = 1) seq gets +1 → [4,3,3], sum=10', async () => {
      const splits = await collectInputSplits('10', ['s1', 's2', 's3']);
      expect(splits).toEqual(['4', '3', '3']);
      const sum = splits.reduce((acc, v) => acc + BigInt(v), 0n);
      expect(sum).toBe(10n);
    });

    it('even split (600 / 2): no remainder → [300,300], sum=600', async () => {
      const splits = await collectInputSplits('600', ['s1', 's2']);
      expect(splits).toEqual(['300', '300']);
      const sum = splits.reduce((acc, v) => acc + BigInt(v), 0n);
      expect(sum).toBe(600n);
    });

    it('n=1: entire total goes to the single seq → [total], sum=total', async () => {
      const splits = await collectInputSplits('999', ['only']);
      expect(splits).toEqual(['999']);
      expect(splits.reduce((acc, v) => acc + BigInt(v), 0n)).toBe(999n);
    });

    it('n > total (3 tokens / 5 seqs): first 3 seqs get 1 each, rest get 0 → [1,1,1,0,0], sum=3', async () => {
      const splits = await collectInputSplits('3', ['s1', 's2', 's3', 's4', 's5']);
      expect(splits).toEqual(['1', '1', '1', '0', '0']);
      const sum = splits.reduce((acc, v) => acc + BigInt(v), 0n);
      expect(sum).toBe(3n);
    });

    it('total=0: all seqs receive 0, sum=0', async () => {
      // Row with 0 inputTokens + 0 outputTokens is filtered by the SQL
      // WHERE clause in production, but the splitTokens logic must still
      // produce all-zeros without throwing.  Use a row with outputTokens>0
      // so the sweep doesn't short-circuit on the (input+output)>0 filter,
      // but test inputTokens=0 split directly.
      const row = makeRow({
        inputTokens: '0',
        outputTokens: '1',
        cacheCreationTokens: '0',
        cacheReadTokens: '0',
        appliedEventSeqs: ['s1', 's2'],
        recordCount: 2,
      });
      const { sched, tokenSvc } = makeSchedule([row]);
      await sched.sweep();
      const inputSplits = tokenSvc.recordUsageAdmin.mock.calls.map((c) => c[0].inputTokens);
      expect(inputSplits).toEqual(['0', '0']);
      const sum = inputSplits.reduce((acc, v) => acc + BigInt(v), 0n);
      expect(sum).toBe(0n);
    });

    it('large odd total (1_000_001 / 3): first (1_000_001 % 3 = 2) seqs get base+1, rest base; sum exact', async () => {
      const total = 1_000_001n;
      const n = 3;
      const splits = await collectInputSplits(total.toString(), ['s1', 's2', 's3']);
      const base = total / BigInt(n); // 333333n
      const rem = total % BigInt(n); // 2n
      const expected = ['s1', 's2', 's3'].map((_, i) => (BigInt(i) < rem ? (base + 1n).toString() : base.toString()));
      expect(splits).toEqual(expected);
      const sum = splits.reduce((acc, v) => acc + BigInt(v), 0n);
      expect(sum).toBe(total);
    });
  });
});
