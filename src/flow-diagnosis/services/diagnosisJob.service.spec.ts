import { jest as jestEsm } from '@jest/globals';
import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';
import { AssistProviderENUM, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, ProviderSourceENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import type { ComponentAIMetadataService } from '../../component-ai-metadata/services/component-ai-metadata.service.js';
import type { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import { outboxOver } from '../../../test/helpers/usageOutboxKit.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { CreditHoldHeartbeat } from '../../budget/services/creditHoldHeartbeat.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { LlmResponseError, type LlmCompleteRequest, type LlmCompleteResult, type LlmProvider } from '../../assist/llm/types.js';

// ── ESM mock: the LLM provider factory. The job imports buildLlmProvider +
//    apiKeyCredential from here; we hand back a fake provider so no real SDK
//    client is constructed.
// `jestEsm.fn` (@jest/globals) takes the whole function type as one type arg;
// the ambient `jest.fn` from @types/jest takes <Return, Args> instead.
const fakeComplete = jestEsm.fn<(req: LlmCompleteRequest, signal: AbortSignal) => Promise<LlmCompleteResult>>();
const buildLlmProvider = jest.fn(() => Promise.resolve({ complete: fakeComplete } as unknown as LlmProvider));
const apiKeyCredential = jest.fn((apiKey: string, baseUrl: string | null) => ({ kind: 'api_key', apiKey, baseUrl }));
// Re-export the real METERED_LLM_MAX_RETRIES (0) so the job's `{ maxRetries:
// METERED_LLM_MAX_RETRIES }` option threads a real 0, not undefined, when the
// call-site assertion below inspects buildLlmProvider's arguments.
jestEsm.unstable_mockModule('../../assist/llm/provider.factory.js', () => ({ buildLlmProvider, apiKeyCredential, METERED_LLM_MAX_RETRIES: 0 }));

const { DiagnosisJobService } = await import('./diagnosisJob.service.js');

// CANONICAL v4 UUIDs (version nibble 4, variant nibble 8) — not the all-one-hex-digit
// placeholders these used to be. The R1 wire-contract suite at the bottom runs the
// posted body through class-validator's @IsUUID, which rejects a malformed id, so a
// placeholder that is not a real UUID would fail the contract for a reason that has
// nothing to do with the contract.
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DIAG_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

const OK_TEXT = 'The HTTP step could not reach the API.\n## Root cause\nThe endpoint returned 500.\n## Failing step\nFetch order.\n## Suggested fix\nCheck the URL.';

function makeDiagnosis(): FlowDiagnosis {
  return { diagnosisId: DIAG_ID, organizationId: ORG, flowId: FLOW_ID, flowRunId: RUN_ID, status: FlowDiagnosisStatusENUM.PENDING } as unknown as FlowDiagnosis;
}

function makeRun(): FlowRun {
  return {
    flowRunId: RUN_ID,
    flowId: FLOW_ID,
    organizationId: ORG,
    status: 'FAILED',
    error: { type: 'ComponentError', code: 'HTTP_500', message: 'boom' },
    startedAt: new Date('2026-07-24T00:00:00Z'),
    finishedAt: new Date('2026-07-24T00:00:05Z'),
    flowSnapshot: { nodes: [{ id: 'v-http', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.http_request', label: 'Fetch order', url: 'https://api.example.com', apiKey: 'sk-ant-abcdefghijklmnopqrstuvwxyz0123456789' } }], edges: [] },
  } as unknown as FlowRun;
}

function makeVertex(): FlowRunVertexResultDTO {
  return {
    vertexId: 'v-http',
    componentId: 'kineticflux.http_request',
    status: VertexResultStatusENUM.FAILED,
    error: { errorType: 'ComponentError', code: 'HTTP_500', message: 'boom', retryable: false, userMessage: null },
    inputSummary: { keys: ['url'], size: 64 },
    outputSummary: null,
  } as unknown as FlowRunVertexResultDTO;
}

function makeQb(run: FlowRun | null) {
  const qb: Record<string, unknown> = {};
  qb.where = () => qb;
  qb.andWhere = () => qb;
  qb.leftJoinAndSelect = () => qb;
  qb.addSelect = () => qb;
  qb.getOne = () => Promise.resolve(run);
  return qb;
}

function build(over: { source?: 'platform' | 'org' | 'user'; run?: FlowRun | null; databaseAway?: boolean } = {}) {
  const casResult = { affected: 1 };
  // Plain jest.Mock bags; cast to the real collaborator type only at the
  // constructor boundary, so `expect(dep.method)` is not an unbound-method ref
  // and the `.mock.calls` read-backs below stay typed rather than `any`.
  const diagWrite = {
    update: jest.fn<Promise<{ affected: number }>, [unknown, unknown]>(() => Promise.resolve(casResult)),
  };

  const runRead = {
    createQueryBuilder: jest.fn(() => makeQb(over.run === undefined ? makeRun() : over.run)),
  };

  const vertexResults = {
    findByRunId: jest.fn(() => Promise.resolve([makeVertex()])),
    findPayload: jest.fn(),
  };

  const assistConfig = {
    resolveForOrg: jest.fn(() => Promise.resolve({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-5-6', apiKey: 'secret-key', baseUrl: null, source: over.source ?? 'platform' })),
  };

  const componentAiMetadata = {
    resolveForComponent: jest.fn(() => Promise.resolve({ aiSummary: 'HTTP request.', aiSystemPromptNotes: 'Check URL + auth.' })),
  };

  const cost = {
    calculate: jest.fn(() => ({ costUsd: '0.001234' })),
  };

  const tokenSvc = {
    recordUsageAdmin: jest.fn<Promise<{ id: string; replayed: boolean; costCents: string; costUsd: string; creditHoldStatus: 'consumed' | 'expired' | 'noop' | null }>, [unknown]>(() =>
      Promise.resolve({ id: 'evt-1', replayed: false, costCents: '1', costUsd: '0.01', creditHoldStatus: 'consumed' as const }),
    ),
    // Never called by this service — asserted as such below. Present on the
    // mock so that assertion is about a method that exists on the real client.
    consumeCredits: jest.fn(),
  };

  const events = { emit: jest.fn() };

  // R4b: the heartbeat that keeps a credit hold alive for the job's duration.
  // `start` is only called when a credit hold was handed over; the handle's
  // `isAlive` is what decides whether the hold is named on the usage post.
  const creditHoldHandle = { reservationId: 'cred-1', isAlive: jest.fn(() => true), stop: jest.fn() };
  const creditHeartbeat = { start: jest.fn(() => creditHoldHandle) };

  const { outbox, kept } = outboxOver(tokenSvc, { down: over.databaseAway });

  const svc = new DiagnosisJobService(
    diagWrite as unknown as Repository<FlowDiagnosis>,
    runRead as unknown as Repository<FlowRun>,
    vertexResults as unknown as FlowRunVertexResultService,
    assistConfig as unknown as AssistConfigService,
    componentAiMetadata as unknown as ComponentAIMetadataService,
    cost as unknown as CostCalculatorService,
    outbox,
    events as unknown as KFEventEmitterV2,
    creditHeartbeat as unknown as CreditHoldHeartbeat,
  );
  return { svc, diagWrite, runRead, vertexResults, assistConfig, componentAiMetadata, cost, tokenSvc, kept, events, creditHeartbeat, creditHoldHandle };
}

type DiagWriteMock = ReturnType<typeof build>['diagWrite'];

/**
 * The sweep race, staged: our PENDING→RUNNING CAS wins, and the NEXT guarded write
 * (the COMPLETED persist, or `markFailed`'s FAILED persist) finds 0 rows because the
 * boot sweep already terminalized the row as FAILED/ORPHANED underneath us.
 *
 * That second `affected: 0` is only reachable through the sweep — nothing else moves
 * a row out of RUNNING — which is exactly why both branches went untested.
 */
function loseSecondWrite(diagWrite: DiagWriteMock) {
  diagWrite.update.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 0 });
}

function completedCall(diagWrite: DiagWriteMock) {
  return diagWrite.update.mock.calls.find((c) => (c[1] as { status?: string })?.status === FlowDiagnosisStatusENUM.COMPLETED);
}
function failedCall(diagWrite: DiagWriteMock) {
  return diagWrite.update.mock.calls.find((c) => (c[1] as { status?: string })?.status === FlowDiagnosisStatusENUM.FAILED);
}

beforeEach(() => {
  jest.clearAllMocks();
  fakeComplete.mockReset();
  fakeComplete.mockResolvedValue({ text: OK_TEXT, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }, stopReason: 'complete', toolCalls: [] });
  buildLlmProvider.mockResolvedValue({ complete: fakeComplete } as unknown as LlmProvider);
});

describe('DiagnosisJobService.run — happy path', () => {
  it('CAS transitions PENDING → RUNNING before any LLM work', async () => {
    const { svc, diagWrite } = build();
    await svc.run(makeDiagnosis());
    expect(diagWrite.update.mock.calls[0]).toEqual([{ diagnosisId: DIAG_ID, organizationId: ORG, status: FlowDiagnosisStatusENUM.PENDING }, { status: FlowDiagnosisStatusENUM.RUNNING }]);
  });

  it('calls provider.complete with the resolved modelId and the diagnosis system prompt', async () => {
    const { svc } = build();
    await svc.run(makeDiagnosis());
    const [req] = fakeComplete.mock.calls[0];
    expect(req.modelId).toBe('claude-sonnet-5-6');
    expect(req.system?.text).toContain('## Root cause');
    expect(req.maxOutputTokens).toBe(8192);
    expect(req.effort).toBe('medium');
    // Anthropic → cacheable true.
    expect(req.system?.cacheable).toBe(true);
  });

  it('builds the provider with maxRetries=0 — the diagnosis call is metered, so an SDK auto-retry would double-generate on the provider bill', async () => {
    const { svc } = build();
    await svc.run(makeDiagnosis());
    expect(buildLlmProvider).toHaveBeenCalledTimes(1);
    // Second arg is the per-call options; metered → maxRetries 0 (not undefined,
    // not the default 1). If the call-site override is dropped this goes RED.
    // (calls[0] is typed as a 0-arg tuple by the no-arg mock impl — cast to read arg 2.)
    const opts = (buildLlmProvider.mock.calls[0] as unknown[])[1];
    expect(opts).toEqual({ maxRetries: 0 });
  });

  it('persists COMPLETED with summary (first line), markdown (full text), model, usage + cost', async () => {
    const { svc, diagWrite, cost } = build();
    await svc.run(makeDiagnosis());
    const call = completedCall(diagWrite)!;
    expect(call[0]).toEqual({ diagnosisId: DIAG_ID, organizationId: ORG, status: FlowDiagnosisStatusENUM.RUNNING });
    expect(call[1]).toMatchObject({
      status: FlowDiagnosisStatusENUM.COMPLETED,
      summary: 'The HTTP step could not reach the API.',
      markdown: OK_TEXT,
      model: 'claude-sonnet-5-6',
      inputTokens: '100',
      outputTokens: '50',
      costUsd: '0.001234',
    });
    expect(cost.calculate).toHaveBeenCalledWith({ modelId: 'claude-sonnet-5-6', inputTokens: 100, outputTokens: 50, cacheCreationTokens: 0, cacheReadTokens: 0 });
  });

  it('records usage as auto_diagnosis, idempotency-keyed by diagnosisId, with NO assistant flag', async () => {
    const { svc, tokenSvc } = build();
    await svc.run(makeDiagnosis());
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as Record<string, unknown>;
    expect(body).toMatchObject({
      orgId: ORG,
      name: 'auto_diagnosis',
      llm: 'anthropic',
      model: 'claude-sonnet-5-6',
      inputTokens: '100',
      outputTokens: '50',
      idempotencyKey: DIAG_ID,
      metadata: expect.objectContaining({ flowId: FLOW_ID, flowRunId: RUN_ID, diagnosisId: DIAG_ID }) as unknown,
    });
    expect('assistant' in body).toBe(false);
    expect(typeof body.occurredAt).toBe('string');
  });

  // WS-D/R4 item 3 — the reservation handle token-svc needs to net this charge
  // against the hold eligibility took for it, inside its own usage transaction.
  describe('reservation handle on the usage POST', () => {
    it('puts creditReservationId on the wire when one is supplied', async () => {
      const { svc, tokenSvc } = build();
      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });
      expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ creditReservationId: 'cred-1' });
    });

    it.each([
      ['no holds argument at all', undefined],
      ['a fail-open reserve (null id)', { creditReservationId: null }],
    ])('omits the key entirely for %s — an absent hold must not put a null on the wire', async (_label, holds) => {
      const { svc, tokenSvc } = build();
      await svc.run(makeDiagnosis(), holds ?? undefined);
      const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as Record<string, unknown>;
      expect('creditReservationId' in body).toBe(false);
    });
  });

  // ── R4b: the credit hold must outlive the job, and must not be named if it dies ──
  describe('credit-hold heartbeat', () => {
    it('heartbeats the credit hold for the job’s duration and stops when it settles', async () => {
      const { svc, creditHeartbeat, creditHoldHandle } = build();
      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

      expect(creditHeartbeat.start).toHaveBeenCalledWith(ORG, 'cred-1');
      expect(creditHoldHandle.stop).toHaveBeenCalledTimes(1);
    });

    it('starts no heartbeat when there is no credit hold (org-key diagnosis)', async () => {
      const { svc, creditHeartbeat } = build();
      await svc.run(makeDiagnosis(), {});
      expect(creditHeartbeat.start).not.toHaveBeenCalled();
    });

    it('stops the heartbeat even when the job bails early (CAS lost) — a leaked timer would tick forever', async () => {
      const { svc, diagWrite, creditHoldHandle } = build();
      diagWrite.update.mockResolvedValueOnce({ affected: 0 });

      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });
      expect(creditHoldHandle.stop).toHaveBeenCalledTimes(1);
    });

    it('names the hold on the usage post while it is still alive', async () => {
      const { svc, tokenSvc, creditHoldHandle } = build();
      creditHoldHandle.isAlive.mockReturnValue(true);

      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });
      expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ creditReservationId: 'cred-1' });
    });

    it('DROPS the hold id when it died mid-diagnosis — billing against a reclaimed reservation could settle someone else’s hold', async () => {
      const { svc, tokenSvc, creditHoldHandle } = build();
      creditHoldHandle.isAlive.mockReturnValue(false);

      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

      const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as Record<string, unknown>;
      expect('creditReservationId' in body).toBe(false);
      // The diagnosis still completes and the spend is still posted: token-svc
      // prices PLATFORM credits from actual cost, so the charge lands without
      // the hold. Dropping the id loses only the netting a dead hold no longer
      // needs. Verified against token-svc 4e32e65.
      expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
      expect(body.providerSource).toBe(ProviderSourceENUM.PLATFORM);
    });

    /**
     * The heartbeat's `isAlive()` is a LOCAL belief, refreshed once every five
     * minutes; token-svc's max-hold TTL can reap a hold in the gap between the
     * last tick and this POST. In that window the id is named — correctly, on
     * the evidence svc had — and only token-svc knows it was already gone.
     *
     * Since token-svc `4b3e49f` it says so, on the response to the POST svc was
     * already making. That closes the half of the signal the local heartbeat
     * structurally cannot see, and it is the reason a separate `/credit/consume`
     * round-trip is no longer the only way to learn it.
     */
    it('WARNs when token-svc reports the named hold was already EXPIRED — the half the local heartbeat cannot see', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const { svc, tokenSvc, creditHoldHandle } = build();
        creditHoldHandle.isAlive.mockReturnValue(true);
        tokenSvc.recordUsageAdmin.mockResolvedValueOnce({ id: 'evt-1', replayed: false, costCents: '1', costUsd: '0.01', creditHoldStatus: 'expired' });

        await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

        const lines = (warn.mock.calls as unknown as unknown[][]).map((c) => String(c[0]));
        const line = lines.find((l) => l.includes('cred-1'));
        expect(line).toBeDefined();
        expect(line).toMatch(/expired/i);
        expect(line).toContain(ORG);
      } finally {
        warn.mockRestore();
      }
    });

    /**
     * Negative control: the routine verdicts are silent. Without it the test
     * above passes on a service that warns after every usage post, and the
     * `expired` signal would be indistinguishable from normal operation.
     */
    it.each(['consumed', 'noop', null] as const)('says nothing when the verdict is %s', async (creditHoldStatus) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const { svc, tokenSvc, creditHoldHandle } = build();
        creditHoldHandle.isAlive.mockReturnValue(true);
        tokenSvc.recordUsageAdmin.mockResolvedValueOnce({ id: 'evt-1', replayed: false, costCents: '1', costUsd: '0.01', creditHoldStatus });

        await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    // The diagnosis is COMPLETED and the spend is billed regardless: an expired
    // hold costs the netting, not the charge, so it must not be stamped as the
    // USAGE_POST_FAILED advisory that a genuinely lost charge earns.
    it('does not flag USAGE_POST_FAILED on an expired hold — the post succeeded', async () => {
      const { svc, tokenSvc, diagWrite } = build();
      tokenSvc.recordUsageAdmin.mockResolvedValueOnce({ id: 'evt-1', replayed: false, costCents: '1', costUsd: '0.01', creditHoldStatus: 'expired' });

      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

      expect(diagWrite.update.mock.calls.some((c) => (c[1] as { failReason?: string })?.failReason === 'USAGE_POST_FAILED')).toBe(false);
    });

    /**
     * The regression guard on the workaround this change retires: the verdict
     * arrives on the usage POST, so settling a hold costs exactly ONE round-trip.
     * Reintroducing `/credit/consume` here would double-count the hold against
     * its own charge for the width of that second request.
     */
    it('settles the hold in ONE round-trip — no separate consumeCredits call', async () => {
      const { svc, tokenSvc } = build();
      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

      expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
      expect(tokenSvc.consumeCredits).not.toHaveBeenCalled();
    });
  });

  it('emits diagnosis.completed mirroring the diagnosis.created payload shape', async () => {
    const { svc, events } = build();
    await svc.run(makeDiagnosis());
    expect(events.emit).toHaveBeenCalledWith('diagnosis.completed', { diagnosisId: DIAG_ID, organizationId: ORG, flowId: FLOW_ID, flowRunId: RUN_ID });
  });

  it('NEVER queries full payload columns (findPayload not called)', async () => {
    const { svc, vertexResults } = build();
    await svc.run(makeDiagnosis());
    expect(vertexResults.findPayload).not.toHaveBeenCalled();
    expect(vertexResults.findByRunId).toHaveBeenCalledWith(ORG, RUN_ID);
  });
});

describe('DiagnosisJobService.run — providerSource follows which key paid the provider (R1)', () => {
  it('platform source → PLATFORM, so token-svc charges credits for spend the platform fronted', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string; metadata: Record<string, unknown> };
    expect(body.providerSource).toBe(ProviderSourceENUM.PLATFORM);
    expect(body.metadata.assistPlatformKey).toBe(true);
  });

  it('org/user source → BYO without the assistPlatformKey marker — the org already paid its provider', async () => {
    const { svc, tokenSvc } = build({ source: 'org' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string; metadata: Record<string, unknown> };
    expect(body.providerSource).toBe(ProviderSourceENUM.BYO);
    expect('assistPlatformKey' in body.metadata).toBe(false);
  });

  it('never posts KF_TIER — auto-diagnosis is not tier-routed and has no tier to name', async () => {
    for (const source of ['platform', 'org'] as const) {
      const { svc, tokenSvc } = build({ source });
      await svc.run(makeDiagnosis());
      const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string; tierKey?: unknown; tierVersion?: unknown };
      expect(body.providerSource).not.toBe(ProviderSourceENUM.KF_TIER);
      expect(body.tierKey).toBeUndefined();
      expect(body.tierVersion).toBeUndefined();
    }
  });

  it('never posts the bundled-Assistant waiver — auto-diagnosis is a metered feature', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    expect((tokenSvc.recordUsageAdmin.mock.calls[0][0] as { assistant?: unknown }).assistant).toBeUndefined();
  });
});

/**
 * R1 — platform-key spend is now BILLED (providerSource=PLATFORM), and the
 * SVC-DIAG-16 counters were renamed to match. What these lock in is that the
 * observability survived the rename intact and that the stale "unbilled" marker
 * is gone: a metadata field naming an unrecovered amount would be a lie a future
 * true-up could act on, double-charging the org.
 */
describe('DiagnosisJobService.run — billed platform spend is tracked (R1, ex-SVC-DIAG-16)', () => {
  // No metrics SDK is wired in unit tests, so OTEL's no-op MeterProvider hands back
  // ONE shared instrument for every createCounter call — the two counters are
  // genuinely distinct in production but share a single `add` here. Dedupe the
  // instruments, collect every call, and tell them apart by argument shape.
  let addCalls: Array<[number, Record<string, unknown>]>;
  const occurrences = () => addCalls.filter(([, attrs]) => 'priced' in attrs);
  const costs = () => addCalls.filter(([, attrs]) => !('priced' in attrs));

  beforeEach(() => {
    addCalls = [];
    for (const instrument of new Set([KFMetrics.diagnosisBilledPlatformSpend, KFMetrics.diagnosisBilledPlatformCostMicroUsd])) {
      jest.spyOn(instrument, 'add').mockImplementation((value, attrs) => {
        addCalls.push([value, attrs ?? {}]);
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts the occurrence and the micro-USD on a platform-funded diagnosis', async () => {
    const { svc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    expect(occurrences()).toEqual([[1, { model: 'claude-sonnet-5-6', priced: true }]]);
    // $0.001234 → 1234 micro-USD.
    expect(costs()).toEqual([[1234, { model: 'claude-sonnet-5-6' }]]);
  });

  it('no longer stamps unbilledPlatformCostUsd — the spend is billed, so the marker would misstate it', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect('unbilledPlatformCostUsd' in body.metadata).toBe(false);
    expect(body.metadata.assistPlatformKey).toBe(true);
  });

  it('reports the SAME figure the diagnosis row was stamped with — one pricing call, not two', async () => {
    const { svc, cost, diagWrite } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    expect(cost.calculate).toHaveBeenCalledTimes(1);
    const completion = diagWrite.update.mock.calls[1] as unknown[];
    expect((completion[1] as { costUsd: string }).costUsd).toBe('0.001234');
    expect(costs()).toEqual([[1234, { model: 'claude-sonnet-5-6' }]]);
  });

  it('still counts the occurrence when the model is uncatalogued — unpriced must not read as zero', async () => {
    const { svc, cost, tokenSvc } = build({ source: 'platform' });
    cost.calculate.mockImplementationOnce(() => {
      throw new Error('unknown model');
    });
    await svc.run(makeDiagnosis());
    expect(occurrences()).toEqual([[1, { model: 'claude-sonnet-5-6', priced: false }]]);
    expect(costs()).toEqual([]);
    // Still billed: token-svc prices from its OWN catalog, so svc failing to
    // estimate the cost does not make the charge unrecoverable.
    expect((tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string }).providerSource).toBe(ProviderSourceENUM.PLATFORM);
  });

  it('records NOTHING for an org-key diagnosis — no platform spend happened', async () => {
    const { svc, tokenSvc } = build({ source: 'org' });
    await svc.run(makeDiagnosis());
    expect(addCalls).toEqual([]);
    expect('assistPlatformKey' in (tokenSvc.recordUsageAdmin.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).toBe(false);
  });
});

describe('DiagnosisJobService.run — CAS contention', () => {
  it('returns without LLM work when the PENDING→RUNNING CAS affects 0 rows', async () => {
    const { svc, diagWrite, assistConfig, events } = build();
    diagWrite.update.mockResolvedValueOnce({ affected: 0 });
    await svc.run(makeDiagnosis());
    expect(assistConfig.resolveForOrg).not.toHaveBeenCalled();
    expect(fakeComplete).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });
});

/**
 * The two branches that only the boot sweep can produce. Both were unreachable in
 * the suite until now, and both hinge on the same question: what is true once the
 * row we were working on has been terminalized by someone else?
 */
describe('DiagnosisJobService.run — the boot sweep took the row mid-flight', () => {
  describe('at completion (step 5 lost the race)', () => {
    it('METERS the spend anyway — the provider was already paid, and dropping the post is the unbilled-platform-spend class R1 closed', async () => {
      const { svc, diagWrite, tokenSvc } = build({ source: 'platform' });
      loseSecondWrite(diagWrite);

      await svc.run(makeDiagnosis());

      expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
      const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as Record<string, unknown>;
      expect(body).toMatchObject({ orgId: ORG, name: 'auto_diagnosis', providerSource: ProviderSourceENUM.PLATFORM, idempotencyKey: DIAG_ID });
    });

    it('meters an org-key diagnosis too — BYO records the cost the org’s own key really paid', async () => {
      const { svc, diagWrite, tokenSvc } = build({ source: 'org' });
      loseSecondWrite(diagWrite);

      await svc.run(makeDiagnosis());

      expect((tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string }).providerSource).toBe(ProviderSourceENUM.BYO);
    });

    it('still names the live credit hold — the lease belongs to THIS process and another pod’s sweep did not release it', async () => {
      const { svc, diagWrite, tokenSvc } = build();
      loseSecondWrite(diagWrite);

      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });

      expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ creditReservationId: 'cred-1' });
    });

    it('emits NOTHING — the row is the sweep’s FAILED/ORPHANED, so diagnosis.completed would contradict it and diagnosis.failed would restate it with the wrong reason', async () => {
      const { svc, diagWrite, events } = build();
      loseSecondWrite(diagWrite);

      await svc.run(makeDiagnosis());

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('does not clobber the sweep’s ORPHANED failReason when the usage post ALSO fails', async () => {
      const { svc, diagWrite, tokenSvc } = build({ databaseAway: true });
      loseSecondWrite(diagWrite);
      tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new Error('token-svc 503'));

      await expect(svc.run(makeDiagnosis())).resolves.toBeUndefined();

      const marker = diagWrite.update.mock.calls.find((c) => (c[1] as { failReason?: string })?.failReason === 'USAGE_POST_FAILED');
      // The advisory stamp is guarded on COMPLETED, so on a swept row it matches
      // nothing instead of overwriting the reason the row is actually terminal for.
      expect((marker?.[0] as { status?: string } | undefined)?.status).toBe(FlowDiagnosisStatusENUM.COMPLETED);
    });

    it('counts the discarded result — an org paid for a diagnosis it will never see', async () => {
      const adds: Array<Record<string, unknown>> = [];
      const spy = jest.spyOn(KFMetrics.diagnosisResultDiscardedAfterSpend, 'add').mockImplementation((_v, attrs) => {
        // OTEL's no-op provider shares ONE instrument across every createCounter,
        // so filter to this counter's own attribute shape (see the R1 suite below).
        if (attrs && 'source' in attrs) adds.push(attrs);
      });
      try {
        const { svc, diagWrite } = build({ source: 'platform' });
        loseSecondWrite(diagWrite);

        await svc.run(makeDiagnosis());
        expect(adds).toEqual([{ source: 'platform' }]);
      } finally {
        spy.mockRestore();
      }
    });

    it('counts NOTHING on the happy path — the counter must mean "discarded", not "ran"', async () => {
      const adds: Array<Record<string, unknown>> = [];
      const spy = jest.spyOn(KFMetrics.diagnosisResultDiscardedAfterSpend, 'add').mockImplementation((_v, attrs) => {
        if (attrs && 'source' in attrs) adds.push(attrs);
      });
      try {
        const { svc } = build({ source: 'platform' });
        await svc.run(makeDiagnosis());
        expect(adds).toEqual([]);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('at failure (markFailed lost the race)', () => {
    it('emits NO diagnosis.failed when the guarded FAILED write matched 0 rows — the sweep already stamped ORPHANED and a second event would name a different reason', async () => {
      const { svc, diagWrite, events } = build();
      loseSecondWrite(diagWrite);
      fakeComplete.mockRejectedValueOnce(new Error('provider 429'));

      await expect(svc.run(makeDiagnosis())).resolves.toBeUndefined();

      expect(events.emit).not.toHaveBeenCalled();
    });

    it('negative control: it DOES emit when its own write won the row', async () => {
      const { svc, events } = build();
      fakeComplete.mockRejectedValueOnce(new Error('provider 429'));

      await svc.run(makeDiagnosis());

      expect(events.emit).toHaveBeenCalledWith('diagnosis.failed', expect.objectContaining({ failReason: 'LLM_ERROR' }));
    });
  });
});

/**
 * F-F1 — run() must honour its "NEVER throws" contract even when a RAW guarded write
 * REJECTS (a transient DB fault, distinct from the 0-affected lost-race the sweep
 * produces), and must not silently drop billing when the reject arrives AFTER the LLM
 * already billed.
 */
describe('DiagnosisJobService.run — a guarded write REJECTS (transient DB fault, not a lost race)', () => {
  // CAS wins, then the COMPLETED persist THROWS; the markFailed write (3rd update)
  // succeeds by default. Everything after the throw — meter, force-fail — must run.
  function rejectCompletedPersist(diagWrite: DiagWriteMock) {
    diagWrite.update.mockReset();
    diagWrite.update
      .mockResolvedValueOnce({ affected: 1 }) // 1) CAS PENDING→RUNNING
      .mockRejectedValueOnce(new Error('connection terminated')) // 2) COMPLETED persist
      .mockResolvedValue({ affected: 1 }); // 3) markFailed RUNNING→FAILED
  }

  describe('the COMPLETED persist itself rejects (LLM already ran + billed)', () => {
    it('run() RESOLVES — the never-throws contract holds even when the result cannot be saved', async () => {
      const { svc, diagWrite } = build({ source: 'platform' });
      rejectCompletedPersist(diagWrite);
      await expect(svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' })).resolves.toBeUndefined();
    });

    it('METERS the spend that already billed — a persist reject must not silently eat the LLM charge', async () => {
      const { svc, diagWrite, tokenSvc } = build({ source: 'platform' });
      rejectCompletedPersist(diagWrite);
      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });
      expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
      expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ providerSource: ProviderSourceENUM.PLATFORM, idempotencyKey: DIAG_ID });
    });

    it('force-fails the stuck RUNNING row and emits diagnosis.failed(ORPHANED) so the surfaces do not hang', async () => {
      const { svc, diagWrite, events } = build();
      rejectCompletedPersist(diagWrite);
      await svc.run(makeDiagnosis());
      // markFailed's guarded RUNNING→FAILED/ORPHANED write.
      const fail = failedCall(diagWrite)!;
      expect(fail[0]).toEqual({ diagnosisId: DIAG_ID, organizationId: ORG, status: FlowDiagnosisStatusENUM.RUNNING });
      expect(fail[1]).toMatchObject({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'ORPHANED' });
      expect(events.emit).toHaveBeenCalledWith('diagnosis.failed', { diagnosisId: DIAG_ID, organizationId: ORG, flowId: FLOW_ID, flowRunId: RUN_ID, failReason: 'ORPHANED' });
      // NEVER diagnosis.completed — the result was never persisted.
      expect(events.emit).not.toHaveBeenCalledWith('diagnosis.completed', expect.anything());
    });

    it('logs the persist reject with the diagnosisId and org', async () => {
      const err = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const { svc, diagWrite } = build();
        rejectCompletedPersist(diagWrite);
        await svc.run(makeDiagnosis());
        const line = (err.mock.calls as unknown as unknown[][]).map((c) => String(c[0])).find((l) => l.includes('COMPLETED persist REJECTED'));
        expect(line).toBeDefined();
        expect(line).toContain(DIAG_ID);
        expect(line).toContain(ORG);
      } finally {
        err.mockRestore();
      }
    });

    // "Prefer correctness over cleverness": if markFailed's OWN write also rejects
    // (the same flaky DB), the row cannot be confirmed FAILED — so we STILL meter,
    // still resolve, but emit NOTHING rather than announce a terminal event the row
    // may disagree with. The boot sweep converges the row.
    it('when markFailed’s write ALSO rejects: meters, does NOT emit, and still resolves', async () => {
      const { svc, diagWrite, tokenSvc, events } = build({ source: 'platform' });
      diagWrite.update.mockReset();
      diagWrite.update
        .mockResolvedValueOnce({ affected: 1 }) // CAS
        .mockRejectedValueOnce(new Error('completed persist down')) // COMPLETED persist
        .mockRejectedValueOnce(new Error('failed persist down')); // markFailed write
      await expect(svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' })).resolves.toBeUndefined();
      expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1); // billing preserved
      expect(events.emit).not.toHaveBeenCalled(); // no disagreeing terminal event
    });
  });

  // The top-level backstop's own job: the residual raw write nothing else wraps —
  // the CAS rejecting before any work or billing. Removing that catch turns this RED.
  describe('the CAS write itself rejects (nothing has started)', () => {
    it('run() RESOLVES, meters nothing, emits nothing, and still stops the heartbeat', async () => {
      const { svc, diagWrite, tokenSvc, events, creditHoldHandle } = build();
      diagWrite.update.mockReset();
      diagWrite.update.mockRejectedValueOnce(new Error('db down at CAS'));
      await expect(svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' })).resolves.toBeUndefined();
      expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(creditHoldHandle.stop).toHaveBeenCalledTimes(1); // finally still runs after the catch
    });
  });
});

/**
 * DIAGNOSIS_TIMEOUT_MS is documented as the hard ceiling on the LLM call, and
 * `DiagnosisEligibilityService` derives its concurrency-slot TTL from it. Anything
 * the timer spans that the abort cannot actually interrupt makes both claims false.
 */
describe('DiagnosisJobService.run — the 120s abort covers the LLM call, not provider construction', () => {
  it('hands provider.complete a signal that has NOT already been spent on constructing the provider', async () => {
    jest.useFakeTimers();
    try {
      const { svc } = build();
      let release: (() => void) | undefined;
      buildLlmProvider.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ complete: fakeComplete } as unknown as LlmProvider);
          }),
      );

      const p = svc.run(makeDiagnosis());
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      // A BYO baseUrl resolves DNS and builds an SDK client; neither takes a signal,
      // so a slow one used to burn the whole budget before the call it bounds.
      jest.advanceTimersByTime(150_000);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      release!();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await p;

      expect(fakeComplete).toHaveBeenCalledTimes(1);
      expect(fakeComplete.mock.calls[0][1].aborted).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a slow provider construction that FAILS is LLM_ERROR, not LLM_TIMEOUT — no LLM call ever happened to time out', async () => {
    jest.useFakeTimers();
    try {
      const { svc, diagWrite } = build();
      let fail: (() => void) | undefined;
      buildLlmProvider.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = () => reject(new Error('getaddrinfo EAI_AGAIN ollama.internal'));
          }),
      );

      const p = svc.run(makeDiagnosis());
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      jest.advanceTimersByTime(150_000);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      fail!();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await p;

      expect(failedCall(diagWrite)![1]).toMatchObject({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'LLM_ERROR' });
      expect(fakeComplete).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('DiagnosisJobService.run — failure paths (never throws)', () => {
  it('LLM error → FAILED LLM_ERROR, no usage post, diagnosis.failed emitted', async () => {
    const { svc, diagWrite, tokenSvc, events } = build();
    fakeComplete.mockRejectedValueOnce(new Error('provider 429'));
    await expect(svc.run(makeDiagnosis())).resolves.toBeUndefined();
    const call = failedCall(diagWrite)!;
    expect(call[1]).toMatchObject({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'LLM_ERROR' });
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith('diagnosis.failed', expect.objectContaining({ diagnosisId: DIAG_ID, failReason: 'LLM_ERROR' }));
  });

  it.each([
    ['max_tokens', 'Half a diagno'],
    ['refusal', ''],
    ['complete', '  '],
  ] as const)('an answer that ended with %s and text "%s" → FAILED LLM_ERROR, never COMPLETED, and still metered', async (stopReason, text) => {
    const { svc, diagWrite, tokenSvc, events } = build();
    fakeComplete.mockResolvedValueOnce({ text, stopReason, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }, toolCalls: [] });
    await svc.run(makeDiagnosis());
    expect(completedCall(diagWrite)).toBeUndefined();
    expect(failedCall(diagWrite)![1]).toMatchObject({ failReason: 'LLM_ERROR' });
    expect(events.emit).toHaveBeenCalledWith('diagnosis.failed', expect.objectContaining({ failReason: 'LLM_ERROR' }));
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
  });

  it('a response it could not use → FAILED LLM_ERROR, and metered', async () => {
    const { svc, diagWrite, tokenSvc } = build();
    fakeComplete.mockRejectedValueOnce(new LlmResponseError('no stop reason', { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }));
    await svc.run(makeDiagnosis());
    expect(failedCall(diagWrite)![1]).toMatchObject({ failReason: 'LLM_ERROR' });
    expect(tokenSvc.recordUsageAdmin).toHaveBeenCalledTimes(1);
    expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ inputTokens: '100', outputTokens: '50' });
  });

  it('resolveForOrg REJECTING (transient DB/Vault infra error) → FAILED LLM_ERROR, no LLM call, no usage post', async () => {
    const { svc, diagWrite, assistConfig, tokenSvc, events } = build();
    assistConfig.resolveForOrg.mockRejectedValueOnce(new Error('Vault unreachable'));
    await expect(svc.run(makeDiagnosis())).resolves.toBeUndefined();
    const call = failedCall(diagWrite)!;
    expect(call[1]).toMatchObject({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'LLM_ERROR' });
    expect(buildLlmProvider).not.toHaveBeenCalled();
    expect(fakeComplete).not.toHaveBeenCalled();
    expect(tokenSvc.recordUsageAdmin).not.toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith('diagnosis.failed', expect.objectContaining({ diagnosisId: DIAG_ID, failReason: 'LLM_ERROR' }));
  });

  it('context-assembly error → FAILED CONTEXT_ERROR, nothing sent to the LLM (D7 fail-closed)', async () => {
    const { svc, diagWrite, events } = build({ run: null });
    await expect(svc.run(makeDiagnosis())).resolves.toBeUndefined();
    const call = failedCall(diagWrite)!;
    expect(call[1]).toMatchObject({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'CONTEXT_ERROR' });
    expect(buildLlmProvider).not.toHaveBeenCalled();
    expect(fakeComplete).not.toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith('diagnosis.failed', expect.objectContaining({ failReason: 'CONTEXT_ERROR' }));
  });

  it('120s timeout → AbortController fires → FAILED LLM_TIMEOUT', async () => {
    jest.useFakeTimers();
    try {
      const { svc, diagWrite } = build();
      fakeComplete.mockImplementationOnce(
        (_req, signal) =>
          new Promise<LlmCompleteResult>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
          }),
      );
      const p = svc.run(makeDiagnosis());
      // Flush the pre-LLM awaits (run read, vertex results, resolve, notes).
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      jest.advanceTimersByTime(120_000);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await p;
      const call = failedCall(diagWrite)!;
      expect(call[1]).toMatchObject({ status: FlowDiagnosisStatusENUM.FAILED, failReason: 'LLM_TIMEOUT' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('DiagnosisJobService.run — billing resilience', () => {
  it('usage that is neither posted nor kept leaves status COMPLETED and stamps failReason USAGE_POST_FAILED', async () => {
    const { svc, diagWrite, tokenSvc, events } = build({ databaseAway: true });
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new Error('token-svc 503'));
    await svc.run(makeDiagnosis());
    // The COMPLETED write still happened.
    expect(completedCall(diagWrite)).toBeDefined();
    // A follow-up update stamps the USAGE_POST_FAILED marker WITHOUT flipping status.
    const marker = diagWrite.update.mock.calls.find((c) => (c[1] as { failReason?: string })?.failReason === 'USAGE_POST_FAILED');
    expect(marker).toBeDefined();
    expect((marker![1] as { status?: string }).status).toBeUndefined();
    // The diagnosis still succeeded, so completed is emitted.
    expect(events.emit).toHaveBeenCalledWith('diagnosis.completed', expect.objectContaining({ diagnosisId: DIAG_ID }));
  });

  it('keeps what token-svc does not take, without a word of the diagnosis, reports the result before the post, and marks nothing (D105)', async () => {
    const { svc, diagWrite, tokenSvc, events, kept } = build({ source: 'platform' });
    let refuse!: () => void;
    tokenSvc.recordUsageAdmin.mockReturnValueOnce(new Promise((_, reject) => (refuse = () => reject(new Error('Unknown model')))));
    let over = false;
    const run = svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' }).then(() => (over = true));
    for (let i = 0; i < 200 && events.emit.mock.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));

    expect(events.emit).toHaveBeenCalledWith('diagnosis.completed', expect.objectContaining({ diagnosisId: DIAG_ID }));
    expect(kept).toEqual([
      {
        orgId: ORG,
        name: 'auto_diagnosis',
        occurredAt: expect.any(String) as string,
        llm: 'anthropic',
        model: 'claude-sonnet-5-6',
        inputTokens: '100',
        outputTokens: '50',
        cacheWriteTokens: '0',
        cacheReadTokens: '0',
        idempotencyKey: DIAG_ID,
        providerSource: ProviderSourceENUM.PLATFORM,
        creditReservationId: 'cred-1',
        metadata: { flowId: FLOW_ID, flowRunId: RUN_ID, diagnosisId: DIAG_ID, assistPlatformKey: true },
      },
    ]);
    // The consumer gives the hold back when the run is over.
    expect(over).toBe(false);
    refuse();
    await run;
    expect(diagWrite.update.mock.calls.filter((c) => 'failReason' in (c[1] as object))).toEqual([]);
  });

  it('LLM call is attempted EXACTLY once (never retried — billing-loop guard)', async () => {
    const { svc } = build();
    fakeComplete.mockRejectedValueOnce(new Error('boom'));
    await svc.run(makeDiagnosis());
    expect(fakeComplete).toHaveBeenCalledTimes(1);
  });

  // The advisory stamp is bookkeeping about a durable result. It may never become
  // the reason the caller loses that result, and it may never rewrite the reason
  // some OTHER writer terminalized the row for.
  it('guards the advisory stamp on status=COMPLETED — it is an annotation on a completed row, not a status write', async () => {
    const { svc, diagWrite, tokenSvc } = build({ databaseAway: true });
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new Error('token-svc 503'));

    await svc.run(makeDiagnosis());

    const marker = diagWrite.update.mock.calls.find((c) => (c[1] as { failReason?: string })?.failReason === 'USAGE_POST_FAILED')!;
    expect(marker[0]).toEqual({ diagnosisId: DIAG_ID, organizationId: ORG, status: FlowDiagnosisStatusENUM.COMPLETED });
    expect((marker[1] as { status?: string }).status).toBeUndefined();
  });

  it('emits diagnosis.completed even when the advisory stamp itself REJECTS — the result is durable and the caller must hear about it', async () => {
    const { svc, diagWrite, tokenSvc, events } = build({ databaseAway: true });
    tokenSvc.recordUsageAdmin.mockRejectedValueOnce(new Error('token-svc 503'));
    // CAS, then COMPLETED, then the stamp — which the DB refuses.
    diagWrite.update.mockResolvedValueOnce({ affected: 1 }).mockResolvedValueOnce({ affected: 1 }).mockRejectedValueOnce(new Error('connection terminated'));

    await expect(svc.run(makeDiagnosis())).resolves.toBeUndefined();

    expect(events.emit).toHaveBeenCalledWith('diagnosis.completed', { diagnosisId: DIAG_ID, organizationId: ORG, flowId: FLOW_ID, flowRunId: RUN_ID });
  });
});

/**
 * The summary is the only part of a diagnosis most users read — it is what the
 * run-detail row and the canvas banner render. The prompt asks the model to name
 * the failing component and vertex, so identifiers are the payload, not noise.
 */
describe('firstLineSummary — emphasis is stripped in PAIRS so identifiers survive', () => {
  const summaryOf = async (text: string) => {
    const { svc, diagWrite } = build();
    fakeComplete.mockResolvedValueOnce({ text, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }, stopReason: 'complete', toolCalls: [] });
    await svc.run(makeDiagnosis());
    return (completedCall(diagWrite)![1] as { summary: string }).summary;
  };

  it.each([
    ['a backticked componentId', 'The `http_request` step could not reach the API.', 'The http_request step could not reach the API.'],
    ['a bare snake_case identifier', 'Vertex fetch_order_v2 failed because flow_run_id was empty.', 'Vertex fetch_order_v2 failed because flow_run_id was empty.'],
    ['bold around an identifier', '**`kineticflux.http_request`** returned 500.', 'kineticflux.http_request returned 500.'],
    ['a bold lead-in', '**Root cause:** the endpoint returned 500.', 'Root cause: the endpoint returned 500.'],
    ['underscore emphasis at word boundaries', 'The _timeout_ hit while calling send_email.', 'The timeout hit while calling send_email.'],
    ['a heading + list marker the model prefixed anyway', '# **Summary**\n- the `send_email` step failed', 'Summary'],
  ])('%s', async (_label, text, expected) => {
    expect(await summaryOf(text)).toBe(expected);
  });

  it('leaves an UNPAIRED marker alone rather than guessing — a lone asterisk is not emphasis', async () => {
    expect(await summaryOf('The rate limit is 5 requests/sec * 3 pods.')).toBe('The rate limit is 5 requests/sec * 3 pods.');
  });

  it('still caps at 500 chars', async () => {
    expect(await summaryOf('x'.repeat(600))).toHaveLength(500);
  });
});

/**
 * R1 wire contract. The billing fix only lands if token-svc ACCEPTS the body —
 * and token-svc's global pipe is `{ whitelist: true, forbidNonWhitelisted: true,
 * transform: true }`, so an undeclared property is a 400, not a silent strip.
 *
 * This validates the ACTUAL body the job posts, captured from the mocked client,
 * against `PostAdminUsageWithHoldsDTO` — svc's mirror of the subclass token-svc
 * really validates against — under the same pipe options.
 *
 * Deliberately NOT redundant with `diagnosisUsageBody.contract.spec.ts` (R4).
 * That one pins the DTO mirror's SHAPE against a hand-written body: which fields
 * it accepts, that the two reservation handles are the only widening, that the
 * bare shared DTO rejects them. This one pins that the body `recordUsage`
 * actually PRODUCES conforms — a hand-written echo drifts silently from the
 * producer, and drift is the failure mode that matters here, because an
 * undeclared or mistyped key 400s the whole post and the spend never bills.
 */
describe('DiagnosisJobService.run — the usage body satisfies token-svc’s real DTO (R1)', () => {
  const validateBody = async (body: unknown) => {
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const { PostAdminUsageWithHoldsDTO } = await import('../../token-svc/dto/index.js');
    // JSON round-trip: nock/axios put a serialized body on the wire, so validate
    // what token-svc actually parses rather than the in-process object.
    const instance = plainToInstance(PostAdminUsageWithHoldsDTO, JSON.parse(JSON.stringify(body)) as object);
    return validate(instance, { whitelist: true, forbidNonWhitelisted: true });
  };

  it('platform-funded body validates clean, providerSource included', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string };
    expect(body.providerSource).toBe(ProviderSourceENUM.PLATFORM);
    expect(await validateBody(body)).toEqual([]);
  });

  it('org-funded body validates clean too', async () => {
    const { svc, tokenSvc } = build({ source: 'org' });
    await svc.run(makeDiagnosis());
    expect(await validateBody(tokenSvc.recordUsageAdmin.mock.calls[0][0])).toEqual([]);
  });

  it('the validator is really enforcing the enum — a bogus source is rejected', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    const errors = await validateBody({ ...(tokenSvc.recordUsageAdmin.mock.calls[0][0] as object), providerSource: 'NOT_A_SOURCE' });
    expect(errors.map((e) => e.property)).toContain('providerSource');
  });
});
