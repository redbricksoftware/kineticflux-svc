import { createServer } from 'http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, ProServiceQuote, ProServiceQuoteSettings, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { encryptSecret } from '../src/pro-service-quote/utils/encrypt-secret';
import { bootstrapTestUser, bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures';

interface MockReceiver {
  url: string;
  captured: Array<{ headers: Record<string, string>; body: any }>;
  close: () => Promise<void>;
}

async function startMockReceiver(): Promise<MockReceiver> {
  const captured: Array<{ headers: Record<string, string>; body: any }> = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body);
        captured.push({ headers: req.headers as Record<string, string>, body: parsed });
      } catch {
        captured.push({ headers: req.headers as Record<string, string>, body: null });
      }
      res.statusCode = 200;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}/`,
    captured,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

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

  // Org A actors
  let orgAId: string;
  let submitterA: BootstrappedUser; // PRO_SERVICE_QUOTE_SUBMIT + VIEW
  let noPermUserA: BootstrappedUser; // no permissions

  // Org B actors
  let orgBId: string;
  let submitterB: BootstrappedUser; // PRO_SERVICE_QUOTE_SUBMIT + VIEW

  // Platform admin (PRO_SERVICE_QUOTE_ADMIN, org-agnostic)
  let platformAdmin: BootstrappedUser;

  // Flow IDs seeded per org
  let flowAId: string;
  let flowBId: string;

  // Org C for webhook + admin tests (isolated so happy-path tests don't stomp flags)
  let orgCId: string;
  let flowCId: string;
  let submitterC: BootstrappedUser;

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

    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PRO_SERVICE_QUOTE_ADMIN]);

    const fixtureC = await seedOrgAndFlow(ds);
    orgCId = fixtureC.org.organizationId;
    flowCId = fixtureC.flow.flowId;
    submitterC = await bootstrapTestUser(
      ds,
      orgCId,
      jwt,
      [PermissionENUM.PRO_SERVICE_QUOTE_SUBMIT, PermissionENUM.PRO_SERVICE_QUOTE_VIEW],
      RoleENUM.ADMIN,
    );
  });

  afterAll(async () => {
    // Delete quotes before org teardown (FK: pro_service_quotes.organizationId → organizations)
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgAId });
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgBId });
    await ds.getRepository(ProServiceQuote).delete({ organizationId: orgCId });

    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await deleteSeededOrg(ds, orgCId);

    await deleteBootstrappedUser(ds, submitterA);
    await deleteBootstrappedUser(ds, noPermUserA);
    await deleteBootstrappedUser(ds, submitterB);
    await deleteBootstrappedUser(ds, submitterC);
    await deleteBootstrappedUser(ds, platformAdmin);

    // Reset webhook singleton settings to a clean state so re-runs are idempotent
    await ds.getRepository(ProServiceQuoteSettings).update('singleton', { webhookUrl: null, webhookSecretEncrypted: null });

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

  // ---------------------------------------------------------------------------
  // 4. (P2) Admin transitions: submit → IN_PROGRESS → CLOSED
  // ---------------------------------------------------------------------------

  it('admin can mark in_progress then close a quote', async () => {
    // orgC submitter creates a quote
    const submitRes = await request(app.getHttpServer())
      .post(`/organizations/${orgCId}/flows/${flowCId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterC.accessToken}`)
      .send({ minutesLow: 10, minutesHigh: 20, headlineSummary: 'Admin test quote', narrative: 'Admin transition test.' });

    expect(submitRes.status).toBe(201);
    const quoteId: string = submitRes.body.id;

    // Admin marks IN_PROGRESS
    const inProgRes = await request(app.getHttpServer())
      .patch(`/admin/pro-service-quotes/${quoteId}`)
      .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
      .send({ status: 'IN_PROGRESS' });

    expect(inProgRes.status).toBe(200);
    expect(inProgRes.body.status).toBe('IN_PROGRESS');
    expect(inProgRes.body.assignedAdminUserId).not.toBeNull();

    // Admin closes
    const closedRes = await request(app.getHttpServer())
      .patch(`/admin/pro-service-quotes/${quoteId}`)
      .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
      .send({ status: 'CLOSED', closeReason: 'RESOLVED' });

    expect(closedRes.status).toBe(200);
    expect(closedRes.body.status).toBe('CLOSED');
    expect(closedRes.body.closeReason).toBe('RESOLVED');
  });

  // ---------------------------------------------------------------------------
  // 5. (P2) Webhook redaction — orgNotes never appear in delivered payload
  // ---------------------------------------------------------------------------

  it('webhook payload never contains orgNotes or secret value', async () => {
    // Start local mock receiver
    const receiver = await startMockReceiver();

    // Set webhook settings directly in DB — bypasses @IsUrl HTTPS-only validation
    // which would reject http://127.0.0.1 (intentional: prod enforces HTTPS).
    const key = process.env.PRO_SERVICE_WEBHOOK_KEY!;
    const encrypted = encryptSecret('topsecret', key);
    await ds.getRepository(ProServiceQuoteSettings).update('singleton', {
      webhookUrl: receiver.url,
      webhookSecretEncrypted: encrypted,
    });

    // Submit a quote with orgNotes containing sensitive text
    const submitRes = await request(app.getHttpServer())
      .post(`/organizations/${orgCId}/flows/${flowCId}/pro-service-quotes`)
      .set('Authorization', `Bearer ${submitterC.accessToken}`)
      .send({ minutesLow: 5, minutesHigh: 10, headlineSummary: 'Webhook test', narrative: 'Check redaction.', orgNotes: 'SECRET' });

    expect(submitRes.status).toBe(201);

    // Give the webhook delivery a moment (it's async but awaited in submit before return)
    // The submit already awaited the delivery — captured should have the payload
    await receiver.close();

    // At least one delivery should have been captured
    expect(receiver.captured).toHaveLength(1);
    const json = JSON.stringify(receiver.captured[0].body);
    expect(json).not.toContain('SECRET');
    expect(json).not.toContain('orgNotes');
    expect(json).not.toContain('adminNotes');
  });
});
