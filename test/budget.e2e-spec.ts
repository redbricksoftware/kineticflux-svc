import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import nock from 'nock';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { OrgKeyResolverService } from '../src/token-svc/services/org-key-resolver.service.js';
import { OrgBudgetConfigDTO } from '../src/token-svc/dto/index.js';
import { bootstrapTestUser, bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock, tokenSvcMeteringCatchAll } from './helpers/tokenSvcNock.js';

/** 422 BUDGET_EXCEEDED error envelope (BudgetGate). */
interface BudgetExceededError {
  code: string;
  blockedBy: string;
  cap: { day?: string | null; week?: string | null; month?: string | null; year?: string | null };
  currency: string;
}

/** POST /runs created-run response. */
interface RunCreated {
  flowRunId: string;
}

/**
 * Budget cap enforcement (e2e) — Spec §8.3.
 *
 * Walks the end-to-end route wiring + auth surface for budget caps:
 *  1. Platform-admin seeds caps via PUT /admin/token-svc/orgs/:id/budget-config
 *  2. (case 2 skipped — see comment) BUDGET_EXCEEDED on POST /runs as OWNER
 *  3. OWNER raises cap via self-service PUT /organizations/:orgId/token-svc/budget-config
 *  4. POST /runs succeeds after cap raised (canProceed=true verdict)
 *  5. VIEWER cannot PUT budget-config (403, missing ORG_BUDGET_MANAGE)
 *
 * Upstream token-svc is mocked with `nock`. The BUDGET_EXCEEDED branch is
 * already covered by unit tests (budgetGate.service.spec.ts case 3) and the
 * integration test in runsEnqueue.service.spec.ts — the value of this e2e is
 * the route wiring + JWT/permission surface, exercised via case 3 (422) below
 * by mocking token-svc to return `canProceed: false`.
 */
describe('Budget cap enforcement (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgId: string;
  let flowId: string;
  let owner: BootstrappedUser; // OWNER role → has ORG_BUDGET_MANAGE + FLOW_EXECUTE
  let viewer: BootstrappedUser; // VIEWER role → no ORG_BUDGET_MANAGE
  let platformAdmin: BootstrappedUser; // platform-scoped PLATFORM_ADMIN
  let priorConsumerFlag: string | undefined;

  beforeAll(async () => {
    disableUpstreamNet();
    // This suite boots AppModule but never exercises metering. Two layers stop
    // a cross-suite-leaked usage event/job/orphan from tripping disableUpstreamNet:
    //  (b) turn the RunEventsConsumer read loop OFF so it can't drain a stray
    //      stream entry and POST it to token-svc (see runEventsConsumer.service),
    //  (a) a persistent catch-all on the metering endpoints to absorb the other
    //      two background paths (UsageRetryReconciler boot scan + UsageRetryProcessor),
    //      which the read-loop flag does not cover. Re-armed per-test in beforeEach.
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

    // Seed a flow with an LLM component so graphHasCostIncurringComponent returns
    // true and the budget gate is exercised. Without a cost-incurring component,
    // the gate is skipped and case 3 (canProceed=false → 422) never fires.
    const fixture = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [
          {
            id: 'v-llm',
            type: 'component',
            position: { x: 0, y: 0 },
            data: { componentId: 'kineticflux.llm' },
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    orgId = fixture.org.organizationId;
    flowId = fixture.flow.flowId;

    owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.ORG_BUDGET_MANAGE, PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.OWNER);
    viewer = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, owner);
    await deleteBootstrappedUser(ds, viewer);
    await deleteBootstrappedUser(ds, platformAdmin);
    await app.close();
    if (priorConsumerFlag === undefined) delete process.env.RUN_EVENTS_CONSUMER_ENABLED;
    else process.env.RUN_EVENTS_CONSUMER_ENABLED = priorConsumerFlag;
  });

  beforeEach(() => {
    // The OrgKeyResolverService caches `verifyOrgKnown` for 5 min — without a
    // reset, the second test would skip the GET nock and the third would have
    // a stale interceptor list.
    const resolver = app.get(OrgKeyResolverService);
    resolver.resetCache();
    // Re-arm the persistent metering catch-all that afterEach's cleanAll wiped,
    // so every test window stays covered against stray background usage POSTs.
    tokenSvcMeteringCatchAll();
  });
  afterEach(() => nock.cleanAll());

  // ---------------------------------------------------------------------------
  // 1. Platform-admin seeds monthlyCutoffCents=100 ($1)
  // ---------------------------------------------------------------------------
  it('1: PLATFORM_ADMIN PUT /admin/token-svc/orgs/:id/budget-config seeds monthlyCutoffCents=100', async () => {
    tokenSvcAdminNock()
      .put(`/v1/admin/organizations/${orgId}/budget-config`, {
        yearlyCutoffCents: '100000000',
        yearlyWarningCents: '90000000',
        monthlyCutoffCents: '100',
      })
      .reply(200, {
        organizationId: orgId,
        yearlyCutoffCents: '100000000',
        yearlyWarningCents: '90000000',
        monthlyCutoffCents: '100',
        currency: 'USD',
      });

    const res = await request(httpServer(app))
      .put(`/admin/token-svc/orgs/${orgId}/budget-config`)
      .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
      .send({ yearlyCutoffCents: '100000000', yearlyWarningCents: '90000000', monthlyCutoffCents: '100' });

    expect(res.status).toBe(200);
    expect(jsonBody<OrgBudgetConfigDTO>(res).monthlyCutoffCents).toBe('100');
  });

  // ---------------------------------------------------------------------------
  // 2. Direct seeding usage_rollups skipped — see header comment.
  //    Case 3 below mocks token-svc to return canProceed=false instead, which
  //    exercises the same gate → 422 path through the BudgetGate code.
  // ---------------------------------------------------------------------------
  it.skip('2: seed usage_rollups directly to $1.01 for current month (skipped — token-svc DB unreachable from svc e2e; case 3 mocks canProceed=false instead)', () => {
    // Intentionally skipped — see suite header. The unit + integration tests
    // already exercise the real verdict-evaluation path on token-svc-owned
    // data; this e2e value-adds the route+auth surface.
  });

  // ---------------------------------------------------------------------------
  // 3. POST /runs as OWNER returns 422 BUDGET_EXCEEDED when token-svc says no
  // ---------------------------------------------------------------------------
  it('3: POST /runs as OWNER returns 422 BUDGET_EXCEEDED when verdict.canProceed=false', async () => {
    // BudgetGate.assertCanProceed → tokenSvc.adminPost(...budget/check)
    tokenSvcAdminNock()
      .post(`/v1/admin/organizations/${orgId}/budget/check`, {})
      .reply(200, {
        canProceed: false,
        configured: true,
        warningTriggered: false,
        blockedBy: 'MONTH',
        currency: 'USD',
        estimatedCostCents: '0',
        remaining: { day: null, week: null, month: '-1', year: '99999899' },
      });
    // Gate then fetches budget-config to populate cap on the error body.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}/budget-config`).reply(200, {
      organizationId: orgId,
      yearlyCutoffCents: '100000000',
      yearlyWarningCents: '90000000',
      monthlyCutoffCents: '100',
      currency: 'USD',
    });

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/runs`).set('Authorization', `Bearer ${owner.accessToken}`).send({});

    expect(res.status).toBe(422);
    const err = jsonBody<BudgetExceededError>(res);
    expect(err.code).toBe('BUDGET_EXCEEDED');
    expect(err.blockedBy).toBe('MONTH');
    expect(err.cap.month).toBe('100');
    expect(err.currency).toBe('USD');
  });

  // ---------------------------------------------------------------------------
  // 4. OWNER raises cap via self-service PUT to $1000
  // ---------------------------------------------------------------------------
  it('4: OWNER PUT /organizations/:orgId/token-svc/budget-config raises cap', async () => {
    // assertOrgKnown → GET /v1/admin/organizations/:id (resolver cache was reset)
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}`).reply(200, { id: orgId });
    tokenSvcAdminNock()
      .put(`/v1/admin/organizations/${orgId}/budget-config`, {
        yearlyCutoffCents: '100000000',
        yearlyWarningCents: '90000000',
        monthlyCutoffCents: '100000',
      })
      .reply(200, {
        organizationId: orgId,
        yearlyCutoffCents: '100000000',
        yearlyWarningCents: '90000000',
        monthlyCutoffCents: '100000',
        currency: 'USD',
      });

    const res = await request(httpServer(app))
      .put(`/organizations/${orgId}/token-svc/budget-config`)
      .set('Authorization', `Bearer ${owner.accessToken}`)
      .send({ yearlyCutoffCents: '100000000', yearlyWarningCents: '90000000', monthlyCutoffCents: '100000' });

    expect(res.status).toBe(200);
    expect(jsonBody<OrgBudgetConfigDTO>(res).monthlyCutoffCents).toBe('100000');
  });

  // ---------------------------------------------------------------------------
  // 5. POST /runs succeeds after cap raised (verdict.canProceed=true)
  // ---------------------------------------------------------------------------
  it('5: subsequent POST /runs succeeds when canProceed=true', async () => {
    tokenSvcAdminNock()
      .post(`/v1/admin/organizations/${orgId}/budget/check`, {})
      .reply(200, {
        canProceed: true,
        configured: true,
        warningTriggered: false,
        blockedBy: null,
        currency: 'USD',
        estimatedCostCents: '0',
        remaining: { day: null, week: null, month: '99899', year: '99999899' },
      });
    // Flux D Task 8/9: assertCanProceed (above) is cents-dimension only —
    // runsEnqueue also awaits BudgetGate.assertCreditsAvailable, which races
    // TokenSvcClientService.creditCheck (POST .../credit/check). Without this
    // mock the call fails open (NetConnectNotAllowedError, caught+logged), so
    // the test passed by accident; mock a real allow verdict so the assertion
    // reflects an actual healthy token-svc round-trip.
    tokenSvcAdminNock().post(`/v1/admin/organizations/${orgId}/credit/check`, {}).reply(200, {
      configured: true,
      canProceed: true,
      blockedBy: null,
      billingMode: 'PREPAID',
      allotmentCredits: '1000',
      grantedCredits: '1000',
      spentCredits: '10',
      remainingCredits: '990',
      overageCapCredits: null,
      effectiveLimitCredits: '1000',
    });

    const res = await request(httpServer(app)).post(`/organizations/${orgId}/flows/${flowId}/runs`).set('Authorization', `Bearer ${owner.accessToken}`).send({});

    expect(res.status).toBe(201);
    expect(jsonBody<RunCreated>(res).flowRunId).toEqual(expect.any(String));
  });

  // ---------------------------------------------------------------------------
  // 6. VIEWER cannot PUT budget-config (lacks ORG_BUDGET_MANAGE)
  // ---------------------------------------------------------------------------
  it('6: VIEWER PUT /organizations/:orgId/token-svc/budget-config returns 403', async () => {
    // No upstream nock needed — guard rejects before reaching the proxy.
    const res = await request(httpServer(app)).put(`/organizations/${orgId}/token-svc/budget-config`).set('Authorization', `Bearer ${viewer.accessToken}`).send({ yearlyCutoffCents: '100000000', yearlyWarningCents: '90000000', monthlyCutoffCents: '500' });

    expect(res.status).toBe(403);
  });
});
