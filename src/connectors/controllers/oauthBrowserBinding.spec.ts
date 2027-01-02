import { Controller, Get, type INestApplication, NotFoundException, type Type, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import type { Application } from 'express';
import request from 'supertest';
import { AppModule } from '../../app.module.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { OAUTH_CALLBACK_PATH_PATTERN, oauthCallbackCspMiddleware } from '../../httpHardening.js';
import { collectRoutes, guardsOf, type RouteEntry } from '../../../test-support/routeTable.js';

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GONE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

/** What each vendor's /start wants in its body, where it wants anything. */
const START_BODY: Record<string, Record<string, unknown>> = {
  zendesk: { subdomain: 'acme' },
  shopify: { shop: 'acme.myshopify.com' },
  dynamics365: { dataverseUrl: 'https://8.8.8.8' }, // an address, so the SSRF guard needs no DNS
  ringcentral: { environment: 'production' },
};

/**
 * svc-038-01: the browser that finishes a connector OAuth flow must be the one
 * that started it. Runs over the real route table, so a new vendor whose
 * callback skips the check fails here.
 */
describe('connector OAuth browser binding', () => {
  let app: INestApplication;
  let routes: RouteEntry[];
  let callbacks: RouteEntry[];
  let mintedStates = 0;
  const completed = jest.fn((_code: string, _state: string) => Promise.resolve({ connectorInstanceId: 'ci-1' }));
  const buildAuthorizeUrl = jest.fn((..._args: unknown[]) => nextUrl().authorizeUrl);
  const assertSignInCanRenew = jest.fn((_org: string, id: string, _vendor: string) => (id === GONE ? Promise.reject(new NotFoundException()) : Promise.resolve()));
  const vendorOf = (path: string): string => path.split('/')[2];
  const nextUrl = (): { authorizeUrl: string } => ({ authorizeUrl: `https://vendor.test/authorize?client_id=x&state=state-${++mintedStates}.sig` });

  beforeAll(async () => {
    routes = await collectRoutes(AppModule);
    callbacks = routes.filter((r) => OAUTH_CALLBACK_PATH_PATTERN.test(r.path));
    const moduleRef = await Test.createTestingModule({ controllers: callbacks.map((c) => c.controller as Type) })
      .useMocker(() => ({
        buildAuthorizeUrl,
        assertSignInCanRenew,
        completeCallback: completed,
        isConfigured: () => true,
      }))
      .overrideGuard(AccessTokenGuard)
      .useValue({
        canActivate: (ctx: { switchToHttp(): { getRequest(): { user?: unknown } } }) => {
          ctx.switchToHttp().getRequest().user = { sub: 'user-1' };
          return true;
        },
      })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    (app.getHttpAdapter().getInstance() as Application).set('trust proxy', 1);
    app.use(oauthCallbackCspMiddleware());
    app.use(cookieParser());
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
  });
  afterAll(() => app.close());
  beforeEach(() => completed.mockClear());

  const server = (): Parameters<typeof request>[0] => app.getHttpServer() as Parameters<typeof request>[0];

  async function start(vendor: string, proto = 'https'): Promise<{ state: string; setCookie: string }> {
    const res = await request(server())
      .post(`/organizations/${ORG}/connectors/${vendor}/oauth/start`)
      .set('X-Forwarded-Proto', proto)
      .send(START_BODY[vendor] ?? {});
    expect({ vendor, status: res.status }).toEqual({ vendor, status: 200 });
    const state = new URL((res.body as { authorizeUrl: string }).authorizeUrl).searchParams.get('state');
    const setCookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0] ?? '';
    return { state: state ?? '', setCookie };
  }

  function finish(vendor: string, state: string, cookies: string[], proto = 'https') {
    return request(server())
      .get(`/connectors/${vendor}/oauth/callback`)
      .query({ code: 'c', state, realmId: '123', hmac: 'h', shop: 'acme.myshopify.com' })
      .set('X-Forwarded-Proto', proto)
      .set('Cookie', cookies.map((c) => c.split(';')[0]).join('; '));
  }

  it('covers every vendor callback in the route table', () => {
    expect(callbacks.length).toBeGreaterThanOrEqual(22);
  });

  /**
   * Where a vendor could send a browser back to, whatever the route is called: a
   * browser that arrives from elsewhere brings no access token, so a callback is a
   * GET without that guard.
   */
  const mayBeCallback = (r: RouteEntry): boolean => (['GET', 'ALL'].includes(r.method) && !guardsOf(r).includes(AccessTokenGuard)) || /^\/connectors\//.test(r.path) || /callback|redirect/i.test(r.path);
  const NOT_A_CALLBACK = [
    '/',
    '/.well-known/oauth-protected-resource/organizations/:orgId/mcp/:slug',
    '/admin/queue-metrics/prometheus',
    '/agent/runs/:flowRunId/budget-check',
    '/agent/runs/:flowRunId/snapshot',
    '/agent/runs/assigned',
    '/agent/stream',
    '/connectors/:connectorId',
    '/connectors/:vendor/credential-schema',
    '/health',
    '/health/ready',
    '/installation',
    '/internal/connector-instances/:id/resolved-credentials',
    '/internal/runs/:flowRunId/budget-check',
    '/internal/runs/:flowRunId/owner',
    '/mcp',
    '/oauth/consent-requests/:ticket',
    '/organizations/:orgId/mcp/:slug',
    '/webhooks/:flowId/:triggerId',
    '/webhooks/:flowId/:triggerId/runs/:flowRunId',
  ];

  it('knows every route a vendor could send a browser back to: a callback under another path would miss the checks above and its CSP', () => {
    const unsorted = routes.filter((r) => mayBeCallback(r) && !OAUTH_CALLBACK_PATH_PATTERN.test(r.path)).map((r) => r.path);
    expect([...new Set(unsorted)].sort()).toEqual(NOT_A_CALLBACK);
  });

  it('would find a callback by any name', async () => {
    @Controller()
    class Hidden {
      @Get(['integrations/x/return', 'connectors/x/callback', 'connectors/x/oauth/v2/callback', 'oauth/x/callback'])
      finish(): void {}
    }
    class HiddenModule {}
    Reflect.defineMetadata('controllers', [Hidden], HiddenModule);
    const hidden = await collectRoutes(HiddenModule);
    expect(hidden).toHaveLength(4);
    expect(hidden.filter((r) => !mayBeCallback(r)).map((r) => r.path)).toEqual([]);
  });

  it('refuses every vendor callback in a browser that did not start the flow, before the code is used', async () => {
    for (const { path } of callbacks) {
      const vendor = vendorOf(path);
      const { state } = await start(vendor);
      const res = await finish(vendor, state, []);
      expect({ vendor, exchanged: completed.mock.calls.length, ok: res.text.includes('"ok":false') }).toEqual({ vendor, exchanged: 0, ok: true });
      expect(res.text).toContain('same browser');
    }
  });

  it('completes every vendor callback in the browser that started it', async () => {
    for (const { path } of callbacks) {
      const vendor = vendorOf(path);
      completed.mockClear();
      const { state, setCookie } = await start(vendor);
      const res = await finish(vendor, state, [setCookie]);
      expect({ vendor, exchanged: completed.mock.calls.length, ok: res.text.includes('"ok":true') }).toEqual({ vendor, exchanged: 1, ok: true });
    }
  });

  it('svc-1037-01: every vendor takes the connection to renew, checks it for its own connector and hands it on', async () => {
    for (const { path } of callbacks) {
      const vendor = vendorOf(path);
      const post = (more: object | undefined) =>
        request(server())
          .post(`/organizations/${ORG}/connectors/${vendor}/oauth/start`)
          .send(more && { ...START_BODY[vendor], ...more });
      const statuses: Record<string, number> = {};
      buildAuthorizeUrl.mockClear();
      assertSignInCanRenew.mockClear();
      statuses.gone = (await post({ connectorInstanceId: GONE })).status;
      statuses.malformed = (await post({ connectorInstanceId: 'x' })).status;
      statuses.empty = (await post({ connectorInstanceId: null })).status;
      expect({ vendor, built: buildAuthorizeUrl.mock.calls.length }).toEqual({ vendor, built: 0 });
      // In capitals it is the same id; the callback compares it with those of the database.
      statuses.renew = (await post({ connectorInstanceId: CONNECTION.toUpperCase() })).status;
      expect(assertSignInCanRenew).toHaveBeenLastCalledWith(ORG, CONNECTION, vendor);
      expect({ vendor, handedOn: buildAuthorizeUrl.mock.lastCall?.at(-1) }).toEqual({ vendor, handedOn: CONNECTION });

      assertSignInCanRenew.mockClear();
      statuses.without = (await post(START_BODY[vendor] ? {} : undefined)).status;
      expect({ vendor, checked: assertSignInCanRenew.mock.calls.length, handedOn: buildAuthorizeUrl.mock.lastCall?.at(-1) }).toEqual({ vendor, checked: 0, handedOn: undefined });
      expect({ vendor, ...statuses }).toEqual({ vendor, gone: 404, malformed: 400, empty: 400, renew: 200, without: 200 });
    }
  });

  it('refuses a cookie that belongs to a different flow', async () => {
    const attacker = await start('google');
    const victim = await start('google');
    await finish('google', attacker.state, [victim.setCookie]);
    expect(completed).not.toHaveBeenCalled();
  });

  it('keeps two flows started side by side in one browser working, in any order', async () => {
    const a = await start('google');
    const b = await start('slack');
    await finish('slack', b.state, [a.setCookie, b.setCookie]);
    await finish('google', a.state, [a.setCookie, b.setCookie]);
    expect(completed).toHaveBeenCalledTimes(2);
  });

  it('sets a short-lived HttpOnly, Lax, host-only cookie, Secure over https, and clears it at the end', async () => {
    const https = await start('google');
    expect(https.setCookie).toMatch(/^__Host-kf_oauth_/);
    for (const attr of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=600']) expect(https.setCookie).toContain(attr);
    expect(https.setCookie).not.toContain('Domain=');
    const done = await finish('google', https.state, [https.setCookie]);
    expect((done.headers['set-cookie'] as unknown as string[])[0]).toMatch(/^__Host-kf_oauth_[0-9a-f]+=;.*Expires=Thu, 01 Jan 1970/);

    const http = await start('google', 'http');
    expect(http.setCookie).toMatch(/^kf_oauth_/);
    expect(http.setCookie).not.toContain('Secure');
    completed.mockClear();
    await finish('google', http.state, [http.setCookie], 'http');
    expect(completed).toHaveBeenCalledTimes(1);
    // Over https only the __Host- name counts: a sibling subdomain could plant the plain one.
    completed.mockClear();
    const planted = https.setCookie.replace('__Host-', '');
    await finish('google', https.state, [planted]);
    expect(completed).not.toHaveBeenCalled();
  });
});
