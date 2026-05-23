import { BadRequestException } from '@nestjs/common';
import type { Response } from 'express';
import { ZendeskController } from './zendesk.controller';
import { ZendeskInstallationsService } from './zendesk-installations.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';
import { signState, verifyState } from './zendesk-oauth-helpers';
import type { RequestUser } from '../../auth/decorators/user.decorator';
import type Redis from 'ioredis';

const HMAC_SECRET = 'test-hmac-secret-32-chars-at-least!!';
const CLIENT_ID = 'zendesk-client-id';
const CLIENT_SECRET = 'zendesk-client-secret';
const SVC_PUBLIC_URL = 'https://svc.example.com';
const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER: RequestUser = { sub: 'user-uuid', organizationId: ORG, permissions: [] } as unknown as RequestUser;

function mockRes() {
  const res: Partial<Response> = {
    redirect: jest.fn(),
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };
  return res as Response;
}

function makeFreshState(overrides: Partial<{ organizationId: string; subdomain: string; returnTo: string; iat: number }> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return signState(
    {
      organizationId: ORG,
      subdomain: 'acme',
      returnTo: '/settings',
      nonce: 'nonce-abc',
      iat: now,
      ...overrides,
    },
    HMAC_SECRET,
  );
}

/** Map-backed Redis test double — supports SET NX EX semantics. */
function makeRedisDouble() {
  const store = new Map<string, string>();
  return {
    set: jest.fn(async (key: string, value: string, ex: string, ttl: number, nx: string) => {
      if (nx === 'NX') {
        if (store.has(key)) return null;
        store.set(key, value);
        return 'OK';
      }
      store.set(key, value);
      return 'OK';
    }),
    _store: store,
  } as unknown as Redis & { _store: Map<string, string> };
}

function build() {
  const installations = {
    create: jest.fn().mockResolvedValue({ zendeskInstallationId: 'inst-1' }),
    findAllByOrg: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
    deleteScoped: jest.fn().mockResolvedValue(undefined),
  } as unknown as ZendeskInstallationsService;

  const secretRefs = {
    create: jest.fn()
      .mockResolvedValueOnce({ secretRefId: 'access-ref-id' })
      .mockResolvedValueOnce({ secretRefId: 'refresh-ref-id' }),
  } as unknown as SecretRefService;

  const redis = makeRedisDouble();

  const ctrl = new ZendeskController(
    installations,
    secretRefs,
    CLIENT_ID,
    CLIENT_SECRET,
    HMAC_SECRET,
    SVC_PUBLIC_URL,
    redis,
  );

  return { ctrl, installations, secretRefs, redis };
}

describe('ZendeskController', () => {
  describe('install — GET /organizations/:orgId/connectors/zendesk/install', () => {
    it('redirects to Zendesk authorize URL containing the subdomain', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.install(ORG, 'acme', '/settings', USER, res);
      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = (res.redirect as jest.Mock).mock.calls[0][0] as string;
      expect(url).toContain('acme.zendesk.com/oauth/authorizations/new');
    });

    it('state token in redirect URL parses back to correct claims', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.install(ORG, 'acme', '/settings', USER, res);
      const url = (res.redirect as jest.Mock).mock.calls[0][0] as string;
      const parsed = new URL(url);
      const stateToken = parsed.searchParams.get('state')!;
      const claims = verifyState(stateToken, HMAC_SECRET, {
        maxAgeSec: 600,
        now: Math.floor(Date.now() / 1000),
      });
      expect(claims.subdomain).toBe('acme');
      expect(claims.organizationId).toBe(ORG);
      expect(claims.returnTo).toBe('/settings');
      expect(typeof claims.nonce).toBe('string');
      expect(typeof claims.iat).toBe('number');
    });

    it('throws BadRequestException for an invalid subdomain (contains dots)', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await expect(ctrl.install(ORG, 'acme.evil.com', '/settings', USER, res)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException for a subdomain starting with a hyphen', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await expect(ctrl.install(ORG, '-bad', '/settings', USER, res)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('SF-1: sanitizes absolute returnTo (https://evil.com) → state carries "/"', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.install(ORG, 'acme', 'https://evil.com', USER, res);
      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = (res.redirect as jest.Mock).mock.calls[0][0] as string;
      const parsed = new URL(url);
      const stateToken = parsed.searchParams.get('state')!;
      const claims = verifyState(stateToken, HMAC_SECRET, { maxAgeSec: 600, now: Math.floor(Date.now() / 1000) });
      expect(claims.returnTo).toBe('/');
    });

    it('SF-1: sanitizes protocol-relative returnTo (//evil.com) → state carries "/"', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.install(ORG, 'acme', '//evil.com', USER, res);
      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = (res.redirect as jest.Mock).mock.calls[0][0] as string;
      const parsed = new URL(url);
      const stateToken = parsed.searchParams.get('state')!;
      const claims = verifyState(stateToken, HMAC_SECRET, { maxAgeSec: 600, now: Math.floor(Date.now() / 1000) });
      expect(claims.returnTo).toBe('/');
    });

    it('SF-1: allows legitimate relative path returnTo (/settings) unchanged', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.install(ORG, 'acme', '/settings', USER, res);
      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = (res.redirect as jest.Mock).mock.calls[0][0] as string;
      const parsed = new URL(url);
      const stateToken = parsed.searchParams.get('state')!;
      const claims = verifyState(stateToken, HMAC_SECRET, { maxAgeSec: 600, now: Math.floor(Date.now() / 1000) });
      expect(claims.returnTo).toBe('/settings');
    });

    it('SF-1: empty returnTo → state carries "/"', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.install(ORG, 'acme', '', USER, res);
      expect(res.redirect).toHaveBeenCalledTimes(1);
      const url = (res.redirect as jest.Mock).mock.calls[0][0] as string;
      const parsed = new URL(url);
      const stateToken = parsed.searchParams.get('state')!;
      const claims = verifyState(stateToken, HMAC_SECRET, { maxAgeSec: 600, now: Math.floor(Date.now() / 1000) });
      expect(claims.returnTo).toBe('/');
    });

    it('SF-1: all four cases respond with 302 redirect', async () => {
      const cases = ['https://evil.com', '//evil.com', '/settings', ''];
      for (const returnTo of cases) {
        const { ctrl } = build();
        const res = mockRes();
        await ctrl.install(ORG, 'acme', returnTo, USER, res);
        expect(res.redirect).toHaveBeenCalledTimes(1);
      }
    });
  });

  describe('callback — GET /connectors/zendesk/callback', () => {
    it('persists the installation + redirects to returnTo on happy path', async () => {
      const { ctrl, installations, secretRefs } = build();
      const res = mockRes();
      const state = makeFreshState({ subdomain: 'acme', returnTo: '/settings', organizationId: ORG });

      const fakeFetch = jest.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            access_token: 'at-xyz',
            refresh_token: 'rt-xyz',
            token_type: 'bearer',
            scope: 'read write',
          }),
      });

      await ctrl.callback('auth-code', state, fakeFetch, res);

      expect(secretRefs.create).toHaveBeenCalledTimes(2);
      expect(installations.create).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG,
          subdomain: 'acme',
          accessTokenRefId: 'access-ref-id',
          refreshTokenRefId: 'refresh-ref-id',
        }),
      );
      expect(res.redirect).toHaveBeenCalledWith('/settings');
    });

    it('returns 400 when state HMAC is invalid', async () => {
      const { ctrl } = build();
      const res = mockRes();
      await ctrl.callback('code', 'bad.state', jest.fn(), res);
      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('returns 400 when state is older than 10 minutes', async () => {
      const { ctrl } = build();
      const res = mockRes();
      const expired = signState(
        {
          organizationId: ORG,
          subdomain: 'acme',
          returnTo: '/settings',
          nonce: 'n',
          iat: Math.floor(Date.now() / 1000) - 700,
        },
        HMAC_SECRET,
      );
      await ctrl.callback('code', expired, jest.fn(), res);
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('listInstallations — GET /organizations/:orgId/connectors/zendesk/installations', () => {
    it('returns { items, nextCursor } envelope — never a bare array', async () => {
      const { ctrl, installations } = build();
      (installations.findAllByOrg as jest.Mock).mockResolvedValue({
        items: [{ zendeskInstallationId: 'i1' }],
        nextCursor: null,
      });
      const result = await ctrl.listInstallations(ORG);
      expect(result).toHaveProperty('items');
      expect(result).toHaveProperty('nextCursor');
      expect(Array.isArray(result.items)).toBe(true);
    });

    it('passes orgId to service', async () => {
      const { ctrl, installations } = build();
      await ctrl.listInstallations(ORG);
      expect(installations.findAllByOrg).toHaveBeenCalledWith(ORG, expect.anything());
    });
  });

  describe('deleteInstallation — DELETE /organizations/:orgId/connectors/zendesk/installations/:id', () => {
    it('calls service.deleteScoped with (id, orgId, user.sub) and returns 204', async () => {
      const { ctrl, installations } = build();
      await ctrl.deleteInstallation(ORG, 'inst-1', USER);
      expect(installations.deleteScoped).toHaveBeenCalledWith('inst-1', ORG, USER.sub);
    });
  });

  describe('RBAC metadata', () => {
    it('install has CONNECTOR_MANAGE permission metadata', () => {
      const proto = Object.getPrototypeOf(new ZendeskController(
        {} as never, {} as never, '', '', '', '', {} as never,
      ));
      const perms = Reflect.getMetadata('permissions', proto.install);
      expect(perms).toContain('CONNECTOR_MANAGE');
    });

    it('listInstallations has CONNECTOR_MANAGE permission metadata', () => {
      const proto = Object.getPrototypeOf(new ZendeskController(
        {} as never, {} as never, '', '', '', '', {} as never,
      ));
      const perms = Reflect.getMetadata('permissions', proto.listInstallations);
      expect(perms).toContain('CONNECTOR_MANAGE');
    });

    it('deleteInstallation has CONNECTOR_MANAGE permission metadata', () => {
      const proto = Object.getPrototypeOf(new ZendeskController(
        {} as never, {} as never, '', '', '', '', {} as never,
      ));
      const perms = Reflect.getMetadata('permissions', proto.deleteInstallation);
      expect(perms).toContain('CONNECTOR_MANAGE');
    });
  });

  describe('SF-3: single-use OAuth state nonce', () => {
    function makeFreshStateSF3() {
      const now = Math.floor(Date.now() / 1000);
      return signState(
        { organizationId: ORG, subdomain: 'acme', returnTo: '/settings', nonce: 'unique-nonce-sf3', iat: now },
        HMAC_SECRET,
      );
    }

    const happyFetch = jest.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ access_token: 'at', refresh_token: 'rt', token_type: 'bearer', scope: 'read write' }),
    });

    it('SF-3: first callback call with a valid state succeeds (302)', async () => {
      const { ctrl } = build();
      const res = mockRes();
      const state = makeFreshStateSF3();
      await ctrl.callback('code', state, happyFetch, res);
      expect(res.redirect).toHaveBeenCalledTimes(1);
    });

    it('SF-3: second callback call with the same state returns 400 (already consumed)', async () => {
      const { ctrl, secretRefs } = build();
      const state = makeFreshStateSF3();

      // Reset mock so second call has fresh create mocks
      (secretRefs.create as jest.Mock)
        .mockResolvedValueOnce({ secretRefId: 'a1' })
        .mockResolvedValueOnce({ secretRefId: 'r1' })
        .mockResolvedValueOnce({ secretRefId: 'a2' })
        .mockResolvedValueOnce({ secretRefId: 'r2' });

      const res1 = mockRes();
      await ctrl.callback('code', state, happyFetch, res1);
      expect(res1.redirect).toHaveBeenCalledTimes(1);

      const res2 = mockRes();
      await ctrl.callback('code', state, happyFetch, res2);
      expect(res2.status).toHaveBeenCalledWith(400);
    });

    it('SF-3: two distinct state tokens are independently consumable', async () => {
      const { ctrl, secretRefs } = build();
      const now = Math.floor(Date.now() / 1000);
      const state1 = signState({ organizationId: ORG, subdomain: 'acme', returnTo: '/', nonce: 'nonce-A', iat: now }, HMAC_SECRET);
      const state2 = signState({ organizationId: ORG, subdomain: 'acme', returnTo: '/', nonce: 'nonce-B', iat: now }, HMAC_SECRET);

      (secretRefs.create as jest.Mock)
        .mockResolvedValueOnce({ secretRefId: 'a1' }).mockResolvedValueOnce({ secretRefId: 'r1' })
        .mockResolvedValueOnce({ secretRefId: 'a2' }).mockResolvedValueOnce({ secretRefId: 'r2' });

      const res1 = mockRes();
      await ctrl.callback('code', state1, happyFetch, res1);
      expect(res1.redirect).toHaveBeenCalledTimes(1);

      const res2 = mockRes();
      await ctrl.callback('code', state2, happyFetch, res2);
      expect(res2.redirect).toHaveBeenCalledTimes(1);
    });
  });
});
