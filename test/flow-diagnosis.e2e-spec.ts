/**
 * flow-diagnosis.e2e-spec.ts
 *
 * E2E for the AUTODIAG pipeline against a REAL Postgres test DB — eligibility
 * gates, the diagnosis job, the two read endpoints, and the runs-list
 * `hasDiagnosis` badge. The LLM provider is mocked at the module boundary
 * (`buildLlmProvider`, via `jest.unstable_mockModule` — see AppModule's
 * dynamic import below); Assist config resolution is mocked at the service
 * boundary (matches the existing assist-check-readiness.e2e-spec.ts /
 * assist-generate-flow.e2e-spec.ts convention — Vault is not touched).
 * Everything else (Flow/FlowRun/FlowRunVertexResult/FlowDiagnosis rows, the
 * eligibility gates, the read endpoints, the runs-list query) is real.
 *
 * Covers the 7 cases from the AUTODIAG task-6 brief:
 *  1. Enabled flow + emitted run.failed (consumer invoked directly with the
 *     terminal-bridge payload shape) → PENDING row → job completes →
 *     COMPLETED with summary/markdown; recordUsageAdmin called with
 *     name:'auto_diagnosis' + idempotencyKey = diagnosisId.
 *  2. Second identical failure immediately after → SAME_ERROR, no new row.
 *  3. Different-signature failure inside the cooldown → COOLDOWN, no new row.
 *  4. Disabled flow → DISABLED, nothing created (+ sensitivity flip: enabling
 *     the SAME flow and retrying DOES insert, proving the gate was the
 *     blocker, not something incidental).
 *  5. GET .../runs/:id/diagnosis: OWN for the run's own diagnosis; a
 *     different failed run of the same flow (no own diagnosis) falls back to
 *     LATEST_FOR_FLOW; a foreign-org run (WITH its own real diagnosis, so a
 *     broken org-filter would visibly 200 instead of coincidentally 404ing)
 *     → 404.
 *  6. Runs list marks hasDiagnosis on the diagnosed run only.
 *  7. Kill switch (AUTO_DIAGNOSIS_ENABLED='false') → KILL_SWITCH, nothing
 *     created (+ sensitivity flip: unsetting the env var and retrying the
 *     SAME call yields a DIFFERENT skip reason, proving the switch was the
 *     blocker).
 *
 * Direct-INSERT seeding throughout (FlowRun/FlowRunVertexResult) — no worker
 * runs in e2e. Cases 2-4 and 7 call `DiagnosisEligibilityService.evaluateAndCreate`
 * directly rather than through the consumer, so the exact skip REASON is a
 * first-class, assertable value instead of an inferred "nothing happened".
 */
import { jest as jestEsm } from '@jest/globals';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import nock from 'nock';
import request from 'supertest';
import { AssistProviderENUM, Flow, FlowDiagnosis, FlowDiagnosisStatusENUM, FlowRun, FlowRunVertexResult, PermissionENUM, ProviderSourceENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { RunDiagnosisResponseDTO } from '@kineticflux/shared-dto';
import type { LlmCompleteRequest, LlmCompleteResult, LlmProvider } from '../src/assist/llm/types.js';
import type { RunTerminalEventPayload } from '@kineticflux/shared-dto/runs/postRunTerminal.dto';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';

// ── ESM mock: the LLM provider factory. DiagnosisJobService imports
//    buildLlmProvider + apiKeyCredential from here; hand back a fake provider
//    so no real SDK client is constructed and no real network call is made.
// `jestEsm.fn` (@jest/globals) takes the whole function type as one type arg;
// the ambient `jest.fn` from @types/jest takes <Return, Args> instead.
const fakeComplete = jestEsm.fn<(req: LlmCompleteRequest, signal: AbortSignal) => Promise<LlmCompleteResult>>();
const buildLlmProviderMock = jest.fn(() => Promise.resolve({ complete: fakeComplete } as unknown as LlmProvider));
const apiKeyCredentialMock = jest.fn((apiKey: string, baseUrl: string | null) => ({ kind: 'api_key' as const, apiKey, baseUrl }));
jestEsm.unstable_mockModule('../src/assist/llm/provider.factory.js', () => ({ buildLlmProvider: buildLlmProviderMock, apiKeyCredential: apiKeyCredentialMock, METERED_LLM_MAX_RETRIES: 0 }));

// Everything under src/ that transitively imports provider.factory.js (directly
// or via AppModule's full graph) MUST be dynamically imported AFTER the mock
// registration above — a static top-level import would load the real module
// first (ESM static imports are linked/evaluated before this file's own body
// runs), silently defeating the mock.
const { AppModule } = await import('../src/app.module.js');
const { GlobalExceptionFilter } = await import('../src/exception.filter.js');
const { RunFailureDiagnosisConsumer } = await import('../src/flow-diagnosis/eventControllers/runFailure.consumer.js');
const { DiagnosisEligibilityService } = await import('../src/flow-diagnosis/services/diagnosisEligibility.service.js');
const { AssistConfigService } = await import('../src/assist-config/services/assist-config.service.js');
const { TokenSvcClientService } = await import('../src/token-svc/services/token-svc-client.service.js');

const DIAGNOSIS_TEXT = 'The HTTP request step failed because the upstream API returned a server error.\n## Root cause\nThe external order-processing service is failing under load.\n## Suggested fix\nAdd a retry policy or check the vendor status page.';

/** Base failure fixture — reused for cases 1, 2, and 7 to produce IDENTICAL error signatures. */
const BASE_ERROR = {
  runError: { type: 'ComponentError', code: 'HTTP_500', message: 'The upstream API returned an internal server error while processing the order request.' },
  vertexError: { errorType: 'ComponentExecutionError', code: 'HTTP_500', message: 'boom', retryable: false, userMessage: null },
};

/** Distinct failure fixture (case 3) — different code + message → a DIFFERENT error signature. */
const DIFFERENT_ERROR = {
  runError: { type: 'ComponentError', code: 'HTTP_502', message: 'The upstream gateway timed out waiting for a response from the origin server.' },
  vertexError: { errorType: 'ComponentExecutionError', code: 'HTTP_502', message: 'gateway timeout', retryable: true, userMessage: null },
};

const VERTEX_ID = 'v-http';
const COMPONENT_ID = 'kineticflux.http_request';

/** Waits up to `attempts * delayMs` for the predicate to become truthy; throws a named-cause error on timeout. */
async function pollUntil<T>(fn: () => Promise<T | null>, check: (v: T | null) => boolean, attempts = 80, delayMs = 100): Promise<T | null> {
  for (let i = 0; i < attempts; i++) {
    const v = await fn();
    if (check(v)) return v;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const v = await fn();
  if (check(v)) return v;
  throw new Error(`pollUntil timed out after ${attempts * delayMs}ms; last value: ${JSON.stringify(v)}`);
}

describe('Flow Diagnosis pipeline (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let eligibility: InstanceType<typeof DiagnosisEligibilityService>;
  let consumer: InstanceType<typeof RunFailureDiagnosisConsumer>;
  let tokenSvc: InstanceType<typeof TokenSvcClientService>;
  let recordUsageSpy: jest.SpiedFunction<InstanceType<typeof TokenSvcClientService>['recordUsageAdmin']>;
  let priorKillSwitch: string | undefined;
  let priorConsumerFlag: string | undefined;

  let mainFixture: SeededFixture;
  let mainOwner: BootstrappedUser;
  let disabledFixture: SeededFixture;
  let foreignFixture: SeededFixture;

  // Populated across the ordered case sequence.
  let flowRun1Id: string; // case 1 — gets its OWN COMPLETED diagnosis
  let diag1Id: string;
  let flowRun2Id: string; // case 2 — SAME_ERROR
  let flowRun3Id: string; // case 3 — COOLDOWN; later reused as the LATEST_FOR_FLOW fallback target in case 5
  let flowRun4Id: string; // case 4 — DISABLED, then flipped to created
  let flowRun7Id: string; // case 7 — KILL_SWITCH, then flipped to SAME_ERROR
  let foreignRunId: string; // case 5 — foreign org, has its OWN real diagnosis

  /** Direct-INSERT a FAILED FlowRun + a matching FAILED FlowRunVertexResult row. No worker runs in e2e. */
  async function seedFailedRun(orgId: string, flowId: string, err: { runError: object; vertexError: object }): Promise<string> {
    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        error: err.runError,
        startedAt: new Date(),
        finishedAt: new Date(),
        flowSnapshot: {
          nodes: [{ id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID, label: 'Fetch order' } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        },
      }),
    );
    const vertexRepo = ds.getRepository(FlowRunVertexResult);
    await vertexRepo.save(
      vertexRepo.create({
        organizationId: orgId,
        flowRunId: run.flowRunId,
        vertexId: VERTEX_ID,
        componentId: COMPONENT_ID,
        componentVersion: 1,
        vendor: 'kineticflux',
        status: VertexResultStatusENUM.FAILED,
        eventSeq: '1',
        error: err.vertexError,
      }),
    );
    return run.flowRunId;
  }

  async function getDiagnosisRow(flowRunId: string): Promise<FlowDiagnosis | null> {
    return ds.getRepository(FlowDiagnosis).findOne({ where: { flowRunId } });
  }

  beforeAll(async () => {
    disableUpstreamNet();
    priorConsumerFlag = process.env.RUN_EVENTS_CONSUMER_ENABLED;
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'false';
    priorKillSwitch = process.env.AUTO_DIAGNOSIS_ENABLED;
    delete process.env.AUTO_DIAGNOSIS_ENABLED;

    fakeComplete.mockResolvedValue({
      text: DIAGNOSIS_TEXT,
      usage: { inputTokens: 800, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 },
      stopReason: 'complete',
      toolCalls: [],
    });

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(AssistConfigService)
      .useValue({
        resolveForOrg: jest.fn().mockResolvedValue({
          status: 'OK',
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'claude-sonnet-5-6',
          apiKey: 'sk-ant-e2e-test',
          baseUrl: null,
          source: 'org',
        }),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    eligibility = moduleRef.get(DiagnosisEligibilityService);
    consumer = moduleRef.get(RunFailureDiagnosisConsumer);
    tokenSvc = moduleRef.get(TokenSvcClientService);
    recordUsageSpy = jest.spyOn(tokenSvc, 'recordUsageAdmin');

    // ── main fixture: autoDiagnoseEnabled=true, cooldown long enough (24h)
    //    that case 3's COOLDOWN assertion never races real wall-clock time. ──
    mainFixture = await seedOrgAndFlow(ds);
    await ds.getRepository(Flow).update({ flowId: mainFixture.flow.flowId }, { autoDiagnoseEnabled: true, autoDiagnoseCooldownHours: 24 });
    mainOwner = await bootstrapTestUser(ds, mainFixture.org.organizationId, jwt, [PermissionENUM.FLOW_READ]);

    // ── disabled fixture: default autoDiagnoseEnabled=false (case 4). ──────
    disabledFixture = await seedOrgAndFlow(ds);

    // ── foreign fixture: enabled, gets its OWN real diagnosis so case 5's
    //    cross-org 404 proves org-scoping rather than coincidental emptiness. ─
    foreignFixture = await seedOrgAndFlow(ds);
    await ds.getRepository(Flow).update({ flowId: foreignFixture.flow.flowId }, { autoDiagnoseEnabled: true, autoDiagnoseCooldownHours: 24 });
  }, 60_000);

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteSeededOrg(ds, mainFixture.org.organizationId);
    await deleteSeededOrg(ds, disabledFixture.org.organizationId);
    await deleteSeededOrg(ds, foreignFixture.org.organizationId);
    await deleteBootstrappedUser(ds, mainOwner);
    await app.close();
    if (priorConsumerFlag === undefined) delete process.env.RUN_EVENTS_CONSUMER_ENABLED;
    else process.env.RUN_EVENTS_CONSUMER_ENABLED = priorConsumerFlag;
    if (priorKillSwitch === undefined) delete process.env.AUTO_DIAGNOSIS_ENABLED;
    else process.env.AUTO_DIAGNOSIS_ENABLED = priorKillSwitch;
  });

  afterEach(() => nock.cleanAll());

  // ---------------------------------------------------------------------------
  // 1. Enabled flow + emitted run.failed (consumer invoked directly) →
  //    PENDING → job completes → COMPLETED; billing spy asserted.
  // ---------------------------------------------------------------------------
  it('1: enabled flow + run.failed via the consumer → PENDING then COMPLETED with summary/markdown; recordUsageAdmin called auto_diagnosis idempotency-keyed by diagnosisId', async () => {
    const orgId = mainFixture.org.organizationId;
    flowRun1Id = await seedFailedRun(orgId, mainFixture.flow.flowId, BASE_ERROR);

    tokenSvcAdminNock().post('/v1/admin/usage').reply(200, { id: 'e2e-usage-1', replayed: false, costCents: '1', costUsd: '0.01' });

    // `satisfies` (not an annotation) so the literal keeps its implicit index
    // signature — the consumer's loose event-bus payload type declares one, and
    // an interface-annotated value would not be assignable to it.
    const payload = {
      organizationId: orgId,
      flowId: mainFixture.flow.flowId,
      flowName: mainFixture.flow.name,
      flowRunId: flowRun1Id,
      errorType: BASE_ERROR.runError.type,
      errorMessage: BASE_ERROR.runError.message,
    } satisfies RunTerminalEventPayload;
    await consumer.onRunFailed(payload);

    // The eligibility insert is awaited inside the consumer — the row must
    // already exist by the time onRunFailed resolves. Its status at THIS
    // read is racy (PENDING/RUNNING/already-COMPLETED are all legitimate,
    // depending on how far the fire-and-forget job dispatch — this.job.run(),
    // never awaited by the consumer — has gotten by the time this separate
    // DB read lands; with a mocked LLM + local Postgres the whole pipeline
    // can complete inside a handful of microtasks). Only existence is
    // asserted here; the terminal-state poll below is the real assertion.
    const initial = await pollUntil(
      () => getDiagnosisRow(flowRun1Id),
      (v) => v !== null,
    );
    expect(initial).not.toBeNull();
    diag1Id = initial!.diagnosisId;

    const done = await pollUntil(
      () => getDiagnosisRow(flowRun1Id),
      (v) => v?.status === FlowDiagnosisStatusENUM.COMPLETED || v?.status === FlowDiagnosisStatusENUM.FAILED,
    );
    expect(done!.status).toBe(FlowDiagnosisStatusENUM.COMPLETED);
    expect(done!.summary).toBeTruthy();
    expect(done!.markdown).toBe(DIAGNOSIS_TEXT);
    expect(done!.model).toBe('claude-sonnet-5-6');

    expect(recordUsageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'auto_diagnosis',
        idempotencyKey: diag1Id,
        orgId,
        // R1: this fixture resolves Assist from the ORG's own key, so the post
        // must waive credits. Pinned here because the dangerous regression is the
        // inverse of the bug R1 fixed — flipping every diagnosis to PLATFORM would
        // charge orgs for spend they already paid their provider for directly.
        providerSource: ProviderSourceENUM.BYO,
      }),
    );
  });

  // ---------------------------------------------------------------------------
  // 2. Second identical failure immediately after → SAME_ERROR, no new row.
  // ---------------------------------------------------------------------------
  it('2: identical failure signature on the same flow → SAME_ERROR, no new diagnosis row', async () => {
    const orgId = mainFixture.org.organizationId;
    flowRun2Id = await seedFailedRun(orgId, mainFixture.flow.flowId, BASE_ERROR);

    const result = await eligibility.evaluateAndCreate({ organizationId: orgId, flowRunId: flowRun2Id });

    expect('skipped' in result && result.skipped).toBe('SAME_ERROR');
    expect(await getDiagnosisRow(flowRun2Id)).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 3. Different-signature failure inside the cooldown → COOLDOWN, no new row.
  // ---------------------------------------------------------------------------
  it('3: different failure signature within the cooldown window → COOLDOWN, no new diagnosis row', async () => {
    const orgId = mainFixture.org.organizationId;
    flowRun3Id = await seedFailedRun(orgId, mainFixture.flow.flowId, DIFFERENT_ERROR);

    const result = await eligibility.evaluateAndCreate({ organizationId: orgId, flowRunId: flowRun3Id });

    expect('skipped' in result && result.skipped).toBe('COOLDOWN');
    expect(await getDiagnosisRow(flowRun3Id)).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 4. Disabled flow → DISABLED, nothing — then sensitivity flip: enabling the
  //    SAME flow and retrying DOES insert, proving the gate was the blocker.
  // ---------------------------------------------------------------------------
  it('4: disabled flow → DISABLED, nothing created; enabling the flow and retrying the SAME run DOES create a diagnosis', async () => {
    const orgId = disabledFixture.org.organizationId;
    flowRun4Id = await seedFailedRun(orgId, disabledFixture.flow.flowId, BASE_ERROR);

    const blocked = await eligibility.evaluateAndCreate({ organizationId: orgId, flowRunId: flowRun4Id });
    expect('skipped' in blocked && blocked.skipped).toBe('DISABLED');
    expect(await getDiagnosisRow(flowRun4Id)).toBeNull();

    // Sensitivity flip — prove DISABLED was really the blocker, not a
    // coincidental skip from some other gate.
    await ds.getRepository(Flow).update({ flowId: disabledFixture.flow.flowId }, { autoDiagnoseEnabled: true, autoDiagnoseCooldownHours: 24 });
    const allowed = await eligibility.evaluateAndCreate({ organizationId: orgId, flowRunId: flowRun4Id });
    expect('created' in allowed).toBe(true);
    const created = (allowed as { created: FlowDiagnosis }).created;
    expect(created.diagnosisId).toEqual(expect.any(String));
    expect(await getDiagnosisRow(flowRun4Id)).not.toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 5. GET .../runs/:id/diagnosis: OWN, LATEST_FOR_FLOW fallback, foreign 404.
  // ---------------------------------------------------------------------------
  describe('5: GET /organizations/:orgId/runs/:flowRunId/diagnosis', () => {
    it('returns OWN for the run that has its own diagnosis', async () => {
      const orgId = mainFixture.org.organizationId;
      const res = await request(httpServer(app)).get(`/organizations/${orgId}/runs/${flowRun1Id}/diagnosis`).set('Authorization', `Bearer ${mainOwner.accessToken}`);
      expect(res.status).toBe(200);
      const body = jsonBody<RunDiagnosisResponseDTO>(res);
      expect(body.relation).toBe('OWN');
      expect(body.diagnosis.diagnosisId).toBe(diag1Id);
    });

    it('falls back to LATEST_FOR_FLOW for a different failed run of the same flow with no own diagnosis', async () => {
      const orgId = mainFixture.org.organizationId;
      // flowRun3Id was skipped (COOLDOWN) in case 3 — it has no own diagnosis row.
      expect(await getDiagnosisRow(flowRun3Id)).toBeNull();

      const res = await request(httpServer(app)).get(`/organizations/${orgId}/runs/${flowRun3Id}/diagnosis`).set('Authorization', `Bearer ${mainOwner.accessToken}`);
      expect(res.status).toBe(200);
      const body = jsonBody<RunDiagnosisResponseDTO>(res);
      expect(body.relation).toBe('LATEST_FOR_FLOW');
      expect(body.diagnosis.diagnosisId).toBe(diag1Id);
    });

    it('404s for a foreign-org run that HAS its own real diagnosis (proves org-scoping, not coincidental emptiness)', async () => {
      const foreignOrgId = foreignFixture.org.organizationId;
      foreignRunId = await seedFailedRun(foreignOrgId, foreignFixture.flow.flowId, BASE_ERROR);
      const foreignResult = await eligibility.evaluateAndCreate({ organizationId: foreignOrgId, flowRunId: foreignRunId });
      expect('created' in foreignResult).toBe(true);
      expect(await getDiagnosisRow(foreignRunId)).not.toBeNull();

      // mainOwner's own org path, but foreignRunId belongs to a DIFFERENT org.
      const res = await request(httpServer(app)).get(`/organizations/${mainFixture.org.organizationId}/runs/${foreignRunId}/diagnosis`).set('Authorization', `Bearer ${mainOwner.accessToken}`);
      expect(res.status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------
  // 6. Runs list marks hasDiagnosis on the diagnosed run only.
  // ---------------------------------------------------------------------------
  it('6: GET /organizations/:orgId/runs marks hasDiagnosis true only on the diagnosed run', async () => {
    const orgId = mainFixture.org.organizationId;
    const res = await request(httpServer(app)).get(`/organizations/${orgId}/runs`).query({ flowId: mainFixture.flow.flowId }).set('Authorization', `Bearer ${mainOwner.accessToken}`);
    expect(res.status).toBe(200);
    const rows = jsonBody<Array<{ flowRunId: string; hasDiagnosis?: boolean }>>(res);
    const byId = new Map(rows.map((r) => [r.flowRunId, r.hasDiagnosis]));

    expect(byId.get(flowRun1Id)).toBe(true);
    expect(byId.get(flowRun2Id)).toBe(false);
    expect(byId.get(flowRun3Id)).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 7. Kill switch → KILL_SWITCH, nothing — then sensitivity flip: unsetting
  //    the env var and retrying the SAME call yields a DIFFERENT skip reason.
  // ---------------------------------------------------------------------------
  it('7: AUTO_DIAGNOSIS_ENABLED=false → KILL_SWITCH, nothing created; unsetting it and retrying yields a different reason', async () => {
    const orgId = mainFixture.org.organizationId;
    flowRun7Id = await seedFailedRun(orgId, mainFixture.flow.flowId, BASE_ERROR);

    process.env.AUTO_DIAGNOSIS_ENABLED = 'false';
    try {
      const blocked = await eligibility.evaluateAndCreate({ organizationId: orgId, flowRunId: flowRun7Id });
      expect('skipped' in blocked && blocked.skipped).toBe('KILL_SWITCH');
      expect(await getDiagnosisRow(flowRun7Id)).toBeNull();
    } finally {
      delete process.env.AUTO_DIAGNOSIS_ENABLED;
    }

    // Sensitivity flip — same call, kill switch off. BASE_ERROR's signature
    // still matches diag1 (the flow's latest diagnosis), so this must now
    // resolve SAME_ERROR — a DIFFERENT, specific reason, proving the switch
    // (not something else) was blocking the first call.
    const afterFlip = await eligibility.evaluateAndCreate({ organizationId: orgId, flowRunId: flowRun7Id });
    expect('skipped' in afterFlip && afterFlip.skipped).toBe('SAME_ERROR');
    expect(await getDiagnosisRow(flowRun7Id)).toBeNull();
  });
});
