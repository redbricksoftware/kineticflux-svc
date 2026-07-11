import type { IncomingMessage, ServerResponse } from 'node:http';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { Notification } from '@kineticflux/shared-dto/notification/notification.entity';
import { NotificationTypeENUM } from '@kineticflux/shared-dto/enums/notificationType.enum';
import { AppModule } from '../src/app.module.js';
import { MailService } from '../src/mail/mail.service.js';
import { httpServer, internalHmacHeaders, jsonBody } from './helpers/http.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';
import { prodValidationPipe } from './helpers/validationPipe.js';

const NOTIFY_TOKEN = 'e2e-notify-internal-token-secret-for-testing';
const PATH = '/internal/notifications/billing-event';

describe('POST /internal/notifications/billing-event (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let mailSend: jest.Mock;

  let org: SeededFixture;
  let budgetManager: BootstrappedUser; // ADMIN role — holds ORG_BUDGET_MANAGE at the DB level
  let otherOrg: SeededFixture;
  let otherOrgUser: BootstrappedUser; // real user, but a member of otherOrg, NOT org

  beforeAll(async () => {
    process.env['NOTIFY_INTERNAL_TOKEN'] = NOTIFY_TOKEN;
    process.env['SVC_INTERNAL_TOKEN'] = 'e2e-svc-internal-token-DIFFERENT-secret';

    mailSend = jest.fn().mockResolvedValue(undefined);
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(MailService)
      .useValue({ send: mailSend })
      .compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(prodValidationPipe());
    // Install rawBody capture so NotifyInternalGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();
    ds = moduleRef.get(DataSource);

    org = await seedOrgAndFlow(ds);
    budgetManager = await bootstrapTestUser(ds, org.org.organizationId, moduleRef.get(JwtService));
    otherOrg = await seedOrgAndFlow(ds);
    otherOrgUser = await bootstrapTestUser(ds, otherOrg.org.organizationId, moduleRef.get(JwtService));
  }, 60_000);

  afterEach(() => {
    mailSend.mockClear();
  });

  afterAll(async () => {
    await ds.getRepository(Notification).delete({ organizationId: org.org.organizationId });
    await deleteBootstrappedUser(ds, budgetManager);
    await deleteBootstrappedUser(ds, otherOrgUser);
    await deleteSeededOrg(ds, org.org.organizationId).catch(() => {
      /* best-effort */
    });
    await deleteSeededOrg(ds, otherOrg.org.organizationId).catch(() => {
      /* best-effort */
    });
    await app?.close();
  });

  function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      organizationId: org.org.organizationId,
      type: NotificationTypeENUM.CREDIT_THRESHOLD,
      title: 'Flux credits below 20%',
      body: 'Your organization has used 82% of its monthly Flux credit allotment.',
      ...overrides,
    };
  }

  describe('auth', () => {
    it('401 without a bearer token', async () => {
      await request(httpServer(app)).post(PATH).send(body()).expect(401);
    });

    it('401 with a valid bearer but no HMAC headers', async () => {
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).send(body()).expect(401);
    });

    it('401 when the HMAC signature is wrong', async () => {
      const reqBody = body();
      const headers = internalHmacHeaders('wrong-secret-entirely', 'POST', PATH, reqBody);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(401);
    });

    it('401 when the timestamp is expired', async () => {
      const reqBody = body();
      const staleTs = String(Math.floor(Date.now() / 1000) - 60); // > 30s max age
      const nonce = randomBytes(16).toString('hex');
      const bodyHash = createHash('sha256').update(JSON.stringify(reqBody)).digest('hex');
      const sig = createHmac('sha256', NOTIFY_TOKEN).update(`POST\n${PATH}\n${staleTs}\n${nonce}\n${bodyHash}`).digest('hex');
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set({ 'x-internal-timestamp': staleTs, 'x-internal-nonce': nonce, 'x-internal-sig-version': '2', 'x-internal-signature': sig }).send(reqBody).expect(401);
    });

    it('401 on a replayed nonce (same nonce reused within the window)', async () => {
      const reqBody = body();
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(201);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(401);
    });

    it('401 when a request is correctly signed with SVC_INTERNAL_TOKEN instead of NOTIFY_INTERNAL_TOKEN (the two internal channels do not cross-authenticate)', async () => {
      const svcInternalToken = process.env['SVC_INTERNAL_TOKEN'] as string;
      const reqBody = body();
      // Validly signed under the OTHER guard's secret — proves NotifyInternalGuard
      // rejects it rather than falling back to any-configured-secret matching.
      const headers = internalHmacHeaders(svcInternalToken, 'POST', PATH, reqBody);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${svcInternalToken}`).set(headers).send(reqBody).expect(401);
    });
  });

  describe('fan-out', () => {
    it('201 with a valid signed request; creates an in-app row for the default recipient (org ORG_BUDGET_MANAGE holder) when recipientUserIds is omitted', async () => {
      const reqBody = body({ title: 'default-recipient-case' });
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      const res = await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(201);
      const resBody = jsonBody<{ created: number }>(res);
      expect(resBody.created).toBeGreaterThanOrEqual(1);

      const row = await ds.getRepository(Notification).findOne({ where: { organizationId: org.org.organizationId, userId: budgetManager.user.userId, title: 'default-recipient-case' } });
      expect(row).not.toBeNull();
      expect(row?.type).toBe(NotificationTypeENUM.CREDIT_THRESHOLD);
    });

    it('201 with explicit recipientUserIds creates a row for exactly that user', async () => {
      const reqBody = body({ title: 'explicit-recipient-case', recipientUserIds: [budgetManager.user.userId] });
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      const res = await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(201);
      expect(jsonBody<{ created: number }>(res).created).toBe(1);

      const row = await ds.getRepository(Notification).findOne({ where: { organizationId: org.org.organizationId, userId: budgetManager.user.userId, title: 'explicit-recipient-case' } });
      expect(row).not.toBeNull();
    });

    it('does not email the resolved recipient by default (no NotificationPreferences row ⇒ opt-out default)', async () => {
      const reqBody = body({ title: 'no-email-default-case', recipientUserIds: [budgetManager.user.userId] });
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(201);
      expect(mailSend).not.toHaveBeenCalled();
    });

    it('emails explicit emailRecipients regardless of any resolved-user preference', async () => {
      const reqBody = body({ title: 'explicit-email-case', recipientUserIds: [], emailRecipients: ['ops-explicit@example.com'] });
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(201);
      expect(mailSend).toHaveBeenCalledWith(expect.objectContaining({ to: 'ops-explicit@example.com' }));
    });

    it('drops an explicit recipientUserIds entry that is a real user but NOT a member of dto.organizationId (defense-in-depth org-scoping) — no row, no email for them — while the valid member in the same list is still served', async () => {
      const reqBody = body({ title: 'cross-org-recipient-case', recipientUserIds: [budgetManager.user.userId, otherOrgUser.user.userId], emailRecipients: [] });
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      const res = await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(201);
      // Only the valid member counts — the non-member is silently dropped, not 4xx'd.
      expect(jsonBody<{ created: number }>(res).created).toBe(1);

      const validRow = await ds.getRepository(Notification).findOne({ where: { organizationId: org.org.organizationId, userId: budgetManager.user.userId, title: 'cross-org-recipient-case' } });
      expect(validRow).not.toBeNull();

      const droppedRow = await ds.getRepository(Notification).findOne({ where: { organizationId: org.org.organizationId, userId: otherOrgUser.user.userId, title: 'cross-org-recipient-case' } });
      expect(droppedRow).toBeNull();
    });

    it('400 when the body fails BillingEventDTO validation (missing required fields)', async () => {
      const reqBody = { organizationId: org.org.organizationId }; // missing type/title/body
      const headers = internalHmacHeaders(NOTIFY_TOKEN, 'POST', PATH, reqBody);
      await request(httpServer(app)).post(PATH).set('Authorization', `Bearer ${NOTIFY_TOKEN}`).set(headers).send(reqBody).expect(400);
    });
  });
});
