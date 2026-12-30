import { ConfigService } from '@nestjs/config';
import { BadRequestException, BadGatewayException, ForbiddenException, GatewayTimeoutException, HttpException, InternalServerErrorException, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import type { AxiosInstance } from 'axios';
import nock from 'nock';
import * as http from 'node:http';
import { isPermanentTokenSvcError } from '../tokenSvcErrorClass.js';
import { TokenSvcClientService } from './token-svc-client.service.js';

// Exposes the service's private axios client for whitebox assertions on the
// configured keep-alive agent.
type WithClient = { client: AxiosInstance };

describe('TokenSvcClientService', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  let svc: TokenSvcClientService;

  beforeAll(() => {
    nock.disableNetConnect();
  });
  afterAll(() => {
    nock.enableNetConnect();
    nock.cleanAll();
  });
  beforeEach(() => {
    const config = {
      get: (k: string) => {
        if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
        if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
        if (k === 'TOKEN_SVC_TIMEOUT_MS') return '10000';
        return undefined;
      },
    } as unknown as ConfigService;
    svc = new TokenSvcClientService(config);
  });
  afterEach(() => nock.cleanAll());

  it('creates axios instance with http keep-alive agent', () => {
    const axiosInstance = (svc as unknown as WithClient).client;
    const httpAgent = axiosInstance.defaults.httpAgent as http.Agent & { keepAlive: boolean };
    expect(httpAgent).toBeInstanceOf(http.Agent);
    expect(httpAgent.keepAlive).toBe(true);
  });

  it('attaches X-Admin-Key on adminGet', async () => {
    nock(baseUrl).get('/v1/admin/organizations').matchHeader('x-admin-key', adminKey).reply(200, { items: [] });

    const data = await svc.adminGet('/v1/admin/organizations');
    expect(data).toEqual({ items: [] });
  });

  it('attaches Authorization: Bearer on orgGet', async () => {
    nock(baseUrl).get('/v1/balances').matchHeader('authorization', 'Bearer tok_live_x').reply(200, { year: '0' });

    const data = await svc.orgGet('/v1/balances', 'tok_live_x');
    expect(data).toEqual({ year: '0' });
  });

  it('maps upstream 404 to NotFoundException with upstream body', async () => {
    nock(baseUrl).get('/v1/admin/organizations/missing').reply(404, { code: 'ORG_NOT_FOUND', message: 'no such org' });

    await expect(svc.adminGet('/v1/admin/organizations/missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps upstream 403 to ForbiddenException', async () => {
    nock(baseUrl).post('/v1/admin/organizations', { name: 'x' }).reply(403, { code: 'FORBIDDEN', message: 'nope' });

    await expect(svc.adminPost('/v1/admin/organizations', { name: 'x' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  // ROULETTE-2B-FU(c): 422 sits in tokenSvcErrorClass's PERMANENT_4XX set, but
  // fromUpstream had no 422 arm, so it fell through to the 502 default and
  // isPermanentTokenSvcError could never observe it — every permanent
  // rejection was mis-handled as a transient failure and retried for 24h.
  it('maps upstream 422 to UnprocessableEntityException so it classifies as permanent', async () => {
    nock(baseUrl).post('/v1/admin/usage', { orgId: 'org-1' }).reply(422, { code: 'MODEL_NOT_CATALOGUED', message: 'unknown model' });

    let caught: unknown;
    try {
      await svc.adminPost('/v1/admin/usage', { orgId: 'org-1' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UnprocessableEntityException);
    expect(isPermanentTokenSvcError(caught)).toBe(true);
    // Full upstream body surfaced, same shape as the 400 arm.
    expect((caught as UnprocessableEntityException).getResponse()).toMatchObject({ code: 'MODEL_NOT_CATALOGUED', upstreamStatus: 422 });
    // RES-SVC-14: upstreamPath is gone from caller-facing bodies — org-scoped
    // paths carry UUIDs and the filter's UUID redaction is production-like-only.
    expect((caught as UnprocessableEntityException).getResponse()).not.toHaveProperty('upstreamPath');
    expect((caught as UnprocessableEntityException).message).toBe('unknown model');
  });

  it('maps network 5xx to BadGatewayException', async () => {
    nock(baseUrl).get('/v1/admin/organizations').reply(500, { message: 'boom' });
    await expect(svc.adminGet('/v1/admin/organizations')).rejects.toBeInstanceOf(BadGatewayException);
  });

  describe('5xx body strip (W11 PATTERN-5XXSTRIP)', () => {
    it('does not include upstream body in the exception detail on 500', async () => {
      nock(baseUrl).get('/v1/admin/orgs').reply(500, { message: 'internal details', stack: 'Error at line 1' });
      let caught: BadGatewayException | undefined;
      try {
        await svc.adminGet('/v1/admin/orgs');
      } catch (err) {
        caught = err as BadGatewayException;
      }
      expect(caught).toBeInstanceOf(BadGatewayException);
      const response = caught!.getResponse() as { upstreamStatus: number; upstreamPath?: string; message?: string; stack?: string };
      expect(response.upstreamStatus).toBe(500);
      // The invariant that matters: the upstream's INTERNALS never leak.
      expect(response.stack).toBeUndefined();
      // RES-SVC-14: `upstreamPath` no longer reaches the caller (it is logged
      // instead), and `message` now DOES — carried inside the detail because
      // Nest drops the description when the first ctor arg is an object, so a
      // UI reading err.message previously rendered nothing on a 502.
      expect(response.upstreamPath).toBeUndefined();
      expect(response.message).toBe('internal details');
    });

    it('does not strip body for 4xx — upstream validation errors should reach callers', async () => {
      nock(baseUrl).get('/v1/admin/orgs/missing').reply(404, { code: 'NOT_FOUND', message: 'not found' });
      let caught: Error | undefined;
      try {
        await svc.adminGet('/v1/admin/orgs/missing');
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeDefined();
      const response = (caught as BadGatewayException).getResponse() as Record<string, unknown>;
      expect(response.code).toBe('NOT_FOUND');
    });

    it('strips body on 5xx coming through the toHttp (AxiosError.response) path', async () => {
      // Token-svc client uses validateStatus to accept 4xx but still throw via
      // fromUpstream when status >= 400. For 5xx axios throws directly because
      // validateStatus only covers 2xx–4xx.
      nock(baseUrl).post('/v1/admin/usage').reply(503, { message: 'service overloaded', internal: 'detail' });
      let caught: unknown;
      try {
        await svc.adminPost('/v1/admin/usage', {});
      } catch (err) {
        caught = err;
      }
      // RES-SVC-14: a 503 is load-shedding, not "token-svc is broken" — it no
      // longer collapses into the 502 catch-all.
      expect(caught).toBeInstanceOf(ServiceUnavailableException);
      const response = (caught as ServiceUnavailableException).getResponse() as Record<string, unknown>;
      expect(response.upstreamStatus).toBe(503);
      expect(response.internal).toBeUndefined();
      // The retry classification consumers actually key on must be unchanged by
      // the new status — 503 stays transient/retryable.
      expect(isPermanentTokenSvcError(caught)).toBe(false);
    });

    it('forwards an upstream Retry-After on a 503 so the filter can emit the header', async () => {
      nock(baseUrl).post('/v1/admin/usage').reply(503, { message: 'shedding' }, { 'Retry-After': '17' });
      const caught = (await svc.adminPost('/v1/admin/usage', {}).catch((e: unknown) => e)) as ServiceUnavailableException;
      expect(caught).toBeInstanceOf(ServiceUnavailableException);
      expect(caught.getResponse()).toMatchObject({ retryAfterSeconds: 17 });
    });

    it('passes a 429 through as 429 with its Retry-After, instead of relabelling it 502', async () => {
      // Under the old default arm this became a BadGateway, which callers retry
      // immediately — making the overload worse.
      nock(baseUrl).post('/v1/admin/usage').reply(429, { message: 'slow down' }, { 'Retry-After': '5' });
      const caught = (await svc.adminPost('/v1/admin/usage', {}).catch((e: unknown) => e)) as HttpException;
      expect(caught.getStatus()).toBe(429);
      expect(caught.getResponse()).toMatchObject({ retryAfterSeconds: 5 });
      expect(isPermanentTokenSvcError(caught)).toBe(false);
    });
  });

  it('maps timeout to GatewayTimeoutException', async () => {
    nock(baseUrl).get('/v1/admin/organizations').delay(200).reply(200, {});
    const fastConfig = {
      get: (k: string) => {
        if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
        if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
        if (k === 'TOKEN_SVC_TIMEOUT_MS') return '5';
        return undefined;
      },
    } as unknown as ConfigService;
    const fast = new TokenSvcClientService(fastConfig);
    await expect(fast.adminGet('/v1/admin/organizations')).rejects.toBeInstanceOf(GatewayTimeoutException);
  });

  it('destroys the http agent on module destroy', () => {
    const agent = (svc as unknown as WithClient).client.defaults.httpAgent as http.Agent;
    const destroySpy = jest.spyOn(agent, 'destroy');
    svc.onModuleDestroy();
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // roulette 1-1a — path-segment injection. A caller-supplied value interpolated
  // RAW into a request path lets a crafted `../`-bearing value normalize (via
  // axios' new URL()) into a DIFFERENT admin route, all while carrying the
  // X-Admin-Key. encodeURIComponent on each segment keeps `../` inert.
  // ---------------------------------------------------------------------------
  describe('path-segment encoding prevents traversal (roulette 1-1a)', () => {
    it('percent-encodes a ../-bearing tierKey so it cannot traverse to a sibling admin route', async () => {
      let capturedPath = '';
      nock(baseUrl)
        .get(/.*/)
        .reply((request: Request) => {
          capturedPath = new URL(request.url).pathname;
          return [200, { tierKey: 'FOCUS', version: '1', candidates: [] }];
        });

      // Unencoded, `/v1/tier-routing/../admin/credit/peg/resolve` normalizes to
      // `/v1/admin/credit/peg/resolve`. Encoded, the `..` stays inside one segment.
      await svc.resolveTierRouting('../admin/credit/peg');

      expect(capturedPath).toBe('/v1/tier-routing/..%2Fadmin%2Fcredit%2Fpeg/resolve');
      expect(capturedPath).not.toContain('/admin/credit/peg');
    });

    // Encoding leaves a value of only dots as it is, so it has to be refused (svc-920-01).
    it.each(['..', '.', '%2e%2E', ' ', ''])('refuses the path segment "%s" and sends nothing', async (value) => {
      const scope = nock(baseUrl).get(/.*/).reply(200, {}).post(/.*/).reply(200, {});
      await expect(svc.resolveTierRouting(value)).rejects.toBeInstanceOf(BadRequestException);
      await expect(svc.creditCheck(value)).rejects.toBeInstanceOf(BadRequestException);
      expect(scope.pendingMocks()).toHaveLength(2);
      nock.cleanAll();
    });

    it('percent-encodes a ../-bearing orgId on a POST route (creditCheck)', async () => {
      let capturedPath = '';
      nock(baseUrl)
        .post(/.*/)
        .reply((request: Request) => {
          capturedPath = new URL(request.url).pathname;
          return [200, { configured: true, canProceed: false, remainingCredits: '0' }];
        });

      await svc.creditCheck('../../admin/credit/peg');

      expect(capturedPath).toBe('/v1/admin/organizations/..%2F..%2Fadmin%2Fcredit%2Fpeg/credit/check');
      expect(capturedPath).not.toMatch(/\/v1\/admin\/credit\/peg/);
    });
  });

  // ---------------------------------------------------------------------------
  // roulette 1-2 — TOKEN_SVC_TIMEOUT_MS parsing. `?? '10000'` only guards
  // undefined, so '' -> Number('') === 0 and 'abc' -> NaN, both of which axios
  // treats as NO timeout (defeats the GatewayTimeout mapping + drain deadline).
  // ---------------------------------------------------------------------------
  describe('TOKEN_SVC_TIMEOUT_MS parsing (roulette 1-2)', () => {
    function makeWithTimeout(v: string | undefined): TokenSvcClientService {
      const config = {
        get: (k: string) => {
          if (k === 'TOKEN_SVC_BASE_URL') return baseUrl;
          if (k === 'TOKEN_SVC_ADMIN_KEY') return adminKey;
          if (k === 'TOKEN_SVC_TIMEOUT_MS') return v;
          return undefined;
        },
      } as unknown as ConfigService;
      return new TokenSvcClientService(config);
    }

    it('an empty-string env falls back to the 10000ms default (not 0 = no timeout)', () => {
      const client = (makeWithTimeout('') as unknown as WithClient).client;
      expect(client.defaults.timeout).toBe(10000);
    });

    it('a non-numeric env falls back to the 10000ms default (not NaN = no timeout)', () => {
      const client = (makeWithTimeout('abc') as unknown as WithClient).client;
      expect(client.defaults.timeout).toBe(10000);
    });

    it('a zero/negative env falls back to the 10000ms default', () => {
      expect((makeWithTimeout('0') as unknown as WithClient).client.defaults.timeout).toBe(10000);
      expect((makeWithTimeout('-5') as unknown as WithClient).client.defaults.timeout).toBe(10000);
    });

    it('a valid positive number is honored', () => {
      const client = (makeWithTimeout('250') as unknown as WithClient).client;
      expect(client.defaults.timeout).toBe(250);
    });
  });

  // ---------------------------------------------------------------------------
  // roulette 1-3 — required-key handling. Header builders threw a bare Error
  // synchronously, evaluated as the header argument OUTSIDE run()'s try, so a
  // missing key escaped as an unmapped 500 (and, in non-async wrappers, threw
  // instead of rejecting). The admin key is required config -> fail fast at
  // boot; orgKey is a per-call arg -> mapped HttpException via a rejection.
  // ---------------------------------------------------------------------------
  describe('required-key handling (roulette 1-3)', () => {
    it('throws at construction when TOKEN_SVC_ADMIN_KEY is missing (fail-fast, like the baseURL check)', () => {
      const config = {
        get: (k: string) => (k === 'TOKEN_SVC_BASE_URL' ? baseUrl : undefined),
      } as unknown as ConfigService;
      expect(() => new TokenSvcClientService(config)).toThrow(/TOKEN_SVC_ADMIN_KEY/);
    });

    it('orgGet with an empty orgKey REJECTS with a mapped HttpException — never a synchronous bare Error', async () => {
      let p: Promise<unknown> | undefined;
      // Must not throw synchronously: a non-async wrapper would throw here,
      // before a caller can attach .catch.
      expect(() => {
        p = svc.orgGet('/v1/x', '');
      }).not.toThrow();
      await expect(p!).rejects.toBeInstanceOf(InternalServerErrorException);
    });
  });
});
