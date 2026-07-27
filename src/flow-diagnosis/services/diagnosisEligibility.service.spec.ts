import { jest as jestEsm } from '@jest/globals';
import type { DataSource, FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { Flow, FlowDiagnosis, FlowRun, FlowRunKindENUM, FlowDiagnosisStatusENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import type { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';
import type { AssistConfigService } from '../../assist-config/services/assist-config.service.js';
import type { BudgetGate, CreditReservation } from '../../budget/services/budgetGate.service.js';
import type { CostCalculatorService } from '../../assist/services/cost-calculator.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

// ── ESM mock: pin the error signature so the gate tests control SAME_ERROR /
//    COOLDOWN comparisons independently of the (separately-tested) hashing.
type ErrorSignatureInput = Parameters<typeof import('./errorSignature.util.js').computeErrorSignature>[0];
const computeErrorSignature = jest.fn<string, [ErrorSignatureInput]>(() => 'SIG-DEFAULT');
jestEsm.unstable_mockModule('./errorSignature.util.js', () => ({
  computeErrorSignature,
  normalizeErrorMessage: jest.fn((s: string) => s),
}));

const { DiagnosisEligibilityService } = await import('./diagnosisEligibility.service.js');

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const VERSION_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const MODEL_ID = 'claude-fable-5';

function makeRun(over: Partial<FlowRun> = {}): FlowRun {
  return {
    flowRunId: RUN_ID,
    organizationId: ORG,
    flowId: FLOW_ID,
    kind: FlowRunKindENUM.FULL,
    flowVersionId: VERSION_ID,
    error: { type: 'ComponentError', code: 'HTTP_500', message: 'boom' },
    ...over,
  } as unknown as FlowRun;
}

function makeFlow(over: Partial<Flow> = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG,
    autoDiagnoseEnabled: true,
    autoDiagnoseCooldownHours: 1,
    ...over,
  } as unknown as Flow;
}

function makeVertex(over: Partial<FlowRunVertexResultDTO> = {}): FlowRunVertexResultDTO {
  return {
    vertexId: 'v-1',
    componentId: 'kineticflux.http_request',
    status: VertexResultStatusENUM.FAILED,
    error: { errorType: 'ComponentError', code: 'HTTP_500', message: 'boom', retryable: false, userMessage: null },
    ...over,
  } as unknown as FlowRunVertexResultDTO;
}

function makeRunner(acquired = true) {
  const query = jest.fn((sql: string) => {
    if (String(sql).includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired }]);
    return Promise.resolve([{ pg_advisory_unlock: true }]);
  });
  return { connect: jest.fn(() => Promise.resolve(undefined)), query, release: jest.fn(() => Promise.resolve(undefined)) };
}

function build() {
  const diagWrite = {
    create: jest.fn((x: Partial<FlowDiagnosis>) => x as FlowDiagnosis),
    save: jest.fn((x: Partial<FlowDiagnosis>) => Promise.resolve({ diagnosisId: 'diag-new', ...x } as FlowDiagnosis)),
    // In-lock re-check reads the WRITER pool (replication-lag safety); default clear.
    findOne: jest.fn(() => Promise.resolve(null as FlowDiagnosis | null)),
  };
  const diagRead = { findOne: jest.fn(() => Promise.resolve(null as FlowDiagnosis | null)) };
  // Explicit <Return, Args> so the gate tests can both resolve null (not-found
  // gates) and assert on the org-scoped `where` passed to findOne.
  const runRead = { findOne: jest.fn<Promise<FlowRun | null>, [FindOneOptions<FlowRun>]>(() => Promise.resolve(makeRun())) };
  const flowRead = { findOne: jest.fn<Promise<Flow | null>, [FindOneOptions<Flow>]>(() => Promise.resolve(makeFlow())) };
  const runner = makeRunner(true);
  const dataSource = { createQueryRunner: jest.fn(() => runner) };
  const vertexResults = { findByRunId: jest.fn(() => Promise.resolve([makeVertex()] as FlowRunVertexResultDTO[])) };
  const assistConfig = { resolveForOrg: jest.fn(() => Promise.resolve({ status: 'OK', modelId: MODEL_ID })) };
  const budget = {
    // SVC-DIAG-5: the cents dimension now goes through the ATOMIC reserve, not the
    // read-only assertCanProceed. assertCanProceed stays mocked so a regression back
    // to it is visible as an unexpected call rather than a silent pass.
    reserve: jest.fn(() => Promise.resolve({ reservationId: 'resv-1', warningTriggered: false })),
    release: jest.fn(() => Promise.resolve(undefined)),
    assertCanProceed: jest.fn(() => Promise.resolve(undefined)),
    assertCreditsAvailable: jest.fn(() => Promise.resolve(undefined)),
    // R4b: the credits dimension takes an ATOMIC hold on the platform-key path,
    // where R1 made a diagnosis genuinely consume credits. Org-key diagnoses
    // still only get the read-only check (token-svc waives BYO credits).
    reserveCreditsForPlatformCost: jest.fn<Promise<CreditReservation>, [string, string, (string | undefined)?]>(() => Promise.resolve({ reservationId: 'cred-1', refusedBy: null })),
    releaseCredits: jest.fn(() => Promise.resolve(undefined)),
  };
  const events = { emit: jest.fn(() => true) };
  const cost = { isKnownModel: jest.fn(() => true), calculate: jest.fn(() => ({ costUsd: '0.030000' })) };
  // ioredis stand-in: `eval` backs acquireSemaphoreSlot (1 = admitted), `zrem` backs the release.
  const redis = { eval: jest.fn(() => Promise.resolve(1)), zrem: jest.fn(() => Promise.resolve(1)) };

  const service = new DiagnosisEligibilityService(
    diagWrite as unknown as Repository<FlowDiagnosis>,
    diagRead as unknown as Repository<FlowDiagnosis>,
    runRead as unknown as Repository<FlowRun>,
    flowRead as unknown as Repository<Flow>,
    dataSource as unknown as DataSource,
    vertexResults as unknown as FlowRunVertexResultService,
    assistConfig as unknown as AssistConfigService,
    budget as unknown as BudgetGate,
    events as unknown as KFEventEmitterV2,
    cost as unknown as CostCalculatorService,
    redis as unknown as Redis,
  );
  return { service, diagWrite, diagRead, runRead, flowRead, runner, dataSource, vertexResults, assistConfig, budget, events, cost, redis };
}

const PAYLOAD = { organizationId: ORG, flowRunId: RUN_ID };

describe('DiagnosisEligibilityService.evaluateAndCreate', () => {
  const prevEnv = process.env.AUTO_DIAGNOSIS_ENABLED;
  beforeEach(() => {
    computeErrorSignature.mockReturnValue('SIG-DEFAULT');
    delete process.env.AUTO_DIAGNOSIS_ENABLED;
  });
  afterEach(() => {
    if (prevEnv === undefined) delete process.env.AUTO_DIAGNOSIS_ENABLED;
    else process.env.AUTO_DIAGNOSIS_ENABLED = prevEnv;
    jest.clearAllMocks();
  });

  it('gate 1 KILL_SWITCH: AUTO_DIAGNOSIS_ENABLED=false skips before any DB read', async () => {
    process.env.AUTO_DIAGNOSIS_ENABLED = 'false';
    const { service, runRead, diagWrite } = build();
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'KILL_SWITCH' });
    expect(runRead.findOne).not.toHaveBeenCalled();
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 2 RUN_NOT_FOUND: no org-scoped run row', async () => {
    const { service, runRead, diagWrite } = build();
    runRead.findOne.mockResolvedValueOnce(null);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'RUN_NOT_FOUND' });
    // org-scoped read
    expect(runRead.findOne.mock.calls[0][0]).toMatchObject({ where: { flowRunId: RUN_ID, organizationId: ORG } });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  // SVC-DIAG-4: the boot reconcilers force-FAIL every stranded run and emit
  // `run.failed` for each. Without this gate a rolling deploy buys one PAID LLM
  // diagnosis per distinct flow with autoDiagnoseEnabled, each asking the model to
  // explain "svc pod restarted while run was active" — a platform incident, not a
  // flow-authoring defect. The per-(org, flow) SAME_ERROR/cooldown de-dupe does not
  // collapse a fan-out that spans flows, so nothing else bounds the spend.
  describe('gate 3 PLATFORM_INCIDENT', () => {
    it.each([
      ['svc_restart', 'RunsReconcilerService.reconcileStaleRunningRuns'],
      ['enqueue_failed', 'RunsReconcilerService.reconcileStaleQueuedRuns'],
      ['agent_stale_heartbeat', 'AgentDispatcherService stale-heartbeat sweep'],
      ['agent_offline', 'AgentDispatcherService offline sweep'],
    ])('skips a run force-FAILED with error.type=%s (%s) before touching the flows table', async (errorType) => {
      const { service, runRead, flowRead, diagWrite, assistConfig, budget } = build();
      runRead.findOne.mockResolvedValueOnce(makeRun({ error: { type: errorType, message: 'infra went away' } }));
      const res = await service.evaluateAndCreate(PAYLOAD);
      expect(res).toEqual({ skipped: 'PLATFORM_INCIDENT' });
      // Nothing downstream runs: no flow read, no Assist resolve, no budget call, no row.
      expect(flowRead.findOne).not.toHaveBeenCalled();
      expect(assistConfig.resolveForOrg).not.toHaveBeenCalled();
      expect(budget.assertCanProceed).not.toHaveBeenCalled();
      expect(diagWrite.save).not.toHaveBeenCalled();
    });

    it('also matches the terminal-bridge `errorType` spelling of the same jsonb', async () => {
      const { service, runRead, diagWrite } = build();
      runRead.findOne.mockResolvedValueOnce(makeRun({ error: { errorType: 'svc_restart', errorMessage: 'pod died' } }));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'PLATFORM_INCIDENT' });
      expect(diagWrite.save).not.toHaveBeenCalled();
    });

    it('does NOT match on the human-readable message alone — the discriminator is the type, not a string search', async () => {
      const { service, runRead, diagWrite } = build();
      // A genuine component failure whose message happens to mention a restart.
      runRead.findOne.mockResolvedValueOnce(makeRun({ error: { type: 'ComponentError', message: 'upstream API said: svc_restart in progress' } }));
      const res = await service.evaluateAndCreate(PAYLOAD);
      expect('created' in res).toBe(true);
      expect(diagWrite.save).toHaveBeenCalledTimes(1);
    });

    it('lets an ordinary flow failure through', async () => {
      const { service, diagWrite } = build();
      const res = await service.evaluateAndCreate(PAYLOAD);
      expect('created' in res).toBe(true);
      expect(diagWrite.save).toHaveBeenCalledTimes(1);
    });
  });

  it('gate 4 FLOW_NOT_FOUND: no org-scoped flow row', async () => {
    const { service, flowRead, diagWrite } = build();
    flowRead.findOne.mockResolvedValueOnce(null);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'FLOW_NOT_FOUND' });
    expect(flowRead.findOne.mock.calls[0][0]).toMatchObject({ where: { flowId: FLOW_ID, organizationId: ORG } });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 4 DISABLED: flow.autoDiagnoseEnabled=false', async () => {
    const { service, flowRead, diagWrite } = build();
    flowRead.findOne.mockResolvedValueOnce(makeFlow({ autoDiagnoseEnabled: false }));
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'DISABLED' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 5 NOT_FULL_RUN: partial run', async () => {
    const { service, runRead, diagWrite } = build();
    runRead.findOne.mockResolvedValueOnce(makeRun({ kind: FlowRunKindENUM.PARTIAL }));
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'NOT_FULL_RUN' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 6 NO_ERROR_CONTEXT: no failing vertices and no run.error', async () => {
    const { service, runRead, vertexResults, diagWrite } = build();
    runRead.findOne.mockResolvedValueOnce(makeRun({ error: null }));
    vertexResults.findByRunId.mockResolvedValueOnce([]);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'NO_ERROR_CONTEXT' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 7 SAME_ERROR: latest diagnosis has equal signature, even when older than cooldown', async () => {
    const { service, diagRead, diagWrite } = build();
    diagRead.findOne.mockResolvedValueOnce({
      errorSignature: 'SIG-DEFAULT',
      standardFields: { createdDate: new Date(Date.now() - 10 * 3600_000) }, // 10h ago (> 1h cooldown)
    } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'SAME_ERROR' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 8 COOLDOWN: latest diagnosis younger than cooldown with a different signature', async () => {
    const { service, diagRead, diagWrite } = build();
    diagRead.findOne.mockResolvedValueOnce({
      errorSignature: 'SIG-OTHER',
      standardFields: { createdDate: new Date(Date.now() - 30 * 60_000) }, // 30m ago (< 1h cooldown)
    } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'COOLDOWN' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 7 SAME_ERROR: a COMPLETED latest diagnosis with an equal signature still skips, however old', async () => {
    const { service, diagRead, diagWrite } = build();
    diagRead.findOne.mockResolvedValueOnce({
      errorSignature: 'SIG-DEFAULT',
      status: FlowDiagnosisStatusENUM.COMPLETED,
      standardFields: { createdDate: new Date(Date.now() - 10 * 3600_000) }, // 10h ago (> 1h cooldown)
    } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'SAME_ERROR' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 7 SAME_ERROR: a FAILED latest diagnosis with an equal signature does NOT skip — re-diagnosis is allowed once the cooldown has elapsed', async () => {
    const { service, diagRead, diagWrite, events } = build();
    // A transient LLM/provider failure (or a boot-sweep ORPHANED row) left FAILED behind.
    // It produced no diagnosis, so it must not dead-end this signature forever.
    diagRead.findOne.mockResolvedValueOnce({
      errorSignature: 'SIG-DEFAULT',
      status: FlowDiagnosisStatusENUM.FAILED,
      standardFields: { createdDate: new Date(Date.now() - 10 * 3600_000) }, // 10h ago (> 1h cooldown)
    } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect('created' in res).toBe(true);
    expect(diagWrite.save).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith('diagnosis.created', expect.objectContaining({ organizationId: ORG, flowId: FLOW_ID }));
  });

  it('gate 8 COOLDOWN: a FAILED latest diagnosis with an equal signature inside the window skips as COOLDOWN, not SAME_ERROR', async () => {
    const { service, diagRead, diagWrite } = build();
    diagRead.findOne.mockResolvedValueOnce({
      errorSignature: 'SIG-DEFAULT',
      status: FlowDiagnosisStatusENUM.FAILED,
      standardFields: { createdDate: new Date(Date.now() - 30 * 60_000) }, // 30m ago (< 1h cooldown)
    } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'COOLDOWN' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 7 SAME_ERROR: an in-flight PENDING/RUNNING same-signature row still skips (the single-winner election depends on it)', async () => {
    for (const status of [FlowDiagnosisStatusENUM.PENDING, FlowDiagnosisStatusENUM.RUNNING]) {
      const { service, diagRead, diagWrite } = build();
      diagRead.findOne.mockResolvedValueOnce({
        errorSignature: 'SIG-DEFAULT',
        status,
        standardFields: { createdDate: new Date() },
      } as unknown as FlowDiagnosis);
      const res = await service.evaluateAndCreate(PAYLOAD);
      expect(res).toEqual({ skipped: 'SAME_ERROR' });
      expect(diagWrite.save).not.toHaveBeenCalled();
    }
  });

  it('gate 9 ASSIST_NOT_CONFIGURED: resolveForOrg status !== OK', async () => {
    const { service, assistConfig, diagWrite } = build();
    assistConfig.resolveForOrg.mockResolvedValueOnce({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' } as never);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'ASSIST_NOT_CONFIGURED' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  // SVC-DIAG-5 (half 2): the cents dimension was `assertCanProceed`, a read-only
  // verdict with no hold — so every member of a burst passed the same pre-burst
  // spend snapshot and the org overshot its cap by the whole burst. token-svc's
  // reserve decrements atomically, so the Nth concurrent caller sees the first N-1.
  describe('gate 11 BUDGET', () => {
    it('takes an ATOMIC reservation rather than a read-only verdict', async () => {
      const { service, budget } = build();
      await service.evaluateAndCreate(PAYLOAD);
      expect(budget.reserve).toHaveBeenCalledWith(ORG, expect.any(String));
      expect(budget.assertCanProceed).not.toHaveBeenCalled();
    });

    it('sizes the reservation from the resolved model via the cost calculator', async () => {
      const { service, cost, budget } = build();
      await service.evaluateAndCreate(PAYLOAD);
      expect(cost.calculate).toHaveBeenCalledWith(expect.objectContaining({ modelId: MODEL_ID }));
      // '0.030000' USD → 3 cents, rounded up.
      expect(budget.reserve).toHaveBeenCalledWith(ORG, '3');
    });

    it('reserves 0 for an uncatalogued model instead of blocking the diagnosis', async () => {
      const { service, cost, budget } = build();
      cost.isKnownModel.mockReturnValueOnce(false);
      await service.evaluateAndCreate(PAYLOAD);
      expect(budget.reserve).toHaveBeenCalledWith(ORG, '0');
      expect(cost.calculate).not.toHaveBeenCalled();
    });

    it('skips BUDGET when reserve throws BudgetExceededException — and gives the concurrency slot back', async () => {
      const { service, budget, diagWrite, redis } = build();
      budget.reserve.mockRejectedValueOnce(new BudgetExceededException({ code: 'BUDGET_EXCEEDED', blockedBy: null as never, remaining: {} as never, cap: {} as never, currency: 'USD', message: 'cap' }));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'BUDGET' });
      expect(diagWrite.save).not.toHaveBeenCalled();
      expect(redis.zrem).toHaveBeenCalledTimes(1);
    });

    it('skips BUDGET when assertCreditsAvailable throws — and gives BOTH the slot and the reservation back', async () => {
      const { service, budget, diagWrite, redis } = build();
      budget.assertCreditsAvailable.mockRejectedValueOnce(new BudgetExceededException({ code: 'BUDGET_EXCEEDED', blockedBy: null as never, remaining: {} as never, cap: {} as never, currency: 'CREDITS', message: 'credits' }));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'BUDGET' });
      expect(diagWrite.save).not.toHaveBeenCalled();
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-1');
    });
  });

  // SVC-DIAG-5 (half 1): nothing bounded the fan-out. emit() never awaits its
  // handlers, so N terminal failures produced N concurrent 120s LLM calls. The cap
  // lives in Redis, not process memory, because svc runs multiple pods.
  describe('gate 10 CONCURRENCY_LIMIT', () => {
    it('takes a slot on a per-org Redis key before any budget call', async () => {
      const { service, redis, budget } = build();
      await service.evaluateAndCreate(PAYLOAD);
      expect(redis.eval).toHaveBeenCalledTimes(1);
      expect((redis.eval.mock.calls[0] as unknown[])[2]).toBe(`kf:diag:org:${ORG}:inflight`);
      expect((redis.eval as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((budget.reserve as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('skips when the org is already at its cap — no row, no budget call, no LLM spend', async () => {
      const { service, redis, budget, diagWrite, events } = build();
      redis.eval.mockResolvedValueOnce(0);
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'CONCURRENCY_LIMIT' });
      expect(budget.reserve).not.toHaveBeenCalled();
      expect(diagWrite.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      // Nothing was taken, so nothing is given back.
      expect(redis.zrem).not.toHaveBeenCalled();
    });

    it('fails CLOSED on a Redis error — a cap that evaporates when Redis is degraded is not a cap', async () => {
      const { service, redis, budget, diagWrite } = build();
      redis.eval.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'CONCURRENCY_LIMIT' });
      expect(budget.reserve).not.toHaveBeenCalled();
      expect(diagWrite.save).not.toHaveBeenCalled();
    });

    it('holds the slot open on the created arm — the caller owns releasing it once the job settles', async () => {
      const { service, redis, budget } = build();
      const res = await service.evaluateAndCreate(PAYLOAD);
      if (!('created' in res)) throw new Error(`expected a created result, got skipped=${res.skipped}`);
      expect(typeof res.lease.slotToken).toBe('string');
      expect(res.lease.budgetReservationId).toBe('resv-1');
      expect(redis.zrem).not.toHaveBeenCalled();
      expect(budget.release).not.toHaveBeenCalled();
    });

    it('releases the slot when the in-lock election is lost (LOCK_BUSY) — a loser must not pin a slot for the full TTL', async () => {
      const { service, dataSource, redis, budget } = build();
      dataSource.createQueryRunner.mockReturnValueOnce(makeRunner(false));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'LOCK_BUSY' });
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-1');
    });

    it('releases the slot when the in-lock re-check finds a winner (SAME_ERROR)', async () => {
      const { service, diagWrite, redis, budget } = build();
      diagWrite.findOne.mockResolvedValueOnce({ errorSignature: 'SIG-DEFAULT', standardFields: { createdDate: new Date() } } as unknown as FlowDiagnosis);
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'SAME_ERROR' });
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-1');
    });

    it('releases the slot when an unexpected error escapes the insert', async () => {
      const { service, diagWrite, redis, budget } = build();
      diagWrite.save.mockRejectedValueOnce(new Error('deadlock detected'));
      await expect(service.evaluateAndCreate(PAYLOAD)).rejects.toThrow('deadlock detected');
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-1');
    });
  });

  // ── R4b: gate 11's credits half ────────────────────────────────────────────
  // R1 made a PLATFORM-key diagnosis genuinely consume flux credits, which turned
  // the read-only credit verdict into a check-then-act race: up to
  // DIAGNOSIS_MAX_CONCURRENT_PER_ORG members of a burst read the same pre-burst
  // balance and all proceed. The platform path now takes an atomic hold instead.
  describe('gate 11 — credits', () => {
    const okConfig = (source: 'user' | 'org' | 'platform') => () => Promise.resolve({ status: 'OK', modelId: MODEL_ID, source });

    it('platform key: takes an atomic credit hold sized from the SAME cost estimate as the budget hold', async () => {
      const { service, assistConfig, budget, cost } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      cost.calculate.mockReturnValue({ costUsd: '0.030000' });

      const res = await service.evaluateAndCreate(PAYLOAD);

      // 0.03 USD → ceil to 3 cents; both dimensions are handed the same string.
      expect(budget.reserve).toHaveBeenCalledWith(ORG, '3');
      expect(budget.reserveCreditsForPlatformCost).toHaveBeenCalledWith(ORG, '3');
      expect('created' in res && res.lease.creditReservationId).toBe('cred-1');
    });

    it('platform key: the atomic reserve REPLACES the read-only check (reserve subsumes it — no wasted round-trip)', async () => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));

      await service.evaluateAndCreate(PAYLOAD);
      expect(budget.assertCreditsAvailable).not.toHaveBeenCalled();
    });

    it.each(['org', 'user'] as const)('%s key: keeps R1’s read-only gate and takes NO credit hold (token-svc waives BYO credits)', async (source) => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig(source));

      const res = await service.evaluateAndCreate(PAYLOAD);

      expect(budget.assertCreditsAvailable).toHaveBeenCalledWith(ORG);
      expect(budget.reserveCreditsForPlatformCost).not.toHaveBeenCalled();
      expect('created' in res && res.lease.creditReservationId).toBeNull();
    });

    it('platform key: an over-allotment refusal skips BUDGET, exactly as the read-only gate did', async () => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      budget.reserveCreditsForPlatformCost.mockRejectedValue(new BudgetExceededException({ code: 'BUDGET_EXCEEDED', blockedBy: null as never, remaining: {} as never, cap: {} as never, currency: 'CREDITS', message: 'Credit balance exhausted' }));

      await expect(service.evaluateAndCreate(PAYLOAD)).resolves.toEqual({ skipped: 'BUDGET' });
    });

    it('platform key: falls back to the read-only gate when no hold was taken, so the gate never silently disappears', async () => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      // Fail-open reserve (token-svc down, unpriceable model, bad peg, or a
      // non-financial refusal) — none of which are the org's fault.
      budget.reserveCreditsForPlatformCost.mockResolvedValue({ reservationId: null, refusedBy: null });

      const res = await service.evaluateAndCreate(PAYLOAD);

      expect(budget.assertCreditsAvailable).toHaveBeenCalledWith(ORG);
      expect('created' in res && res.lease.creditReservationId).toBeNull();
    });

    it('releases the credit hold when a later gate refuses to hand the lease over', async () => {
      const { service, assistConfig, budget, runner } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      // Lose the advisory lock → LOCK_BUSY, which exits without handing over.
      runner.query.mockImplementation((sql: string) => (String(sql).includes('pg_try_advisory_lock') ? Promise.resolve([{ acquired: false }]) : Promise.resolve([{ pg_advisory_unlock: true }])));

      await expect(service.evaluateAndCreate(PAYLOAD)).resolves.toEqual({ skipped: 'LOCK_BUSY' });
      expect(budget.releaseCredits).toHaveBeenCalledWith(ORG, 'cred-1');
    });
  });

  describe('releaseLease', () => {
    it('returns the slot and the reservation, and clears the lease so a double call is a no-op', async () => {
      const { service, redis, budget } = build();
      const lease = { slotToken: 'slot-x', budgetReservationId: 'resv-x', creditReservationId: null };
      await service.releaseLease(ORG, lease);
      expect(redis.zrem).toHaveBeenCalledWith(`kf:diag:org:${ORG}:inflight`, 'slot-x');
      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-x');
      // R4b: a null credit hold (org-key diagnosis) must not produce a call.
      expect(budget.releaseCredits).not.toHaveBeenCalled();
      expect(lease).toEqual({ slotToken: null, budgetReservationId: null, creditReservationId: null });

      await service.releaseLease(ORG, lease);
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.release).toHaveBeenCalledTimes(1);
    });

    it('never throws when Redis is down — it runs on cleanup paths where a throw becomes an unhandled rejection', async () => {
      const { service, redis, budget } = build();
      redis.zrem.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      await expect(service.releaseLease(ORG, { slotToken: 'slot-x', budgetReservationId: 'resv-x', creditReservationId: null })).resolves.toBeUndefined();
      // The budget hold is still released even though the slot release blew up.
      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-x');
    });

    it('releases BOTH holds and clears both fields when a platform-key lease carried a credit hold', async () => {
      const { service, budget } = build();
      const lease = { slotToken: 'slot-x', budgetReservationId: 'resv-x', creditReservationId: 'cred-x' };

      await service.releaseLease(ORG, lease);

      expect(budget.release).toHaveBeenCalledWith(ORG, 'resv-x');
      expect(budget.releaseCredits).toHaveBeenCalledWith(ORG, 'cred-x');
      expect(lease).toEqual({ slotToken: null, budgetReservationId: null, creditReservationId: null });

      // Idempotent: a second call after the job already settled must not
      // re-release a hold the usage post may have consumed.
      await service.releaseLease(ORG, lease);
      expect(budget.releaseCredits).toHaveBeenCalledTimes(1);
    });

    it('is a no-op on an empty lease', async () => {
      const { service, redis, budget } = build();
      await service.releaseLease(ORG, { slotToken: null, budgetReservationId: null, creditReservationId: null });
      expect(redis.zrem).not.toHaveBeenCalled();
      expect(budget.release).not.toHaveBeenCalled();
    });
  });

  it('LOCK_BUSY: pg_try_advisory_lock returns false → no insert', async () => {
    const { service, dataSource, diagWrite, events } = build();
    const busyRunner = makeRunner(false);
    dataSource.createQueryRunner.mockReturnValueOnce(busyRunner);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'LOCK_BUSY' });
    expect(diagWrite.save).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    // runner must still be released even when the lock was not acquired
    expect(busyRunner.release).toHaveBeenCalled();
  });

  it('single-winner: in-lock re-check consults the WRITER (a raced insert is committed but not yet on the replica)', async () => {
    const { service, diagRead, diagWrite, runner } = build();
    // Outer check (read replica) sees nothing — replica lag hides the winner's row.
    diagRead.findOne.mockResolvedValueOnce(null);
    // In-lock re-check MUST hit the writer, where the winner's row is already committed.
    diagWrite.findOne.mockResolvedValueOnce({ errorSignature: 'SIG-DEFAULT', standardFields: { createdDate: new Date() } } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'SAME_ERROR' });
    // Proves the re-check read writer state, not the stale replica.
    expect(diagWrite.findOne).toHaveBeenCalledTimes(1);
    expect(diagWrite.save).not.toHaveBeenCalled();
    // lock acquired then released
    expect(runner.query.mock.calls.some(([sql]) => String(sql).includes('pg_advisory_unlock'))).toBe(true);
    expect(runner.release).toHaveBeenCalled();
  });

  it("single-winner: the in-lock re-check skips on the winner's just-inserted PENDING row (SAME_ERROR, not COOLDOWN)", async () => {
    const { service, diagRead, diagWrite } = build();
    diagRead.findOne.mockResolvedValueOnce(null);
    diagWrite.findOne.mockResolvedValueOnce({
      errorSignature: 'SIG-DEFAULT',
      status: FlowDiagnosisStatusENUM.PENDING,
      standardFields: { createdDate: new Date() },
    } as unknown as FlowDiagnosis);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'SAME_ERROR' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('happy path: inserts PENDING row with computed signature + flowVersionId, emits diagnosis.created, returns {created}', async () => {
    const { service, diagWrite, events, runner } = build();
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect('created' in res).toBe(true);
    const saved = diagWrite.save.mock.calls[0][0];
    expect(saved).toMatchObject({
      organizationId: ORG,
      flowId: FLOW_ID,
      flowRunId: RUN_ID,
      flowVersionId: VERSION_ID,
      errorSignature: 'SIG-DEFAULT',
      status: FlowDiagnosisStatusENUM.PENDING,
    });
    expect(events.emit).toHaveBeenCalledWith('diagnosis.created', expect.objectContaining({ organizationId: ORG, flowId: FLOW_ID, flowRunId: RUN_ID }));
    // lock acquired + released around the insert
    expect(runner.query.mock.calls.some(([sql]) => String(sql).includes('pg_try_advisory_lock'))).toBe(true);
    expect(runner.query.mock.calls.some(([sql]) => String(sql).includes('pg_advisory_unlock'))).toBe(true);
    expect(runner.release).toHaveBeenCalled();
  });

  it('computes the signature from run.error + failing vertices filtered to FAILED/TIMED_OUT', async () => {
    const { service, vertexResults } = build();
    vertexResults.findByRunId.mockResolvedValueOnce([
      makeVertex({ vertexId: 'v-1', status: VertexResultStatusENUM.FAILED }),
      makeVertex({ vertexId: 'v-2', status: VertexResultStatusENUM.BUILT }), // excluded
      makeVertex({ vertexId: 'v-3', status: VertexResultStatusENUM.TIMED_OUT }),
    ]);
    await service.evaluateAndCreate(PAYLOAD);
    const arg = computeErrorSignature.mock.calls[0][0];
    expect(arg.failingVertices.map((v) => v.vertexId).sort()).toEqual(['v-1', 'v-3']);
  });
});
