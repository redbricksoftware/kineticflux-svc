import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { createHash, randomBytes } from 'node:crypto';
import { PermissionENUM, PlatformAuditLog, RoleENUM } from '@kineticflux/shared-dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { AppModule } from '../src/app.module.js';
import { mountOauth } from '../src/oauth/express/mountOauth.js';
import { mountRequestBodies } from '../src/requestBodies/mountRequestBodies.js';
import { OAuthTokenService } from '../src/oauth/services/oauthToken.service.js';
import { canonicalServerUrl } from '../src/oauth/oauth.config.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';

jest.setTimeout(120_000);

interface AppRow {
  consentGrantId: string;
  clientId: string;
  clientName: string;
  organizationId: string;
  organizationName: string;
  mcpServerId: string;
  serverName: string;
  scopes: string[];
  grantedAt: string;
  user: { userId: string; emailOrUserName: string };
}
interface AppPage {
  items: AppRow[];
  total: number;
}
interface Tokens {
  access: string;
  refresh: string;
}

/** svc-071-01 (D18): what a person connected can be seen and cut off, at once and on every server. */
describe('connected apps (e2e, two servers on one database)', () => {
  let a: INestApplication;
  let b: INestApplication;
  let ds: DataSource;
  let org: SeededFixture;
  let otherOrg: SeededFixture;
  let user: BootstrappedUser;
  let colleague: BootstrappedUser;
  let admin: BootstrappedUser;
  let otherAdmin: BootstrappedUser;
  let server: McpServer;
  let clientId: string;
  const redirectUri = 'https://client.example/cb';

  const boot = async (): Promise<INestApplication> => {
    const app = (await Test.createTestingModule({ imports: [AppModule] }).compile()).createNestApplication<NestExpressApplication>();
    app.set('trust proxy', 1);
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    mountRequestBodies(app);
    mountOauth(app);
    await app.init();
    return app;
  };

  beforeAll(async () => {
    a = await boot();
    b = await boot();
    ds = a.get(DataSource);
    const jwt = a.get(JwtService, { strict: false });
    org = await seedOrgAndFlow(ds);
    otherOrg = await seedOrgAndFlow(ds);
    const orgId = org.org.organizationId;
    user = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EXECUTE], RoleENUM.OPERATOR);
    colleague = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EXECUTE], RoleENUM.OPERATOR);
    admin = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);
    otherAdmin = await bootstrapTestUser(ds, otherOrg.org.organizationId, jwt, [PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);
    const servers = ds.getRepository(McpServer);
    server = await servers.save(servers.create({ organizationId: orgId, name: 'HR Tools', slug: 'hr-tools', isEnabled: true, createdBy: org.seedUserId }));
    const registered = await request(httpServer(a))
      .post('/register')
      .set('X-Forwarded-For', fromSomewhere())
      .send({ redirect_uris: [redirectUri], client_name: 'Desk Helper' });
    clientId = jsonBody<{ client_id: string }>(registered).client_id;
  });

  afterAll(async () => {
    if (clientId) await ds.getRepository(OAuthClient).delete({ clientId });
    for (const u of [user, colleague, admin, otherAdmin]) if (u) await deleteBootstrappedUser(ds, u);
    for (const o of [org, otherOrg]) if (o) await deleteSeededOrg(ds, o.org.organizationId);
    await a?.close();
    await b?.close();
  });

  /** The OAuth routes are limited per client address, counted in Redis; every call here comes from its own. */
  const fromSomewhere = (): string => `2001:db8::${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}`;

  const bearer = (u: BootstrappedUser): string => `Bearer ${u.accessToken}`;

  /** The client sends the user to the consent page. */
  async function askConsent(): Promise<{ ticket: string; verifier: string }> {
    const verifier = randomBytes(32).toString('base64url');
    const authorize = await request(httpServer(a))
      .get('/authorize')
      .set('X-Forwarded-For', fromSomewhere())
      .query({
        client_id: clientId,
        response_type: 'code',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        redirect_uri: redirectUri,
        resource: canonicalServerUrl(org.org.organizationId, server.slug),
        scope: 'mcp',
      })
      .expect(302);
    return { ticket: new URL(authorize.headers['location']).searchParams.get('ticket') as string, verifier };
  }
  const approveTicket = (who: BootstrappedUser, ticket: string): request.Test => request(httpServer(a)).post(`/oauth/consent-requests/${ticket}/approve`).set('Authorization', bearer(who));

  /** The browser half of the flow: the user approves, and the client gets a code. */
  async function approve(who: BootstrappedUser): Promise<{ code: string; verifier: string; autoApprovable: boolean }> {
    const { ticket, verifier } = await askConsent();
    const view = await request(httpServer(b)).get(`/oauth/consent-requests/${ticket}`).set('Authorization', bearer(who)).expect(200);
    const approved = await approveTicket(who, ticket).expect(201);
    const code = new URL(jsonBody<{ redirectTo: string }>(approved).redirectTo).searchParams.get('code') as string;
    return { code, verifier, autoApprovable: jsonBody<{ autoApprovable: boolean }>(view).autoApprovable };
  }

  const exchange = (app: INestApplication, p: { code: string; verifier: string }): request.Test =>
    request(httpServer(app)).post('/token').set('X-Forwarded-For', fromSomewhere()).type('form').send({ grant_type: 'authorization_code', code: p.code, code_verifier: p.verifier, client_id: clientId, redirect_uri: redirectUri });

  const refresh = (app: INestApplication, token: string): request.Test => request(httpServer(app)).post('/token').set('X-Forwarded-For', fromSomewhere()).type('form').send({ grant_type: 'refresh_token', refresh_token: token, client_id: clientId });

  const tokensOf = (res: request.Response): Tokens => {
    const body = jsonBody<{ access_token: string; refresh_token: string }>(res);
    return { access: body.access_token, refresh: body.refresh_token };
  };

  async function connect(who: BootstrappedUser): Promise<Tokens> {
    return tokensOf(await exchange(a, await approve(who)).expect(200));
  }

  const listTools = (app: INestApplication, access: string): request.Test =>
    request(httpServer(app))
      .post(`/organizations/${org.org.organizationId}/mcp/${server.slug}`)
      .set('Authorization', `Bearer ${access}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

  async function mine(who: BootstrappedUser): Promise<AppPage> {
    return jsonBody<AppPage>(await request(httpServer(a)).get('/oauth/connected-apps').set('Authorization', bearer(who)).expect(200));
  }
  const revokeMine = (who: BootstrappedUser, id: string): request.Test => request(httpServer(a)).delete(`/oauth/connected-apps/${id}`).set('Authorization', bearer(who));
  const orgPath = (o: SeededFixture, id?: string): string => `/organizations/${o.org.organizationId}/connected-apps${id ? `/${id}` : ''}`;

  /** The durable row: the consumer writes it after the response, so wait for it. */
  async function auditRows(consentGrantId: string): Promise<PlatformAuditLog[]> {
    for (let i = 0; i < 50; i++) {
      const rows = await ds.getRepository(PlatformAuditLog).find({ where: { action: 'oauth.consent.revoked', targetResourceId: consentGrantId } });
      if (rows.length > 0) return rows;
      await new Promise((r) => setTimeout(r, 50));
    }
    return [];
  }

  it('shows a user their own connections only', async () => {
    await connect(user);
    await connect(colleague);
    const page = await mine(user);
    expect(page.total).toBe(1);
    expect(page.items[0]).toMatchObject({
      clientId,
      clientName: 'Desk Helper',
      organizationId: org.org.organizationId,
      organizationName: org.org.name,
      mcpServerId: server.mcpServerId,
      serverName: 'HR Tools',
      scopes: ['mcp'],
      user: { userId: user.user.userId },
    });
  });

  it('when the user revokes, access and refresh tokens stop on the other server at once, and it is audited', async () => {
    const tokens = await connect(user);
    await listTools(b, tokens.access).expect(200);
    const [app] = (await mine(user)).items;

    await revokeMine(user, app.consentGrantId).expect(204);

    const refused = await listTools(b, tokens.access).expect(401);
    expect(refused.headers['www-authenticate']).toContain('invalid_token');
    await refresh(b, tokens.refresh).expect(400);
    expect((await mine(user)).items).toEqual([]);

    const rows = await auditRows(app.consentGrantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorUserId: user.user.userId, targetOrgId: org.org.organizationId, metadata: { userId: user.user.userId, clientId } });

    await revokeMine(user, app.consentGrantId).expect(204);
    expect(await auditRows(app.consentGrantId)).toHaveLength(1);
  });

  it('a code that was approved but not yet exchanged is worthless after the revoke', async () => {
    const pending = await approve(user);
    const [app] = (await mine(user)).items;
    await revokeMine(user, app.consentGrantId).expect(204);
    expect(await ds.getRepository(OAuthAuthorizationCode).countBy({ clientId, userId: user.user.userId })).toBe(0);
    await exchange(b, pending).expect(400);
  });

  it('connecting again asks the user first, and does not bring the old tokens back', async () => {
    const old = await connect(user);
    const [app] = (await mine(user)).items;
    await revokeMine(user, app.consentGrantId).expect(204);

    const again = await approve(user);
    expect(again.autoApprovable).toBe(false);
    const fresh = tokensOf(await exchange(b, again).expect(200));

    await listTools(b, fresh.access).expect(200);
    await listTools(b, old.access).expect(401);
    await refresh(b, old.refresh).expect(400);
    await refresh(b, fresh.refresh).expect(200);
  });

  // svc-903-04
  it('an approval that arrives while the revoke is still running does not revive the old access token', async () => {
    const old = await connect(user);
    const [app] = (await mine(user)).items;
    const { ticket } = await askConsent();
    const revoking = ds.createQueryRunner();
    await revoking.startTransaction();
    try {
      await revoking.query(`UPDATE "oauth_consent_grants" SET "revokedAt" = now() WHERE "consentGrantId" = $1`, [app.consentGrantId]);
      const approving = approveTicket(user, ticket).then((res) => res.status);
      await new Promise((r) => setTimeout(r, 300));
      await revoking.commitTransaction();
      expect(await approving).toBe(201);
    } finally {
      if (revoking.isTransactionActive) await revoking.rollbackTransaction();
      await revoking.release();
    }
    await listTools(b, old.access).expect(401);
    expect((await mine(user)).items.map((i) => i.consentGrantId)).not.toContain(app.consentGrantId);
  });

  it('revoking and approving at the same moment always ends the old access token, and leaves no code without a consent', async () => {
    for (let i = 0; i < 12; i++) {
      const old = await connect(user);
      const [app] = (await mine(user)).items;
      const { ticket } = await askConsent();
      const answers = await Promise.all([revokeMine(user, app.consentGrantId), approveTicket(user, ticket)]);
      expect(answers.map((r) => r.status)).toEqual([204, 201]);
      await listTools(b, old.access).expect(401);
      const codes = await ds.getRepository(OAuthAuthorizationCode).countBy({ clientId, userId: user.user.userId });
      const connected = (await mine(user)).total;
      expect(codes).toBe(connected);
      await ds.getRepository(OAuthAuthorizationCode).delete({ clientId, userId: user.user.userId });
    }
  });

  it.each(['code exchange', 'refresh'])('a %s that is halfway when the revoke runs leaves no refresh token behind', async (grantType) => {
    const pending = await approve(user);
    const first = grantType === 'refresh' ? tokensOf(await exchange(a, pending).expect(200)) : null;
    const [app] = (await mine(user)).items;

    // The refresh token is written while the revoke is already deleting: the delete cannot see it.
    const tokenService = b.get(OAuthTokenService, { strict: false });
    const mint = tokenService.mintRefreshToken.bind(tokenService);
    let revoking: request.Response | undefined;
    let done: Promise<void> | undefined;
    const spy = jest.spyOn(tokenService, 'mintRefreshToken').mockImplementationOnce(async (p, manager) => {
      const raw = manager ? await mint(p, manager) : null;
      done = revokeMine(user, app.consentGrantId).then((res) => {
        revoking = res;
      });
      // In a refresh the revoke waits for this very transaction, so do not wait for it to end.
      await Promise.race([done, new Promise((r) => setTimeout(r, 300))]);
      return raw ?? mint(p);
    });
    try {
      await (first ? refresh(b, first.refresh) : exchange(b, pending)).expect(400);
    } finally {
      spy.mockRestore();
    }
    await done;
    expect(revoking?.status).toBe(204);
    expect(await ds.getRepository(OAuthRefreshToken).countBy({ clientId, userId: user.user.userId })).toBe(0);
  });

  it("a user cannot see or revoke someone else's connection through their own list", async () => {
    const tokens = await connect(colleague);
    const [app] = (await mine(colleague)).items;
    await revokeMine(user, app.consentGrantId).expect(404);
    await listTools(b, tokens.access).expect(200);
  });

  it('an admin lists and revokes for people in their own organization, and in no other', async () => {
    const tokens = await connect(colleague);
    const page = jsonBody<AppPage>(await request(httpServer(a)).get(orgPath(org)).query({ userId: colleague.user.userId }).set('Authorization', bearer(admin)).expect(200));
    expect(page.items.map((i) => i.user.userId)).toEqual([colleague.user.userId]);
    const id = page.items[0].consentGrantId;

    await request(httpServer(a)).get(orgPath(org)).set('Authorization', bearer(user)).expect(403);
    await request(httpServer(a)).delete(orgPath(org, id)).set('Authorization', bearer(user)).expect(403);
    await request(httpServer(a)).delete(orgPath(org, id)).set('Authorization', bearer(otherAdmin)).expect(403);
    await request(httpServer(a)).delete(orgPath(otherOrg, id)).set('Authorization', bearer(otherAdmin)).expect(404);
    await listTools(b, tokens.access).expect(200);

    await request(httpServer(a)).delete(orgPath(org, id)).set('Authorization', bearer(admin)).expect(204);
    await listTools(b, tokens.access).expect(401);
    await refresh(b, tokens.refresh).expect(400);
    expect((await auditRows(id))[0]).toMatchObject({ actorUserId: admin.user.userId, targetOrgId: org.org.organizationId, metadata: { userId: colleague.user.userId, clientId } });
  });
});
