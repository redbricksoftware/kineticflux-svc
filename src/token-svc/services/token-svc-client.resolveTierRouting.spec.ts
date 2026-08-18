import { ConfigService } from '@nestjs/config';
import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import nock from 'nock';
import { TokenSvcClientService } from './token-svc-client.service.js';

/**
 * Wire-contract tests for the two token-svc reads TierResolutionService
 * depends on: the PUBLISHED tier-routing view + per-model capabilities.
 */
describe('TokenSvcClientService.resolveTierRouting / resolveModelCapabilities', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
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

  const VIEW = {
    tierKey: 'FOCUS',
    version: '1.0',
    status: 'PUBLISHED',
    candidates: [{ provider: 'anthropic', modelSlug: 'sonnet', config: {} }],
    capabilityFloor: {},
    slaProfile: {},
  };

  it('GETs /v1/tier-routing/:tierKey/resolve with X-Admin-Key and no query when versionPin omitted', async () => {
    const scope = nock(baseUrl).get('/v1/tier-routing/FOCUS/resolve').matchHeader('x-admin-key', adminKey).reply(200, VIEW);
    const res = await svc.resolveTierRouting('FOCUS');
    expect(res).toEqual(VIEW);
    expect(scope.isDone()).toBe(true);
  });

  it('passes versionPin as a query param when supplied', async () => {
    const scope = nock(baseUrl).get('/v1/tier-routing/FOCUS/resolve').query({ versionPin: '2.0' }).reply(200, VIEW);
    await svc.resolveTierRouting('FOCUS', '2.0');
    expect(scope.isDone()).toBe(true);
  });

  it('translates a token-svc 404 (no PUBLISHED version) to null instead of throwing', async () => {
    nock(baseUrl).get('/v1/tier-routing/FOCUS/resolve').reply(404, { message: 'no PUBLISHED tier-routing for FOCUS' });
    await expect(svc.resolveTierRouting('FOCUS')).resolves.toBeNull();
  });

  it('still rethrows a non-404 error (e.g. 5xx) instead of swallowing it', async () => {
    nock(baseUrl).get('/v1/tier-routing/FOCUS/resolve').reply(503, { message: 'down' });
    await expect(svc.resolveTierRouting('FOCUS')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('resolveModelCapabilities GETs /v1/catalog/models/capabilities with provider + modelSlug query params', async () => {
    const cap = { maxContextTokens: 200000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
    const scope = nock(baseUrl).get('/v1/catalog/models/capabilities').query({ provider: 'anthropic', modelSlug: 'sonnet' }).matchHeader('x-admin-key', adminKey).reply(200, cap);
    const res = await svc.resolveModelCapabilities('anthropic', 'sonnet');
    expect(res).toEqual(cap);
    expect(scope.isDone()).toBe(true);
  });

  it('resolveModelCapabilities rethrows a 400 for an unknown provider/model as BadRequestException', async () => {
    nock(baseUrl).get('/v1/catalog/models/capabilities').query({ provider: 'unknown', modelSlug: 'unknown' }).reply(400, { message: "Unknown LLM 'unknown'" });
    await expect(svc.resolveModelCapabilities('unknown', 'unknown')).rejects.toBeInstanceOf(BadRequestException);
  });
});
