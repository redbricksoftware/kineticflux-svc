import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { getOptionsToken } from '@nestjs/throttler';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, ProServiceQuote, ProServiceQuoteSettings, QuoteStatusENUM, Role, RoleENUM, RoleMembership } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { ThrottlerRedisStorage } from '../src/shared/throttlerRedisStorage.js';
import { encryptSecret } from '../src/pro-service-quote/utils/encrypt-secret.js';
import { ProServiceQuoteService } from '../src/pro-service-quote/services/pro-service-quote.service.js';
import { WebhookService } from '../src/pro-service-quote/services/webhook.service.js';
import { bootstrapTestUser, bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { jsonBody, httpServer } from './helpers/http.js';

/**
 * Pro-Service Quotes e2e — P1 + P2 coverage.
 *
 * Covers:
 *  1. RBAC: actor without PRO_SERVICE_QUOTE_SUBMIT gets 403 on POST
 *  2. Happy path: submit → list → get → second submit 409 → close → resubmit OK
 *  3. Cross-org 404: orgA user fetches orgB quote → 404 (not 403)
 *  4. (P2) Admin transitions: IN_PROGRESS → CLOSED
 *  5. (P2) Webhook redaction: orgNotes never appear in delivered payload
 */
describe('Pro-Service Quotes (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let webhookSvc: WebhookService;

  let requestLimit = false;

  // Org A actors
  let orgAId: string;
  let submitterA: BootstrappedUser; // PRO_SERVICE_QUOTE_SUBMIT + VIEW
  let noPermUserA: BootstrappedUser; // no permissions

  // Org B actors
  let orgBId: string;
  let submitterB: BootstrappedUser; // PRO_SERVICE_QUOTE_SUBMIT + VIEW

  // Platform admin (PRO_SERVICE_QUOTE_ADMIN, org-agnostic)
  let platformAdmin: BootstrappedUser;
  /** DB-backed platform-level RoleMembership required by PlatformAdminGuard. */
  let platformMembership: RoleMembership;

  // Flow IDs seeded per org
  let flowAId: string;
  let flowBId: string;

  // Org C for webhook + admin tests (isolated so happy-path tests don't stomp flags)
  let orgCId: string;
  let flowCId: string;
  let submitterC: BootstrappedUser;

  // Org D — roulette proservicequ-1-1/1-3 fixtures. Isolated because the
  // concurrent-submit race leaves a quote OPEN on its flow.
  let orgDId: string;
  let flowDId: string;
  let submitterD: BootstrappedUser;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    })
      // As in AppModule, which has no request limit under NODE_ENV=test: here one test switches it on.
      .overrideProvider(getOptionsToken())
      .useFactory({
        inject: [ThrottlerRedisStorage],
        factory: (storage: ThrottlerRedisStorage) => ({ throttlers: [{ ttl: 60_000, limit: 300 }], storage, skipIf: () => !requestLimit }),
      })
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    webhookSvc = module.get(WebhookService);

    const fixtureA = await seedOrgAndFlow(ds);
    const fixtureB = await seedOrgAndFlow(ds);

    orgAId = fixtureA.org.organizationId;
    orgBId = fixtureB.org.organizationId;
    flowAId = fixtureA.flow.flowId;
    flowBId = fixtureB.flow.flowId;

    // Bootstrap submitterA with SUBMIT + VIEW (ADMIN role grants these)
    submitterA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW], RoleENUM.ADMIN);

    // Bootstrap noPermUserA with no permissions (empty array)
    noPermUserA = await bootstrapTestUser(ds, orgAId, jwt, [], RoleENUM.VIEWER);

    submitterB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW], RoleENUM.ADMIN);

    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PRO_SERVICE_QUOTE_ADMIN]);
    // svc-29-F5: ProServiceQuoteAdminController layers PlatformAdminGuard as
    // defense-in-depth on top of PermissionsRESTGuard. That guard does its own
    // DB lookup for a platform-level RoleMembership — bootstrapPlatformUser's
    // JWT-only fixture doesn't create one, so it must be seeded explicitly
    // (mirrors platform-search.e2e-spec.ts).
    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    const fixtureC = await seedOrgAndFlow(ds);
    orgCId = fixtureC.org.organizationId;
    flowCId = fixtureC.flow.flowId;
    submitterC = await bootstrapTestUser(ds, orgCId, jwt, [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW], RoleENUM.ADMIN);

    const fixtureD = await seedOrgAndFlow(ds);
    orgDId = fixtureD.org.organizationId;
    flowDId = fixtureD.flow.flowId;
    submitterD = await bootstrapTestUser(ds, orgDId, jwt, [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    // Delete quotes before org teardown (FK: pro_service_quotes.organizationId → organizations)
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgAId });
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgBId });
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgCId });
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgDId });

    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await deleteSeededOrg(ds, orgCId);
    await deleteSeededOrg(ds, orgDId);

    await deleteBootstrappedUser(ds, submitterA);
    await deleteBootstrappedUser(ds, noPermUserA);
    await deleteBootstrappedUser(ds, submitterB);
    await deleteBootstrappedUser(ds, submitterC);
    await deleteBootstrappedUser(ds, submitterD);
    // Explicit RoleMembership cleanup BEFORE the user delete — deleteBootstrappedUser
    // only knows about b.roleMembershipId (empty for bootstrapPlatformUser fixtures).
    if (platformMembership) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    }
    await deleteBootstrappedUser(ds, platformAdmin);

    // Reset webhook singleton settings to a clean state so re-runs are idempotent
    await ds.getRepository(ProServiceQuoteSettings).update('singleton', { webhookUrl: null, webhookSecretEncrypted: null });

    await app.close();
  });

  // ---------------------------------------------------------------------------
  // 1. RBAC guard — 403 for actor without SUBMIT permission
  // ---------------------------------------------------------------------------

  it('rejects submit when actor lacks PRO_SERVICE_QUOTE_SUBMIT', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`).set('Authorization', `Bearer ${noPermUserA.accessToken}`).send({ minutesLow: 1, minutesHigh: 2, headlineSummary: 'h', narrative: 'n' });

    expect(res.status).toBe(403);
  });

  // ---------------------------------------------------------------------------
  // 2. Happy path: submit → list → 409 on second submit → close → resubmit OK
  // ---------------------------------------------------------------------------

  it('happy path: submit → list → 409 on second submit → close → resubmit OK', async () => {
    // ---- submit ----
    const submitRes = await request(httpServer(app))
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ minutesLow: 30, minutesHigh: 60, headlineSummary: 'Migrate to TS', narrative: 'Full migration required.' });

    expect(submitRes.status).toBe(201);
    const quoteId: string = jsonBody<{ id: string }>(submitRes).id;
    expect(typeof quoteId).toBe('string');
    expect(jsonBody<{ status: string }>(submitRes).status).toBe('OPEN');

    // ---- list contains the quote ----
    const listRes = await request(httpServer(app)).get(`/organizations/${orgAId}/pro-service-quotes`).set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(listRes.status).toBe(200);
    const listBody = jsonBody<{ items: Array<{ id: string }> }>(listRes);
    expect(Array.isArray(listBody.items)).toBe(true);
    expect(listBody.items.map((q) => q.id)).toContain(quoteId);

    // ---- get by id ----
    const getRes = await request(httpServer(app)).get(`/organizations/${orgAId}/pro-service-quotes/${quoteId}`).set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(getRes.status).toBe(200);
    expect(jsonBody<{ id: string }>(getRes).id).toBe(quoteId);

    // ---- second submit on same flow → 409 ----
    const secondRes = await request(httpServer(app))
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ minutesLow: 1, minutesHigh: 2, headlineSummary: 'h', narrative: 'n' });

    expect(secondRes.status).toBe(409);
    expect(jsonBody<{ code: string }>(secondRes)).toMatchObject({ code: 'ps_request_active' });

    // ---- close (PATCH status=CLOSED) → requester close → REJECTED_BY_REQUESTER ----
    const closeRes = await request(httpServer(app)).patch(`/organizations/${orgAId}/pro-service-quotes/${quoteId}`).set('Authorization', `Bearer ${submitterA.accessToken}`).send({ status: 'CLOSED' });

    expect(closeRes.status).toBe(200);
    const closeBody = jsonBody<{ status: string; closeReason: string }>(closeRes);
    expect(closeBody.status).toBe('CLOSED');
    expect(closeBody.closeReason).toBe('REJECTED_BY_REQUESTER');

    // ---- resubmit on same flow after close → 201 ----
    const resubmitRes = await request(httpServer(app))
      .post(`/organizations/${orgAId}/flows/${flowAId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterA.accessToken}`)
      .send({ minutesLow: 10, minutesHigh: 20, headlineSummary: 'Retry', narrative: 'Second attempt.' });

    expect(resubmitRes.status).toBe(201);
    expect(jsonBody<{ status: string }>(resubmitRes).status).toBe('OPEN');
  });

  // ---------------------------------------------------------------------------
  // 3. Cross-org 404 — org A cannot see org B's quotes (spec §3 invariant 9)
  // ---------------------------------------------------------------------------

  it('returns 404 when org-A user fetches a quote that belongs to org-B', async () => {
    // orgB submitter creates a quote
    const createRes = await request(httpServer(app))
      .post(`/organizations/${orgBId}/flows/${flowBId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterB.accessToken}`)
      .send({ minutesLow: 5, minutesHigh: 10, headlineSummary: 'Org B quote', narrative: 'Belongs to org B.' });

    expect(createRes.status).toBe(201);
    const orgBQuoteId: string = jsonBody<{ id: string }>(createRes).id;

    // orgA submitter tries to fetch it via orgA's namespace
    const fetchRes = await request(httpServer(app)).get(`/organizations/${orgAId}/pro-service-quotes/${orgBQuoteId}`).set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(fetchRes.status).toBe(404);
  });

  // ---------------------------------------------------------------------------
  // 4. (P2) Admin transitions: submit → IN_PROGRESS → CLOSED
  // ---------------------------------------------------------------------------

  it('admin can mark in_progress then close a quote', async () => {
    // orgC submitter creates a quote
    const submitRes = await request(httpServer(app))
      .post(`/organizations/${orgCId}/flows/${flowCId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterC.accessToken}`)
      .send({ minutesLow: 10, minutesHigh: 20, headlineSummary: 'Admin test quote', narrative: 'Admin transition test.' });

    expect(submitRes.status).toBe(201);
    const quoteId: string = jsonBody<{ id: string }>(submitRes).id;

    // Admin marks IN_PROGRESS
    const inProgRes = await request(httpServer(app)).patch(`/admin/pro-service-quotes/${quoteId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ status: 'IN_PROGRESS' });

    expect(inProgRes.status).toBe(200);
    const inProgBody = jsonBody<{ status: string; assignedAdminUserId: string | null }>(inProgRes);
    expect(inProgBody.status).toBe('IN_PROGRESS');
    expect(inProgBody.assignedAdminUserId).not.toBeNull();

    // Admin closes
    const closedRes = await request(httpServer(app)).patch(`/admin/pro-service-quotes/${quoteId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ status: 'CLOSED', closeReason: 'RESOLVED' });

    expect(closedRes.status).toBe(200);
    const closedBody = jsonBody<{ status: string; closeReason: string }>(closedRes);
    expect(closedBody.status).toBe('CLOSED');
    expect(closedBody.closeReason).toBe('RESOLVED');
  });

  // ---------------------------------------------------------------------------
  // 5. (P2) Webhook redaction — orgNotes never appear in delivered payload
  // ---------------------------------------------------------------------------

  it('a change of the notes leaves alone a close that comes in between (svc-089-01)', async () => {
    const service = app.get(ProServiceQuoteService, { strict: false });
    const actorUserId = submitterD.user.userId;
    const quote = await service.submit({ organizationId: orgDId, flowId: flowDId, requesterUserId: actorUserId, body: { minutesLow: 1, minutesHigh: 2, headlineSummary: 'h', narrative: 'n' } });
    const patch = (body: object) => service.patchOrg({ organizationId: orgDId, quoteId: quote.id, actorUserId, actorIsRequester: true, body: body });
    const { dataSource } = service as unknown as { dataSource: DataSource };
    const transaction = dataSource.transaction.bind(dataSource) as (...args: unknown[]) => Promise<unknown>;
    // The other request ends after this one has read the quote and before it writes.
    const spy = jest.spyOn(dataSource, 'transaction').mockImplementationOnce(async (...args: unknown[]) => {
      await patch({ status: QuoteStatusENUM.CLOSED });
      return transaction(...args);
    });
    try {
      const saved = await patch({ orgNotes: 'late note' });
      expect(saved).toMatchObject({ status: QuoteStatusENUM.CLOSED, orgNotes: 'late note' });
      const row = await ds.getRepository(ProServiceQuote).findOneByOrFail({ id: quote.id });
      expect(row).toMatchObject({ status: QuoteStatusENUM.CLOSED, orgNotes: 'late note', closedByUserId: actorUserId });
      expect(row.closedAt).not.toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses more than 20 previews in a minute, each of which may cost a draft of the LLM (svc-089-03)', async () => {
    const statuses: number[] = [];
    requestLimit = true;
    for (let i = 0; i < 22; i++) {
      const res = await request(httpServer(app)).post(`/organizations/${orgDId}/flows/${flowDId}/pro-service-quotes/preview`).set('Authorization', `Bearer ${submitterD.accessToken}`);
      statuses.push(res.status);
    }
    requestLimit = false;
    expect(statuses.slice(0, 20)).toEqual(Array(20).fill(201));
    expect(statuses.slice(20)).toEqual([429, 429]);
  });

  it('webhook payload never contains orgNotes or secret value', async () => {
    // Spy on buildPayload to capture what the service WOULD send, without making
    // a real outbound HTTP call. Using the local spy avoids the assertPublicUrlAsync
    // SSRF guard that correctly blocks http://127.0.0.1 (loopback) in test.
    const buildSpy = jest.spyOn(webhookSvc, 'buildPayload');

    // Set webhook URL + encrypted secret in DB so the delivery path is exercised
    // (the spy fires inside deliver() after the SSRF check would block loopback).
    // A real URL isn't needed here because we're asserting payload shape, not delivery.
    // Use the spy approach: buildPayload is called synchronously before the HTTP send.
    const key = process.env.PRO_SERVICE_WEBHOOK_KEY!;
    const encrypted = encryptSecret('topsecret', key);
    await ds.getRepository(ProServiceQuoteSettings).update('singleton', {
      webhookUrl: 'https://hooks.example.com/pro-service-quotes',
      webhookSecretEncrypted: encrypted,
    });

    // Submit a quote with orgNotes containing sensitive text
    const submitRes = await request(httpServer(app))
      .post(`/organizations/${orgCId}/flows/${flowCId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterC.accessToken}`)
      .send({ minutesLow: 5, minutesHigh: 10, headlineSummary: 'Webhook test', narrative: 'Check redaction.', orgNotes: 'SECRET' });

    expect(submitRes.status).toBe(201);

    // buildPayload is called synchronously inside deliver() — spy should have fired.
    expect(buildSpy).toHaveBeenCalledTimes(1);
    const builtPayload = buildSpy.mock.results[0]?.value as unknown;
    const json = JSON.stringify(builtPayload);
    expect(json).not.toContain('SECRET');
    expect(json).not.toContain('orgNotes');
    expect(json).not.toContain('adminNotes');

    buildSpy.mockRestore();
  });

  // ---------------------------------------------------------------------------
  // 6. proservicequ-1-1 — concurrent submits cannot both create an OPEN quote
  // ---------------------------------------------------------------------------

  it('proservicequ-1-1: two concurrent submits on one flow produce exactly one 201 and one 409', async () => {
    // The pre-check reads the flag from the READ REPLICA outside the write
    // transaction, so both requests used to pass it and both used to INSERT.
    // The conditional `UPDATE ... WHERE proServiceQuoteActive = false` inside
    // the transaction takes the flow row's write lock, so the loser now sees
    // the committed `true` and matches zero rows.
    const submit = () =>
      request(httpServer(app))
        .post(`/organizations/${orgDId}/flows/${flowDId}/pro-service-quotes`)
        .set('Authorization', `Bearer ${submitterD.accessToken}`)
        .send({ minutesLow: 5, minutesHigh: 10, headlineSummary: 'Race', narrative: 'Concurrent submit.' });

    const [first, second] = await Promise.all([submit(), submit()]);
    const statuses = [first.status, second.status].sort((a, b) => a - b);

    expect(statuses).toEqual([201, 409]);
    const loser = first.status === 409 ? first : second;
    expect(jsonBody<{ code: string }>(loser)).toMatchObject({ code: 'ps_request_active' });

    // And the DB agrees: exactly ONE non-CLOSED quote exists for that flow —
    // the invariant `UQ_pro_service_quotes_flow_active` also enforces.
    const open = await ds.getRepository(ProServiceQuote).count({ where: { flowId: flowDId, status: QuoteStatusENUM.OPEN } });
    expect(open).toBe(1);
  });

  // ---------------------------------------------------------------------------
  // 7. proservicequ-1-3 — the persisted estimate is server-computed
  // ---------------------------------------------------------------------------

  it('proservicequ-1-3: submit ignores client-supplied minutes and persists the server aggregate', async () => {
    // Close orgD's racing quote so the flow is free to accept another.
    await request(httpServer(app))
      .patch(`/organizations/${orgDId}/pro-service-quotes/${(await ds.getRepository(ProServiceQuote).findOneOrFail({ where: { flowId: flowDId, status: QuoteStatusENUM.OPEN } })).id}`)
      .set('Authorization', `Bearer ${submitterD.accessToken}`)
      .send({ status: 'CLOSED' });

    // What the server itself thinks this flow costs.
    const previewRes = await request(httpServer(app)).post(`/organizations/${orgDId}/flows/${flowDId}/pro-service-quotes/preview`).set('Authorization', `Bearer ${submitterD.accessToken}`);
    expect(previewRes.status).toBe(201);
    const preview = jsonBody<{ minutesLow: number; minutesHigh: number }>(previewRes);

    // Submit claiming a far smaller effort band than the flow warrants. The
    // DTO's @IsInt() @Min(0) accepts these happily — they are simply ignored.
    const submitRes = await request(httpServer(app))
      .post(`/organizations/${orgDId}/flows/${flowDId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterD.accessToken}`)
      .send({ minutesLow: 1, minutesHigh: 2, headlineSummary: 'Underquoted', narrative: 'Client-supplied minutes must not survive.' });

    expect(submitRes.status).toBe(201);
    const saved = jsonBody<{ id: string; estimatedMinutesLow: number; estimatedMinutesHigh: number }>(submitRes);
    expect(saved.estimatedMinutesLow).toBe(preview.minutesLow);
    expect(saved.estimatedMinutesHigh).toBe(preview.minutesHigh);
    // Negative control: the client's numbers reached neither the response nor the row.
    expect(saved.estimatedMinutesLow).not.toBe(1);
    expect(saved.estimatedMinutesHigh).not.toBe(2);
    const row = await ds.getRepository(ProServiceQuote).findOneOrFail({ where: { id: saved.id } });
    expect(row.estimatedMinutesLow).toBe(preview.minutesLow);
    expect(row.estimatedMinutesHigh).toBe(preview.minutesHigh);
  });

  // ---------------------------------------------------------------------------
  // 8. proservicequ-1-2 — illegal ADMIN transitions are 409, not 500
  // ---------------------------------------------------------------------------

  it('proservicequ-1-2: an illegal admin transition returns 409, not 500', async () => {
    const quote = await ds.getRepository(ProServiceQuote).findOneOrFail({ where: { flowId: flowDId, status: QuoteStatusENUM.OPEN } });

    // Close it through the admin surface (a legal OPEN → CLOSED move).
    const closeRes = await request(httpServer(app)).patch(`/admin/pro-service-quotes/${quote.id}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ status: 'CLOSED', closeReason: 'RESOLVED' });
    expect(closeRes.status).toBe(200);

    // CLOSED is terminal — the state machine allows nothing out of it.
    const illegalRes = await request(httpServer(app)).patch(`/admin/pro-service-quotes/${quote.id}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ status: 'OPEN' });

    expect(illegalRes.status).toBe(409);
    expect(jsonBody<{ message: string }>(illegalRes).message).toContain('illegal_transition');
  });

  // ---------------------------------------------------------------------------
  // 9. proservicequ-1-4 — malformed list query params 400, they do not 500
  // ---------------------------------------------------------------------------

  it('proservicequ-1-4: a bogus ?status= on the org list route is 400, not a Postgres enum 500', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${orgAId}/pro-service-quotes?status=NOT_A_STATUS`).set('Authorization', `Bearer ${submitterA.accessToken}`);

    expect(res.status).toBe(400);
  });

  it('proservicequ-1-4: a bogus ?status= on the admin list route is 400, not a Postgres enum 500', async () => {
    const res = await request(httpServer(app)).get('/admin/pro-service-quotes?status=NOT_A_STATUS').set('Authorization', `Bearer ${platformAdmin.accessToken}`);

    expect(res.status).toBe(400);
  });

  it('proservicequ-1-4: a non-uuid ?orgId= on the admin list route is 400 (same class, one argument over)', async () => {
    const res = await request(httpServer(app)).get('/admin/pro-service-quotes?orgId=not-a-uuid').set('Authorization', `Bearer ${platformAdmin.accessToken}`);

    expect(res.status).toBe(400);
  });

  it('proservicequ-1-4: negative controls — a VALID status filters, and an ABSENT status still lists everything', async () => {
    const filtered = await request(httpServer(app)).get(`/organizations/${orgAId}/pro-service-quotes?status=OPEN`).set('Authorization', `Bearer ${submitterA.accessToken}`);
    expect(filtered.status).toBe(200);
    expect(jsonBody<{ items: Array<{ status: string }> }>(filtered).items.every((q) => q.status === 'OPEN')).toBe(true);

    const unfiltered = await request(httpServer(app)).get(`/organizations/${orgAId}/pro-service-quotes`).set('Authorization', `Bearer ${submitterA.accessToken}`);
    expect(unfiltered.status).toBe(200);
    // orgA closed one quote and opened another in the happy-path test, so an
    // unfiltered listing must be strictly larger than the OPEN-only one —
    // proving `optional: true` really did skip the predicate rather than
    // silently filtering on undefined.
    expect(jsonBody<{ items: unknown[] }>(unfiltered).items.length).toBeGreaterThan(jsonBody<{ items: unknown[] }>(filtered).items.length);
  });

  // ---------------------------------------------------------------------------
  // 10. proservicequ-1-1 — the partial unique index actually exists
  // ---------------------------------------------------------------------------

  it('proservicequ-1-1: UQ_pro_service_quotes_flow_active exists as a partial unique index', async () => {
    const rows = await ds.query<Array<{ indexdef: string }>>(`SELECT indexdef FROM pg_indexes WHERE tablename = 'pro_service_quotes' AND indexname = 'UQ_pro_service_quotes_flow_active'`);

    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toContain('UNIQUE');
    expect(rows[0].indexdef).toContain('flowId');
    // Only non-terminal statuses participate — a CLOSED quote must not block a
    // resubmit on the same flow.
    expect(rows[0].indexdef).toMatch(/WHERE .*status.* <> .*CLOSED/);
  });
});
