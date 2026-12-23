import { UnauthorizedException } from '@nestjs/common';
import express from 'express';
import request from 'supertest';
import type { Response as SupertestResponse } from 'supertest';
import { canonicalServerUrl } from '../oauth.config.js';
import type { OAuthClientService } from '../services/oauthClient.service.js';
import type { OAuthTokenService } from '../services/oauthToken.service.js';
import type { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import type { OauthAuditService } from '../services/oauthAudit.service.js';
import { clientCredentialsBranch } from './clientCredentialsBranch.js';

const CLIENT_ID = 'client_abc123';
const CLIENT_SECRET = 's3cret-value';
const ORG_ID = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
const MCP_SERVER_ID = 'srv-1';
const SLUG = 'hr-tools';

const fakeClient = { clientId: CLIENT_ID, organizationId: ORG_ID, mcpServerId: MCP_SERVER_ID, scope: 'mcp' };
const fakeServer = { mcpServerId: MCP_SERVER_ID, organizationId: ORG_ID, slug: SLUG, isEnabled: true };

type TokenBody = { access_token?: string; token_type?: string; expires_in?: number; scope?: string; refresh_token?: string; error?: string; fellThrough?: boolean };
const body = (res: SupertestResponse): TokenBody => res.body as TokenBody;

/** Faithful-enough JWT: header.payload.sig with a base64url JSON payload the test can decode. */
function b64url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
function makeFakeJwt(payload: Record<string, unknown>): string {
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}.sig`;
}
function decodeJwt(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('clientCredentialsBranch', () => {
  const clientService = { authenticateConfidential: jest.fn() };
  const tokenService = { mintAccessToken: jest.fn() };
  const serverLookup = { findByIdInOrg: jest.fn() };
  const auditService = { record: jest.fn() };

  let app: express.Express;
  let sentinelHits: number;

  beforeEach(() => {
    jest.clearAllMocks();
    sentinelHits = 0;
    // mintAccessToken echoes the params it received into a decodable token so the
    // test asserts what the branch actually wired through (real behavior, not mock identity).
    tokenService.mintAccessToken.mockImplementation((p: Record<string, unknown>) => Promise.resolve({ accessToken: makeFakeJwt({ sub: p.sub, scope: p.scope, client_id: p.clientId }), expiresIn: 3600 }));

    app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use(clientCredentialsBranch(clientService as unknown as OAuthClientService, tokenService as unknown as OAuthTokenService, serverLookup as unknown as McpServerLookupService, auditService as unknown as OauthAuditService));
    // Sentinel proves the branch called next() and did NOT act.
    app.post('/token', (_req, res) => {
      sentinelHits += 1;
      res.status(299).json({ fellThrough: true });
    });
    app.get('/authorize', (_req, res) => {
      sentinelHits += 1;
      res.status(299).json({ fellThrough: true });
    });
  });

  it('client_credentials happy path (Basic auth) → 200 access_token, no refresh_token, sub=client:<id>', async () => {
    clientService.authenticateConfidential.mockResolvedValue(fakeClient);
    serverLookup.findByIdInOrg.mockResolvedValue(fakeServer);

    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    const res = await request(app).post('/token').set('Authorization', `Basic ${basic}`).type('form').send({ grant_type: 'client_credentials' });

    expect(res.status).toBe(200);
    expect(body(res).token_type).toBe('bearer');
    expect(body(res).expires_in).toBe(3600);
    expect(body(res).scope).toBe('mcp');
    expect(res.body).not.toHaveProperty('refresh_token');
    expect(sentinelHits).toBe(0);

    // Credentials extracted from the Basic header and passed to authenticateConfidential.
    expect(clientService.authenticateConfidential).toHaveBeenCalledWith(CLIENT_ID, CLIENT_SECRET);
    // Bound server resolved org-scoped to recover the slug.
    expect(serverLookup.findByIdInOrg).toHaveBeenCalledWith(MCP_SERVER_ID, ORG_ID);

    // The minted token carries the client subject.
    const claims = decodeJwt(body(res).access_token as string);
    expect(claims.sub).toBe(`client:${CLIENT_ID}`);

    // Minted with the resolved slug and WITHOUT a tokenVersion (client tokens never carry one).
    const mintCalls = tokenService.mintAccessToken.mock.calls as unknown as Array<[Record<string, unknown>]>;
    const mintArg = mintCalls[0][0];
    expect(mintArg.slug).toBe(SLUG);
    expect(mintArg.organizationId).toBe(ORG_ID);
    expect(mintArg.mcpServerId).toBe(MCP_SERVER_ID);
    expect(mintArg).not.toHaveProperty('tokenVersion');

    // audit: TOKEN_ISSUED for the client_credentials grant (client subject, ids only)
    expect(auditService.record).toHaveBeenCalledWith('oauth.token.issued', {
      clientId: CLIENT_ID,
      subKind: 'client',
      organizationId: ORG_ID,
      mcpServerId: MCP_SERVER_ID,
      grantType: 'client_credentials',
    });
  });

  it('accepts client_secret_post (body client_id/client_secret) → 200', async () => {
    clientService.authenticateConfidential.mockResolvedValue(fakeClient);
    serverLookup.findByIdInOrg.mockResolvedValue(fakeServer);

    const res = await request(app).post('/token').type('form').send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });

    expect(res.status).toBe(200);
    expect(clientService.authenticateConfidential).toHaveBeenCalledWith(CLIENT_ID, CLIENT_SECRET);
  });

  it('wrong secret → 401 invalid_client with WWW-Authenticate: Basic', async () => {
    clientService.authenticateConfidential.mockRejectedValue(new UnauthorizedException('invalid client credentials'));

    const res = await request(app).post('/token').type('form').send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: 'wrong' });

    expect(res.status).toBe(401);
    expect(body(res).error).toBe('invalid_client');
    expect(res.headers['www-authenticate']).toMatch(/Basic/);
    expect(tokenService.mintAccessToken).not.toHaveBeenCalled();
    expect(auditService.record).toHaveBeenCalledWith('oauth.token.refused', { clientId: CLIENT_ID, grantType: 'client_credentials', reason: 'invalid_client' });
  });

  it('a database that is down while the client is checked → 503 server_error, not "your secret is wrong" (svc-070-03)', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    clientService.authenticateConfidential.mockRejectedValue(new Error('Connection terminated unexpectedly'));

    const res = await request(app).post('/token').type('form').send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'server_error', error_description: expect.any(String) as unknown });
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.any(String), 'Connection terminated unexpectedly');
    expect(auditService.record).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('missing credentials on a client_credentials request → 401 invalid_client', async () => {
    const res = await request(app).post('/token').type('form').send({ grant_type: 'client_credentials' });

    expect(res.status).toBe(401);
    expect(body(res).error).toBe('invalid_client');
    expect(clientService.authenticateConfidential).not.toHaveBeenCalled();
  });

  it('resource mismatch → 400 invalid_target', async () => {
    clientService.authenticateConfidential.mockResolvedValue(fakeClient);
    serverLookup.findByIdInOrg.mockResolvedValue(fakeServer);

    const res = await request(app).post('/token').type('form').send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, resource: 'http://localhost:3000/organizations/other-org/mcp/wrong-server' });

    expect(res.status).toBe(400);
    expect(body(res).error).toBe('invalid_target');
    expect(tokenService.mintAccessToken).not.toHaveBeenCalled();
    expect(auditService.record).toHaveBeenCalledWith('oauth.token.refused', { clientId: CLIENT_ID, grantType: 'client_credentials', reason: 'invalid_target' });
  });

  it('matching resource (RFC 8707) → 200', async () => {
    clientService.authenticateConfidential.mockResolvedValue(fakeClient);
    serverLookup.findByIdInOrg.mockResolvedValue(fakeServer);

    const res = await request(app)
      .post('/token')
      .type('form')
      .send({ grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, resource: canonicalServerUrl(ORG_ID, SLUG) });

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty('refresh_token');
  });

  it('grant_type=authorization_code on POST /token → falls through to next() (branch does not act)', async () => {
    const res = await request(app).post('/token').type('form').send({ grant_type: 'authorization_code', code: 'abc' });

    expect(res.status).toBe(299);
    expect(body(res).fellThrough).toBe(true);
    expect(sentinelHits).toBe(1);
    expect(clientService.authenticateConfidential).not.toHaveBeenCalled();
  });

  it('non-/token OAuth route (GET /authorize) → falls through untouched', async () => {
    const res = await request(app).get('/authorize');

    expect(res.status).toBe(299);
    expect(sentinelHits).toBe(1);
    expect(clientService.authenticateConfidential).not.toHaveBeenCalled();
  });

  // Same normalization defect class as SVC-SEC-132 (oauthThrottle): Express 5
  // routes `/Token` and `/token/` to the `/token` handler, but an exact `req.path
  // !== '/token'` compare falls through, so the SDK router — which REFUSES
  // client_credentials — answers instead. A client that spells the path with a
  // capital or a trailing slash silently loses the grant it is entitled to, and
  // the attempt never reaches this branch's audit trail.
  it.each(['/token/', '/Token', '/TOKEN/'])('acts on %s — Express routes it to /token, so the branch must too', async (path) => {
    clientService.authenticateConfidential.mockResolvedValue(fakeClient);
    serverLookup.findByIdInOrg.mockResolvedValue(fakeServer);

    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64');
    const res = await request(app).post(path).set('Authorization', `Basic ${basic}`).type('form').send({ grant_type: 'client_credentials' });

    expect(res.status).toBe(200);
    expect(body(res)).toHaveProperty('access_token');
    // Did NOT fall through to the SDK router (which would refuse the grant).
    expect(sentinelHits).toBe(0);
  });
});
