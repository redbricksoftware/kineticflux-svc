import { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import nock from 'nock';
import { TokenSvcClientService } from './token-svc-client.service.js';

/**
 * Wire-contract test for TokenSvcClientService.getServedModelsForRun — the
 * Flux B Task 20 per-run served-model disclosure read.
 */
describe('TokenSvcClientService.getServedModelsForRun', () => {
  const baseUrl = 'http://token-svc.test';
  const adminKey = 'admin-test-key';
  const orgId = '1c7ca961-89cc-4407-9945-a53d5cce15f4';
  const flowRunId = '019e1c2e-5df4-7677-9bac-bed2516120a5';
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

  const ENVELOPE = {
    items: [
      { vertexId: 'v1', tierKey: 'FOCUS', tierVersion: '1.0', servedProvider: 'anthropic', servedModel: 'sonnet' },
      { vertexId: 'v1', tierKey: 'FOCUS', tierVersion: '1.0', servedProvider: 'openai', servedModel: 'gpt5' },
    ],
    nextCursor: null,
  };

  it('GETs /v1/admin/organizations/:orgId/usage/flow-runs/:flowRunId/served-models with X-Admin-Key', async () => {
    const scope = nock(baseUrl).get(`/v1/admin/organizations/${orgId}/usage/flow-runs/${flowRunId}/served-models`).matchHeader('x-admin-key', adminKey).reply(200, ENVELOPE);

    const res = await svc.getServedModelsForRun(orgId, flowRunId);

    expect(res).toEqual(ENVELOPE);
    expect(scope.isDone()).toBe(true);
  });

  it('rethrows a non-404 error (e.g. 5xx) instead of swallowing it', async () => {
    nock(baseUrl).get(`/v1/admin/organizations/${orgId}/usage/flow-runs/${flowRunId}/served-models`).reply(503, { message: 'down' });
    await expect(svc.getServedModelsForRun(orgId, flowRunId)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
