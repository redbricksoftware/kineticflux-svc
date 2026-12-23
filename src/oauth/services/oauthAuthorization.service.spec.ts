// svc/src/oauth/services/oauthAuthorization.service.spec.ts
import { withImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import { Test } from '@nestjs/testing';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthPendingAuthorization } from '@kineticflux/shared-dto/oauth/oauthPendingAuthorization.entity';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { InvalidGrantError, InvalidTargetError, InvalidRequestError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { canonicalServerUrl } from '../oauth.config.js';
import { McpServerLookupService } from './mcpServerLookup.service.js';
import { OAuthAuthorizationService } from './oauthAuthorization.service.js';
import { OauthAuditService } from './oauthAudit.service.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

const ORG = '11111111-1111-1111-1111-111111111111';
const SLUG = 'hr-tools';
const SERVER_ID = 'mcp-server-1';
const SERVER_NAME = 'HR Tools';
const ORG_NAME = 'Acme Inc';
const CLIENT_ID = 'client_abcdef0123456789abcdef0123456789';
const CLIENT_NAME = 'MCP Inspector';
const USER_ID = '22222222-2222-2222-2222-222222222222';
const REDIRECT = 'https://inspector.example.com/callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const SCOPES = ['mcp'];
const RESOURCE = canonicalServerUrl(ORG, SLUG);

/**
 * The resolved virtual MCP server that `resolveResource` returns for RESOURCE.
 * Only the fields `createPendingAuthorization` reads are populated.
 */
function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    mcpServerId: SERVER_ID,
    organizationId: ORG,
    slug: SLUG,
    name: SERVER_NAME,
    isEnabled: true,
    ...overrides,
  } as McpServer;
}

function makeClient(overrides: Partial<OAuthClient> = {}): OAuthClient {
  return {
    clientId: CLIENT_ID,
    clientName: CLIENT_NAME,
    redirectUris: [REDIRECT],
    ...overrides,
  } as OAuthClient;
}

function makeUser(permissions: PermissionENUM[] = [PermissionENUM.FLOW_EXECUTE]): RequestUser {
  return {
    sub: USER_ID,
    username: 'tester',
    tokenVersion: 0,
    userPermissions: [{ organizationId: ORG, permissions }],
    mustChangePassword: false,
  };
}

/**
 * Map-backed fake for the pending-authorization repository, shared by the
 * writer + 'read' tokens. Models the ATOMIC consume as a real
 * `UPDATE … SET consumedAt = now() WHERE ticketSha256 = $ AND consumedAt IS
 * NULL AND expiresAt > now() [AND organizationId = $] RETURNING *` — so a
 * SECOND consume of the same ticket genuinely sees zero rows (the CAS the
 * double-approve / double-deny tests depend on), not a naive re-read.
 */
function makePendingRepo(store: Map<string, OAuthPendingAuthorization>) {
  return {
    save: jest.fn((row: Partial<OAuthPendingAuthorization>) => {
      const saved = {
        ...row,
        pendingAuthorizationId: row.pendingAuthorizationId ?? `pa-${store.size + 1}`,
        consumedAt: row.consumedAt ?? null,
        createdAt: row.createdAt ?? new Date(),
      } as OAuthPendingAuthorization;
      store.set(saved.ticketSha256, saved);
      return Promise.resolve(saved);
    }),
    findOne: jest.fn(({ where }: { where: { ticketSha256?: string } }) => {
      if (where.ticketSha256 === undefined) return Promise.resolve(null);
      return Promise.resolve(store.get(where.ticketSha256) ?? null);
    }),
    // Models `.createQueryBuilder().update(Entity).set({consumedAt}).where(sql,params).returning('*').execute()`.
    createQueryBuilder: jest.fn(() => {
      let whereParams: { sha?: string; org?: string } = {};
      const qb = {
        update: () => qb,
        set: () => qb,
        where: (_sql: string, p: { sha?: string; org?: string }) => {
          whereParams = p;
          return qb;
        },
        returning: () => qb,
        execute: () => {
          const raw: OAuthPendingAuthorization[] = [];
          for (const row of store.values()) {
            const orgOk = whereParams.org === undefined || row.organizationId === whereParams.org;
            if (row.ticketSha256 === whereParams.sha && row.consumedAt == null && row.expiresAt.getTime() > Date.now() && orgOk) {
              row.consumedAt = new Date();
              raw.push({ ...row });
            }
          }
          return Promise.resolve({ raw, affected: raw.length });
        },
      };
      return qb;
    }),
  };
}

/**
 * Map-backed fake for the authorization-code repository. Models the atomic
 * single-use consume as `DELETE … WHERE codeSha256 = $ AND clientId = $ AND
 * expiresAt > now() RETURNING *`, so the second `consumeCode` truly sees zero
 * rows. `findOne` backs the NON-consuming `challengeForCode` read.
 */
function makeCodeRepo(store: Map<string, OAuthAuthorizationCode>) {
  return {
    save: jest.fn((row: Partial<OAuthAuthorizationCode>) => {
      const saved = {
        ...row,
        authorizationCodeId: row.authorizationCodeId ?? `ac-${store.size + 1}`,
        createdAt: row.createdAt ?? new Date(),
      } as OAuthAuthorizationCode;
      store.set(saved.codeSha256, saved);
      return Promise.resolve(saved);
    }),
    findOne: jest.fn(({ where }: { where: { codeSha256?: string; clientId?: string } }) => {
      for (const row of store.values()) {
        if (row.codeSha256 === where.codeSha256 && (where.clientId === undefined || row.clientId === where.clientId)) {
          return Promise.resolve(row);
        }
      }
      return Promise.resolve(null);
    }),
    createQueryBuilder: jest.fn(() => {
      let whereParams: { sha?: string; clientId?: string } = {};
      const qb = {
        delete: () => qb,
        from: () => qb,
        where: (_sql: string, p: { sha?: string; clientId?: string }) => {
          whereParams = p;
          return qb;
        },
        returning: () => qb,
        execute: () => {
          const raw: OAuthAuthorizationCode[] = [];
          for (const [key, row] of [...store.entries()]) {
            if (row.codeSha256 === whereParams.sha && row.clientId === whereParams.clientId && row.expiresAt.getTime() > Date.now()) {
              raw.push({ ...row });
              store.delete(key);
            }
          }
          return Promise.resolve({ raw, affected: raw.length });
        },
      };
      return qb;
    }),
  };
}

/**
 * Map-backed fake for the consent-grant repository keyed by the
 * (userId,clientId,mcpServerId) unique triple. `query` models the two raw
 * statements: recording a consent (a standing one keeps its id, a revoked one is
 * replaced) and reading the one in force. The real SQL and its locking run in
 * connected-apps.e2e-spec.
 */
function makeGrantRepo(store: Map<string, OAuthConsentGrant>, codes: ReturnType<typeof makeCodeRepo>) {
  const key = (userId: string, clientId: string, mcpServerId: string) => `${userId}|${clientId}|${mcpServerId}`;
  const em = {
    query: (_sql: string, [userId, clientId, mcpServerId, organizationId, scopes]: string[]) => {
      const k = key(userId, clientId, mcpServerId);
      const existing = store.get(k);
      const consentGrantId = existing && !existing.revokedAt ? existing.consentGrantId : `cg-${store.size + 1}`;
      store.set(k, { consentGrantId, userId, clientId, mcpServerId, organizationId, scopes: JSON.parse(scopes) as string[], grantedAt: new Date(), revokedAt: null, createdAt: existing?.createdAt ?? new Date() } as OAuthConsentGrant);
      return Promise.resolve([]);
    },
    save: (_entity: unknown, row: Partial<OAuthAuthorizationCode>) => codes.save(row),
  };
  return {
    manager: { transaction: (run: (m: typeof em) => unknown) => run(em) },
    // The consent in force, `FOR SHARE`.
    query: jest.fn((_sql: string, [userId, clientId, mcpServerId, organizationId]: string[]) => {
      const row = store.get(key(userId, clientId, mcpServerId));
      return Promise.resolve(row && !row.revokedAt && row.organizationId === organizationId ? [{ consentGrantId: row.consentGrantId }] : []);
    }),
    findOne: jest.fn(({ where }: { where: { userId: string; clientId: string; mcpServerId: string } }) => {
      return Promise.resolve(store.get(key(where.userId, where.clientId, where.mcpServerId)) ?? null);
    }),
  };
}

describe('OAuthAuthorizationService', () => {
  let service: OAuthAuthorizationService;
  let pendingStore: Map<string, OAuthPendingAuthorization>;
  let codeStore: Map<string, OAuthAuthorizationCode>;
  let grantStore: Map<string, OAuthConsentGrant>;
  let resolveResource: jest.Mock;
  let isMember: jest.Mock;
  let audit: { record: jest.Mock };

  beforeEach(async () => {
    pendingStore = new Map();
    codeStore = new Map();
    grantStore = new Map();
    resolveResource = jest.fn().mockResolvedValue(makeServer());
    isMember = jest.fn().mockResolvedValue(true);
    audit = { record: jest.fn() };

    const pendingRepo = makePendingRepo(pendingStore);
    const codeRepo = makeCodeRepo(codeStore);
    const grantRepo = makeGrantRepo(grantStore, codeRepo);

    const moduleRef = await Test.createTestingModule({
      providers: [
        OAuthAuthorizationService,
        { provide: getRepositoryToken(OAuthPendingAuthorization), useValue: pendingRepo },
        { provide: getRepositoryToken(OAuthAuthorizationCode), useValue: codeRepo },
        { provide: getRepositoryToken(OAuthAuthorizationCode, 'read'), useValue: codeRepo },
        { provide: getRepositoryToken(OAuthConsentGrant), useValue: grantRepo },
        { provide: McpServerLookupService, useValue: { resolveResource } },
        { provide: 'MembershipService', useValue: { isMember } },
        { provide: OauthAuditService, useValue: audit },
      ],
    }).compile();

    service = moduleRef.get(OAuthAuthorizationService);
  });

  /** Attaches the client/server/org relations the getConsentRequest join reads onto the single stored ticket. */
  function hydrateTicketRelations(over: { serverName?: string; serverSlug?: string; orgName?: string; clientName?: string } = {}): void {
    const row = [...pendingStore.values()][0];
    row.client = makeClient({ clientName: over.clientName ?? CLIENT_NAME });
    row.mcpServer = makeServer({
      name: over.serverName ?? SERVER_NAME,
      slug: over.serverSlug ?? SLUG,
      organization: { name: over.orgName ?? ORG_NAME } as never,
    });
  }

  function seedGrant(over: Partial<OAuthConsentGrant> = {}): void {
    grantStore.set(`${USER_ID}|${CLIENT_ID}|${SERVER_ID}`, {
      consentGrantId: 'cg-seed',
      userId: USER_ID,
      clientId: CLIENT_ID,
      mcpServerId: SERVER_ID,
      organizationId: ORG,
      scopes: SCOPES,
      grantedAt: new Date(),
      revokedAt: null,
      createdAt: new Date(),
      ...over,
    } as OAuthConsentGrant);
  }

  const createTicket = (over: { scopes?: string[]; state?: string; redirectUri?: string } = {}) =>
    service.createPendingAuthorization(makeClient(), {
      codeChallenge: CHALLENGE,
      redirectUri: over.redirectUri ?? REDIRECT,
      scopes: over.scopes ?? SCOPES,
      resource: RESOURCE,
      state: over.state,
    });

  const codeFromRedirect = (redirectTo: string): string => new URL(redirectTo).searchParams.get('code') ?? '';

  describe('createPendingAuthorization', () => {
    it('resolves the resource, validates the redirect_uri, and persists a hashed 10-min ticket', async () => {
      const before = Date.now();
      const raw = await createTicket({ state: 'xyz' });

      expect(typeof raw).toBe('string');
      expect(raw.length).toBeGreaterThanOrEqual(43); // 32 bytes base64url
      expect(resolveResource).toHaveBeenCalledWith(RESOURCE);

      const row = pendingStore.get(sha256Hex(raw));
      expect(row).toBeDefined();
      expect(pendingStore.has(raw)).toBe(false); // raw ticket never persisted
      expect(row!.clientId).toBe(CLIENT_ID);
      expect(row!.organizationId).toBe(ORG);
      expect(row!.mcpServerId).toBe(SERVER_ID);
      expect(row!.codeChallenge).toBe(CHALLENGE);
      expect(row!.redirectUri).toBe(REDIRECT);
      expect(row!.scopes).toEqual(SCOPES);
      expect(row!.resource).toBe(RESOURCE);
      expect(row!.state).toBe('xyz');
      expect(row!.consumedAt).toBeNull();
      const ttl = row!.expiresAt.getTime() - before;
      expect(ttl).toBeGreaterThan(9 * 60 * 1000);
      expect(ttl).toBeLessThanOrEqual(10 * 60 * 1000 + 1000);
    });

    it('stores state as null when omitted', async () => {
      const raw = await createTicket();
      expect(pendingStore.get(sha256Hex(raw))!.state).toBeNull();
    });

    it('throws InvalidTargetError when the resource does not resolve', async () => {
      resolveResource.mockResolvedValue(null);
      await expect(createTicket()).rejects.toBeInstanceOf(InvalidTargetError);
      expect(pendingStore.size).toBe(0);
    });

    it('throws InvalidRequestError when the redirect_uri is not registered on the client', async () => {
      await expect(createTicket({ redirectUri: 'https://evil.example.com/callback' })).rejects.toBeInstanceOf(InvalidRequestError);
      expect(pendingStore.size).toBe(0);
    });
  });

  describe('getConsentRequest', () => {
    it('returns the exact consent-page shape with joined names, eligible=true, autoApprovable=false', async () => {
      const raw = await createTicket();
      hydrateTicketRelations();

      const result = await service.getConsentRequest(raw, makeUser());

      expect(result).toEqual({
        clientName: CLIENT_NAME,
        redirectHost: 'inspector.example.com',
        clientVerified: false,
        organizationName: ORG_NAME,
        serverName: SERVER_NAME,
        serverSlug: SLUG,
        scopes: SCOPES,
        eligible: true,
        autoApprovable: false,
      });
    });

    it('reports eligible=false when the user is not an org member', async () => {
      isMember.mockResolvedValue(false);
      const raw = await createTicket();
      hydrateTicketRelations();
      const result = await service.getConsentRequest(raw, makeUser());
      expect(result.eligible).toBe(false);
    });

    it('reports eligible=false when the user lacks FLOW_EXECUTE', async () => {
      const raw = await createTicket();
      hydrateTicketRelations();
      const result = await service.getConsentRequest(raw, makeUser([]));
      expect(result.eligible).toBe(false);
    });

    it('nobody can connect an app while staff act as that person, also not where the consent is there already (svc-1008-03)', async () => {
      const raw = await createTicket();
      hydrateTicketRelations();
      seedGrant({ scopes: ['mcp', 'extra'] });
      const session = { sessionId: 's1', adminUserId: 'staff', effectiveUserId: USER_ID, effectiveOrgId: ORG };
      await withImpersonationContext(session, async () => {
        expect(await service.getConsentRequest(raw, makeUser())).toMatchObject({ eligible: false, autoApprovable: false });
        await expect(service.approve(raw, makeUser())).rejects.toThrow(/while you act as another person/);
      });
      expect(codeStore.size).toBe(0);
      expect((await service.getConsentRequest(raw, makeUser())).autoApprovable).toBe(true);
    });

    it('reports autoApprovable=true when an unrevoked grant covers the requested scopes', async () => {
      const raw = await createTicket();
      hydrateTicketRelations();
      seedGrant({ scopes: ['mcp', 'extra'] });
      const result = await service.getConsentRequest(raw, makeUser());
      expect(result.autoApprovable).toBe(true);
    });

    it('reports autoApprovable=false when the covering grant is revoked', async () => {
      const raw = await createTicket();
      hydrateTicketRelations();
      seedGrant({ revokedAt: new Date() });
      const result = await service.getConsentRequest(raw, makeUser());
      expect(result.autoApprovable).toBe(false);
    });

    it('reports autoApprovable=false when the grant does not cover the requested scopes', async () => {
      const raw = await createTicket({ scopes: ['mcp', 'admin'] });
      hydrateTicketRelations();
      seedGrant({ scopes: ['mcp'] });
      const result = await service.getConsentRequest(raw, makeUser());
      expect(result.autoApprovable).toBe(false);
    });

    it('throws NotFoundException for an unknown ticket', async () => {
      await expect(service.getConsentRequest('nonexistent', makeUser())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException for an expired ticket', async () => {
      const raw = await createTicket();
      pendingStore.get(sha256Hex(raw))!.expiresAt = new Date(Date.now() - 1000);
      await expect(service.getConsentRequest(raw, makeUser())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws NotFoundException for an already-consumed ticket', async () => {
      const raw = await createTicket();
      pendingStore.get(sha256Hex(raw))!.consumedAt = new Date();
      await expect(service.getConsentRequest(raw, makeUser())).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // RFC 8252 section 7.3: a desktop client gets another port each time.
  it.each([
    ['http://127.0.0.1:1234/callback', 'http://127.0.0.1:53999/callback', true],
    ['http://localhost/callback', 'http://localhost:53999/callback', true],
    ['http://127.0.0.1:1234/callback', 'http://127.0.0.1:53999/other', false],
    ['https://app.example/callback', 'https://app.example:8443/callback', false],
    ['http://127.0.0.1:1234/callback', 'http://127.0.0.1.evil.example:1234/callback', false],
  ])('registered %s, asked %s: accepted %s (svc-071-02)', async (registered, redirectUri, accepted) => {
    const asked = service.createPendingAuthorization(makeClient({ redirectUris: [registered] }), { codeChallenge: CHALLENGE, redirectUri, scopes: SCOPES, resource: RESOURCE });
    if (accepted) expect(pendingStore.get(sha256Hex(await asked))!.redirectUri).toBe(redirectUri);
    else await expect(asked).rejects.toBeInstanceOf(InvalidRequestError);
  });

  // Anybody can register a client, under any name: the address the code goes to is what the user can check.
  describe('getConsentRequest says who asks (svc-071-03)', () => {
    it.each([
      ['https://evil.example/cb?x=1', 'evil.example'],
      ['https://claude.ai@evil.example:8443/cb', 'evil.example:8443'],
      ['http://127.0.0.1:53999/cb', '127.0.0.1:53999'],
      ['myapp://claude.ai/cb', 'myapp://claude.ai'],
      ['com.example.app:/cb', 'com.example.app:'],
    ])('%s goes to %s', async (redirectUri, redirectHost) => {
      const raw = await createTicket();
      hydrateTicketRelations({ clientName: 'Claude' });
      Object.assign([...pendingStore.values()][0], { redirectUri });
      expect(await service.getConsentRequest(raw, makeUser())).toMatchObject({ clientName: 'Claude', redirectHost, clientVerified: false });
    });
  });

  describe('approve', () => {
    it('issues a code, upserts a fresh consent grant, and redirects with code + state', async () => {
      const raw = await createTicket({ state: 'st-8' });

      const { redirectTo } = await service.approve(raw, makeUser());

      const url = new URL(redirectTo);
      expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
      const code = url.searchParams.get('code')!;
      expect(code).toBeTruthy();
      expect(url.searchParams.get('state')).toBe('st-8');

      // ticket consumed
      expect(pendingStore.get(sha256Hex(raw))!.consumedAt).not.toBeNull();

      // code row persisted (hashed, 60s, copied fields, userId set)
      const codeRow = codeStore.get(sha256Hex(code));
      expect(codeRow).toBeDefined();
      expect(codeStore.has(code)).toBe(false);
      expect(codeRow!.clientId).toBe(CLIENT_ID);
      expect(codeRow!.userId).toBe(USER_ID);
      expect(codeRow!.organizationId).toBe(ORG);
      expect(codeRow!.mcpServerId).toBe(SERVER_ID);
      expect(codeRow!.codeChallenge).toBe(CHALLENGE);
      expect(codeRow!.redirectUri).toBe(REDIRECT);
      expect(codeRow!.resource).toBe(RESOURCE);
      expect(codeRow!.scopes).toEqual(SCOPES);
      const codeTtl = codeRow!.expiresAt.getTime() - Date.now();
      expect(codeTtl).toBeGreaterThan(0);
      expect(codeTtl).toBeLessThanOrEqual(60 * 1000 + 1000);

      // consent grant created
      const grant = grantStore.get(`${USER_ID}|${CLIENT_ID}|${SERVER_ID}`);
      expect(grant).toBeDefined();
      expect(grant!.scopes).toEqual(SCOPES);
      expect(grant!.revokedAt).toBeNull();

      // audit: consent granted (ids + scopes only, no ticket/code material)
      expect(audit.record).toHaveBeenCalledWith('oauth.consent.granted', {
        userId: USER_ID,
        clientId: CLIENT_ID,
        mcpServerId: SERVER_ID,
        organizationId: ORG,
        scopes: SCOPES,
      });
    });

    it('omits state from the redirect when the ticket had none', async () => {
      const raw = await createTicket();
      const { redirectTo } = await service.approve(raw, makeUser());
      expect(new URL(redirectTo).searchParams.has('state')).toBe(false);
    });

    it('throws ForbiddenException (403) for an ineligible user and does not consume the ticket', async () => {
      isMember.mockResolvedValue(false);
      const raw = await createTicket();
      await expect(service.approve(raw, makeUser())).rejects.toBeInstanceOf(ForbiddenException);
      expect(pendingStore.get(sha256Hex(raw))!.consumedAt).toBeNull();
      expect(codeStore.size).toBe(0);
      expect(audit.record).not.toHaveBeenCalledWith('oauth.consent.granted', expect.anything());
    });

    it('throws ConflictException (409) on a double-approve (CAS sees zero rows)', async () => {
      const raw = await createTicket();
      await service.approve(raw, makeUser());
      await expect(service.approve(raw, makeUser())).rejects.toBeInstanceOf(ConflictException);
    });

    it('atomically upserts — a standing grant is refreshed in place (scopes updated, same consent)', async () => {
      seedGrant({ scopes: ['old'] });
      const raw = await createTicket({ scopes: ['mcp', 'new'] });
      await service.approve(raw, makeUser());
      expect(grantStore.size).toBe(1); // ON CONFLICT update, not a second INSERT
      const grant = grantStore.get(`${USER_ID}|${CLIENT_ID}|${SERVER_ID}`)!;
      expect(grant.consentGrantId).toBe('cg-seed'); // same row, not a new insert
      expect(grant.revokedAt).toBeNull();
      expect(grant.scopes).toEqual(['mcp', 'new']);
    });

    it('consent after a revocation is a new consent with its own id, so tokens of the old one stay dead', async () => {
      seedGrant({ revokedAt: new Date() });
      await service.approve(await createTicket(), makeUser());
      expect(grantStore.size).toBe(1);
      const grant = grantStore.get(`${USER_ID}|${CLIENT_ID}|${SERVER_ID}`)!;
      expect(grant.revokedAt).toBeNull();
      expect(grant.consentGrantId).not.toBe('cg-seed');
    });

    it('preserves an existing query component in a registered redirect_uri (no double-?)', async () => {
      const qUri = 'https://inspector.example.com/callback?foo=bar';
      const client = makeClient({ redirectUris: [qUri] });
      const raw = await service.createPendingAuthorization(client, {
        codeChallenge: CHALLENGE,
        redirectUri: qUri,
        scopes: SCOPES,
        resource: RESOURCE,
        state: 'st-q',
      });

      const { redirectTo } = await service.approve(raw, makeUser());

      expect(redirectTo.indexOf('?')).toBe(redirectTo.lastIndexOf('?')); // exactly one '?'
      const url = new URL(redirectTo);
      expect(url.searchParams.get('foo')).toBe('bar'); // original query preserved
      expect(url.searchParams.get('code')).toBeTruthy();
      expect(url.searchParams.get('state')).toBe('st-q');
    });
  });

  describe('deny', () => {
    it('consumes the ticket and redirects with error=access_denied + state', async () => {
      const raw = await createTicket({ state: 'st-9' });
      const { redirectTo } = await service.deny(raw, makeUser());
      const url = new URL(redirectTo);
      expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
      expect(url.searchParams.get('error')).toBe('access_denied');
      expect(url.searchParams.get('state')).toBe('st-9');
      expect(pendingStore.get(sha256Hex(raw))!.consumedAt).not.toBeNull();

      // audit: consent denied (ids only)
      expect(audit.record).toHaveBeenCalledWith('oauth.consent.denied', {
        userId: USER_ID,
        clientId: CLIENT_ID,
        mcpServerId: SERVER_ID,
        organizationId: ORG,
      });
    });

    it('omits state when the ticket had none', async () => {
      const raw = await createTicket();
      const { redirectTo } = await service.deny(raw, makeUser());
      expect(new URL(redirectTo).searchParams.has('state')).toBe(false);
    });

    it('does not require eligibility to deny', async () => {
      isMember.mockResolvedValue(false);
      const raw = await createTicket();
      const { redirectTo } = await service.deny(raw, makeUser([]));
      expect(new URL(redirectTo).searchParams.get('error')).toBe('access_denied');
    });

    it('throws NotFoundException on a second deny (ticket already consumed)', async () => {
      const raw = await createTicket();
      await service.deny(raw, makeUser());
      await expect(service.deny(raw, makeUser())).rejects.toBeInstanceOf(NotFoundException);
    });

    it('preserves an existing query component in a registered redirect_uri (no double-?)', async () => {
      const qUri = 'https://inspector.example.com/callback?foo=bar';
      const client = makeClient({ redirectUris: [qUri] });
      const raw = await service.createPendingAuthorization(client, {
        codeChallenge: CHALLENGE,
        redirectUri: qUri,
        scopes: SCOPES,
        resource: RESOURCE,
        state: 'st-q',
      });
      const { redirectTo } = await service.deny(raw, makeUser());
      expect(redirectTo.indexOf('?')).toBe(redirectTo.lastIndexOf('?'));
      const url = new URL(redirectTo);
      expect(url.searchParams.get('foo')).toBe('bar');
      expect(url.searchParams.get('error')).toBe('access_denied');
      expect(url.searchParams.get('state')).toBe('st-q');
    });
  });

  describe('consentInForce', () => {
    it('returns the id when an unrevoked grant exists for the triple', async () => {
      seedGrant();
      await expect(service.consentInForce({ userId: USER_ID, clientId: CLIENT_ID, mcpServerId: SERVER_ID, organizationId: ORG })).resolves.toBe('cg-seed');
    });

    it('returns null when the grant is revoked', async () => {
      seedGrant({ revokedAt: new Date() });
      await expect(service.consentInForce({ userId: USER_ID, clientId: CLIENT_ID, mcpServerId: SERVER_ID, organizationId: ORG })).resolves.toBeNull();
    });

    it('returns null when no grant exists for the triple', async () => {
      await expect(service.consentInForce({ userId: USER_ID, clientId: CLIENT_ID, mcpServerId: SERVER_ID, organizationId: ORG })).resolves.toBeNull();
    });
  });

  describe('challengeForCode', () => {
    it('returns the code_challenge without consuming the code (repeatable)', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      await expect(service.challengeForCode(code, CLIENT_ID)).resolves.toBe(CHALLENGE);
      // still consumable afterwards → the read did not delete it
      await expect(service.challengeForCode(code, CLIENT_ID)).resolves.toBe(CHALLENGE);
      expect(codeStore.size).toBe(1);
    });

    it('throws InvalidGrantError for a wrong client_id', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      await expect(service.challengeForCode(code, 'client_other')).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it('throws InvalidGrantError for an expired code', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      codeStore.get(sha256Hex(code))!.expiresAt = new Date(Date.now() - 1000);
      await expect(service.challengeForCode(code, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it('throws InvalidGrantError for an unknown code', async () => {
      await expect(service.challengeForCode('nope', CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
    });

    // SVC-BUG-118 regression: challengeForCode must read the code via the
    // WRITER repo, not the 'read' replica. The shared `codeRepo` fixture used
    // by every other test in this file is bound to BOTH tokens (so it cannot
    // distinguish which one a call used) — this test wires genuinely separate
    // writer / 'read' repos, with the 'read' one backed by an empty store
    // that never observes the writer's INSERT (simulating replication lag),
    // to prove challengeForCode still finds the code.
    it('finds a just-minted code even when the read-replica repo has not observed it yet (replication lag)', async () => {
      const writeStore = new Map<string, OAuthAuthorizationCode>();
      const writeCodeRepo = makeCodeRepo(writeStore);
      const laggingReadCodeRepo = makeCodeRepo(new Map()); // never populated

      const localPendingStore = new Map<string, OAuthPendingAuthorization>();
      const localGrantStore = new Map<string, OAuthConsentGrant>();
      const localModule = await Test.createTestingModule({
        providers: [
          OAuthAuthorizationService,
          { provide: getRepositoryToken(OAuthPendingAuthorization), useValue: makePendingRepo(localPendingStore) },
          { provide: getRepositoryToken(OAuthPendingAuthorization, 'read'), useValue: makePendingRepo(localPendingStore) },
          { provide: getRepositoryToken(OAuthAuthorizationCode), useValue: writeCodeRepo },
          { provide: getRepositoryToken(OAuthAuthorizationCode, 'read'), useValue: laggingReadCodeRepo },
          { provide: getRepositoryToken(OAuthConsentGrant), useValue: makeGrantRepo(localGrantStore, writeCodeRepo) },
          { provide: McpServerLookupService, useValue: { resolveResource } },
          { provide: 'MembershipService', useValue: { isMember } },
          { provide: OauthAuditService, useValue: audit },
        ],
      }).compile();
      const localService = localModule.get(OAuthAuthorizationService);

      const raw = await localService.createPendingAuthorization(makeClient(), {
        codeChallenge: CHALLENGE,
        redirectUri: REDIRECT,
        scopes: SCOPES,
        resource: RESOURCE,
      });
      const { redirectTo } = await localService.approve(raw, makeUser());
      const code = codeFromRedirect(redirectTo);

      // Sanity: the lagging read repo genuinely does not have the row (the
      // bug this regression test guards against would 500/InvalidGrantError here).
      await expect(laggingReadCodeRepo.findOne({ where: { codeSha256: sha256Hex(code), clientId: CLIENT_ID } })).resolves.toBeNull();

      await expect(localService.challengeForCode(code, CLIENT_ID)).resolves.toBe(CHALLENGE);
    });
  });

  describe('consumeCode', () => {
    it('returns the stored code row and is single-use (second consume throws)', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);

      const row = await service.consumeCode(code, CLIENT_ID);
      expect(row.userId).toBe(USER_ID);
      expect(row.codeChallenge).toBe(CHALLENGE);
      expect(row.scopes).toEqual(SCOPES);

      await expect(service.consumeCode(code, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it('accepts matching redirectUri + resource', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      await expect(service.consumeCode(code, CLIENT_ID, REDIRECT, RESOURCE)).resolves.toBeDefined();
    });

    it('throws InvalidGrantError when the redirectUri does not match the stored value', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      await expect(service.consumeCode(code, CLIENT_ID, 'https://wrong.example.com/cb', RESOURCE)).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it('throws InvalidGrantError when the resource does not match the stored value', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      await expect(service.consumeCode(code, CLIENT_ID, REDIRECT, 'https://app.example.com/mcp/other')).rejects.toBeInstanceOf(InvalidGrantError);
    });

    it('throws InvalidGrantError for a wrong client_id (and does not consume)', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      await expect(service.consumeCode(code, 'client_other')).rejects.toBeInstanceOf(InvalidGrantError);
      // still consumable by the correct client → the failed attempt did not delete it
      await expect(service.consumeCode(code, CLIENT_ID)).resolves.toBeDefined();
    });

    it('throws InvalidGrantError for an expired code', async () => {
      const { redirectTo } = await service.approve(await createTicket(), makeUser());
      const code = codeFromRedirect(redirectTo);
      codeStore.get(sha256Hex(code))!.expiresAt = new Date(Date.now() - 1000);
      await expect(service.consumeCode(code, CLIENT_ID)).rejects.toBeInstanceOf(InvalidGrantError);
    });
  });
});
