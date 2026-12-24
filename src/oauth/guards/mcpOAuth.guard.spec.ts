import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { McpOAuthGuard } from './mcpOAuth.guard.js';
import { canonicalServerUrl } from '../oauth.config.js';
import type { McpActor, McpOAuthClaims } from '../oauth.types.js';
import { OAuthTokenInvalidError } from '../oauth.types.js';
import type { OAuthTokenService } from '../services/oauthToken.service.js';
import type { McpServerLookupService } from '../services/mcpServerLookup.service.js';
import type { OAuthClientService } from '../services/oauthClient.service.js';
import type { OAuthAuthorizationService } from '../services/oauthAuthorization.service.js';
import type { UserService } from '../../auth/services/user.service.js';

const ORG_ID = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
const SLUG = 'hr-tools';
const SERVER_ID = 'srv-1';
const CLIENT_ID = 'client_deadbeef';
const USER_ID = 'user-uuid-1';
const TOKEN_VERSION = 7;
const CONSENT_ID = 'consent-1';

// PRM URL the guard advertises on the 401 bootstrap (RFC 9728) — mirrors the
// ProtectedResourceMetadataController route; base is the dev default (test env
// leaves PUBLIC_BASE_URL unset).
const PRM_URL = `http://localhost:3000/.well-known/oauth-protected-resource/organizations/${ORG_ID}/mcp/${SLUG}`;

function userClaims(over: Partial<McpOAuthClaims> = {}): McpOAuthClaims {
  return {
    iss: 'http://localhost:3000',
    aud: canonicalServerUrl(ORG_ID, SLUG),
    sub: `user:${USER_ID}`,
    client_id: CLIENT_ID,
    organizationId: ORG_ID,
    mcpServerId: SERVER_ID,
    scope: 'mcp read',
    tokenVersion: TOKEN_VERSION,
    consentGrantId: CONSENT_ID,
    jti: 'jti-1',
    iat: 0,
    exp: 0,
    ...over,
  };
}

function clientClaims(over: Partial<McpOAuthClaims> = {}): McpOAuthClaims {
  const base = userClaims({ sub: `client:${CLIENT_ID}`, ...over });
  // client-subject tokens never carry a tokenVersion or a consent
  delete base.tokenVersion;
  delete base.consentGrantId;
  return base;
}

interface Fakes {
  tokenService: { verifyAccessToken: jest.Mock };
  serverLookup: { findEnabled: jest.Mock };
  clientService: { getClientRow: jest.Mock };
  userService: { findActiveById: jest.Mock; computeUserPermissions: jest.Mock };
  authorization: { isConsentStanding: jest.Mock };
}

function makeGuard(): { guard: McpOAuthGuard } & Fakes {
  const tokenService = { verifyAccessToken: jest.fn() };
  const serverLookup = { findEnabled: jest.fn() };
  const clientService = { getClientRow: jest.fn() };
  const userService = { findActiveById: jest.fn(), computeUserPermissions: jest.fn() };
  const authorization = { isConsentStanding: jest.fn().mockResolvedValue(true) };
  const guard = new McpOAuthGuard(
    tokenService as unknown as OAuthTokenService,
    serverLookup as unknown as McpServerLookupService,
    clientService as unknown as OAuthClientService,
    userService as unknown as UserService,
    authorization as unknown as OAuthAuthorizationService,
  );
  return { guard, tokenService, serverLookup, clientService, userService, authorization };
}

interface Ctx {
  context: ExecutionContext;
  req: { params: Record<string, string>; headers: Record<string, string>; mcpActor?: McpActor };
  setHeader: jest.Mock;
}

function makeCtx(opts: { authorization?: string; orgId?: string; slug?: string } = {}): Ctx {
  const req: Ctx['req'] = { params: { orgId: opts.orgId ?? ORG_ID, slug: opts.slug ?? SLUG }, headers: {} };
  if (opts.authorization !== undefined) req.headers.authorization = opts.authorization;
  const setHeader = jest.fn();
  const res = { setHeader };
  const context = {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as unknown as ExecutionContext;
  return { context, req, setHeader };
}

/** Wires every earlier step to PASS so a test can isolate one rejection branch. */
function primeHappyPath(f: Fakes, claims: McpOAuthClaims): void {
  f.tokenService.verifyAccessToken.mockResolvedValue(claims);
  f.serverLookup.findEnabled.mockResolvedValue({ mcpServerId: SERVER_ID, organizationId: ORG_ID, slug: SLUG, isEnabled: true });
  f.clientService.getClientRow.mockResolvedValue({ clientId: CLIENT_ID, disabledAt: null });
  f.userService.findActiveById.mockResolvedValue({ userId: USER_ID, tokenVersion: TOKEN_VERSION, isAccountActive: true });
  f.userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG_ID, permissions: [PermissionENUM.FLOW_EXECUTE] }]);
}

async function statusOf(fn: () => Promise<unknown>): Promise<number> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof UnauthorizedException || e instanceof ForbiddenException) return e.getStatus();
    throw e;
  }
  throw new Error('expected a rejection but the guard returned');
}

describe('McpOAuthGuard', () => {
  it.each(['', 'read', 'mcpx'])('refuses a token with the scope "%s", which lacks mcp, with 403 insufficient_scope (svc-070-01)', async (scope) => {
    const { guard, ...f } = makeGuard();
    primeHappyPath(f, userClaims({ scope }));
    const { context, setHeader } = makeCtx({ authorization: 'Bearer t' });
    expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', expect.stringMatching(/error="insufficient_scope".*scope="mcp"/));
  });

  // ── Step 1: bearer present ────────────────────────────────────────────────
  describe('step 1 — bearer token presence', () => {
    it('rejects a missing Authorization header with 401 + PRM WWW-Authenticate (no error attr)', async () => {
      const { guard, ...f } = makeGuard();
      const { context, setHeader } = makeCtx({}); // no authorization

      await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthorizedException);
      expect(await statusOf(() => guard.canActivate(makeCtx({}).context))).toBe(401);
      expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', `Bearer resource_metadata="${PRM_URL}"`);
      expect(f.tokenService.verifyAccessToken).not.toHaveBeenCalled();
    });

    it('rejects a malformed Authorization header (not "Bearer <token>") with 401 + PRM header', async () => {
      const { guard, ...f } = makeGuard();
      const { context, setHeader } = makeCtx({ authorization: 'Basic abc123' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(401);
      expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', `Bearer resource_metadata="${PRM_URL}"`);
      expect(f.tokenService.verifyAccessToken).not.toHaveBeenCalled();
    });
  });

  // ── Step 2: JWT verify ────────────────────────────────────────────────────
  describe('step 2 — JWT signature/exp/iss verification', () => {
    it('rejects a token that fails verifyAccessToken with 401 + error="invalid_token" (+ PRM)', async () => {
      const { guard, ...f } = makeGuard();
      f.tokenService.verifyAccessToken.mockRejectedValue(new OAuthTokenInvalidError('invalid_signature'));
      const { context, setHeader } = makeCtx({ authorization: 'Bearer sometoken' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(401);
      expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', `Bearer error="invalid_token", resource_metadata="${PRM_URL}"`);
      expect(f.tokenService.verifyAccessToken).toHaveBeenCalledWith('sometoken');
    });
  });

  // ── Step 3: audience exact compare ────────────────────────────────────────
  describe('step 3 — audience is an EXACT string compare', () => {
    it('rejects a token minted for slug "a" when the request targets slug "a2" with 403', async () => {
      const { guard, ...f } = makeGuard();
      // aud is bound to slug "a"; request path targets "a2" — a prefix, must NOT pass.
      primeHappyPath(f, userClaims({ aud: canonicalServerUrl(ORG_ID, 'a') }));
      const { context, setHeader } = makeCtx({ authorization: 'Bearer t', slug: 'a2' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
      expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', expect.stringContaining('error="insufficient_scope"'));
    });

    it('rejects when aud belongs to a different org even if slug matches', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims({ aud: canonicalServerUrl('some-other-org', SLUG) }));
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });
  });

  // ── Step 4: org match ─────────────────────────────────────────────────────
  describe('step 4 — path orgId equals claim organizationId', () => {
    it('rejects when the claim organizationId differs from the path orgId with 403', async () => {
      const { guard, ...f } = makeGuard();
      // Keep aud consistent with the path (so step 3 passes) but tamper organizationId only.
      primeHappyPath(f, userClaims({ organizationId: 'a-different-org' }));
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });
  });

  // ── Step 5: server row ────────────────────────────────────────────────────
  describe('step 5 — enabled server row whose mcpServerId matches the claim', () => {
    it('rejects when no enabled server row exists with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.serverLookup.findEnabled.mockResolvedValue(null);
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });

    it('rejects when the server row mcpServerId differs from the claim mcpServerId with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.serverLookup.findEnabled.mockResolvedValue({ mcpServerId: 'a-different-server', organizationId: ORG_ID, slug: SLUG, isEnabled: true });
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });
  });

  // ── Step 6: client row ────────────────────────────────────────────────────
  describe('step 6 — client row exists and is not disabled', () => {
    it('rejects when the client row is missing with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.clientService.getClientRow.mockResolvedValue(null);
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });

    it('rejects when the client row is disabled (disabledAt set) with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.clientService.getClientRow.mockResolvedValue({ clientId: CLIENT_ID, disabledAt: new Date() });
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });
  });

  // ── Step 7: subject-scheme discrimination (fail-closed) ───────────────────
  describe('step 7 — subject-scheme discrimination is fail-closed', () => {
    it('rejects a sub with an unrecognized scheme (e.g. "service:abc") with 403, instead of silently bucketing as a client', async () => {
      const { guard, ...f } = makeGuard();
      // Cast: this deliberately exercises a sub scheme outside our own
      // template-literal union — a forged/future token isn't bound by our types.
      primeHappyPath(f, userClaims({ sub: 'service:abc' as McpOAuthClaims['sub'] }));
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
      expect(f.userService.findActiveById).not.toHaveBeenCalled();
    });

    it('rejects a bare sub with no scheme prefix at all (e.g. "abc123") with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims({ sub: 'abc123' as McpOAuthClaims['sub'] }));
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
      expect(f.userService.findActiveById).not.toHaveBeenCalled();
    });
  });

  // ── Step 8: the consent behind a user token (svc-071-01) ──────────────────
  describe('step 8 — a user token is only as good as the consent it was issued under', () => {
    it('answers 401 invalid_token when that consent was revoked', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.authorization.isConsentStanding.mockResolvedValue(false);
      const { context, req, setHeader } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(401);
      expect(f.authorization.isConsentStanding).toHaveBeenCalledWith({ consentGrantId: CONSENT_ID, userId: USER_ID, clientId: CLIENT_ID, mcpServerId: SERVER_ID, organizationId: ORG_ID });
      expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', expect.stringContaining('error="invalid_token"'));
      expect(req.mcpActor).toBeUndefined();
    });

    it('refuses a user token that names no consent', async () => {
      const { guard, ...f } = makeGuard();
      const claims = userClaims();
      delete claims.consentGrantId;
      primeHappyPath(f, claims);

      expect(await statusOf(() => guard.canActivate(makeCtx({ authorization: 'Bearer t' }).context))).toBe(401);
    });

    it('asks nothing for a client token: no user consented to it', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, clientClaims());

      await expect(guard.canActivate(makeCtx({ authorization: 'Bearer t' }).context)).resolves.toBe(true);
      expect(f.authorization.isConsentStanding).not.toHaveBeenCalled();
    });
  });

  // ── Step 7: user-subject tokenVersion enforcement ─────────────────────────
  describe('step 7 — user-subject tokens re-check tokenVersion (revocation enforcement)', () => {
    it('rejects an empty-user-id sub of exactly "user:" with 403 (findActiveById("") returns null)', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims({ sub: 'user:' }));
      f.userService.findActiveById.mockResolvedValue(null);
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
      expect(f.userService.findActiveById).toHaveBeenCalledWith('');
    });

    it('rejects when the user no longer exists / is inactive with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.userService.findActiveById.mockResolvedValue(null);
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });

    it('rejects a user token whose tokenVersion claim is UNDEFINED with 403 (revocation must not be bypassable)', async () => {
      const { guard, ...f } = makeGuard();
      const claims = userClaims();
      delete claims.tokenVersion; // user token with no version — must be treated as a mismatch
      primeHappyPath(f, claims);
      f.userService.findActiveById.mockResolvedValue({ userId: USER_ID, tokenVersion: TOKEN_VERSION, isAccountActive: true });
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });

    it('rejects a user token whose tokenVersion is STALE (differs from the DB) with 403', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims({ tokenVersion: TOKEN_VERSION }));
      f.userService.findActiveById.mockResolvedValue({ userId: USER_ID, tokenVersion: TOKEN_VERSION + 1, isAccountActive: true });
      const { context } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
    });
  });

  // ── Success: actor attachment ─────────────────────────────────────────────
  describe('success — attaches req.mcpActor', () => {
    it('attaches a user actor (kind=user, userId set, scopes split) and never touches the user check when versions match', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims({ scope: 'mcp read write' }));
      const { context, req } = makeCtx({ authorization: 'Bearer t' });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.mcpActor).toEqual({
        kind: 'user',
        userId: USER_ID,
        clientId: CLIENT_ID,
        organizationId: ORG_ID,
        mcpServerId: SERVER_ID,
        scopes: ['mcp', 'read', 'write'],
      });
      expect(f.userService.findActiveById).toHaveBeenCalledWith(USER_ID);
    });

    it('attaches a client actor (kind=client, userId undefined) and SKIPS the user/tokenVersion check for a client: sub', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, clientClaims());
      const { context, req } = makeCtx({ authorization: 'Bearer t' });

      await expect(guard.canActivate(context)).resolves.toBe(true);
      expect(req.mcpActor).toEqual({
        kind: 'client',
        userId: undefined,
        clientId: CLIENT_ID,
        organizationId: ORG_ID,
        mcpServerId: SERVER_ID,
        scopes: ['mcp', 'read'],
      });
      expect(f.userService.findActiveById).not.toHaveBeenCalled();
      expect(f.userService.computeUserPermissions).not.toHaveBeenCalled();
    });
  });

  // ── Step 9: FLOW_EXECUTE RBAC enforcement (C-7) ───────────────────────────
  describe('step 9 — live FLOW_EXECUTE permission check (C-7)', () => {
    it('rejects a user token with 403 insufficient_scope when user lacks FLOW_EXECUTE in target org', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.userService.computeUserPermissions.mockResolvedValue([{ organizationId: ORG_ID, permissions: [PermissionENUM.FLOW_READ] }]);
      const { context, req, setHeader } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
      expect(req.mcpActor).toBeUndefined();
      expect(setHeader).toHaveBeenCalledWith('WWW-Authenticate', expect.stringMatching(/error="insufficient_scope"/));
    });

    it('rejects a user token with 403 when user holds FLOW_EXECUTE only in another org', async () => {
      const { guard, ...f } = makeGuard();
      primeHappyPath(f, userClaims());
      f.userService.computeUserPermissions.mockResolvedValue([{ organizationId: 'other-org-uuid', permissions: [PermissionENUM.FLOW_EXECUTE] }]);
      const { context, req } = makeCtx({ authorization: 'Bearer t' });

      expect(await statusOf(() => guard.canActivate(context))).toBe(403);
      expect(req.mcpActor).toBeUndefined();
    });
  });
});
