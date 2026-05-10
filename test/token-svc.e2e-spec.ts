import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Readable } from 'node:stream';
import nock from 'nock';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { GlobalExceptionFilter } from '../src/exception.filter';
import { KFEventEmitterV2 } from '../src/shared/events/ibEventEmitterV2.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock';

/**
 * Token-svc proxy e2e suite — covers admin routes (Batch A).
 * Upstream token-svc is mocked at the axios layer with `nock`.
 */
describe('Token-svc proxy (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgAId: string;
  let platformAdmin: BootstrappedUser; // PLATFORM_ADMIN, organizationId: null
  let memberA: BootstrappedUser;       // FLOW_READ in org A only

  beforeAll(async () => {
    disableUpstreamNet();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    const fixtureA = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;

    // Bootstrap a PLATFORM_ADMIN with a NULL-org membership. The bootstrap
    // helper only mints org-scoped memberships, so reuse it for org-A and
    // patch the membership to organizationId=null below.
    platformAdmin = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.PLATFORM_ADMIN], RoleENUM.PLATFORM_ADMIN);
    // Reissue the access token claiming a platform-level userPermissions entry.
    platformAdmin = {
      ...platformAdmin,
      accessToken: jwt.sign(
        {
          sub: platformAdmin.user.userId,
          username: platformAdmin.user.emailOrUserName,
          tokenVersion: platformAdmin.user.tokenVersion,
          userPermissions: [{ organizationId: null, permissions: [PermissionENUM.PLATFORM_ADMIN] }],
        },
        { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' },
      ),
    };

    memberA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteBootstrappedUser(ds, platformAdmin);
    await deleteBootstrappedUser(ds, memberA);
    await deleteSeededOrg(ds, orgAId);
    await app.close();
  });

  afterEach(() => nock.cleanAll());

  // ─── T10: admin org CRUD ─────────────────────────────────────────────
  describe('admin org CRUD', () => {
    const upstreamRow = {
      id: '11111111-2222-3333-4444-555555555555',
      name: 'Acme',
      emailRecipients: ['ops@acme.com'],
      currency: 'USD',
      isActive: true,
      billingExportDayOfMonth: 1,
      createdAt: '2026-05-09T00:00:00.000Z',
      updatedAt: '2026-05-09T00:00:00.000Z',
    };

    it('POST /admin/token-svc/orgs proxies to upstream and returns 201', async () => {
      tokenSvcAdminNock().post('/v1/admin/organizations', { name: 'Acme' }).reply(201, upstreamRow);
      const res = await request(app.getHttpServer())
        .post('/admin/token-svc/orgs')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: 'Acme' })
        .expect(201);
      expect(res.body.id).toBe(upstreamRow.id);
    });

    it('GET /admin/token-svc/orgs forwards cursor/limit', async () => {
      tokenSvcAdminNock()
        .get('/v1/admin/organizations')
        .query({ cursor: 'c1', limit: '50' })
        .reply(200, { items: [upstreamRow], nextCursor: null });
      const res = await request(app.getHttpServer())
        .get('/admin/token-svc/orgs?cursor=c1&limit=50')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);
      expect(res.body.items[0].id).toBe(upstreamRow.id);
    });

    it('GET /admin/token-svc/orgs/:id forwards 404', async () => {
      tokenSvcAdminNock()
        .get('/v1/admin/organizations/99999999-9999-9999-9999-999999999999')
        .reply(404, { code: 'ORG_NOT_FOUND', message: 'no' });
      await request(app.getHttpServer())
        .get('/admin/token-svc/orgs/99999999-9999-9999-9999-999999999999')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(404);
    });

    it('PATCH /admin/token-svc/orgs/:id returns updated row', async () => {
      tokenSvcAdminNock()
        .patch(`/v1/admin/organizations/${upstreamRow.id}`, { name: 'Acme Inc.' })
        .reply(200, { ...upstreamRow, name: 'Acme Inc.' });
      const res = await request(app.getHttpServer())
        .patch(`/admin/token-svc/orgs/${upstreamRow.id}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: 'Acme Inc.' })
        .expect(200);
      expect(res.body.name).toBe('Acme Inc.');
    });
  });

  // ─── T11: admin api keys ─────────────────────────────────────────────
  describe('admin api keys', () => {
    const orgId = '11111111-2222-3333-4444-555555555555';
    const keyId = '22222222-2222-2222-2222-222222222222';

    it('POST issues a key and returns plaintext', async () => {
      tokenSvcAdminNock()
        .post(`/v1/admin/organizations/${orgId}/api-keys`, { name: 'primary' })
        .reply(201, {
          id: keyId,
          keyPrefix: 'tok_live_AB',
          plaintext: 'tok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
          name: 'primary',
          scope: 'STANDARD',
          createdAt: '2026-05-09T00:00:00Z',
        });
      const res = await request(app.getHttpServer())
        .post(`/admin/token-svc/orgs/${orgId}/api-keys`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: 'primary' })
        .expect(201);
      expect(res.body.plaintext).toMatch(/^tok_live_/);
    });

    it('DELETE revokes a key and returns 204', async () => {
      tokenSvcAdminNock()
        .delete(`/v1/admin/organizations/${orgId}/api-keys/${keyId}`)
        .reply(204);
      await request(app.getHttpServer())
        .delete(`/admin/token-svc/orgs/${orgId}/api-keys/${keyId}`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(204);
    });
  });

  // ─── T12: admin budget + webhooks ────────────────────────────────────
  describe('admin budget + webhooks', () => {
    const orgId = '11111111-2222-3333-4444-555555555555';

    it('PUT budget-config returns the upstream row', async () => {
      const upstream = {
        orgId,
        yearlyWarningCents: '8000000',
        yearlyCutoffCents: '10000000',
        monthlyWarningCents: null,
        monthlyCutoffCents: null,
        weeklyWarningCents: null,
        weeklyCutoffCents: null,
        dailyWarningCents: null,
        dailyCutoffCents: null,
        currency: 'USD',
      };
      tokenSvcAdminNock()
        .put(`/v1/admin/organizations/${orgId}/budget-config`, {
          yearlyWarningCents: '8000000',
          yearlyCutoffCents: '10000000',
        })
        .reply(200, upstream);
      const res = await request(app.getHttpServer())
        .put(`/admin/token-svc/orgs/${orgId}/budget-config`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ yearlyWarningCents: '8000000', yearlyCutoffCents: '10000000' })
        .expect(200);
      expect(res.body.currency).toBe('USD');
    });

    it('PUT webhooks returns the upstream row', async () => {
      const upstream = {
        orgId,
        alertWebhookUrl: 'https://hooks.example.com/alerts',
        alertWebhookConfigured: true,
        billingWebhookUrl: null,
        billingWebhookConfigured: false,
        emailRecipients: ['ops@acme.com'],
        billingExportDayOfMonth: 1,
      };
      tokenSvcAdminNock()
        .put(`/v1/admin/organizations/${orgId}/webhooks`)
        .reply(200, upstream);
      const res = await request(app.getHttpServer())
        .put(`/admin/token-svc/orgs/${orgId}/webhooks`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          alertWebhookUrl: 'https://hooks.example.com/alerts',
          alertWebhookSecret: 'shh',
          emailRecipients: ['ops@acme.com'],
        })
        .expect(200);
      expect(res.body.alertWebhookConfigured).toBe(true);
    });
  });

  // ─── T13: admin catalog mutations ────────────────────────────────────
  describe('admin catalog', () => {
    it('POST /admin/token-svc/catalog/llms creates an LLM', async () => {
      tokenSvcAdminNock()
        .post('/v1/admin/catalog/llms', { slug: 'anthropic', displayName: 'Anthropic' })
        .reply(201, { id: 'L1', slug: 'anthropic', displayName: 'Anthropic' });
      const res = await request(app.getHttpServer())
        .post('/admin/token-svc/catalog/llms')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ slug: 'anthropic', displayName: 'Anthropic' })
        .expect(201);
      expect(res.body.slug).toBe('anthropic');
    });

    it('POST /admin/token-svc/catalog/models creates a model', async () => {
      const llmId = 'aaaaaaaa-bbbb-4ccc-addd-111111111111';
      tokenSvcAdminNock()
        .post('/v1/admin/catalog/models')
        .reply(201, { id: 'aaaaaaaa-bbbb-4ccc-addd-222222222222', llmId, slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isActive: true, retiredAt: null });
      await request(app.getHttpServer())
        .post('/admin/token-svc/catalog/models')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ llmId, slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' })
        .expect(201);
    });

    it('POST /admin/token-svc/catalog/models/:id/prices inserts a price', async () => {
      tokenSvcAdminNock()
        .post('/v1/admin/catalog/models/M1/prices')
        .reply(201, {
          id: 'P1', modelId: 'M1',
          inputMicroCentsPerToken: '300', outputMicroCentsPerToken: '1500',
          cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0',
          currency: 'USD', effectiveFrom: '2026-05-09T00:00:00Z', effectiveTo: null,
        });
      const res = await request(app.getHttpServer())
        .post('/admin/token-svc/catalog/models/M1/prices')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          inputMicroCentsPerToken: '300', outputMicroCentsPerToken: '1500',
          cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0',
        })
        .expect(201);
      expect(res.body.id).toBe('P1');
    });
  });

  // ─── T14: admin billing-export trigger ───────────────────────────────
  describe('admin billing-export trigger', () => {
    const orgId = '11111111-2222-3333-4444-555555555555';

    it('POST proxies and emits the period query', async () => {
      tokenSvcAdminNock()
        .post(`/v1/admin/organizations/${orgId}/billing-export/run`)
        .query({ period: '2026-04' })
        .reply(201, {
          id: 'R1', orgId,
          periodStart: '2026-04-01T00:00:00Z', periodEnd: '2026-05-01T00:00:00Z',
          totalCostCents: '0', currency: 'USD', eventCount: 0,
          status: 'pending', attempts: 0, lastError: null, deliveredAt: null,
          payloadHash: 'sha', createdAt: '2026-05-09T00:00:00Z',
        });
      const res = await request(app.getHttpServer())
        .post(`/admin/token-svc/orgs/${orgId}/billing-export/run?period=2026-04`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(201);
      expect(res.body.id).toBe('R1');
    });

    it('rejects malformed period with 400', async () => {
      await request(app.getHttpServer())
        .post(`/admin/token-svc/orgs/${orgId}/billing-export/run?period=not-a-date`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(400);
    });
  });

  // ─── T15: admin usage history ─────────────────────────────────────────
  describe('admin usage history', () => {
    const orgId = '11111111-2222-3333-4444-555555555555';

    it('GET forwards pagination params', async () => {
      tokenSvcAdminNock()
        .get(`/v1/admin/organizations/${orgId}/usage`)
        .query({ from: '2026-04-01', to: '2026-05-01', cursor: 'c1' })
        .reply(200, { items: [], nextCursor: null });
      await request(app.getHttpServer())
        .get(`/admin/token-svc/orgs/${orgId}/usage?from=2026-04-01&to=2026-05-01&cursor=c1`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);
    });
  });

  // ─── T19: system env ─────────────────────────────────────────────────
  describe('system env', () => {
    it('GET /admin/token-svc/system/env returns config-derived values, no admin key', async () => {
      const res = await request(app.getHttpServer())
        .get('/admin/token-svc/system/env')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);
      expect(res.body.baseUrl).toBe(process.env.TOKEN_SVC_BASE_URL);
      expect(res.body.perOrgKeysEnabled).toBe(false);
      expect(res.body).not.toHaveProperty('adminKey');
    });
  });

  // ─── T20: system admin-keys list ──────────────────────────────────────
  describe('system admin keys', () => {
    it('GET /admin/token-svc/system/admin-keys forwards the scope filter', async () => {
      tokenSvcAdminNock()
        .get('/v1/admin/api-keys')
        .query({ scope: 'ADMIN' })
        .reply(200, [
          { id: 'K1', name: 'platform-admin', keyPrefix: 'admin_AB', lastUsedAt: null, revokedAt: null, createdAt: '2026-05-09T00:00:00Z' },
        ]);
      const res = await request(app.getHttpServer())
        .get('/admin/token-svc/system/admin-keys')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);
      expect(res.body[0].keyPrefix).toMatch(/^admin_/);
      expect(res.body[0]).not.toHaveProperty('plaintext');
    });
  });

  // ─── T21: cross-org billing exports ──────────────────────────────────
  describe('cross-org billing exports', () => {
    it('GET /admin/token-svc/billing-exports forwards filters', async () => {
      tokenSvcAdminNock()
        .get('/v1/admin/billing-exports')
        .query({ status: 'failed' })
        .reply(200, { items: [], nextCursor: null });
      await request(app.getHttpServer())
        .get('/admin/token-svc/billing-exports?status=failed')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);
    });
  });

  // ─── T22: catalog price history ───────────────────────────────────────
  describe('catalog price history', () => {
    const modelId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    it('GET /admin/token-svc/catalog/models/:id/prices returns rows', async () => {
      tokenSvcAdminNock()
        .get(`/v1/admin/catalog/models/${modelId}/prices`)
        .reply(200, [
          { id: 'P2', modelId, inputMicroCentsPerToken: '300', outputMicroCentsPerToken: '1500',
            cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0',
            currency: 'USD', effectiveFrom: '2026-05-01T00:00:00Z', effectiveTo: null },
          { id: 'P1', modelId, inputMicroCentsPerToken: '250', outputMicroCentsPerToken: '1200',
            cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0',
            currency: 'USD', effectiveFrom: '2026-04-01T00:00:00Z', effectiveTo: '2026-05-01T00:00:00Z' },
        ]);
      const res = await request(app.getHttpServer())
        .get(`/admin/token-svc/catalog/models/${modelId}/prices`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);
      expect(res.body).toHaveLength(2);
    });
  });

  // ─── authorization ─────────────────────────────────────────────────────
  describe('authorization', () => {
    it('admin route → 401 when no JWT', async () => {
      await request(app.getHttpServer())
        .get('/admin/token-svc/orgs')
        .expect(401);
    });

    it('admin route → 403 for org member without PLATFORM_ADMIN', async () => {
      await request(app.getHttpServer())
        .get('/admin/token-svc/orgs')
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .expect(403);
    });
  });

  // ─── event emission ───────────────────────────────────────────────────
  describe('event emission', () => {
    it("emits 'token_svc.org.created' on POST /admin/token-svc/orgs", async () => {
      // Spy on the underlying EventEmitter2 instance (global singleton) to
      // reliably capture events regardless of which module's KFEventEmitterV2
      // instance the controller holds.
      const eventEmitter = app.get(EventEmitter2);
      const spy = jest.spyOn(eventEmitter, 'emit');
      tokenSvcAdminNock()
        .post('/v1/admin/organizations')
        .reply(201, {
          id: '99999999-aaaa-bbbb-cccc-dddddddddddd',
          name: 'EventSpyOrg',
          emailRecipients: [],
          currency: 'USD',
          isActive: true,
          billingExportDayOfMonth: 1,
          createdAt: '2026-05-09T00:00:00.000Z',
          updatedAt: '2026-05-09T00:00:00.000Z',
        });
      await request(app.getHttpServer())
        .post('/admin/token-svc/orgs')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ name: 'EventSpyOrg' })
        .expect(201);
      expect(spy).toHaveBeenCalledWith(
        'token_svc.org.created',
        expect.objectContaining({ name: 'EventSpyOrg' }),
      );
      spy.mockRestore();
    });
  });

  // ─── CSV stream pass-through ──────────────────────────────────────────
  describe('CSV stream pass-through', () => {
    const orgId = '11111111-2222-3333-4444-555555555555';
    const exportId = '33333333-3333-3333-3333-333333333333';

    it('pipes the upstream CSV with content-type + filename headers', async () => {
      const csv = 'id,cost\nrow1,100\nrow2,200\n';
      tokenSvcAdminNock()
        .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
        .reply(200, () => Readable.from(csv), {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="export.csv"`,
        });
      const res = await request(app.getHttpServer())
        .get(`/admin/token-svc/orgs/${orgId}/exports/${exportId}.csv`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .buffer(true)
        .parse((response, callback) => {
          const chunks: Buffer[] = [];
          response.on('data', (c: Buffer) => chunks.push(c));
          response.on('end', () => callback(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(res.headers['content-type']).toMatch(/text\/csv/);
      expect(res.headers['content-disposition']).toMatch(/filename="export\.csv"/);
      expect((res.body as Buffer).toString('utf8')).toBe(csv);
    });
  });
});
