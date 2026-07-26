import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, Repository } from 'typeorm';
import nock from 'nock';
import request from 'supertest';
import { FlowRun, FlowRunKindENUM, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DailyUsageRollupResponseDTO } from '@kineticflux/shared-dto/cost/usageRollup.dto';
import { UsageBreakdownResponseDTO } from '@kineticflux/shared-dto/cost/usageBreakdown.dto';
import { TopFlowsResponseDTO } from '@kineticflux/shared-dto/cost/topFlows.dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { OrgKeyResolverService } from '../src/token-svc/services/org-key-resolver.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';

/**
 * Forecasting UI — Spec Task 5.
 *
 * The org-self proxy routes added by Task 3 (svc) — three GETs that hand off
 * to token-svc and (for top-flows) re-aggregate from FLOW_RUN_ID rows into
 * (flowId, flowName) rows via TopFlowsEnrichmentService.
 *
 *  1. GET usage/rollups       — straight passthrough; verify the path + query
 *                               wiring + auth (FLOW_READ).
 *  2. GET usage/breakdown     — friendly alias `by=flow` → FLOW_RUN_ID upstream.
 *  3. GET usage/top-flows     — enrichment: token-svc returns rows keyed by
 *                               flowRunId; svc joins FlowRun → Flow within the
 *                               org and re-aggregates by flowId.
 *  4. AUTH: a caller without FLOW_READ is rejected with 403 before the proxy
 *           ever fires (no upstream nock needed).
 *
 * Upstream token-svc is mocked with `nock` (same pattern as budget.e2e-spec.ts).
 * Unit + controller-level tests already cover correctness of the SQL aggregation
 * (token-svc int-spec) and enrichment math (svc topFlowsEnrichment.service.spec).
 * The value of this e2e is routing + auth wiring under the real Nest pipeline.
 */
describe('Forecasting UI (e2e) — /organizations/:orgId/token-svc/usage/*', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let flowRunRepo: Repository<FlowRun>;

  let resolver: OrgKeyResolverService;

  let orgId: string;
  let flowId: string;
  let seedUserId: string;
  let owner: BootstrappedUser; // ADMIN role → has FLOW_READ
  let unauth: BootstrappedUser; // ADMIN role but with empty granted perms → no FLOW_READ

  const FROM = '2026-05-01';
  const TO = '2026-05-23';
  // Two flowRunIds owned by the seeded flow — enrichment must collapse them into one (flowId) row.
  let runIdA: string;
  let runIdB: string;
  // A third flowRunId NOT owned by this org — enrichment must drop it.
  const ALIEN_RUN_ID = '00000000-0000-4000-8000-000000000099';

  beforeAll(async () => {
    disableUpstreamNet();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    flowRunRepo = ds.getRepository(FlowRun);
    resolver = moduleRef.get(OrgKeyResolverService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;
    flowId = fixture.flow.flowId;
    seedUserId = fixture.seedUserId;

    // Seed two flow_runs for the enrichment join. Status / inputs / snapshot
    // are required-non-null columns; values are immaterial to the join itself.
    const minimalSnapshot = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const runA = await flowRunRepo.save(
      flowRunRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        kind: FlowRunKindENUM.FULL,
        targetVertexId: null,
        actorUserId: seedUserId,
        inputs: {},
        flowSnapshot: minimalSnapshot,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
      } as Partial<FlowRun>),
    );
    runIdA = runA.flowRunId;
    const runB = await flowRunRepo.save(
      flowRunRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        kind: FlowRunKindENUM.FULL,
        targetVertexId: null,
        actorUserId: seedUserId,
        inputs: {},
        flowSnapshot: minimalSnapshot,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
      } as Partial<FlowRun>),
    );
    runIdB = runB.flowRunId;

    owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    // Empty perms granted — JWT carries the membership but no FLOW_READ entitlement.
    unauth = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteBootstrappedUser(ds, owner);
    await deleteBootstrappedUser(ds, unauth);
    await deleteSeededOrg(ds, orgId);
    await app.close();
  });

  beforeEach(() => resolver.resetCache());
  afterEach(() => nock.cleanAll());

  // ---------------------------------------------------------------------------
  // 1. GET usage/rollups — daily passthrough.
  // ---------------------------------------------------------------------------
  it('GET usage/rollups returns daily totals from upstream', async () => {
    const upstreamBody = {
      items: [
        { day: '2026-05-22', totalCostCents: '1234', eventCount: '7' },
        { day: '2026-05-23', totalCostCents: '999', eventCount: '4' },
      ],
      from: FROM,
      to: TO,
    };
    // assertOrgKnown fires GET /v1/admin/organizations/:orgId before the proxy call.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}`).reply(200, { id: orgId });
    tokenSvcAdminNock().get(`/v1/admin/usage/${orgId}/rollups`).query({ from: FROM, to: TO }).reply(200, upstreamBody);

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/token-svc/usage/rollups`).query({ from: FROM, to: TO }).set('Authorization', `Bearer ${owner.accessToken}`);

    expect(res.status).toBe(200);
    const body = jsonBody<DailyUsageRollupResponseDTO>(res);
    expect(body.items).toHaveLength(2);
    expect(body.items[0].totalCostCents).toBe('1234');
    expect(body.from).toBe(FROM);
    expect(body.to).toBe(TO);
  });

  // ---------------------------------------------------------------------------
  // 2. GET usage/breakdown — `by=flow` alias maps to FLOW_RUN_ID upstream.
  // ---------------------------------------------------------------------------
  it('GET usage/breakdown by=vendor passes through unchanged', async () => {
    const upstreamBody = {
      items: [
        { key: 'openai', totalCostCents: '8000', eventCount: '12' },
        { key: 'anthropic', totalCostCents: '4500', eventCount: '7' },
      ],
      from: FROM,
      to: TO,
      by: 'vendor',
    };
    // assertOrgKnown fires GET /v1/admin/organizations/:orgId before the proxy call.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}`).reply(200, { id: orgId });
    tokenSvcAdminNock().get(`/v1/admin/usage/${orgId}/breakdown`).query({ from: FROM, to: TO, by: 'vendor', maskTierServed: true }).reply(200, upstreamBody);

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/token-svc/usage/breakdown`).query({ from: FROM, to: TO, by: 'vendor' }).set('Authorization', `Bearer ${owner.accessToken}`);

    expect(res.status).toBe(200);
    const body = jsonBody<UsageBreakdownResponseDTO>(res);
    expect(body.items).toHaveLength(2);
    expect(body.items[0].key).toBe('openai');
  });

  it('GET usage/breakdown by=flow remaps to flow_run_id upstream', async () => {
    const upstreamBody = {
      items: [{ key: runIdA, totalCostCents: '500', eventCount: '3' }],
      from: FROM,
      to: TO,
      by: 'flow_run_id',
    };
    // assertOrgKnown fires GET /v1/admin/organizations/:orgId before the proxy call.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}`).reply(200, { id: orgId });
    // svc maps friendly `flow` → `flow_run_id`; assert the remapping fires.
    tokenSvcAdminNock().get(`/v1/admin/usage/${orgId}/breakdown`).query({ from: FROM, to: TO, by: 'flow_run_id', maskTierServed: true }).reply(200, upstreamBody);

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/token-svc/usage/breakdown`).query({ from: FROM, to: TO, by: 'flow' }).set('Authorization', `Bearer ${owner.accessToken}`);

    expect(res.status).toBe(200);
    expect(jsonBody<UsageBreakdownResponseDTO>(res).items[0].key).toBe(runIdA);
  });

  // ---------------------------------------------------------------------------
  // 3. GET usage/top-flows — enrichment + re-aggregation.
  //    Token-svc returns three flowRunIds:
  //      - runIdA: belongs to seeded flow → contributes
  //      - runIdB: belongs to seeded flow → collapses with runIdA into one row
  //      - ALIEN_RUN_ID: not owned by this org → dropped by org-scoped FlowRun lookup
  //    Expected response: one item with totalCostCents = sum, runCount = 2.
  // ---------------------------------------------------------------------------
  it('GET usage/top-flows enriches and re-aggregates by flowId, dropping cross-org runs', async () => {
    const upstreamBody = {
      items: [
        { key: runIdA, totalCostCents: '600', eventCount: '5' },
        { key: runIdB, totalCostCents: '400', eventCount: '3' },
        { key: ALIEN_RUN_ID, totalCostCents: '9999', eventCount: '99' },
      ],
      from: FROM,
      to: TO,
      limit: 20,
    };
    // assertOrgKnown fires GET /v1/admin/organizations/:orgId before the proxy call.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}`).reply(200, { id: orgId });
    // OVER_FETCH = 20 — svc always asks upstream for 20 rows regardless of caller limit.
    tokenSvcAdminNock().get(`/v1/admin/usage/${orgId}/top-flow-runs`).query({ from: FROM, to: TO, limit: 20 }).reply(200, upstreamBody);

    const res = await request(httpServer(app)).get(`/organizations/${orgId}/token-svc/usage/top-flows`).query({ from: FROM, to: TO, limit: 5 }).set('Authorization', `Bearer ${owner.accessToken}`);

    expect(res.status).toBe(200);
    const body = jsonBody<TopFlowsResponseDTO>(res);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].flowId).toBe(flowId);
    expect(body.items[0].flowName).toBe('e2e-flow');
    expect(body.items[0].totalCostCents).toBe('1000');
    expect(body.items[0].runCount).toBe('2');
    expect(body.limit).toBe(5); // caller's requested topN echoed back
  });

  // ---------------------------------------------------------------------------
  // 4. AUTH — caller without FLOW_READ gets 403, proxy never fires.
  // ---------------------------------------------------------------------------
  it('rejects caller without FLOW_READ with 403 (no upstream call)', async () => {
    // No nock — if the guard fails, supertest would error on net-connect block.
    const res = await request(httpServer(app)).get(`/organizations/${orgId}/token-svc/usage/rollups`).query({ from: FROM, to: TO }).set('Authorization', `Bearer ${unauth.accessToken}`);

    expect(res.status).toBe(403);
  });
});
