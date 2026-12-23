import { jest as jestEsm } from '@jest/globals';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FindOperator } from 'typeorm';
import type { DataSource, FindOneOptions, Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { Flow, FlowDiagnosis, FlowRun, FlowRunKindENUM, FlowDiagnosisStatusENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { FlowRunVertexResultDTO } from '@kineticflux/shared-dto/runs/flowRunVertexResult.dto';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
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

// diag-1: spy on the pricing-miss recorder so the BYO arm can be asserted to NOT
// fire the alertable `flow_diagnosis_estimate` miss at eligibility time.
const recordPricingMiss = jest.fn();
jestEsm.unstable_mockModule('../../cost/pricingMiss.js', () => ({ recordPricingMiss }));

const { DiagnosisEligibilityService } = await import('./diagnosisEligibility.service.js');

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const RUN_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const VERSION_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const MODEL_ID = 'claude-fable-5-2';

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
  const runs = { findOne: jest.fn<Promise<FlowRun | null>, [FindOneOptions<FlowRun>]>(() => Promise.resolve(makeRun())) };
  const flowRead = { findOne: jest.fn<Promise<Flow | null>, [FindOneOptions<Flow>]>(() => Promise.resolve(makeFlow())) };
  const runner = makeRunner(true);
  const dataSource = { createQueryRunner: jest.fn(() => runner) };
  const vertexResults = { findFailed: jest.fn(() => Promise.resolve([makeVertex()] as FlowRunVertexResultDTO[])) };
  const assistConfig = { resolveForOrg: jest.fn(() => Promise.resolve({ status: 'OK', modelId: MODEL_ID })) };
  const budget = {
    assertCreditsAvailable: jest.fn(() => Promise.resolve(undefined)),
    // R4b: the credits dimension takes an ATOMIC hold on the platform-key path,
    // where R1 made a diagnosis genuinely consume credits. Org-key diagnoses
    // still only get the read-only check (token-svc waives BYO credits).
    reserveCreditsForPlatformCost: jest.fn<Promise<CreditReservation>, [string, string, (string | undefined)?]>(() => Promise.resolve({ reservationId: 'cred-1' })),
    releaseCredits: jest.fn(() => Promise.resolve(undefined)),
  };
  const events = { emit: jest.fn(() => true) };
  const cost = { isKnownModel: jest.fn(() => true), calculate: jest.fn(() => ({ costUsd: '0.030000' })) };
  // ioredis stand-in: `eval` backs acquireSemaphoreSlot (1 = admitted), `zrem` backs the release.
  const redis = { eval: jest.fn(() => Promise.resolve(1)), zrem: jest.fn(() => Promise.resolve(1)) };

  const service = new DiagnosisEligibilityService(
    diagWrite as unknown as Repository<FlowDiagnosis>,
    diagRead as unknown as Repository<FlowDiagnosis>,
    runs as unknown as Repository<FlowRun>,
    flowRead as unknown as Repository<Flow>,
    dataSource as unknown as DataSource,
    vertexResults as unknown as FlowRunVertexResultService,
    assistConfig as unknown as AssistConfigService,
    budget as unknown as BudgetGate,
    events as unknown as KFEventEmitterV2,
    cost as unknown as CostCalculatorService,
    redis as unknown as Redis,
  );
  return { service, diagWrite, diagRead, runs, flowRead, runner, dataSource, vertexResults, assistConfig, budget, events, cost, redis };
}

const PAYLOAD = { organizationId: ORG, flowRunId: RUN_ID };

/**
 * diag-3: evaluateSameErrorOrCooldown performs TWO reads — a signature-FILTERED
 * lookup (gate 7 SAME_ERROR: any non-FAILED row for THIS signature) and a
 * latest-row lookup (gate 8 COOLDOWN: newest row of any signature). The DB
 * separates them by their SQL `where`; this stub honors `where.errorSignature` so
 * a test states each arm independently instead of relying on call order. The
 * signature arm models the SQL `status: Not(FAILED)` filter — pass `null` there to
 * represent "only a FAILED (or no) same-signature row exists".
 */
function stubDedupe(repo: { findOne: jest.Mock }, arms: { sameSignatureNonFailed?: Partial<FlowDiagnosis> | null; latest?: Partial<FlowDiagnosis> | null }): void {
  repo.findOne.mockImplementation((query?: FindOneOptions<FlowDiagnosis>) => {
    const where = query?.where as { errorSignature?: string } | undefined;
    const row = where?.errorSignature !== undefined ? arms.sameSignatureNonFailed : arms.latest;
    return Promise.resolve((row ?? null) as FlowDiagnosis | null);
  });
}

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
    const { service, runs, diagWrite } = build();
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'KILL_SWITCH' });
    expect(runs.findOne).not.toHaveBeenCalled();
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 2 RUN_NOT_FOUND: no org-scoped run row', async () => {
    const { service, runs, diagWrite } = build();
    runs.findOne.mockResolvedValueOnce(null);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'RUN_NOT_FOUND' });
    // org-scoped read
    expect(runs.findOne.mock.calls[0][0]).toMatchObject({ where: { flowRunId: RUN_ID, organizationId: ORG } });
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
      ['svc_restart', 'older versions of svc, at boot'],
      ['worker_lost', "the runner's reaper"],
      ['enqueue_lost', "the runner's sweeper"],
      ['enqueue_failed', 'RunsReconcilerService.reconcileStaleQueuedRuns'],
      ['agent_stale_heartbeat', 'AgentDispatcherService stale-heartbeat sweep'],
      ['agent_offline', 'AgentDispatcherService offline sweep'],
    ])('skips a run force-FAILED with error.type=%s (%s) before touching the flows table', async (errorType) => {
      const { service, runs, flowRead, diagWrite, assistConfig, budget } = build();
      runs.findOne.mockResolvedValueOnce(makeRun({ error: { type: errorType, message: 'infra went away' } }));
      const res = await service.evaluateAndCreate(PAYLOAD);
      expect(res).toEqual({ skipped: 'PLATFORM_INCIDENT' });
      // Nothing downstream runs: no flow read, no Assist resolve, no budget call, no row.
      expect(flowRead.findOne).not.toHaveBeenCalled();
      expect(assistConfig.resolveForOrg).not.toHaveBeenCalled();
      expect(budget.assertCreditsAvailable).not.toHaveBeenCalled();
      expect(diagWrite.save).not.toHaveBeenCalled();
    });

    it('also matches the terminal-bridge `errorType` spelling of the same jsonb', async () => {
      const { service, runs, diagWrite } = build();
      runs.findOne.mockResolvedValueOnce(makeRun({ error: { errorType: 'svc_restart', errorMessage: 'pod died' } }));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'PLATFORM_INCIDENT' });
      expect(diagWrite.save).not.toHaveBeenCalled();
    });

    it('does NOT match on the human-readable message alone — the discriminator is the type, not a string search', async () => {
      const { service, runs, diagWrite } = build();
      // A genuine component failure whose message happens to mention a restart.
      runs.findOne.mockResolvedValueOnce(makeRun({ error: { type: 'ComponentError', message: 'upstream API said: svc_restart in progress' } }));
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
    const { service, runs, diagWrite } = build();
    runs.findOne.mockResolvedValueOnce(makeRun({ kind: FlowRunKindENUM.PARTIAL }));
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'NOT_FULL_RUN' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 6 NO_ERROR_CONTEXT: no failing vertices and no run.error', async () => {
    const { service, runs, vertexResults, diagWrite } = build();
    runs.findOne.mockResolvedValueOnce(makeRun({ error: null }));
    vertexResults.findFailed.mockResolvedValueOnce([]);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'NO_ERROR_CONTEXT' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  // F2: `run.error` is jsonb, so a producer can leave a present-but-EMPTY `{}` (or
  // one whose only signature fields are blank). The old `!runErr` truthiness check
  // let those bypass the skip and buy a PAID diagnosis whose signature is computed
  // from all-null fields ('\n\n\n'). Gate 6 now tests for MEANINGFUL error content.
  // These assert the real gate OUTCOME (skip + no insert + no event), not a mock call.
  it.each([
    ['an empty {} error object', {}],
    ['an error whose only fields are blank strings', { type: '', message: '' }],
  ])('gate 6 NO_ERROR_CONTEXT: no failing vertices and %s (present but no signature-contributing content)', async (_label, error) => {
    const { service, runs, vertexResults, diagWrite, events } = build();
    runs.findOne.mockResolvedValueOnce(makeRun({ error }));
    vertexResults.findFailed.mockResolvedValueOnce([]);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'NO_ERROR_CONTEXT' });
    expect(diagWrite.save).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  // A Halt on an error branch fails the run on purpose: nothing is broken, so it must
  // not spend the org's credits. The runner reports it as run.error of type 'Halt'.
  it.each([
    ['type', { type: 'Halt', message: 'Run halted: customer opted out' }],
    ['errorType', { errorType: 'Halt', errorMessage: 'Run halted: customer opted out' }],
  ])('gate 6 DELIBERATE_HALT: a run failed only by a Halt (%s spelling) is not diagnosed', async (_label, error) => {
    const { service, runs, vertexResults, diagWrite, events } = build();
    runs.findOne.mockResolvedValueOnce(makeRun({ error: error as unknown as FlowRun['error'] }));
    vertexResults.findFailed.mockResolvedValueOnce([]);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'DELIBERATE_HALT' });
    expect(diagWrite.save).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('gate 6 proceeds: no failing vertices but a genuinely-populated run.error still buys a diagnosis', async () => {
    const { service, runs, vertexResults, diagWrite, events } = build();
    runs.findOne.mockResolvedValueOnce(makeRun({ error: { type: 'ComponentError' } as unknown as FlowRun['error'] }));
    vertexResults.findFailed.mockResolvedValueOnce([]);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect('created' in res).toBe(true);
    expect(diagWrite.save).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith('diagnosis.created', expect.objectContaining({ organizationId: ORG }));
  });

  it('gate 6 proceeds: an empty {} run.error is fine when at least one vertex FAILED (the failing vertices are the error context)', async () => {
    const { service, runs, diagWrite } = build();
    // default vertexResults is a single FAILED vertex; keep it.
    runs.findOne.mockResolvedValueOnce(makeRun({ error: {} as unknown as FlowRun['error'] }));
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect('created' in res).toBe(true);
    expect(diagWrite.save).toHaveBeenCalledTimes(1);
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
    // No prior diagnosis of THIS signature; the newest row (a different error) is
    // inside the cooldown window.
    stubDedupe(diagRead, {
      sameSignatureNonFailed: null,
      latest: { errorSignature: 'SIG-OTHER', standardFields: { createdDate: new Date(Date.now() - 30 * 60_000) } } as unknown as FlowDiagnosis, // 30m ago (< 1h cooldown)
    });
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
    // It produced no diagnosis, so it must not dead-end this signature forever: the
    // SQL `status: Not(FAILED)` filter excludes it from the signature lookup (null),
    // and it only bounds the retry via the cooldown arm.
    stubDedupe(diagRead, {
      sameSignatureNonFailed: null,
      latest: { errorSignature: 'SIG-DEFAULT', status: FlowDiagnosisStatusENUM.FAILED, standardFields: { createdDate: new Date(Date.now() - 10 * 3600_000) } } as unknown as FlowDiagnosis, // 10h ago (> 1h cooldown)
    });
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect('created' in res).toBe(true);
    expect(diagWrite.save).toHaveBeenCalledTimes(1);
    expect(events.emit).toHaveBeenCalledWith('diagnosis.created', expect.objectContaining({ organizationId: ORG, flowId: FLOW_ID }));
  });

  it('gate 8 COOLDOWN: a FAILED latest diagnosis with an equal signature inside the window skips as COOLDOWN, not SAME_ERROR', async () => {
    const { service, diagRead, diagWrite } = build();
    // The FAILED same-signature row is excluded from the signature lookup, so it
    // cannot short-circuit to SAME_ERROR; being the newest row inside the window it
    // bounds the retry as COOLDOWN.
    stubDedupe(diagRead, {
      sameSignatureNonFailed: null,
      latest: { errorSignature: 'SIG-DEFAULT', status: FlowDiagnosisStatusENUM.FAILED, standardFields: { createdDate: new Date(Date.now() - 30 * 60_000) } } as unknown as FlowDiagnosis, // 30m ago (< 1h cooldown)
    });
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

  // ── diag-3: honor the documented "a known error is never re-diagnosed" intent ──
  // The gate used to read only the SINGLE latest row, so a flow alternating between
  // two failure modes had a previously-COMPLETED signature masked by an intervening
  // diagnosis of the OTHER error and re-diagnosed once the cooldown elapsed.
  it('gate 7 SAME_ERROR (diag-3): a previously-COMPLETED signature is not re-diagnosed even when an intervening different-error diagnosis is the newest row', async () => {
    const { service, diagRead, diagWrite } = build();
    // The signature-filtered lookup finds the older COMPLETED diagnosis of THIS
    // error; the newest row (which the cooldown arm would otherwise read) is a fresh
    // diagnosis of a DIFFERENT error that must NOT let this one fall through.
    stubDedupe(diagRead, {
      sameSignatureNonFailed: { errorSignature: 'SIG-DEFAULT', status: FlowDiagnosisStatusENUM.COMPLETED, standardFields: { createdDate: new Date(Date.now() - 10 * 3600_000) } } as unknown as FlowDiagnosis,
      latest: { errorSignature: 'SIG-OTHER', status: FlowDiagnosisStatusENUM.COMPLETED, standardFields: { createdDate: new Date(Date.now() - 60_000) } } as unknown as FlowDiagnosis, // intervening, 1m ago (< cooldown)
    });
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'SAME_ERROR' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  it('gate 7 SAME_ERROR (diag-3): the lookup is signature-filtered and excludes FAILED rows in SQL', async () => {
    const { service, diagRead } = build();
    // Default build has no prior rows, so the flow proceeds — but the signature
    // lookup query still ran, and its shape is what makes diag-3 correct.
    await service.evaluateAndCreate(PAYLOAD);
    // diagRead.findOne is an untyped mock, so type its recorded args for the assertion.
    const calls = diagRead.findOne.mock.calls as ReadonlyArray<[FindOneOptions<FlowDiagnosis>?]>;
    const sigCall = calls.find(([q]) => (q?.where as { errorSignature?: string } | undefined)?.errorSignature !== undefined);
    expect(sigCall).toBeDefined();
    if (!sigCall) throw new Error('the SAME_ERROR gate did not issue a signature-filtered lookup');
    const where = sigCall[0]?.where as unknown as { errorSignature?: string; status?: unknown };
    expect(where.errorSignature).toBe('SIG-DEFAULT');
    // FAILED is excluded via TypeORM Not(FAILED) in the query, not a post-hoc JS check.
    expect(where.status).toBeInstanceOf(FindOperator);
    expect((where.status as FindOperator<unknown>).type).toBe('not');
    expect((where.status as FindOperator<unknown>).value).toBe(FlowDiagnosisStatusENUM.FAILED);
  });

  it('gate 9 ASSIST_NOT_CONFIGURED: resolveForOrg status !== OK', async () => {
    const { service, assistConfig, diagWrite } = build();
    assistConfig.resolveForOrg.mockResolvedValueOnce({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' } as never);
    const res = await service.evaluateAndCreate(PAYLOAD);
    expect(res).toEqual({ skipped: 'ASSIST_NOT_CONFIGURED' });
    expect(diagWrite.save).not.toHaveBeenCalled();
  });

  // SVC-DIAG-5 (half 2): the gate was a read-only verdict with no hold — so every
  // member of a burst passed the same pre-burst snapshot and the org overshot by
  // the whole burst. token-svc's reserve decrements atomically, so the Nth
  // concurrent caller sees the first N-1.
  describe('gate 11 BUDGET', () => {
    // diag-1: the estimate feeds ONLY the platform (charged) arm. The org/default
    // (BYO) arm calls assertCreditsAvailable and ignores it, so it must not price
    // the model at eligibility time — dead work, and a spurious pricing-miss for an
    // uncatalogued model.
    it('org/default key: does NOT size an estimate — the read-only gate ignores it (diag-1)', async () => {
      const { service, cost, budget } = build();
      await service.evaluateAndCreate(PAYLOAD);
      expect(cost.isKnownModel).not.toHaveBeenCalled();
      expect(cost.calculate).not.toHaveBeenCalled();
      expect(recordPricingMiss).not.toHaveBeenCalled();
      expect(budget.assertCreditsAvailable).toHaveBeenCalledWith(ORG, 'deny');
    });

    it.each(['org', 'user'] as const)('diag-1: a %s (BYO) source with an uncatalogued model does NOT price it or record a pricing-miss at eligibility time', async (source) => {
      const { service, assistConfig, cost, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(() => Promise.resolve({ status: 'OK', modelId: MODEL_ID, source }));
      cost.isKnownModel.mockReturnValue(false); // uncatalogued
      await service.evaluateAndCreate(PAYLOAD);
      expect(cost.isKnownModel).not.toHaveBeenCalled();
      expect(cost.calculate).not.toHaveBeenCalled();
      expect(recordPricingMiss).not.toHaveBeenCalled();
      expect(budget.assertCreditsAvailable).toHaveBeenCalledWith(ORG, 'deny');
      expect(budget.reserveCreditsForPlatformCost).not.toHaveBeenCalled();
    });

    it('platform key: an uncatalogued model is priced as 0 (records the miss) and still reserves — never blocked (diag-1)', async () => {
      const { service, assistConfig, cost, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(() => Promise.resolve({ status: 'OK', modelId: MODEL_ID, source: 'platform' }));
      cost.isKnownModel.mockReturnValue(false);
      await service.evaluateAndCreate(PAYLOAD);
      expect(cost.isKnownModel).toHaveBeenCalledWith(MODEL_ID);
      expect(cost.calculate).not.toHaveBeenCalled();
      expect(recordPricingMiss).toHaveBeenCalledWith(expect.anything(), 'flow_diagnosis_estimate', MODEL_ID);
      expect(budget.reserveCreditsForPlatformCost).toHaveBeenCalledWith(ORG, '0', 'deny');
    });

    it('skips BUDGET when the credit gate throws — and gives the concurrency slot back', async () => {
      const { service, budget, diagWrite, redis } = build();
      budget.assertCreditsAvailable.mockRejectedValueOnce(new BudgetExceededException({ code: 'BUDGET_EXCEEDED', blockedBy: null as never, remaining: {} as never, cap: {} as never, currency: 'CREDITS', message: 'credits' }));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'BUDGET' });
      expect(diagWrite.save).not.toHaveBeenCalled();
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.releaseCredits).not.toHaveBeenCalled();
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
      expect((redis.eval as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((budget.assertCreditsAvailable as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('skips when the org is already at its cap — no row, no budget call, no LLM spend', async () => {
      const { service, redis, budget, diagWrite, events } = build();
      redis.eval.mockResolvedValueOnce(0);
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'CONCURRENCY_LIMIT' });
      expect(budget.assertCreditsAvailable).not.toHaveBeenCalled();
      expect(diagWrite.save).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      // Nothing was taken, so nothing is given back.
      expect(redis.zrem).not.toHaveBeenCalled();
    });

    it('fails CLOSED on a Redis error — a cap that evaporates when Redis is degraded is not a cap', async () => {
      const { service, redis, budget, diagWrite } = build();
      redis.eval.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'CONCURRENCY_LIMIT' });
      expect(budget.assertCreditsAvailable).not.toHaveBeenCalled();
      expect(diagWrite.save).not.toHaveBeenCalled();
    });

    it('holds the slot open on the created arm — the caller owns releasing it once the job settles', async () => {
      const { service, redis, budget } = build();
      const res = await service.evaluateAndCreate(PAYLOAD);
      if (!('created' in res)) throw new Error(`expected a created result, got skipped=${res.skipped}`);
      expect(typeof res.lease.slotToken).toBe('string');
      expect(res.lease.creditReservationId).toBe(null);
      expect(redis.zrem).not.toHaveBeenCalled();
      expect(budget.releaseCredits).not.toHaveBeenCalled();
    });

    it('releases the slot when the in-lock election is lost (LOCK_BUSY) — a loser must not pin a slot for the full TTL', async () => {
      const { service, dataSource, redis, budget } = build();
      dataSource.createQueryRunner.mockReturnValueOnce(makeRunner(false));
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'LOCK_BUSY' });
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.releaseCredits).not.toHaveBeenCalled();
    });

    it('releases the slot when the in-lock re-check finds a winner (SAME_ERROR)', async () => {
      const { service, diagWrite, redis, budget } = build();
      diagWrite.findOne.mockResolvedValueOnce({ errorSignature: 'SIG-DEFAULT', standardFields: { createdDate: new Date() } } as unknown as FlowDiagnosis);
      expect(await service.evaluateAndCreate(PAYLOAD)).toEqual({ skipped: 'SAME_ERROR' });
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.releaseCredits).not.toHaveBeenCalled();
    });

    it('releases the slot when an unexpected error escapes the insert', async () => {
      const { service, diagWrite, redis, budget } = build();
      diagWrite.save.mockRejectedValueOnce(new Error('deadlock detected'));
      await expect(service.evaluateAndCreate(PAYLOAD)).rejects.toThrow('deadlock detected');
      expect(redis.zrem).toHaveBeenCalledTimes(1);
      expect(budget.releaseCredits).not.toHaveBeenCalled();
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

      // 0.03 USD → ceil to 3 cents, the estimate the credit hold is priced from.
      expect(budget.reserveCreditsForPlatformCost).toHaveBeenCalledWith(ORG, '3', 'deny');
      expect('created' in res && res.lease.creditReservationId).toBe('cred-1');
    });

    // F1: dollars→cents must be EXACT. The naive `Math.ceil(Number(costUsd) * 100)`
    // over-counts by a cent at binary-fraction boundaries — `Number('0.070000')*100`
    // is `7.000000000000001`, so `ceil` yields 8¢ for a true 7¢ cost. At a credit
    // boundary that inflated hold can force a spurious BUDGET skip for an org that
    // could afford the real cost. Ceil semantics are preserved: a genuine sub-cent
    // remainder still rounds UP (the hold must never under-estimate).
    it.each([
      ['0.070000', '7'], // the binary-fraction trap: 7¢, NOT 8
      ['0.030000', '3'],
      ['0.071000', '8'], // real sub-cent remainder rounds UP
      ['0.0700001', '8'],
      ['0.005000', '1'], // half a cent rounds UP to a whole cent
      ['0.010000', '1'],
      ['1.000000', '100'], // whole dollar
      ['12.500000', '1250'],
      ['0.000000', '0'], // zero
    ])('platform key: costUsd %s reserves exactly %s cents (no IEEE-754 inflation)', async (costUsd, expectedCents) => {
      const { service, assistConfig, budget, cost } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      cost.calculate.mockReturnValue({ costUsd });
      await service.evaluateAndCreate(PAYLOAD);
      expect(budget.reserveCreditsForPlatformCost).toHaveBeenCalledWith(ORG, expectedCents, 'deny');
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

      expect(budget.assertCreditsAvailable).toHaveBeenCalledWith(ORG, 'deny');
      expect(budget.reserveCreditsForPlatformCost).not.toHaveBeenCalled();
      expect('created' in res && res.lease.creditReservationId).toBeNull();
    });

    it('platform key: an over-allotment refusal skips BUDGET, exactly as the read-only gate did', async () => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      budget.reserveCreditsForPlatformCost.mockRejectedValue(new BudgetExceededException({ code: 'BUDGET_EXCEEDED', blockedBy: null as never, remaining: {} as never, cap: {} as never, currency: 'CREDITS', message: 'Credit balance exhausted' }));

      await expect(service.evaluateAndCreate(PAYLOAD)).resolves.toEqual({ skipped: 'BUDGET' });
    });

    // ─── SVC-SEC-054 ruling #18 ────────────────────────────────────────────
    it('a DEGRADED token-svc skips BUDGET_CHECK_UNAVAILABLE — never BUDGET', async () => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      budget.reserveCreditsForPlatformCost.mockRejectedValue(new BudgetGateUnavailableException('credit_peg'));

      const res = await service.evaluateAndCreate(PAYLOAD);

      // The distinction that matters operationally: reporting this as 'BUDGET'
      // would show a platform-wide spike of orgs "out of credits" during a
      // billing outage, when in fact nobody's balance changed.
      expect(res).toEqual({ skipped: 'BUDGET_CHECK_UNAVAILABLE' });
      expect(res).not.toEqual({ skipped: 'BUDGET' });
    });

    it.each(['org', 'user'] as const)('%s key: a degraded read-only gate also skips BUDGET_CHECK_UNAVAILABLE', async (source) => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig(source));
      budget.assertCreditsAvailable.mockRejectedValue(new BudgetGateUnavailableException('credit_check'));

      await expect(service.evaluateAndCreate(PAYLOAD)).resolves.toEqual({ skipped: 'BUDGET_CHECK_UNAVAILABLE' });
    });

    it('platform key: falls back to the read-only gate when no hold was taken, so the gate never silently disappears', async () => {
      const { service, assistConfig, budget } = build();
      assistConfig.resolveForOrg.mockImplementation(okConfig('platform'));
      // A HEALTHY token-svc that granted no hold (unpriceable model, bad peg, or
      // a non-financial refusal) — none of which are the org's fault, and none
      // of which are a degradation, so 'deny' does not turn them into a skip.
      budget.reserveCreditsForPlatformCost.mockResolvedValue({ reservationId: null });

      const res = await service.evaluateAndCreate(PAYLOAD);

      expect(budget.assertCreditsAvailable).toHaveBeenCalledWith(ORG, 'deny');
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
    it('returns the slot, and clears the lease so a double call is a no-op', async () => {
      const { service, redis, budget } = build();
      const lease = { slotToken: 'slot-x', creditReservationId: null };
      await service.releaseLease(ORG, lease);
      expect(redis.zrem).toHaveBeenCalledWith(`kf:diag:org:${ORG}:inflight`, 'slot-x');
      // R4b: a null credit hold (org-key diagnosis) must not produce a call.
      expect(budget.releaseCredits).not.toHaveBeenCalled();
      expect(lease).toEqual({ slotToken: null, creditReservationId: null });

      await service.releaseLease(ORG, lease);
      expect(redis.zrem).toHaveBeenCalledTimes(1);
    });

    it('never throws when Redis is down — it runs on cleanup paths where a throw becomes an unhandled rejection', async () => {
      const { service, redis, budget } = build();
      redis.zrem.mockRejectedValueOnce(new Error('redis: ECONNREFUSED'));
      await expect(service.releaseLease(ORG, { slotToken: 'slot-x', creditReservationId: 'cred-x' })).resolves.toBeUndefined();
      // The credit hold is still released even though the slot release blew up.
      expect(budget.releaseCredits).toHaveBeenCalledWith(ORG, 'cred-x');
    });

    it('releases the hold and clears the field when a platform-key lease carried a credit hold', async () => {
      const { service, budget } = build();
      const lease = { slotToken: 'slot-x', creditReservationId: 'cred-x' };

      await service.releaseLease(ORG, lease);

      expect(budget.releaseCredits).toHaveBeenCalledWith(ORG, 'cred-x');
      expect(lease).toEqual({ slotToken: null, creditReservationId: null });

      // Idempotent: a second call after the job already settled must not
      // re-release a hold the usage post may have consumed.
      await service.releaseLease(ORG, lease);
      expect(budget.releaseCredits).toHaveBeenCalledTimes(1);
    });

    it('is a no-op on an empty lease', async () => {
      const { service, redis, budget } = build();
      await service.releaseLease(ORG, { slotToken: null, creditReservationId: null });
      expect(redis.zrem).not.toHaveBeenCalled();
      expect(budget.releaseCredits).not.toHaveBeenCalled();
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
    vertexResults.findFailed.mockResolvedValueOnce([
      makeVertex({ vertexId: 'v-1', status: VertexResultStatusENUM.FAILED }),
      makeVertex({ vertexId: 'v-2', status: VertexResultStatusENUM.BUILT }), // excluded
      makeVertex({ vertexId: 'v-3', status: VertexResultStatusENUM.TIMED_OUT }),
    ]);
    await service.evaluateAndCreate(PAYLOAD);
    const arg = computeErrorSignature.mock.calls[0][0];
    expect(arg.failingVertices.map((v) => v.vertexId).sort()).toEqual(['v-1', 'v-3']);
  });

  it('the run that has just ended is read from the primary, here and in the job (svc-051-03)', async () => {
    const { DiagnosisJobService } = await import('./diagnosisJob.service.js');
    for (const service of [DiagnosisEligibilityService, DiagnosisJobService]) {
      const tokens = (Reflect.getMetadata('self:paramtypes', service) as Array<{ param: unknown }>).map(({ param }) => param);
      expect(tokens).toContain(getRepositoryToken(FlowRun));
      expect(tokens).not.toContain(getRepositoryToken(FlowRun, 'read'));
    }
  });
});
