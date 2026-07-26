import { jest as jestEsm } from '@jest/globals';
import type { Repository } from 'typeorm';
import { AssistProviderENUM, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, ProviderSourceENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import type { ComponentAIMetadataService } from '../../component-ai-metadata/services/component-ai-metadata.service.js';
import type { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import type { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import type { LlmCompleteRequest, LlmCompleteResult, LlmProvider } from '../../assist/llm/types.js';

// ── ESM mock: the LLM provider factory. The job imports buildLlmProvider +
//    apiKeyCredential from here; we hand back a fake provider so no real SDK
//    client is constructed.
// `jestEsm.fn` (@jest/globals) takes the whole function type as one type arg;
// the ambient `jest.fn` from @types/jest takes <Return, Args> instead.
const fakeComplete = jestEsm.fn<(req: LlmCompleteRequest, signal: AbortSignal) => Promise<LlmCompleteResult>>();
const buildLlmProvider = jest.fn(() => Promise.resolve({ complete: fakeComplete } as unknown as LlmProvider));
const apiKeyCredential = jest.fn((apiKey: string, baseUrl: string | null) => ({ kind: 'api_key', apiKey, baseUrl }));
jestEsm.unstable_mockModule('../../assist/llm/provider.factory.js', () => ({ buildLlmProvider, apiKeyCredential }));

const { DiagnosisJobService } = await import('./diagnosisJob.service.js');

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const DIAG_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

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

function build(over: { source?: 'platform' | 'org' | 'user'; run?: FlowRun | null } = {}) {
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
    resolveForOrg: jest.fn(() => Promise.resolve({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-sonnet-4-6', apiKey: 'secret-key', baseUrl: null, source: over.source ?? 'platform' })),
  };

  const componentAiMetadata = {
    resolveForComponent: jest.fn(() => Promise.resolve({ aiSummary: 'HTTP request.', aiSystemPromptNotes: 'Check URL + auth.' })),
  };

  const cost = {
    calculate: jest.fn(() => ({ costUsd: '0.001234' })),
  };

  const tokenSvc = {
    recordUsageAdmin: jest.fn<Promise<{ id: string; replayed: boolean; costCents: string; costUsd: string }>, [unknown]>(() => Promise.resolve({ id: 'evt-1', replayed: false, costCents: '1', costUsd: '0.01' })),
  };

  const events = { emit: jest.fn() };

  const svc = new DiagnosisJobService(
    diagWrite as unknown as Repository<FlowDiagnosis>,
    runRead as unknown as Repository<FlowRun>,
    vertexResults as unknown as FlowRunVertexResultService,
    assistConfig as unknown as AssistConfigService,
    componentAiMetadata as unknown as ComponentAIMetadataService,
    cost as unknown as CostCalculatorService,
    tokenSvc as unknown as TokenSvcClientService,
    events as unknown as KFEventEmitterV2,
  );
  return { svc, diagWrite, runRead, vertexResults, assistConfig, componentAiMetadata, cost, tokenSvc, events };
}

type DiagWriteMock = ReturnType<typeof build>['diagWrite'];

function completedCall(diagWrite: DiagWriteMock) {
  return diagWrite.update.mock.calls.find((c) => (c[1] as { status?: string })?.status === FlowDiagnosisStatusENUM.COMPLETED);
}
function failedCall(diagWrite: DiagWriteMock) {
  return diagWrite.update.mock.calls.find((c) => (c[1] as { status?: string })?.status === FlowDiagnosisStatusENUM.FAILED);
}

beforeEach(() => {
  jest.clearAllMocks();
  fakeComplete.mockReset();
  fakeComplete.mockResolvedValue({ text: OK_TEXT, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }, toolCalls: [] });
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
    expect(req.modelId).toBe('claude-sonnet-4-6');
    expect(req.system?.text).toContain('## Root cause');
    expect(req.maxOutputTokens).toBe(1500);
    // Anthropic → cacheable true.
    expect(req.system?.cacheable).toBe(true);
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
      model: 'claude-sonnet-4-6',
      inputTokens: '100',
      outputTokens: '50',
      costUsd: '0.001234',
    });
    expect(cost.calculate).toHaveBeenCalledWith({ modelId: 'claude-sonnet-4-6', inputTokens: 100, outputTokens: 50, cacheCreationTokens: 0, cacheReadTokens: 0 });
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
      model: 'claude-sonnet-4-6',
      inputTokens: '100',
      outputTokens: '50',
      idempotencyKey: DIAG_ID,
      metadata: expect.objectContaining({ flowId: FLOW_ID, flowRunId: RUN_ID, diagnosisId: DIAG_ID }) as unknown,
    });
    expect('assistant' in body).toBe(false);
    expect(typeof body.occurredAt).toBe('string');
  });

  // WS-D/R4 item 3 — the reservation handles token-svc needs to net this charge
  // against the hold eligibility took for it, inside its own usage transaction.
  describe('reservation handles on the usage POST', () => {
    it('puts budgetReservationId on the wire when the lease carried one', async () => {
      const { svc, tokenSvc } = build();
      await svc.run(makeDiagnosis(), { budgetReservationId: 'resv-1' });
      expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ budgetReservationId: 'resv-1' });
    });

    it('puts creditReservationId on the wire when one is supplied', async () => {
      const { svc, tokenSvc } = build();
      await svc.run(makeDiagnosis(), { creditReservationId: 'cred-1' });
      expect(tokenSvc.recordUsageAdmin.mock.calls[0][0]).toMatchObject({ creditReservationId: 'cred-1' });
    });

    it.each([
      ['no holds argument at all', undefined],
      ['a fail-open reserve (null ids)', { budgetReservationId: null, creditReservationId: null }],
    ])('omits BOTH keys entirely for %s — an absent hold must not put a null on the wire', async (_label, holds) => {
      const { svc, tokenSvc } = build();
      await svc.run(makeDiagnosis(), holds ?? undefined);
      const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as Record<string, unknown>;
      expect('budgetReservationId' in body).toBe(false);
      expect('creditReservationId' in body).toBe(false);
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

describe('DiagnosisJobService.run — providerSource mapping (tierKey contingency)', () => {
  it('platform source → BYO with metadata.assistPlatformKey=true (KF_TIER needs tierKey we lack)', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string; metadata: Record<string, unknown> };
    expect(body.providerSource).toBe(ProviderSourceENUM.BYO);
    expect(body.metadata.assistPlatformKey).toBe(true);
  });

  it('org/user source → BYO without the assistPlatformKey marker', async () => {
    const { svc, tokenSvc } = build({ source: 'org' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { providerSource: string; metadata: Record<string, unknown> };
    expect(body.providerSource).toBe(ProviderSourceENUM.BYO);
    expect('assistPlatformKey' in body.metadata).toBe(false);
  });
});

/**
 * SVC-DIAG-16 — the platform-key credit leak is OPEN by necessity (token-svc cannot
 * price a credit-consuming post without a tierKey auto-diagnosis has no way to name),
 * so what is testable is that it is MEASURED rather than silent. These lock in the
 * three signals a true-up would reconcile from.
 */
describe('DiagnosisJobService.run — unbilled platform spend is tracked (SVC-DIAG-16)', () => {
  // No metrics SDK is wired in unit tests, so OTEL's no-op MeterProvider hands back
  // ONE shared instrument for every createCounter call — the two counters are
  // genuinely distinct in production but share a single `add` here. Dedupe the
  // instruments, collect every call, and tell them apart by argument shape.
  let addCalls: Array<[number, Record<string, unknown>]>;
  const occurrences = () => addCalls.filter(([, attrs]) => 'priced' in attrs);
  const costs = () => addCalls.filter(([, attrs]) => !('priced' in attrs));

  beforeEach(() => {
    addCalls = [];
    for (const instrument of new Set([KFMetrics.diagnosisUnbilledPlatformSpend, KFMetrics.diagnosisUnbilledPlatformCostMicroUsd])) {
      jest.spyOn(instrument, 'add').mockImplementation((value, attrs) => {
        addCalls.push([value, attrs ?? {}]);
      });
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('counts the occurrence and the unrecovered micro-USD on a platform-funded diagnosis', async () => {
    const { svc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    expect(occurrences()).toEqual([[1, { model: 'claude-sonnet-4-6', priced: true }]]);
    // $0.001234 → 1234 micro-USD.
    expect(costs()).toEqual([[1234, { model: 'claude-sonnet-4-6' }]]);
  });

  it('carries the unrecovered amount on the usage row so a true-up needs no price re-derivation', async () => {
    const { svc, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    const body = tokenSvc.recordUsageAdmin.mock.calls[0][0] as { metadata: Record<string, unknown> };
    expect(body.metadata.unbilledPlatformCostUsd).toBe('0.001234');
  });

  it('reports the SAME figure the diagnosis row was stamped with — one pricing call, not two', async () => {
    const { svc, cost, diagWrite, tokenSvc } = build({ source: 'platform' });
    await svc.run(makeDiagnosis());
    expect(cost.calculate).toHaveBeenCalledTimes(1);
    const completion = diagWrite.update.mock.calls[1] as unknown[];
    expect((completion[1] as { costUsd: string }).costUsd).toBe('0.001234');
    expect((tokenSvc.recordUsageAdmin.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata.unbilledPlatformCostUsd).toBe('0.001234');
  });

  it('still counts the occurrence when the model is uncatalogued — an unpriced leak must not read as zero', async () => {
    const { svc, cost, tokenSvc } = build({ source: 'platform' });
    cost.calculate.mockImplementationOnce(() => {
      throw new Error('unknown model');
    });
    await svc.run(makeDiagnosis());
    expect(occurrences()).toEqual([[1, { model: 'claude-sonnet-4-6', priced: false }]]);
    expect(costs()).toEqual([]);
    expect((tokenSvc.recordUsageAdmin.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata.unbilledPlatformCostUsd).toBeNull();
  });

  it('records NOTHING for an org-key diagnosis — the org already paid its provider directly, so nothing is unrecovered', async () => {
    const { svc, tokenSvc } = build({ source: 'org' });
    await svc.run(makeDiagnosis());
    expect(addCalls).toEqual([]);
    expect('unbilledPlatformCostUsd' in (tokenSvc.recordUsageAdmin.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).toBe(false);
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
  it('usage-post failure keeps status COMPLETED and stamps failReason USAGE_POST_FAILED', async () => {
    const { svc, diagWrite, tokenSvc, events } = build();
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

  it('LLM call is attempted EXACTLY once (never retried — billing-loop guard)', async () => {
    const { svc } = build();
    fakeComplete.mockRejectedValueOnce(new Error('boom'));
    await svc.run(makeDiagnosis());
    expect(fakeComplete).toHaveBeenCalledTimes(1);
  });
});
