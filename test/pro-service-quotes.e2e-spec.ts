import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, ProServiceQuote, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures';

/**
 * Pro-Service Quotes e2e — P1 coverage.
 *
 * Covers:
 *  1. RBAC: actor without PRO_SERVICE_QUOTE_SUBMIT gets 403 on POST
 *  2. Happy path: submit → list → get → second submit 409 → close → resubmit OK
 *  3. Cross-org 404: orgA user fetches orgB quote → 404 (not 403)
 */
describe('Pro-Service Quotes (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  // Org A actors
  let orgAId: string;
  let submitterA: BootstrappedUser; // PRO_SERVICE_QUOTE_SUBMIT + VIEW
  let noPermUserA: BootstrappedUser; // no permissions

  // Org B actors
  let orgBId: string;
  let submitterB: BootstrappedUser; // PRO_SERVICE_QUOTE_SUBMIT + VIEW

  // Flow IDs seeded per org
  let flowAId: string;
  let flowBId: string;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixtureA = await seedOrgAndFlow(ds);
    const fixtureB = await seedOrgAndFlow(ds);

    orgAId = fixtureA.org.organizationId;
    orgBId = fixtureB.org.organizationId;
    flowAId = fixtureA.flow.flowId;
    flowBId = fixtureB.flow.flowId;

    // Bootstrap submitterA with SUBMIT + VIEW (ADMIN role grants these)
    submitterA = await bootstrapTestUser(
      ds,
      orgAId,
      jwt,
      [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW],
      RoleENUM.ADMIN,
    );

    // Bootstrap noPermUserA with no permissions (empty array)
    noPermUserA = await bootstrapTestUser(ds, orgAId, jwt, [], RoleENUM.VIEWER);

    submitterB = await bootstrapTestUser(
      ds,
      orgBId,
      jwt,
      [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW],
      RoleENUM.ADMIN,
    );
  });

  afterAll(async () => {
    // Delete quotes before org teardown (FK: pro_service_quotes.organizationId → organizations)
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgAId });
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgBId });

    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);

    await deleteBootstrappedUser(ds, submitterA);
    await deleteBootstrappedUser(ds, noPermUserA);
    await deleteBootstrappedUser(ds, submitterB);

    await app.close();
  });

  // ---------------------------------------------------------------------------
  // 1. RBAC guard — 403 for actor without SUBMIT permission
  // ---------------------------------------------------------------------------

  it('rejects submit when actor lacks PRO_SERVICE_QUOTE_SUBMIT', async () => {
    const res = await request(app.getHttpServer())
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${noPermUserA.accessToken}`)
      .send({ minutesLow: 1, minutesHigh: 2, headlineSummary: 'h', narrative: 'n' });

    expect(res.status).toBe(403);
  });

  // ---------------------------------------------------------------------------
  // 2. Happy path: submit → list → 409 on second submit → close → resubmit OK
  // ---------------------------------------------------------------------------

  it('happy path: submit → list → 409 on second submit → close → resubmit OK', async () => {
    // ---- submit ----
    const submitRes = await request(app.getHttpServer())
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ minutesLow: 30, minutesHigh: 60, headlineSummary: 'Migrate to TS', narrative: 'Full migration required.' });

    expect(submitRes.status).toBe(201);
    const quoteId: string = submitRes.body.id;
    expect(typeof quoteId).toBe('string');
    expect(submitRes.body.status).toBe('OPEN');

    // ---- list contains the quote ----
    const listRes = await request(app.getHttpServer())
      .get(`/organizations/${orgAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(listRes.status).toBe(200);
    expect(Array.isArray(listRes.body.items)).toBe(true);
    expect((listRes.body.items as Array<{ id: string }>).map((q) => q.id)).toContain(quoteId);

    // ---- get by id ----
    const getRes = await request(app.getHttpServer())
      .get(`/organizations/${orgAId}/pro-service-quotes/${quoteId}`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(getRes.status).toBe(200);
    expect(getRes.body.id).toBe(quoteId);

    // ---- second submit on same flow → 409 ----
    const secondRes = await request(app.getHttpServer())
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ minutesLow: 1, minutesHigh: 2, headlineSummary: 'h', narrative: 'n' });

    expect(secondRes.status).toBe(409);
    expect(secondRes.body).toMatchObject({ code: 'ps_request_active' });

    // ---- close (PATCH status=CLOSED) → requester close → REJECTED_BY_REQUESTER ----
    const closeRes = await request(app.getHttpServer())
      .patch(`/organizations/${orgAId}/pro-service-quotes/${quoteId}`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ status: 'CLOSED' });

    expect(closeRes.status).toBe(200);
    expect(closeRes.body.status).toBe('CLOSED');
    expect(closeRes.body.closeReason).toBe('REJECTED_BY_REQUESTER');

    // ---- resubmit on same flow after close → 201 ----
    const resubmitRes = await request(app.getHttpServer())
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ minutesLow: 10, minutesHigh: 20, headlineSummary: 'Retry', narrative: 'Second attempt.' });

    expect(resubmitRes.status).toBe(201);
    expect(resubmitRes.body.status).toBe('OPEN');
  });

  // ---------------------------------------------------------------------------
  // 3. Cross-org 404 — org A cannot see org B's quotes (spec §3 invariant 9)
  // ---------------------------------------------------------------------------

  it('returns 404 when org-A user fetches a quote that belongs to org-B', async () => {
    // orgB submitter creates a quote
    const createRes = await request(app.getHttpServer())
      .post(`/organizations/${orgBId}/flows/${flowBId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterB.accessToken}`)
      .send({ minutesLow: 5, minutesHigh: 10, headlineSummary: 'Org B quote', narrative: 'Belongs to org B.' });

    expect(createRes.status).toBe(201);
    const orgBQuoteId: string = createRes.body.id;

    // orgA submitter tries to fetch it via orgA's namespace
    const fetchRes = await request(app.getHttpServer())
      .get(`/organizations/${orgAId}/pro-service-quotes/${orgBQuoteId}`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(fetchRes.status).toBe(404);
  });
});
