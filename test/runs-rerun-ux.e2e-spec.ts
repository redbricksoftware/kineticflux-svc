/**
 * runs-rerun-ux.e2e-spec.ts
 *
 * E2E matrix for the rerun-ux feature (spec 2026-07-18-rerun-ux) — walks the
 * real route wiring + RBAC/org-scoping surface for:
 *  1. Rerun a SUCCEEDED run with defaults → 201, parent/root stamped, knobs
 *     carried, inputs replayed.
 *  2. Rerun of that rerun → flat chain (same rootFlowRunId); GET /chain from
 *     any member returns the same 3 entries, oldest-first.
 *  3. RUNNING original → 409 RUN_NOT_TERMINAL.
 *  4. inputMode=NONE on a callable flow with a required input → 409 FLOW_REQUIRES_INPUT.
 *  5. versionMode=ORIGINAL on a flow whose publishedVersionId was since cleared
 *     → 201, and the new row's flowSnapshot deep-equals the ORIGINAL's — the
 *     snapshot-replay proof (the worker executes flowSnapshot blindly, so no
 *     runner-level test is needed for this).
 *  6. Billing invariant (spec D6): a rerun and a fresh enqueue on the same
 *     cost-incurring flow return the identical 4xx when BudgetGate rejects.
 *  7. Cross-org: rerun + chain against another org's run id → 404.
 *
 * Direct-INSERT seeding throughout (no worker runs in e2e — a FlowRun row
 * would otherwise sit QUEUED forever; per-project convention is to write
 * terminal statuses straight into the DB rather than simulate a worker).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, type QueryDeepPartialEntity } from 'typeorm';
import nock from 'nock';
import request from 'supertest';
import type { FlowGraph } from '@kineticflux/shared-dto';
import { Flow, FlowIoTypeENUM, FlowRun, FlowVersion, PermissionENUM, RerunInputModeENUM, RerunVersionModeENUM, RoleENUM, RunChainEntryDTO, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { BillingModeENUM } from '@kineticflux/shared-dto/enums/billingMode.enum';
import { CreditCapWindowENUM } from '@kineticflux/shared-dto/enums/creditCapWindow.enum';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { EMPTY_FLOW_GRAPH, seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { billingAnswers } from './helpers/billingStandIn.js';
import { disableUpstreamNet, tokenSvcMeteringCatchAll } from './helpers/tokenSvcNock.js';

/** POST :flowRunId/rerun response. */
interface RerunCreated {
  flowRunId: string;
}

/** Subset of the GET :flowRunId detail response this suite asserts on. */
interface RunDetail {
  flowRunId: string;
  parentFlowRunId: string | null;
  rootFlowRunId: string | null;
  triggeredBy: RunTriggerENUM;
  priorityTier: RunPriorityTierENUM;
  timeoutSeconds: number | null;
  autoRetry: boolean;
  maxRetries: number;
  inputs: Record<string, unknown>;
  flowSnapshot: FlowGraph;
  status: RunStatusENUM;
}

/** 409/400 gate-failure envelope shape (ConflictException/BadRequestException `{code, message}` body). */
interface GateError {
  code: string;
  message: string;
}

/** 422 BUDGET_EXCEEDED error envelope (BudgetGate) — mirrors budget.e2e-spec.ts. */
interface BudgetExceededError {
  code: string;
  blockedBy: string;
}

describe('Rerun-UX (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let priorConsumerFlag: string | undefined;

  // Fixture 1: the "main" org/flow used for the single-run + chain matrix
  // (cases 1-3) and as the calling org for the cross-org case (7).
  let mainFixture: SeededFixture;
  let mainOwner: BootstrappedUser;
  const MAIN_FLOW_GRAPH: FlowGraph = {
    nodes: [{ id: 'v-main', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'echo' } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  // Fixture 2: cost-incurring flow for the billing invariant (case 6).
  let billingFixture: SeededFixture;
  let billingOwner: BootstrappedUser;
  const BILLING_FLOW_GRAPH: FlowGraph = {
    nodes: [{ id: 'v-llm', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'kineticflux.llm' } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  // Fixture 3: callable flow with a required input (case 4).
  let callableFixture: SeededFixture;
  let callableOwner: BootstrappedUser;
  const CALLABLE_FLOW_GRAPH: FlowGraph = {
    nodes: [{ id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: { componentId: 'generic.flow_input_trigger' } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  // Fixture 4: flow whose publishedVersionId gets cleared post-run (case 5).
  let snapshotFixture: SeededFixture;
  let snapshotOwner: BootstrappedUser;
  const SNAPSHOT_MARKER_GRAPH: FlowGraph = {
    nodes: [{ id: 'snapshot-marker-vertex', type: 'component', position: { x: 1, y: 2 }, data: { componentId: 'echo', marker: 'rerun-ux-t6-snapshot-marker' } }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  };

  // Fixture 5: a second org whose run is targeted cross-org from mainOwner (case 7).
  let otherOrgFixture: SeededFixture;
  let otherOrgRunId: string;

  // Populated by case 1, consumed by case 2.
  let originalRunId: string;
  let firstRerunId: string;
  let secondRerunId: string;
  // Single anchor for the chain-ordering assertions in cases 1-2 — every member's
  // enqueuedAt is explicitly stamped as an offset from this ONE timestamp (see
  // setEnqueuedAt below), so ordering never rests on how much real wall-clock
  // time elapses between the `it()` blocks (review finding: chain-ordering
  // determinism must not depend on timing across two separate it()s).
  let chainBaseMs: number;

  interface SeedRunOpts {
    status?: RunStatusENUM;
    inputs?: object;
    flowVersionId?: string | null;
    flowSnapshot?: FlowGraph;
    priorityTier?: RunPriorityTierENUM;
    timeoutSeconds?: number | null;
    autoRetry?: boolean;
    maxRetries?: number;
  }

  /** Direct-INSERT a terminal (or any-status) FlowRun row — no worker runs in e2e. */
  async function seedRun(orgId: string, flowId: string, opts: SeedRunOpts = {}): Promise<FlowRun> {
    const runRepo = ds.getRepository(FlowRun);
    return runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        status: opts.status ?? RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: opts.priorityTier ?? RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: opts.maxRetries ?? 3,
        autoRetry: opts.autoRetry ?? true,
        timeoutSeconds: opts.timeoutSeconds ?? null,
        inputs: opts.inputs ?? {},
        flowVersionId: opts.flowVersionId ?? null,
        flowSnapshot: opts.flowSnapshot ?? EMPTY_FLOW_GRAPH,
      }),
    );
  }

  async function getRunDetail(orgId: string, flowRunId: string, token: string) {
    return request(httpServer(app)).get(`/organizations/${orgId}/runs/${flowRunId}`).set('Authorization', `Bearer ${token}`);
  }

  /** Direct-UPDATE a row's enqueuedAt to a fixed offset from `chainBaseMs` — see comment above. */
  async function setEnqueuedAt(flowRunId: string, offsetMs: number): Promise<void> {
    await ds.query(`UPDATE flow_runs SET "enqueuedAt" = $1 WHERE "flowRunId" = $2`, [new Date(chainBaseMs + offsetMs), flowRunId]);
  }

  beforeAll(async () => {
    disableUpstreamNet();
    // Same rationale as budget.e2e-spec.ts: this suite boots AppModule and
    // must not let a cross-suite-leaked stream entry / DB orphan / BullMQ job
    // POST to a nock-disabled token-svc and crash whichever test is running.
    priorConsumerFlag = process.env.RUN_EVENTS_CONSUMER_ENABLED;
    process.env.RUN_EVENTS_CONSUMER_ENABLED = 'false';
    tokenSvcMeteringCatchAll();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    // ── Fixture 1: main org/flow (non-callable, plain echo graph) ──────────
    mainFixture = await seedOrgAndFlow(ds, { flowGraph: MAIN_FLOW_GRAPH });
    mainOwner = await bootstrapTestUser(ds, mainFixture.org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.OWNER);

    // ── Fixture 2: cost-incurring flow (LLM component) for the billing case ─
    billingFixture = await seedOrgAndFlow(ds, { flowGraph: BILLING_FLOW_GRAPH });
    billingOwner = await bootstrapTestUser(ds, billingFixture.org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.OWNER);

    // ── Fixture 3: callable flow, required input ────────────────────────────
    callableFixture = await seedOrgAndFlow(ds, { flowGraph: CALLABLE_FLOW_GRAPH });
    callableOwner = await bootstrapTestUser(ds, callableFixture.org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.OWNER);
    const requiredInterface: FlowInterfaceDTO = {
      inputs: [{ name: 'requiredField', type: FlowIoTypeENUM.STRING, required: true }],
      outputs: [],
      hash: 'e2e-required-interface-hash',
      callable: true,
    };
    await ds.getRepository(FlowVersion).update({ flowVersionId: callableFixture.flow.publishedVersionId! }, { flowInterface: requiredInterface } as unknown as QueryDeepPartialEntity<FlowVersion>);

    // ── Fixture 4: snapshot-replay flow (publishedVersionId cleared post-run) ─
    snapshotFixture = await seedOrgAndFlow(ds, { flowGraph: SNAPSHOT_MARKER_GRAPH });
    // May edit too: a reader gets a mark for what the manifests do not know, such as the text of this graph.
    snapshotOwner = await bootstrapTestUser(ds, snapshotFixture.org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.OWNER);

    // ── Fixture 5: second org, targeted cross-org from mainOwner ────────────
    otherOrgFixture = await seedOrgAndFlow(ds);
    const otherRun = await seedRun(otherOrgFixture.org.organizationId, otherOrgFixture.flow.flowId, { status: RunStatusENUM.SUCCEEDED });
    otherOrgRunId = otherRun.flowRunId;
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteSeededOrg(ds, mainFixture.org.organizationId);
    await deleteSeededOrg(ds, billingFixture.org.organizationId);
    await deleteSeededOrg(ds, callableFixture.org.organizationId);
    await deleteSeededOrg(ds, snapshotFixture.org.organizationId);
    await deleteSeededOrg(ds, otherOrgFixture.org.organizationId);
    await deleteBootstrappedUser(ds, mainOwner);
    await deleteBootstrappedUser(ds, billingOwner);
    await deleteBootstrappedUser(ds, callableOwner);
    await deleteBootstrappedUser(ds, snapshotOwner);
    await app.close();
    if (priorConsumerFlag === undefined) delete process.env.RUN_EVENTS_CONSUMER_ENABLED;
    else process.env.RUN_EVENTS_CONSUMER_ENABLED = priorConsumerFlag;
  });

  beforeEach(() => {
    tokenSvcMeteringCatchAll();
  });
  afterEach(() => nock.cleanAll());

  // ---------------------------------------------------------------------------
  // 1. Rerun a SUCCEEDED run with defaults
  // ---------------------------------------------------------------------------
  it('1: rerun a SUCCEEDED run with defaults → 201, parent/root stamped, knobs carried, inputs replayed', async () => {
    const orgId = mainFixture.org.organizationId;
    const original = await seedRun(orgId, mainFixture.flow.flowId, {
      status: RunStatusENUM.SUCCEEDED,
      flowVersionId: mainFixture.flow.publishedVersionId,
      flowSnapshot: MAIN_FLOW_GRAPH,
      inputs: { foo: 'bar-o1' },
      priorityTier: RunPriorityTierENUM.HIGH,
      timeoutSeconds: 222,
      autoRetry: false,
      maxRetries: 6,
    });
    originalRunId = original.flowRunId;
    // Anchor + explicit stagger (not wall-clock backdating alone): every member
    // of this chain gets its enqueuedAt pinned to a fixed offset from ONE
    // timestamp captured here, so the ordering assertions in case 2 can never
    // depend on how much real time elapses across the two it() blocks.
    chainBaseMs = Date.now();
    await setEnqueuedAt(originalRunId, -10000);

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${originalRunId}/rerun`).set('Authorization', `Bearer ${mainOwner.accessToken}`).send({});

    expect(res.status).toBe(201);
    const created = jsonBody<RerunCreated>(res);
    expect(created.flowRunId).toEqual(expect.any(String));
    expect(created.flowRunId).not.toBe(originalRunId);
    firstRerunId = created.flowRunId;
    await setEnqueuedAt(firstRerunId, -5000);

    const detailRes = await getRunDetail(orgId, firstRerunId, mainOwner.accessToken);
    expect(detailRes.status).toBe(200);
    const detail = jsonBody<RunDetail>(detailRes);
    expect(detail.parentFlowRunId).toBe(originalRunId);
    expect(detail.rootFlowRunId).toBe(originalRunId);
    expect(detail.triggeredBy).toBe(RunTriggerENUM.MANUAL_RERUN);
    expect(detail.priorityTier).toBe(RunPriorityTierENUM.HIGH);
    expect(detail.timeoutSeconds).toBe(222);
    expect(detail.autoRetry).toBe(false);
    expect(detail.maxRetries).toBe(6);
    expect(detail.inputs).toEqual({ foo: 'bar-o1' });
  });

  // ---------------------------------------------------------------------------
  // 2. Rerun of that rerun → flat chain; GET /chain from any member
  // ---------------------------------------------------------------------------
  it('2: rerun of a rerun stays on the same rootFlowRunId (flat chain); GET /chain returns 3 entries oldest-first from any member', async () => {
    const orgId = mainFixture.org.organizationId;
    // No worker runs in e2e — firstRerunId is still QUEUED. Force it terminal
    // directly so it clears the RUN_NOT_TERMINAL gate for this second rerun.
    await ds.getRepository(FlowRun).update({ flowRunId: firstRerunId }, { status: RunStatusENUM.SUCCEEDED });

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${firstRerunId}/rerun`).set('Authorization', `Bearer ${mainOwner.accessToken}`).send({});

    expect(res.status).toBe(201);
    secondRerunId = jsonBody<RerunCreated>(res).flowRunId;
    await setEnqueuedAt(secondRerunId, 0);

    const detailRes = await getRunDetail(orgId, secondRerunId, mainOwner.accessToken);
    const detail = jsonBody<RunDetail>(detailRes);
    // Flat chain: rootFlowRunId points at the ORIGINAL, not at firstRerunId.
    expect(detail.rootFlowRunId).toBe(originalRunId);
    expect(detail.parentFlowRunId).toBe(firstRerunId);

    for (const memberId of [originalRunId, firstRerunId, secondRerunId]) {
      const chainRes = await request(httpServer(app)).get(`/organizations/${orgId}/runs/${memberId}/chain`).set('Authorization', `Bearer ${mainOwner.accessToken}`);
      expect(chainRes.status).toBe(200);
      const chain = jsonBody<RunChainEntryDTO[]>(chainRes);
      expect(chain).toHaveLength(3);
      expect(chain.map((c) => c.flowRunId)).toEqual([originalRunId, firstRerunId, secondRerunId]);
    }
  });

  // ---------------------------------------------------------------------------
  // 3. RUNNING original → 409 RUN_NOT_TERMINAL
  // ---------------------------------------------------------------------------
  it('3: rerun of a RUNNING original → 409 RUN_NOT_TERMINAL', async () => {
    const orgId = mainFixture.org.organizationId;
    const running = await seedRun(orgId, mainFixture.flow.flowId, { status: RunStatusENUM.RUNNING });

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${running.flowRunId}/rerun`).set('Authorization', `Bearer ${mainOwner.accessToken}`).send({});

    expect(res.status).toBe(409);
    expect(jsonBody<GateError>(res).code).toBe('RUN_NOT_TERMINAL');
  });

  // ---------------------------------------------------------------------------
  // 4. inputMode=NONE on a callable flow with a required input → 409 FLOW_REQUIRES_INPUT
  // ---------------------------------------------------------------------------
  it('4: inputMode=NONE on a callable flow with a required input → 409 FLOW_REQUIRES_INPUT', async () => {
    const orgId = callableFixture.org.organizationId;
    const original = await seedRun(orgId, callableFixture.flow.flowId, {
      status: RunStatusENUM.SUCCEEDED,
      flowVersionId: callableFixture.flow.publishedVersionId,
      flowSnapshot: CALLABLE_FLOW_GRAPH,
    });

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${original.flowRunId}/rerun`).set('Authorization', `Bearer ${callableOwner.accessToken}`).send({ inputMode: RerunInputModeENUM.NONE });

    expect(res.status).toBe(409);
    expect(jsonBody<GateError>(res).code).toBe('FLOW_REQUIRES_INPUT');
  });

  // ---------------------------------------------------------------------------
  // 5. versionMode=ORIGINAL after the flow was unpublished → snapshot-replay proof
  // ---------------------------------------------------------------------------
  it('5: versionMode=ORIGINAL on an unpublished flow → 201, new row flowSnapshot deep-equals the ORIGINAL', async () => {
    const orgId = snapshotFixture.org.organizationId;
    const original = await seedRun(orgId, snapshotFixture.flow.flowId, {
      status: RunStatusENUM.SUCCEEDED,
      flowVersionId: snapshotFixture.flow.publishedVersionId,
      flowSnapshot: SNAPSHOT_MARKER_GRAPH,
      inputs: { foo: 'bar-o5' },
    });

    // Simulate the flow having been unpublished since this run executed.
    await ds.getRepository(Flow).update({ flowId: snapshotFixture.flow.flowId }, { publishedVersionId: null });

    const res = await request(httpServer(app))
      .post(`/organizations/${orgId}/runs/${original.flowRunId}/rerun`)
      .set('Authorization', `Bearer ${snapshotOwner.accessToken}`)
      .send({ versionMode: RerunVersionModeENUM.ORIGINAL, inputMode: RerunInputModeENUM.NONE });

    expect(res.status).toBe(201);
    const newRunId = jsonBody<RerunCreated>(res).flowRunId;

    const detailRes = await getRunDetail(orgId, newRunId, snapshotOwner.accessToken);
    expect(detailRes.status).toBe(200);
    const detail = jsonBody<RunDetail>(detailRes);
    expect(detail.flowSnapshot).toEqual(SNAPSHOT_MARKER_GRAPH);
  });

  // ---------------------------------------------------------------------------
  // 6. Billing invariant (spec D6): rerun and a fresh enqueue return the same 4xx
  // ---------------------------------------------------------------------------
  it('no run gets more than 10 attempts: neither a new one nor the rerun of an older one (svc-995-03)', async () => {
    const orgId = mainFixture.org.organizationId;
    const start = (maxRetries: number) => request(httpServer(app)).post(`/organizations/${orgId}/flows/${mainFixture.flow.flowId}/runs`).set('Authorization', `Bearer ${mainOwner.accessToken}`).send({ maxRetries });
    for (const tooMany of [11, 1_000_000]) {
      const refused = await start(tooMany);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toContain('maxRetries must not be greater than 10');
    }
    const taken = await start(10);
    expect(taken.status).toBe(201);
    expect(jsonBody<RunDetail>(await getRunDetail(orgId, jsonBody<RerunCreated>(taken).flowRunId, mainOwner.accessToken)).maxRetries).toBe(10);

    const older = await seedRun(orgId, mainFixture.flow.flowId, { status: RunStatusENUM.FAILED, flowVersionId: mainFixture.flow.publishedVersionId, flowSnapshot: MAIN_FLOW_GRAPH, inputs: { a: 1 }, maxRetries: 1_000_000 });
    const rerun = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${older.flowRunId}/rerun`).set('Authorization', `Bearer ${mainOwner.accessToken}`).send({});
    expect(rerun.status).toBe(201);
    expect(jsonBody<RunDetail>(await getRunDetail(orgId, jsonBody<RerunCreated>(rerun).flowRunId, mainOwner.accessToken)).maxRetries).toBe(10);
  });

  it('6: rerun and a fresh enqueue on the same flow return the identical 4xx when BudgetGate rejects', async () => {
    const orgId = billingFixture.org.organizationId;
    const original = await seedRun(orgId, billingFixture.flow.flowId, {
      status: RunStatusENUM.SUCCEEDED,
      flowVersionId: billingFixture.flow.publishedVersionId,
      flowSnapshot: BILLING_FLOW_GRAPH,
    });

    // FLUX-UX-1 C3: the cents gate this used to drive is gone, so the rejection
    // now comes from the credit verdict — which is also why the flow no longer
    // has to be cost-incurring for the gate to bind (flow-compute is billable).
    const rejectVerdict: CreditVerdictDTO = {
      configured: true,
      canProceed: false,
      blockedBy: TokenBudgetBlockerENUM.CREDITS,
      boundWindow: CreditCapWindowENUM.PERIOD,
      billingMode: BillingModeENUM.PREPAID,
      allotmentCredits: '1000',
      grantedCredits: '1000',
      spentCredits: '1000',
      remainingCredits: '0',
      overageCapCredits: null,
      effectiveLimitCredits: '1000',
    };

    billingAnswers(rejectVerdict);

    // Fresh enqueue.
    const freshRes = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${billingFixture.flow.flowId}/runs`).set('Authorization', `Bearer ${billingOwner.accessToken}`).send({});

    // Rerun — same gate, same rejection.
    const rerunRes = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${original.flowRunId}/rerun`).set('Authorization', `Bearer ${billingOwner.accessToken}`).send({});

    expect(freshRes.status).toBe(422);
    expect(rerunRes.status).toBe(422);
    expect(rerunRes.status).toBe(freshRes.status);
    const freshErr = jsonBody<BudgetExceededError>(freshRes);
    const rerunErr = jsonBody<BudgetExceededError>(rerunRes);
    expect(rerunErr.code).toBe(freshErr.code);
    expect(rerunErr.code).toBe('BUDGET_EXCEEDED');
    expect(rerunErr.blockedBy).toBe(freshErr.blockedBy);
  });

  // ---------------------------------------------------------------------------
  // 7. Cross-org: rerun + chain against another org's run id → 404
  // ---------------------------------------------------------------------------
  it("7: rerun and chain against another org's run id → 404", async () => {
    const orgId = mainFixture.org.organizationId; // mainOwner's own org — otherOrgRunId belongs to a DIFFERENT org

    const rerunRes = await request(httpServer(app)).post(`/organizations/${orgId}/runs/${otherOrgRunId}/rerun`).set('Authorization', `Bearer ${mainOwner.accessToken}`).send({});
    expect(rerunRes.status).toBe(404);

    const chainRes = await request(httpServer(app)).get(`/organizations/${orgId}/runs/${otherOrgRunId}/chain`).set('Authorization', `Bearer ${mainOwner.accessToken}`);
    expect(chainRes.status).toBe(404);
  });
});
