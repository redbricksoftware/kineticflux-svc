import { Logger } from '@nestjs/common';
import { TokenSvcProvisioningService } from './token-svc-provisioning.service';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity';
import { Organization } from '@kineticflux/shared-dto';

jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_NAME = 'Test Org';

function makeOrg(): Organization {
  return { organizationId: ORG_ID, name: ORG_NAME } as Organization;
}

describe('TokenSvcProvisioningService', () => {
  let service: TokenSvcProvisioningService;
  let configRepo: jest.Mocked<Pick<Repository<TokenWebhookConfig>, 'upsert'>>;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    configRepo = { upsert: jest.fn().mockResolvedValue(undefined) };
    service = new TokenSvcProvisioningService(configRepo);
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    process.env.TOKEN_SVC_BASE_URL = 'http://token-svc:3001';
    process.env.TOKEN_SVC_ADMIN_KEY = 'tok_admin_testkey';
    process.env.TOKEN_SVC_CALLBACK_BASE_URL = 'https://svc.example.com';
  });

  afterEach(() => {
    fetchMock.mockRestore();
    delete process.env.TOKEN_SVC_ADMIN_KEY;
    delete process.env.TOKEN_SVC_CALLBACK_BASE_URL;
  });

  it('upserts a TokenWebhookConfig row on provisionOrg', async () => {
    await service.provisionOrg(makeOrg());
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
    const [rows] = (configRepo.upsert as jest.Mock).mock.calls[0] as [Array<Partial<TokenWebhookConfig>>, unknown];
    const row = rows[0];
    expect(row.organizationId).toBe(ORG_ID);
    expect(row.alertWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(row.billingWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(row.alertWebhookSecret).not.toBe(row.billingWebhookSecret);
  });

  it('calls token-svc POST /organizations first, then PUT /webhooks', async () => {
    await service.provisionOrg(makeOrg());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [createUrl, createInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(createUrl).toBe(`http://token-svc:3001/v1/admin/organizations`);
    expect(createInit.method).toBe('POST');
    const createBody = JSON.parse(createInit.body as string);
    expect(createBody.id).toBe(ORG_ID);
    expect(createBody.name).toBe(ORG_NAME);
    expect((createInit.headers as Record<string, string>)['X-Admin-Key']).toBe('tok_admin_testkey');

    const [webhookUrl, webhookInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(webhookUrl).toBe(`http://token-svc:3001/v1/admin/organizations/${ORG_ID}/webhooks`);
    expect(webhookInit.method).toBe('PUT');
    const webhookBody = JSON.parse(webhookInit.body as string);
    expect(webhookBody.alertWebhookUrl).toBe(`https://svc.example.com/webhooks/token-svc/${ORG_ID}/alert`);
    expect(webhookBody.billingWebhookUrl).toBe(`https://svc.example.com/webhooks/token-svc/${ORG_ID}/billing`);
    expect(webhookBody.alertWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookBody.billingWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect((webhookInit.headers as Record<string, string>)['X-Admin-Key']).toBe('tok_admin_testkey');
  });

  it('treats a 409 on POST /organizations as already-exists and continues to PUT /webhooks', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'conflict' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [webhookUrl] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(webhookUrl).toContain('/webhooks');
  });

  it('skips HTTP calls but still upserts when TOKEN_SVC_ADMIN_KEY is absent', async () => {
    delete process.env.TOKEN_SVC_ADMIN_KEY;
    await service.provisionOrg(makeOrg());
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when token-svc POST /organizations returns non-2xx (not 409)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
  });

  it('does not throw when fetch rejects (token-svc unreachable)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
  });
});
