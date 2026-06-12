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
import { BudgetVerdictDTO } from '../src/token-svc/dto/index.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';

describe('Token-svc proxy — org-self routes (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let orgAId: string;
  let memberA: BootstrappedUser;

  beforeAll(async () => {
    disableUpstreamNet();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();
    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    const fixture = await seedOrgAndFlow(ds);
    orgAId = fixture.org.organizationId;
    memberA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteBootstrappedUser(ds, memberA);
    await deleteSeededOrg(ds, orgAId);
    await app.close();
  });

  beforeEach(() => {
    const resolver = app.get(OrgKeyResolverService);
    resolver.resetCache();
  });
  afterEach(() => nock.cleanAll());

  it('POST /organizations/:orgId/token-svc/budget/check returns the verdict', async () => {
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(200, { id: orgAId });
    tokenSvcAdminNock()
      .post(`/v1/admin/organizations/${orgAId}/budget/check`)
      .reply(200, {
        canProceed: true,
        warningTriggered: false,
        blockedBy: null,
        currency: 'USD',
        estimatedCostCents: '0',
        remaining: { day: null, week: null, month: null, year: '10000000' },
      });
    const res = await request(httpServer(app)).post(`/organizations/${orgAId}/token-svc/budget/check`).set('Authorization', `Bearer ${memberA.accessToken}`).send({ llm: 'anthropic', model: 'claude-sonnet-4-6' }).expect(200);
    expect(jsonBody<BudgetVerdictDTO>(res).canProceed).toBe(true);
  });

  it('GET /organizations/:orgId/token-svc/balances derives from no-estimate check', async () => {
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(200, { id: orgAId });
    tokenSvcAdminNock()
      .post(`/v1/admin/organizations/${orgAId}/budget/check`, {})
      .reply(200, {
        canProceed: true,
        warningTriggered: false,
        blockedBy: null,
        currency: 'USD',
        estimatedCostCents: '0',
        remaining: { day: '100', week: '700', month: '3000', year: '10000000' },
      });
    const res = await request(httpServer(app)).get(`/organizations/${orgAId}/token-svc/balances`).set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
    // /balances returns the FULL budget verdict — the token-svc-ui OrgBudgetStatus
    // panel reads .remaining, .currency, and .warningTriggered off this response.
    expect(jsonBody<BudgetVerdictDTO>(res)).toEqual({
      canProceed: true,
      warningTriggered: false,
      blockedBy: null,
      currency: 'USD',
      estimatedCostCents: '0',
      remaining: { day: '100', week: '700', month: '3000', year: '10000000' },
    });
  });

  it('GET /organizations/:orgId/token-svc/usage forwards pagination', async () => {
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(200, { id: orgAId });
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}/usage`).query({ cursor: 'c1' }).reply(200, { items: [], nextCursor: null });
    await request(httpServer(app)).get(`/organizations/${orgAId}/token-svc/usage?cursor=c1`).set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
  });

  it('lazy-provisions and proceeds when verifyOrgKnown is initially false but org exists in svc DB', async () => {
    // First verify: unknown.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(404, { code: 'ORG_NOT_FOUND' });
    // Lazy provision call chain: POST /organizations, PUT /webhooks.
    tokenSvcAdminNock().post(`/v1/admin/organizations`).reply(200, { id: orgAId });
    tokenSvcAdminNock().put(`/v1/admin/organizations/${orgAId}/webhooks`).reply(200, {});
    // Re-verify: now known.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(200, { id: orgAId });
    // Actual budget check.
    tokenSvcAdminNock()
      .post(`/v1/admin/organizations/${orgAId}/budget/check`)
      .reply(200, {
        canProceed: true,
        warningTriggered: false,
        blockedBy: null,
        currency: 'USD',
        estimatedCostCents: '0',
        remaining: { day: null, week: null, month: null, year: '10000000' },
      });
    const res = await request(httpServer(app)).post(`/organizations/${orgAId}/token-svc/budget/check`).set('Authorization', `Bearer ${memberA.accessToken}`).send({ llm: 'anthropic', model: 'claude-sonnet-4-6' }).expect(200);
    expect(jsonBody<BudgetVerdictDTO>(res).canProceed).toBe(true);
  });

  it('returns 403 when org is unknown and lazy provision still leaves it unknown', async () => {
    // First verify: unknown.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(404, { code: 'ORG_NOT_FOUND' });
    // Lazy provision: POST succeeds, PUT succeeds (no-throw guarantee).
    tokenSvcAdminNock().post(`/v1/admin/organizations`).reply(500, 'upstream broken');
    // Re-verify: still unknown.
    tokenSvcAdminNock().get(`/v1/admin/organizations/${orgAId}`).reply(404, { code: 'ORG_NOT_FOUND' });
    await request(httpServer(app)).post(`/organizations/${orgAId}/token-svc/budget/check`).set('Authorization', `Bearer ${memberA.accessToken}`).send({ llm: 'anthropic', model: 'claude-sonnet-4-6' }).expect(403);
  });

  it('cross-org isolation: org B member cannot call /organizations/:orgAId/token-svc/* routes', async () => {
    // Bootstrap org B + a member whose JWT is scoped to org B.
    const orgBFixture = await seedOrgAndFlow(ds);
    const orgBId = orgBFixture.org.organizationId;
    const memberB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);

    try {
      // Member B uses org A's path — the PermissionsRESTGuard evaluates
      // :orgId in the route against the user's org-scoped permissions and must
      // reject with 403.
      await request(httpServer(app))
        .post(`/organizations/${orgAId}/token-svc/budget/check`)
        .set('Authorization', `Bearer ${memberB.accessToken}`)
        .send({ llm: 'anthropic', model: 'claude-sonnet-4-6' })
        .expect(403);
    } finally {
      await deleteBootstrappedUser(ds, memberB);
      await deleteSeededOrg(ds, orgBId).catch(() => { /* best-effort */ });
    }
  });
});
