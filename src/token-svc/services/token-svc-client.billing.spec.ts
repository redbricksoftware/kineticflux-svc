import { ConfigService } from '@nestjs/config';
import nock from 'nock';
import { TokenSvcClientService } from './token-svc-client.service.js';

/**
 * Wire-contract test for TokenSvcClientService.adminPost's optional
 * extraHeaders param — Flux Credit Core Workstream C, Task 7's client-supplied
 * Idempotency-Key threading (svc → token-svc leg). Mirrors the nock-style
 * pattern in token-svc-client.getServedModelsForRun.spec.ts.
 */
describe('TokenSvcClientService.adminPost — extraHeaders (Idempotency-Key)', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  const orgId = '1c7ca961-89cc-4407-9945-a53d5cce15f4';
  let svc: TokenSvcClientService;

  beforeAll(() => nock.disableNetConnect());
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

  const body = { successUrl: 'https://app.example.com/success', cancelUrl: 'https://app.example.com/cancel' };

  it('forwards a caller-supplied Idempotency-Key header verbatim alongside X-Admin-Key', async () => {
    const scope = nock(baseUrl).post(`/v1/organizations/${orgId}/billing/top-up-session`, body).matchHeader('x-admin-key', adminKey).matchHeader('idempotency-key', 'client-key-123').reply(200, { url: 'https://checkout.stripe.com/session/abc' });

    const res = await svc.adminPost(`/v1/organizations/${orgId}/billing/top-up-session`, body, undefined, undefined, { 'Idempotency-Key': 'client-key-123' });

    expect(res).toEqual({ url: 'https://checkout.stripe.com/session/abc' });
    expect(scope.isDone()).toBe(true);
  });

  it('still attaches X-Admin-Key and omits any idempotency-key header when extraHeaders is absent', async () => {
    const scope = nock(baseUrl).post(`/v1/organizations/${orgId}/billing/top-up-session`, body).matchHeader('x-admin-key', adminKey).reply(200, { url: 'https://checkout.stripe.com/session/abc' });

    const res = await svc.adminPost(`/v1/organizations/${orgId}/billing/top-up-session`, body);

    expect(res).toEqual({ url: 'https://checkout.stripe.com/session/abc' });
    expect(scope.isDone()).toBe(true);
  });
});
