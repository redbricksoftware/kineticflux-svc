import { Controller, Get, INestApplication, Module, Req, UseGuards, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { DataSource } from 'typeorm';
import type { Request } from 'express';
import request from 'supertest';
import { createHash, randomBytes } from 'node:crypto';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { AppModule } from '../src/app.module.js';
import { OauthModule } from '../src/oauth/oauth.module.js';
import { AuthModule } from '../src/auth/auth.module.js';
import { mountOauth } from '../src/oauth/express/mountOauth.js';
import { mountRequestBodies } from '../src/requestBodies/mountRequestBodies.js';
import { McpOAuthGuard } from '../src/oauth/guards/mcpOAuth.guard.js';
import { OAuthClientService } from '../src/oauth/services/oauthClient.service.js';
import { OAuthTokenService } from '../src/oauth/services/oauthToken.service.js';
import { canonicalServerUrl, getPublicBaseUrl, getWebBaseUrl } from '../src/oauth/oauth.config.js';
import { OAUTH_EVENTS } from '../src/oauth/events/oauth.events.js';
import type { McpActor, McpOAuthClaims } from '../src/oauth/oauth.types.js';
import { Public } from '../src/auth/decorators/public.decorator.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';

jest.setTimeout(60000);

/**
 * A test-only resource controller that mounts the exported {@link McpOAuthGuard}
 * (Task 11) exactly as spec D will in front of a virtual MCP server endpoint.
 * `@Public()` opts the route out of svc's global JWT auth pipeline (the platform
 * AccessTokenGuard would reject an MCP OAuth token — it's signed with the
 * dedicated MCP_OAUTH_SIGNING_SECRET, not JWT_ACCESS_SECRET); the route's own
 * McpOAuthGuard is the ONLY authentication that runs, and it attaches the
 * authenticated principal at `req.mcpActor` which we echo back.
 */
@Controller()
class WhoAmIController {
  @Public()
  @UseGuards(McpOAuthGuard)
  @Get('organizations/:orgId/mcp/:slug/__whoami')
  whoami(@Req() req: Request & { mcpActor?: McpActor }): McpActor | undefined {
    return req.mcpActor;
  }
}

/**
 * Hosts {@link WhoAmIController}. A guard bound via `@UseGuards(McpOAuthGuard)`
 * is instantiated fresh in the CONTROLLER's host-module injector (module exports
 * govern constructor injection, not `@UseGuards` class references), so every one
 * of McpOAuthGuard's constructor deps must be resolvable HERE: OauthModule
 * exports OAuthTokenService / McpServerLookupService / OAuthClientService, and
 * AuthModule exports UserService.
 */
@Module({ imports: [OauthModule, AuthModule], controllers: [WhoAmIController] })
class WhoAmITestModule {}

/** RFC 7636 S256 PKCE pair: verifier is 43-char base64url, challenge = base64url(sha256(verifier)). */
function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

interface CapturedOauthEvent {
  name: string;
  payload: Record<string, unknown>;
}

/**
 * Full OAuth 2.1 dance over HTTP (program C task 13) — drives the authorization
 * server + resource guard end to end against a booted AppModule + real Postgres.
 *
 * The AS endpoints (/authorize, /token, /register, /revoke, and the
 * authorization-server metadata document) are NOT Nest routes; they are mounted
 * on the raw express instance by `mountOauth(app)` — which `main.ts` calls but
 * the e2e bootstrap must call itself, before `app.init()`. The protected-resource
 * -metadata + consent-REST controllers ARE Nest controllers and register
 * normally.
 *
 * Cases (see the task brief):
 *  1. AS metadata discovery
 *  2. PRM discovery (known + unknown slug)
 *  3. Dynamic Client Registration (public client, no secret)
 *  4. /authorize → 302 to the web consent page, carrying a ticket
 *  5. consent view eligibility (eligible/ineligible) + ineligible approve → 403
 *  6. eligible approve → authorization code
 *  7. token (authorization_code) + wrong verifier + code replay
 *  8. refresh rotation + reuse detection + chain revocation
 *  9. client_credentials (confidential) + wrong secret + disabled
 * 10. resource guard integration (audience/cross-server/garbage bearer)
 * 11. audit events for the consent + token steps
 */
describe('OAuth 2.1 dance (e2e)', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let clientService: OAuthClientService;
  let tokenService: OAuthTokenService;

  let fixture: SeededFixture;
  let eligibleUser: BootstrappedUser; // OPERATOR — active member WITH FLOW_EXECUTE (may consent)
  let ineligibleUser: BootstrappedUser; // MEMBER — active member WITHOUT FLOW_EXECUTE (may not consent)

  let server1: McpServer; // slug 'hr-tools'
  let server2: McpServer; // slug 'it-tools' (for the cross-server audience test)

  // Carried across the ordered scenarios below.
  let clientId: string; // the DCR public client
  let confidentialClientId: string;
  let redirectUri: string;
  let resource: string; // server1's canonical resource URL
  let pkce: { verifier: string; challenge: string };
  let ticket: string;
  let authCode: string;
  let userAccessToken: string; // access token from the authorization_code exchange (server1)
  let refreshR1: string; // first refresh token
  let refreshR2: string; // successor minted by the first rotation
  let refreshR3: string; // successor minted by rotating R2 — the live head before the reuse test

  const capturedEvents: CapturedOauthEvent[] = [];
  const OAUTH_EVENT_NAMES = new Set<string>(Object.values(OAUTH_EVENTS));

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      // WhoAmITestModule imports OauthModule so the test-only resource controller's
      // @UseGuards(McpOAuthGuard) resolves the guard from OauthModule's exports.
      imports: [AppModule, WhoAmITestModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    // CRITICAL: mount the express OAuth surface BEFORE app.init() — exactly as
    // main.ts does (it calls mountOauth before app.listen(), which is what
    // registers the Nest routes). If mounted AFTER init, the already-registered
    // Nest router terminates every unmatched request with 404 before reaching
    // these appended express layers, so /authorize, /token, /register, /revoke
    // and the AS-metadata doc would all 404. Providers are already instantiated
    // by moduleRef.compile(), so the app.get() calls inside mountOauth resolve.
    mountRequestBodies(app);
    mountOauth(app);
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    clientService = moduleRef.get(OAuthClientService);
    tokenService = moduleRef.get(OAuthTokenService);

    fixture = await seedOrgAndFlow(ds);

    // OPERATOR grants FLOW_EXECUTE → eligible to consent. MEMBER does not →
    // ineligible. bootstrapTestUser intersects the requested perms with what the
    // role actually grants, and always creates the active RoleMembership row
    // (so isMember() is true for BOTH users — only the FLOW_EXECUTE grant differs).
    eligibleUser = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);
    ineligibleUser = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [], RoleENUM.MEMBER);

    const mcpRepo = ds.getRepository(McpServer);
    server1 = await mcpRepo.save(
      mcpRepo.create({
        organizationId: fixture.org.organizationId,
        name: 'HR Tools',
        slug: 'hr-tools',
        isEnabled: true,
        createdBy: fixture.seedUserId,
      }),
    );
    server2 = await mcpRepo.save(
      mcpRepo.create({
        organizationId: fixture.org.organizationId,
        name: 'IT Tools',
        slug: 'it-tools',
        isEnabled: true,
        createdBy: fixture.seedUserId,
      }),
    );

    redirectUri = 'https://client.example/cb';
    resource = canonicalServerUrl(fixture.org.organizationId, server1.slug);

    // Capture every oauth.* audit event synchronously (KFEventEmitterV2 proxies
    // through this same EventEmitter2 instance — see mcp.e2e-spec.ts).
    const emitter = moduleRef.get(EventEmitter2);
    emitter.onAny((event: string | string[], value: unknown) => {
      const name = Array.isArray(event) ? event.join('.') : event;
      if (typeof name === 'string' && OAUTH_EVENT_NAMES.has(name)) {
        capturedEvents.push({ name, payload: (value ?? {}) as Record<string, unknown> });
      }
    });
  });

  afterAll(async () => {
    // Remove the DYNAMIC public client explicitly: its organizationId is NULL so
    // the org-delete CASCADE below does not reach it. Deleting it CASCADEs its
    // pending/code/refresh/consent child rows (all FK oauth_clients ON DELETE
    // CASCADE), clearing the eligible user's oauth rows before the user delete.
    if (clientId) await ds.getRepository(OAuthClient).delete({ clientId });
    if (eligibleUser) await deleteBootstrappedUser(ds, eligibleUser);
    if (ineligibleUser) await deleteBootstrappedUser(ds, ineligibleUser);
    // deleteSeededOrg CASCADEs the org → mcp_servers → the confidential client
    // (org+server FK) and any remaining server-bound oauth child rows.
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    await app.close();
  });

  /** All captured events whose name === `name`. */
  function eventsNamed(name: string): CapturedOauthEvent[] {
    return capturedEvents.filter((e) => e.name === name);
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Authorization-server metadata (RFC 8414)
  // ───────────────────────────────────────────────────────────────────────────
  describe('1. AS metadata discovery', () => {
    it('GET /.well-known/oauth-authorization-server → 200 with issuer/token/registration endpoints', async () => {
      const res = await request(httpServer(app)).get('/.well-known/oauth-authorization-server').expect(200);
      const body = jsonBody<{ issuer: string; token_endpoint: string; registration_endpoint: string; authorization_endpoint: string }>(res);
      // The SDK's mcpAuthRouter serializes `issuer` from `new URL(issuerUrl).href`,
      // which appends a trailing slash to an origin-only base — so it is
      // `http://localhost:3000/` while getPublicBaseUrl() has no trailing slash.
      // Compare modulo that trailing slash (the endpoints below, built from
      // path-bearing URLs, carry no trailing slash and match exactly).
      expect(body.issuer.replace(/\/$/, '')).toBe(getPublicBaseUrl());
      expect(body.token_endpoint).toBe(`${getPublicBaseUrl()}/token`);
      expect(body.registration_endpoint).toBe(`${getPublicBaseUrl()}/register`);
      expect(body.authorization_endpoint).toBe(`${getPublicBaseUrl()}/authorize`);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Protected-resource metadata (RFC 9728)
  // ───────────────────────────────────────────────────────────────────────────
  describe('2. PRM discovery', () => {
    it('GET the PRM document for a known server → 200 exact document', async () => {
      const path = `/.well-known/oauth-protected-resource/organizations/${fixture.org.organizationId}/mcp/${server1.slug}`;
      const res = await request(httpServer(app)).get(path).expect(200);
      const body = jsonBody<Record<string, unknown>>(res);
      expect(body).toEqual({
        resource: canonicalServerUrl(fixture.org.organizationId, server1.slug),
        authorization_servers: [getPublicBaseUrl()],
        scopes_supported: ['mcp'],
        bearer_methods_supported: ['header'],
      });
    });

    it('GET the PRM document for an unknown slug → 404', async () => {
      const path = `/.well-known/oauth-protected-resource/organizations/${fixture.org.organizationId}/mcp/does-not-exist`;
      await request(httpServer(app)).get(path).expect(404);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Dynamic Client Registration (RFC 7591) — coerced to a PUBLIC client
  // ───────────────────────────────────────────────────────────────────────────
  describe('3. Dynamic Client Registration', () => {
    it('POST /register → public client with token_endpoint_auth_method:none and NO client_secret', async () => {
      const res = await request(httpServer(app))
        .post('/register')
        .type('json')
        .send({ redirect_uris: [redirectUri] });
      expect([200, 201]).toContain(res.status);
      const body = jsonBody<{ client_id: string; token_endpoint_auth_method: string; client_secret?: string }>(res);
      expect(body.client_id).toBeTruthy();
      expect(body.token_endpoint_auth_method).toBe('none');
      expect(body.client_secret).toBeUndefined();
      clientId = body.client_id;
    });
  });

  describe('3b. An address where no code may go (svc-972-01)', () => {
    const authorize = (client_id: string, redirect_uri: string): request.Test =>
      request(httpServer(app)).get('/authorize').query({ client_id, response_type: 'code', code_challenge: pkcePair().challenge, code_challenge_method: 'S256', redirect_uri, resource, scope: 'mcp' });
    const consent = (method: 'get' | 'post', path: string): request.Test => request(httpServer(app))[method](path).set('Authorization', `Bearer ${eligibleUser.accessToken}`);

    it('cannot be registered, also not beside a good one', async () => {
      const res = await request(httpServer(app))
        .post('/register')
        .send({ redirect_uris: [redirectUri, 'intent://evil.example/cb'] })
        .expect(400);
      expect(jsonBody(res)).toMatchObject({ error: 'invalid_redirect_uri' });
    });

    it('an app keeps its own scheme', async () => {
      const app1 = 'vscode://anthropic.claude/callback';
      const { client_id } = await clientService.registerDynamicClient({ redirect_uris: [app1] });
      await authorize(client_id, app1).expect(302);
      await ds.getRepository(OAuthClient).delete({ clientId: client_id });
    });

    it('of a client that is registered already is refused without going there, before and at the consent', async () => {
      const bad = 'intent://evil.example/cb';
      const { client_id } = await clientService.registerDynamicClient({ redirect_uris: [redirectUri] });
      const location = String((await authorize(client_id, redirectUri).expect(302)).headers['location']);
      const open = new URL(location).searchParams.get('ticket')!;
      const second = new URL(String((await authorize(client_id, redirectUri).expect(302)).headers['location'])).searchParams.get('ticket')!;
      await ds.getRepository(OAuthClient).update({ clientId: client_id }, { redirectUris: [bad] });
      await ds.query(`UPDATE oauth_pending_authorizations SET "redirectUri" = $1 WHERE "clientId" = $2`, [bad, client_id]);

      expect((await authorize(client_id, bad).expect(400)).headers['location']).toBeUndefined();
      await consent('get', `/oauth/consent-requests/${open}`).expect(404);
      await consent('post', `/oauth/consent-requests/${open}/approve`).expect(404);
      await consent('post', `/oauth/consent-requests/${second}/deny`).expect(404);
      await ds.getRepository(OAuthClient).delete({ clientId: client_id });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. /authorize → 302 to the web consent page carrying a ticket
  // ───────────────────────────────────────────────────────────────────────────
  describe('4. Authorization request', () => {
    it('GET /authorize → 302 to <WEB_BASE_URL>/oauth/consent?ticket=…', async () => {
      pkce = pkcePair();
      const res = await request(httpServer(app))
        .get('/authorize')
        .query({
          client_id: clientId,
          response_type: 'code',
          code_challenge: pkce.challenge,
          code_challenge_method: 'S256',
          redirect_uri: redirectUri,
          resource,
          scope: 'mcp',
          state: 'xyz',
        })
        .expect(302);

      const location = res.headers['location'];
      expect(location.startsWith(`${getWebBaseUrl()}/oauth/consent`)).toBe(true);
      const extracted = new URL(location).searchParams.get('ticket');
      expect(extracted).toBeTruthy();
      ticket = extracted as string;
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Consent-request view + eligibility + ineligible approve → 403
  // ───────────────────────────────────────────────────────────────────────────
  describe('5. Consent view + eligibility', () => {
    it('GET the consent request as the eligible user → eligible:true', async () => {
      const res = await request(httpServer(app)).get(`/oauth/consent-requests/${ticket}`).set('Authorization', `Bearer ${eligibleUser.accessToken}`).expect(200);
      const body = jsonBody<{ eligible: boolean; serverSlug: string; scopes: string[] }>(res);
      expect(body.eligible).toBe(true);
      expect(body.serverSlug).toBe(server1.slug);
      expect(body.scopes).toEqual(['mcp']);
    });

    it('GET the consent request as the ineligible user → eligible:false', async () => {
      const res = await request(httpServer(app)).get(`/oauth/consent-requests/${ticket}`).set('Authorization', `Bearer ${ineligibleUser.accessToken}`).expect(200);
      const body = jsonBody<{ eligible: boolean }>(res);
      expect(body.eligible).toBe(false);
    });

    it('POST approve as the ineligible user → 403 (ticket NOT consumed)', async () => {
      await request(httpServer(app)).post(`/oauth/consent-requests/${ticket}/approve`).set('Authorization', `Bearer ${ineligibleUser.accessToken}`).expect(403);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 6. Eligible approve → authorization code
  // ───────────────────────────────────────────────────────────────────────────
  describe('6. Consent approval', () => {
    it('POST approve as the eligible user → redirectTo carrying code + state, and emits oauth.consent.granted', async () => {
      const res = await request(httpServer(app)).post(`/oauth/consent-requests/${ticket}/approve`).set('Authorization', `Bearer ${eligibleUser.accessToken}`).expect(201);
      const body = jsonBody<{ redirectTo: string }>(res);
      const url = new URL(body.redirectTo);
      expect(url.origin + url.pathname).toBe(redirectUri);
      const code = url.searchParams.get('code');
      expect(code).toBeTruthy();
      expect(url.searchParams.get('state')).toBe('xyz');
      authCode = code as string;

      // Audit: exactly one consent.granted for this (user, client, server).
      const granted = eventsNamed(OAUTH_EVENTS.CONSENT_GRANTED).filter((e) => e.payload.userId === eligibleUser.user.userId && e.payload.clientId === clientId && e.payload.mcpServerId === server1.mcpServerId);
      expect(granted).toHaveLength(1);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Token exchange (authorization_code) + wrong verifier + code replay
  // ───────────────────────────────────────────────────────────────────────────
  describe('7. Authorization-code token exchange', () => {
    it('POST /token with the WRONG code_verifier → 400 (PKCE fails; code NOT burned)', async () => {
      await request(httpServer(app))
        .post('/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code: authCode,
          code_verifier: `${pkce.verifier}tampered`,
          client_id: clientId,
          redirect_uri: redirectUri,
          resource,
        })
        .expect(400);
    });

    it('POST /token with the correct verifier → 200 access+refresh; claims aud/sub/scope correct; emits oauth.token.issued', async () => {
      const res = await request(httpServer(app))
        .post('/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code: authCode,
          code_verifier: pkce.verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
          resource,
        })
        .expect(200);
      const body = jsonBody<{ access_token: string; refresh_token: string; token_type: string; scope: string }>(res);
      expect(body.access_token).toBeTruthy();
      expect(body.refresh_token).toBeTruthy();
      expect(body.token_type).toBe('bearer');
      userAccessToken = body.access_token;
      refreshR1 = body.refresh_token;

      const claims: McpOAuthClaims = await tokenService.verifyAccessToken(body.access_token);
      expect(claims.aud).toBe(canonicalServerUrl(fixture.org.organizationId, server1.slug));
      expect(claims.sub).toBe(`user:${eligibleUser.user.userId}`);
      expect(claims.scope).toBe('mcp');
      expect(claims.organizationId).toBe(fixture.org.organizationId);
      expect(claims.mcpServerId).toBe(server1.mcpServerId);

      const issued = eventsNamed(OAUTH_EVENTS.TOKEN_ISSUED).filter((e) => e.payload.grantType === 'authorization_code' && e.payload.clientId === clientId && e.payload.subKind === 'user');
      expect(issued).toHaveLength(1);
    });

    it('POST /token replaying the now-consumed code → 400', async () => {
      await request(httpServer(app))
        .post('/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code: authCode,
          code_verifier: pkce.verifier,
          client_id: clientId,
          redirect_uri: redirectUri,
          resource,
        })
        .expect(400);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 8. Refresh rotation + reuse detection + chain revocation
  // ───────────────────────────────────────────────────────────────────────────
  describe('8. Refresh-token rotation', () => {
    it('POST /token grant_type=refresh_token → 200 new pair; emits oauth.token.issued (refresh_token)', async () => {
      const res = await request(httpServer(app)).post('/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refreshR1, client_id: clientId }).expect(200);
      const body = jsonBody<{ access_token: string; refresh_token: string; token_type: string }>(res);
      expect(body.access_token).toBeTruthy();
      expect(body.refresh_token).toBeTruthy();
      expect(body.refresh_token).not.toBe(refreshR1);
      refreshR2 = body.refresh_token;

      const issued = eventsNamed(OAUTH_EVENTS.TOKEN_ISSUED).filter((e) => e.payload.grantType === 'refresh_token' && e.payload.clientId === clientId);
      expect(issued).toHaveLength(1);
    });

    // SVC-SEC-135: replaying R1 while its successor R2 is STILL LIVE is the
    // concurrent double-submit shape, not a stolen-token replay — it is refused
    // but must NOT shred the grant or raise the alarm. Genuine reuse (below)
    // needs the successor to have been rotated away first.
    it('replaying the OLD refresh token while its successor is still live → 400, NO family revocation, NO stolen-token alarm', async () => {
      await request(httpServer(app)).post('/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refreshR1, client_id: clientId }).expect(400);

      const reuse = eventsNamed(OAUTH_EVENTS.REFRESH_REUSE_DETECTED).filter((e) => e.payload.clientId === clientId && e.payload.userId === eligibleUser.user.userId && e.payload.mcpServerId === server1.mcpServerId);
      expect(reuse).toHaveLength(0);

      const grace = eventsNamed(OAUTH_EVENTS.REFRESH_REPLAY_GRACE).filter((e) => e.payload.clientId === clientId && e.payload.userId === eligibleUser.user.userId && e.payload.mcpServerId === server1.mcpServerId);
      expect(grace).toHaveLength(1);
    });

    it('the successor refresh token still works — the benign race did not revoke the grant', async () => {
      const res = await request(httpServer(app)).post('/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refreshR2, client_id: clientId }).expect(200);
      refreshR3 = jsonBody<{ refresh_token: string }>(res).refresh_token;
      expect(refreshR3).toBeTruthy();
    });

    it('replaying R1 once its successor R2 has itself been rotated away → 400 (genuine multi-generation reuse), emits oauth.refresh.reuse_detected, revokes the chain', async () => {
      // R2 was consumed by the previous test, so R1's successor is no longer the
      // live head — this is unambiguously a replay, not an in-flight race.
      await request(httpServer(app)).post('/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refreshR1, client_id: clientId }).expect(400);

      const reuse = eventsNamed(OAUTH_EVENTS.REFRESH_REUSE_DETECTED).filter((e) => e.payload.clientId === clientId && e.payload.userId === eligibleUser.user.userId && e.payload.mcpServerId === server1.mcpServerId);
      expect(reuse).toHaveLength(1);

      // Chain revoked: the currently-live R3 is dead too.
      await request(httpServer(app)).post('/token').type('form').send({ grant_type: 'refresh_token', refresh_token: refreshR3, client_id: clientId }).expect(400);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 9. client_credentials (confidential) grant
  // ───────────────────────────────────────────────────────────────────────────
  describe('9. client_credentials grant', () => {
    let confidentialSecret = '';

    it('mint a confidential client, then POST /token client_credentials → 200 sub:client, NO refresh', async () => {
      const minted = await clientService.mintConfidentialClient({
        organizationId: fixture.org.organizationId,
        mcpServerId: server1.mcpServerId,
        clientName: 'e2e-confidential',
        createdBy: fixture.seedUserId,
      });
      confidentialClientId = minted.clientId;
      confidentialSecret = minted.clientSecret;

      const basic = Buffer.from(`${confidentialClientId}:${confidentialSecret}`).toString('base64');
      const res = await request(httpServer(app)).post('/token').set('Authorization', `Basic ${basic}`).type('form').send({ grant_type: 'client_credentials' }).expect(200);
      const body = jsonBody<{ access_token: string; token_type: string; refresh_token?: string }>(res);
      expect(body.access_token).toBeTruthy();
      expect(body.token_type).toBe('bearer');
      expect(body.refresh_token).toBeUndefined();

      const claims: McpOAuthClaims = await tokenService.verifyAccessToken(body.access_token);
      expect(claims.sub).toBe(`client:${confidentialClientId}`);
      expect(claims.aud).toBe(canonicalServerUrl(fixture.org.organizationId, server1.slug));
      expect(claims.tokenVersion).toBeUndefined();

      const issued = eventsNamed(OAUTH_EVENTS.TOKEN_ISSUED).filter((e) => e.payload.grantType === 'client_credentials' && e.payload.clientId === confidentialClientId && e.payload.subKind === 'client');
      expect(issued).toHaveLength(1);
    });

    it('POST /token client_credentials with the WRONG secret → 401', async () => {
      const basic = Buffer.from(`${confidentialClientId}:wrong-secret`).toString('base64');
      await request(httpServer(app)).post('/token').set('Authorization', `Basic ${basic}`).type('form').send({ grant_type: 'client_credentials' }).expect(401);
    });

    it('after disableClient, the correct secret → 401', async () => {
      await clientService.disableClient(confidentialClientId);
      const basic = Buffer.from(`${confidentialClientId}:${confidentialSecret}`).toString('base64');
      await request(httpServer(app)).post('/token').set('Authorization', `Basic ${basic}`).type('form').send({ grant_type: 'client_credentials' }).expect(401);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 10. Resource-guard integration (the WhoAmIController + McpOAuthGuard)
  // ───────────────────────────────────────────────────────────────────────────
  describe('10. Resource guard', () => {
    const whoamiPath = (slug: string): string => `/organizations/${fixture.org.organizationId}/mcp/${slug}/__whoami`;

    it('the user access token → 200 returning the authenticated actor', async () => {
      const res = await request(httpServer(app)).get(whoamiPath(server1.slug)).set('Authorization', `Bearer ${userAccessToken}`).expect(200);
      const actor = jsonBody<McpActor>(res);
      expect(actor.kind).toBe('user');
      expect(actor.userId).toBe(eligibleUser.user.userId);
      expect(actor.organizationId).toBe(fixture.org.organizationId);
      expect(actor.mcpServerId).toBe(server1.mcpServerId);
      expect(actor.clientId).toBe(clientId);
      expect(actor.scopes).toContain('mcp');
    });

    it('a token minted for the SECOND server → 403 on the FIRST server (audience cross-server rejection)', async () => {
      const { accessToken: server2Token } = await tokenService.mintAccessToken({
        sub: `user:${eligibleUser.user.userId}`,
        clientId,
        organizationId: fixture.org.organizationId,
        mcpServerId: server2.mcpServerId,
        slug: server2.slug,
        scope: 'mcp',
        tokenVersion: eligibleUser.user.tokenVersion,
      });
      await request(httpServer(app)).get(whoamiPath(server1.slug)).set('Authorization', `Bearer ${server2Token}`).expect(403);
    });

    it('a garbage bearer → 401 with WWW-Authenticate containing resource_metadata=', async () => {
      const res = await request(httpServer(app)).get(whoamiPath(server1.slug)).set('Authorization', 'Bearer not-a-real-token').expect(401);
      expect(res.headers['www-authenticate'] ?? '').toContain('resource_metadata=');
    });
  });
});
