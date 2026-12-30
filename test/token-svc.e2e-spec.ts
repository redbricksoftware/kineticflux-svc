import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { Readable } from 'node:stream';
import nock from 'nock';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { GlobalExceptionFilter } from '../src/exception.filter.js';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';
import { httpServer, jsonBody } from './helpers/http.js';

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
  let memberA: BootstrappedUser; // FLOW_READ in org A only

  beforeAll(async () => {
    disableUpstreamNet();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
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
      id: '11111111-2222-4333-8444-555555555555',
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
      const res = await request(httpServer(app)).post('/admin/token-svc/orgs').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ name: 'Acme' }).expect(201);
      expect(jsonBody<{ id: string }>(res).id).toBe(upstreamRow.id);
    });

    it('GET /admin/token-svc/orgs forwards cursor/limit', async () => {
      tokenSvcAdminNock()
        .get('/v1/admin/organizations')
        .query({ cursor: 'c1', limit: '50' })
        .reply(200, { items: [upstreamRow], nextCursor: null });
      const res = await request(httpServer(app)).get('/admin/token-svc/orgs?cursor=c1&limit=50').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      expect(jsonBody<{ items: { id: string }[] }>(res).items[0].id).toBe(upstreamRow.id);
    });

    it('GET /admin/token-svc/orgs/:id forwards 404', async () => {
      tokenSvcAdminNock().get('/v1/admin/organizations/99999999-9999-4999-8999-999999999999').reply(404, { code: 'ORG_NOT_FOUND', message: 'no' });
      await request(httpServer(app)).get('/admin/token-svc/orgs/99999999-9999-4999-8999-999999999999').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(404);
    });

    it('PATCH /admin/token-svc/orgs/:id returns updated row', async () => {
      tokenSvcAdminNock()
        .patch(`/v1/admin/organizations/${upstreamRow.id}`, { name: 'Acme Inc.' })
        .reply(200, { ...upstreamRow, name: 'Acme Inc.' });
      const res = await request(httpServer(app)).patch(`/admin/token-svc/orgs/${upstreamRow.id}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ name: 'Acme Inc.' }).expect(200);
      expect(jsonBody<{ name: string }>(res).name).toBe('Acme Inc.');
    });
  });

  describe.each([['credit/tier-rates', { inPerCredit: 7 }, 'token_svc.tier_rate.draft_updated', 'token_svc.tier_rate.draft_deleted']])('drafts of %s (token-svc-017-03, web-032-02)', (path, change, updated, deleted) => {
    const id = '33333333-3333-4333-8333-333333333333';
    const draft = { id, tierKey: 'FOCUS', version: '1.0' };
    const staffToken = () =>
      jwt.sign(
        {
          sub: platformAdmin.user.userId,
          username: platformAdmin.user.emailOrUserName,
          tokenVersion: platformAdmin.user.tokenVersion,
          userPermissions: [{ organizationId: null, permissions: [PermissionENUM.TIER_VIEW, PermissionENUM.TIER_CONFIGURE, PermissionENUM.FLUX_PRICING_VIEW, PermissionENUM.FLUX_PRICING_CONFIGURE] }],
        },
        { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' },
      );
    const as = (method: 'get' | 'patch' | 'delete' | 'post', at: string, accessToken = staffToken()) => request(httpServer(app))[method](`/admin/token-svc/${path}${at}`).set('Authorization', `Bearer ${accessToken}`);
    const audited = async (action: string) => {
      for (let i = 0; i < 50; i++) {
        const rows = await ds.query<Array<{ actor: string; metadata: unknown }>>(`SELECT "actorUserId" AS actor, metadata FROM platform_audit_logs WHERE action = $1 AND "targetResourceId" = $2`, [action, id]);
        if (rows.length > 0) return rows;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return [];
    };

    it('are listed, edited and deleted by staff, who are named in the audit log', async () => {
      const page = { items: [{ id, status: 'DRAFT' }], nextCursor: null };
      tokenSvcAdminNock().get(`/v1/admin/${path}/drafts`).reply(200, page);
      expect(jsonBody(await as('get', '/drafts').expect(200))).toEqual(page);

      tokenSvcAdminNock()
        .patch(`/v1/admin/${path}/${id}`, change)
        .reply(200, { ...draft, ...change });
      expect(jsonBody(await as('patch', `/${id}`).send(change).expect(200))).toEqual({ ...draft, ...change });
      expect(await audited(updated)).toEqual([{ actor: platformAdmin.user.userId, metadata: { tierKey: 'FOCUS', version: '1.0', fields: Object.keys(change) } }]);

      tokenSvcAdminNock().delete(`/v1/admin/${path}/${id}`).reply(200, draft);
      await as('delete', `/${id}`).expect(204);
      expect(await audited(deleted)).toEqual([{ actor: platformAdmin.user.userId, metadata: { tierKey: 'FOCUS', version: '1.0' } }]);
    });

    it('refuse a change without a body before token-svc is asked', async () => {
      await as('patch', `/${id}`).expect(400);
    });

    it('say why token-svc refused', async () => {
      const refusal = (code: string) => ({ statusCode: 409, code, message: code });
      tokenSvcAdminNock().post(`/v1/admin/${path}`).reply(409, refusal('TIER_VERSION_EXISTS'));
      expect(jsonBody<{ code: string }>(await as('post', '').send(change).expect(409)).code).toBe('TIER_VERSION_EXISTS');
      tokenSvcAdminNock().patch(`/v1/admin/${path}/${id}`).reply(409, refusal('TIER_NOT_A_DRAFT'));
      expect(jsonBody<{ code: string }>(await as('patch', `/${id}`).send(change).expect(409)).code).toBe('TIER_NOT_A_DRAFT');
      tokenSvcAdminNock().post(`/v1/admin/${path}/${id}/publish`).reply(409, refusal('TIER_DRAFT_CHANGED'));
      expect(jsonBody<{ code: string }>(await as('post', `/${id}/publish`).send({}).expect(409)).code).toBe('TIER_DRAFT_CHANGED');
    });

    it('pass on which revision is published, and the draft as it is now if that is another (web-928-02)', async () => {
      const current = { ...draft, revision: 3 };
      tokenSvcAdminNock().post(`/v1/admin/${path}/${id}/publish`, { expectedRevision: 2 }).reply(409, { statusCode: 409, code: 'TIER_DRAFT_CHANGED', message: 'changed', current });
      expect(jsonBody(await as('post', `/${id}/publish`).send({ expectedRevision: 2 }).expect(409))).toMatchObject({ code: 'TIER_DRAFT_CHANGED', current });
    });

    it('are not for others, and an id has to be one', async () => {
      await as('get', '/drafts', memberA.accessToken).expect(403);
      await as('patch', `/${id}`, memberA.accessToken).send(change).expect(403);
      await as('delete', `/${id}`, memberA.accessToken).expect(403);
      await as('delete', '/published').expect(400);
    });
  });

  // Tiers are kept by svc; token-svc is asked only for its catalog, when one is checked.
  describe('a capability tier', () => {
    const settings = ['KF_TIER_ANTHROPIC_KEY', 'KF_TIER_OPENAI_KEY'];
    const before = settings.map((name) => process.env[name]);
    const staffToken = () => {
      const { userId, emailOrUserName, tokenVersion } = platformAdmin.user;
      const userPermissions = [{ organizationId: null, permissions: [PermissionENUM.TIER_VIEW, PermissionENUM.TIER_CONFIGURE] }];
      return jwt.sign({ sub: userId, username: emailOrUserName, tokenVersion, userPermissions }, { secret: process.env.JWT_ACCESS_SECRET, expiresIn: '15m' });
    };
    const send = (method: 'get' | 'post', path: string, token = staffToken()) => request(httpServer(app))[method](path).set('Authorization', `Bearer ${token}`);
    const can = { maxContextTokens: 200_000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: false };
    beforeEach(() => settings.forEach((name) => delete process.env[name]));
    afterAll(async () => {
      settings.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i])));
      await ds.query('DELETE FROM tier_routings');
    });

    it('is made by staff, goes live only with a key, and is offered to the members without its models', async () => {
      const body = {
        tierKey: 'DEEP',
        version: 'e2e-1',
        candidates: [{ provider: 'anthropic', modelSlug: 'some-model' }],
        capabilityFloor: { minContextTokens: 1000, requiresToolCalling: true, requiresStructuredOutput: false, requiresStreaming: false, requiresVision: false },
        slaProfile: { targetLatencyP50Ms: 1, targetLatencyP95Ms: 2 },
      };
      await send('post', '/admin/tier-routing', memberA.accessToken).send(body).expect(403);
      const { id } = jsonBody<{ id: string }>(await send('post', '/admin/tier-routing').send(body).expect(201));
      const catalog = () =>
        tokenSvcAdminNock()
          .get('/v1/catalog/models')
          .query({ llm: 'anthropic' })
          .reply(200, { items: [{ slug: 'some-model', isActive: true, retiredAt: null, ...can }] });

      catalog();
      const refused = jsonBody(await send('post', `/admin/tier-routing/${id}/publish`).send({ expectedRevision: 1 }).expect(400));
      expect(refused).toMatchObject({ code: 'TIER_NOT_PUBLISHABLE', problems: [{ code: 'TIER_KEY_MISSING' }] });

      process.env.KF_TIER_ANTHROPIC_KEY = 'k';
      catalog();
      const published = jsonBody(await send('post', `/admin/tier-routing/${id}/publish`).send({ expectedRevision: 1 }).expect(201));
      expect(published).toMatchObject({ status: 'PUBLISHED', publishedByUserId: platformAdmin.user.userId, warnings: [{ code: 'TIER_NO_FALLBACK' }] });

      const offered = () => send('get', `/organizations/${orgAId}/tiers/published`, memberA.accessToken).expect(200);
      const tier = { tierKey: 'DEEP', version: 'e2e-1', servableCapabilities: can, slaProfile: body.slaProfile };
      expect(jsonBody(await offered())).toEqual({ items: [{ ...tier, usable: true }], nextCursor: null });
      delete process.env.KF_TIER_ANTHROPIC_KEY;
      expect(jsonBody(await offered())).toEqual({ items: [{ ...tier, usable: false }], nextCursor: null });
    });
  });

  // ─── T11: admin api keys ─────────────────────────────────────────────
  describe('admin api keys', () => {
    const orgId = '11111111-2222-4333-8444-555555555555';
    const keyId = '22222222-2222-4222-8222-222222222222';

    it('POST issues a key and returns plaintext', async () => {
      tokenSvcAdminNock().post(`/v1/admin/organizations/${orgId}/api-keys`, { name: 'primary' }).reply(201, {
        id: keyId,
        keyPrefix: 'tok_live_AB',
        plaintext: 'tok_live_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
        name: 'primary',
        scope: 'STANDARD',
        createdAt: '2026-05-09T00:00:00Z',
      });
      const res = await request(httpServer(app)).post(`/admin/token-svc/orgs/${orgId}/api-keys`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ name: 'primary' }).expect(201);
      expect(jsonBody<{ plaintext: string }>(res).plaintext).toMatch(/^tok_live_/);
    });

    it('DELETE revokes a key and returns 204', async () => {
      tokenSvcAdminNock().delete(`/v1/admin/organizations/${orgId}/api-keys/${keyId}`).reply(204);
      await request(httpServer(app)).delete(`/admin/token-svc/orgs/${orgId}/api-keys/${keyId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(204);
    });
  });

  // ─── T12: admin webhooks ─────────────────────────────────────────────
  describe('admin webhooks', () => {
    const orgId = '11111111-2222-4333-8444-555555555555';

    it('GET webhooks returns the settings of the org, and no secret', async () => {
      tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}`).reply(200, {
        orgId,
        alertWebhookUrl: 'https://hooks.example.com/alerts',
        alertWebhookConfigured: true,
        alertWebhookSecret: 'do-not-show',
        billingWebhookUrl: null,
        billingWebhookConfigured: false,
        emailRecipients: [],
        billingExportDayOfMonth: 1,
      });
      const res = await request(httpServer(app)).get(`/admin/token-svc/orgs/${orgId}/webhooks`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      expect(res.body).toMatchObject({ alertWebhookUrl: 'https://hooks.example.com/alerts', alertWebhookConfigured: true });
      expect(res.text).not.toContain('do-not-show');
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
      tokenSvcAdminNock().put(`/v1/admin/organizations/${orgId}/webhooks`).reply(200, upstream);
      const res = await request(httpServer(app))
        .put(`/admin/token-svc/orgs/${orgId}/webhooks`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({
          alertWebhookUrl: 'https://hooks.example.com/alerts',
          alertWebhookSecret: 'a'.repeat(32),
          emailRecipients: ['ops@acme.com'],
        })
        .expect(200);
      expect(jsonBody<{ alertWebhookConfigured: boolean }>(res).alertWebhookConfigured).toBe(true);
    });
  });

  // ─── T13: admin catalog mutations ────────────────────────────────────
  describe('admin catalog', () => {
    it('POST /admin/token-svc/catalog/llms creates an LLM', async () => {
      tokenSvcAdminNock().post('/v1/admin/catalog/llms', { slug: 'anthropic', displayName: 'Anthropic' }).reply(201, { id: 'L1', slug: 'anthropic', displayName: 'Anthropic' });
      const res = await request(httpServer(app)).post('/admin/token-svc/catalog/llms').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ slug: 'anthropic', displayName: 'Anthropic' }).expect(201);
      expect(jsonBody<{ slug: string }>(res).slug).toBe('anthropic');
    });

    it('POST /admin/token-svc/catalog/models creates a model', async () => {
      const llmId = 'aaaaaaaa-bbbb-4ccc-addd-111111111111';
      // The body match is the contract: token-svc requires llmSlug and rejects llmId (shared-dto-018-01).
      const body = { llmSlug: 'anthropic', slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' };
      tokenSvcAdminNock().post('/v1/admin/catalog/models', body).reply(201, { id: 'aaaaaaaa-bbbb-4ccc-addd-222222222222', llmId, slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isActive: true, retiredAt: null });
      await request(httpServer(app)).post('/admin/token-svc/catalog/models').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send(body).expect(201);
      await request(httpServer(app))
        .post('/admin/token-svc/catalog/models')
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ ...body, llmId })
        .expect(400);
    });

    it('POST /admin/token-svc/catalog/models/:id/prices inserts a price', async () => {
      // ParseUUIDPipe guards :id — use a UUID here (mirrors the GET-prices test below).
      const modelId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const body = {
        inputMicroCentsPerToken: '300',
        outputMicroCentsPerToken: '1500',
        cacheWriteMicroCentsPerToken: '0',
        cacheReadMicroCentsPerToken: '0',
        audioSecondMicroCents: '7166',
        charMicroCents: '0',
      };
      tokenSvcAdminNock()
        .post(`/v1/admin/catalog/models/${modelId}/prices`, body)
        .reply(201, {
          id: 'P1',
          modelId,
          ...body,
          effectiveFrom: '2026-05-09T00:00:00Z',
          effectiveTo: null,
        });
      const res = await request(httpServer(app)).post(`/admin/token-svc/catalog/models/${modelId}/prices`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send(body).expect(201);
      expect(jsonBody<{ id: string }>(res).id).toBe('P1');
      // token-svc rejects currency, so svc must not accept and forward it (shared-dto-018-02).
      await request(httpServer(app))
        .post(`/admin/token-svc/catalog/models/${modelId}/prices`)
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .send({ ...body, currency: 'USD' })
        .expect(400);
    });
  });

  // ─── T14: admin billing-export trigger ───────────────────────────────
  describe('admin billing-export trigger', () => {
    const orgId = '11111111-2222-4333-8444-555555555555';

    it('POST proxies and emits the period query', async () => {
      tokenSvcAdminNock().post(`/v1/admin/organizations/${orgId}/billing-export/run`).query({ period: '2026-04' }).reply(201, {
        id: 'R1',
        orgId,
        periodStart: '2026-04-01T00:00:00Z',
        periodEnd: '2026-05-01T00:00:00Z',
        totalCostCents: '0',
        currency: 'USD',
        eventCount: 0,
        status: 'pending',
        attempts: 0,
        lastError: null,
        deliveredAt: null,
        payloadHash: 'sha',
        createdAt: '2026-05-09T00:00:00Z',
      });
      const res = await request(httpServer(app)).post(`/admin/token-svc/orgs/${orgId}/billing-export/run?period=2026-04`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(201);
      expect(jsonBody<{ id: string }>(res).id).toBe('R1');
    });

    it('rejects malformed period with 400', async () => {
      await request(httpServer(app)).post(`/admin/token-svc/orgs/${orgId}/billing-export/run?period=not-a-date`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(400);
    });
  });

  // ─── T15: admin usage history ─────────────────────────────────────────
  describe('admin usage history', () => {
    const orgId = '11111111-2222-4333-8444-555555555555';

    it('GET forwards pagination params', async () => {
      tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}/usage`).query({ from: '2026-04-01', to: '2026-05-01', cursor: 'c1' }).reply(200, { items: [], nextCursor: null });
      await request(httpServer(app)).get(`/admin/token-svc/orgs/${orgId}/usage?from=2026-04-01&to=2026-05-01&cursor=c1`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    });
  });

  // ─── T19: system env ─────────────────────────────────────────────────
  describe('system env', () => {
    it('GET /admin/token-svc/system/env returns config-derived values, no admin key', async () => {
      const res = await request(httpServer(app)).get('/admin/token-svc/system/env').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      const body = jsonBody<{ baseUrl: string; timeoutMs: number }>(res);
      expect(body.baseUrl).toBe(process.env.TOKEN_SVC_BASE_URL);
      expect(body).not.toHaveProperty('adminKey');
    });
  });

  // ─── T20: system admin-keys list ──────────────────────────────────────
  describe('system admin keys', () => {
    it('GET /admin/token-svc/system/admin-keys forwards the scope filter', async () => {
      tokenSvcAdminNock()
        .get('/v1/admin/api-keys')
        .query({ scope: 'ADMIN' })
        .reply(200, [{ id: 'K1', name: 'platform-admin', keyPrefix: 'admin_AB', lastUsedAt: null, revokedAt: null, createdAt: '2026-05-09T00:00:00Z' }]);
      const res = await request(httpServer(app)).get('/admin/token-svc/system/admin-keys').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      const keys = jsonBody<{ keyPrefix: string }[]>(res);
      expect(keys[0].keyPrefix).toMatch(/^admin_/);
      expect(keys[0]).not.toHaveProperty('plaintext');
    });
  });

  // ─── T21: cross-org billing exports ──────────────────────────────────
  describe('cross-org billing exports', () => {
    it('GET /admin/token-svc/billing-exports forwards filters', async () => {
      tokenSvcAdminNock().get('/v1/admin/billing-exports').query({ status: 'failed' }).reply(200, { items: [], nextCursor: null });
      await request(httpServer(app)).get('/admin/token-svc/billing-exports?status=failed').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
    });

    it('GET /admin/token-svc/billing-exports is narrowed to one organization, named by its id', async () => {
      const orgId = '11111111-1111-4111-8111-111111111111';
      tokenSvcAdminNock().get('/v1/admin/billing-exports').query({ orgId, cursor: 'c' }).reply(200, { items: [], nextCursor: null });
      const get = (query: string) => request(httpServer(app)).get(`/admin/token-svc/billing-exports?${query}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`);
      await get(`orgId=${orgId}&cursor=c`).expect(200);
      await get('orgId=acme').expect(400);
      for (const list of ['orgId[]', 'orgId%5B%5D', 'orgId[0]', 'orgId.x']) await get(`${list}=${orgId}`).expect(400);
    });
  });

  // ─── T22: catalog price history ───────────────────────────────────────
  describe('catalog price history', () => {
    const modelId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

    it('GET /admin/token-svc/catalog/models/:id/prices returns rows', async () => {
      tokenSvcAdminNock()
        .get(`/v1/admin/catalog/models/${modelId}/prices`)
        .reply(200, [
          { id: 'P2', modelId, inputMicroCentsPerToken: '300', outputMicroCentsPerToken: '1500', cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0', currency: 'USD', effectiveFrom: '2026-05-01T00:00:00Z', effectiveTo: null },
          {
            id: 'P1',
            modelId,
            inputMicroCentsPerToken: '250',
            outputMicroCentsPerToken: '1200',
            cacheWriteMicroCentsPerToken: '0',
            cacheReadMicroCentsPerToken: '0',
            currency: 'USD',
            effectiveFrom: '2026-04-01T00:00:00Z',
            effectiveTo: '2026-05-01T00:00:00Z',
          },
        ]);
      const res = await request(httpServer(app)).get(`/admin/token-svc/catalog/models/${modelId}/prices`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);
      expect(res.body).toHaveLength(2);
    });
  });

  // ─── authorization ─────────────────────────────────────────────────────
  describe('authorization', () => {
    it('admin route → 401 when no JWT', async () => {
      await request(httpServer(app)).get('/admin/token-svc/orgs').expect(401);
    });

    it('admin route → 403 for org member without PLATFORM_ADMIN', async () => {
      await request(httpServer(app)).get('/admin/token-svc/orgs').set('Authorization', `Bearer ${memberA.accessToken}`).expect(403);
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
      tokenSvcAdminNock().post('/v1/admin/organizations').reply(201, {
        id: '99999999-aaaa-4bbb-8ccc-dddddddddddd',
        name: 'EventSpyOrg',
        emailRecipients: [],
        currency: 'USD',
        isActive: true,
        billingExportDayOfMonth: 1,
        createdAt: '2026-05-09T00:00:00.000Z',
        updatedAt: '2026-05-09T00:00:00.000Z',
      });
      await request(httpServer(app)).post('/admin/token-svc/orgs').set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ name: 'EventSpyOrg' }).expect(201);
      expect(spy).toHaveBeenCalledWith('token_svc.org.created', expect.objectContaining({ name: 'EventSpyOrg' }));
      spy.mockRestore();
    });
  });

  // ─── CSV stream pass-through ──────────────────────────────────────────
  describe('CSV stream pass-through', () => {
    const orgId = '11111111-2222-4333-8444-555555555555';
    const exportId = '33333333-3333-4333-8333-333333333333';

    it('pipes the upstream CSV with content-type + filename headers', async () => {
      const csv = 'id,cost\nrow1,100\nrow2,200\n';
      tokenSvcAdminNock()
        .get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`)
        .reply(200, () => Readable.from(csv), {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="export.csv"`,
        });
      const res = await request(httpServer(app))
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

    /**
     * roulette 2026-08-11-admintokensv-1-1: the stream route asks axios for a
     * 2xx-only validateStatus, so an unknown exportId (reachable straight from
     * the admin UI) arrives as an AxiosError carrying a LIVE IncomingMessage as
     * its body. Spreading that into the exception detail produced a circular
     * object graph, which threw inside GlobalExceptionFilter's JSON.stringify
     * rather than answering the caller. This is the full-stack proof that the
     * caller now gets a clean typed error.
     */
    it('answers a clean 404 (not a serialisation crash) when the export does not exist', async () => {
      tokenSvcAdminNock().get(`/v1/admin/organizations/${orgId}/exports/${exportId}.csv`).reply(404, { code: 'export_not_found', message: 'no such export' }, { 'content-type': 'application/json' });

      const res = await request(httpServer(app)).get(`/admin/token-svc/orgs/${orgId}/exports/${exportId}.csv`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(404);

      expect(jsonBody(res)).toMatchObject({ statusCode: 404, code: 'export_not_found', message: 'no such export', upstreamStatus: 404 });
    });
  });
});
