import { Logger } from '@nestjs/common';
import { TokenSvcProvisioningService } from './token-svc-provisioning.service.js';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { Organization } from '@kineticflux/shared-dto';

jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_NAME = 'Test Org';

// Shapes of the JSON request bodies token-svc receives (asserted in tests).
interface CreateOrgBody {
  id: string;
  name: string;
}
interface WebhookBody {
  alertWebhookUrl: string;
  billingWebhookUrl: string;
  alertWebhookSecret: string;
  billingWebhookSecret: string;
}

function makeOrg(): Organization {
  return { organizationId: ORG_ID, name: ORG_NAME } as Organization;
}

describe('TokenSvcProvisioningService', () => {
  let service: TokenSvcProvisioningService;
  let configRepo: jest.Mocked<Pick<Repository<TokenWebhookConfig>, 'findOneBy' | 'create' | 'save'>>;
  let orgReadRepo: jest.Mocked<Pick<Repository<Organization>, 'findOne'>>;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    configRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((data: Partial<TokenWebhookConfig>) => ({ ...data })),
      save: jest.fn().mockImplementation((entity: TokenWebhookConfig) => Promise.resolve(entity)),
    };
    orgReadRepo = {
      findOne: jest.fn().mockResolvedValue(makeOrg()),
    };
    service = new TokenSvcProvisioningService(configRepo as unknown as Repository<TokenWebhookConfig>, orgReadRepo as unknown as Repository<Organization>);
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    process.env.TOKEN_SVC_BASE_URL = 'http://token-svc:3001';
    process.env.TOKEN_SVC_ADMIN_KEY = 'tok_admin_testkey';
    process.env.TOKEN_SVC_CALLBACK_BASE_URL = 'https://svc.example.com';
  });

  afterEach(() => {
    fetchMock.mockRestore();
    delete process.env.TOKEN_SVC_BASE_URL;
    delete process.env.TOKEN_SVC_ADMIN_KEY;
    delete process.env.TOKEN_SVC_CALLBACK_BASE_URL;
  });

  it('persists a TokenWebhookConfig row on provisionOrg (new org)', async () => {
    await service.provisionOrg(makeOrg());
    expect(configRepo.save).toHaveBeenCalledTimes(1);
    const saved = configRepo.save.mock.calls[0][0];
    expect(saved.organizationId).toBe(ORG_ID);
    expect(saved.alertWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.billingWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(saved.alertWebhookSecret).not.toBe(saved.billingWebhookSecret);
  });

  it('reuses existing secrets when org already has a TokenWebhookConfig', async () => {
    const existing = {
      organizationId: ORG_ID,
      tokenSvcOrgId: ORG_ID,
      alertWebhookSecret: 'aa'.repeat(32),
      billingWebhookSecret: 'bb'.repeat(32),
    };
    (configRepo.findOneBy as jest.Mock).mockResolvedValue(existing);
    await service.provisionOrg(makeOrg());
    expect(configRepo.save).not.toHaveBeenCalled();
    const [, webhookInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(webhookInit.body as string) as WebhookBody;
    expect(body.alertWebhookSecret).toBe('aa'.repeat(32));
    expect(body.billingWebhookSecret).toBe('bb'.repeat(32));
  });

  it('calls token-svc POST /organizations first, then PUT /webhooks', async () => {
    await service.provisionOrg(makeOrg());
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const [createUrl, createInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(createUrl).toBe(`http://token-svc:3001/v1/admin/organizations`);
    expect(createInit.method).toBe('POST');
    const createBody = JSON.parse(createInit.body as string) as CreateOrgBody;
    expect(createBody.id).toBe(ORG_ID);
    expect(createBody.name).toBe(ORG_NAME);
    expect((createInit.headers as Record<string, string>)['X-Admin-Key']).toBe('tok_admin_testkey');

    const [webhookUrl, webhookInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(webhookUrl).toBe(`http://token-svc:3001/v1/admin/organizations/${ORG_ID}/webhooks`);
    expect(webhookInit.method).toBe('PUT');
    const webhookBody = JSON.parse(webhookInit.body as string) as WebhookBody;
    expect(webhookBody.alertWebhookUrl).toBe(`https://svc.example.com/webhooks/token-svc/${ORG_ID}/alert`);
    expect(webhookBody.billingWebhookUrl).toBe(`https://svc.example.com/webhooks/token-svc/${ORG_ID}/billing`);
    expect(webhookBody.alertWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookBody.billingWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect((webhookInit.headers as Record<string, string>)['X-Admin-Key']).toBe('tok_admin_testkey');
  });

  it('treats a 409 on POST /organizations as already-exists and continues to PUT /webhooks', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'conflict' }), { status: 409 })).mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [webhookUrl] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(webhookUrl).toContain('/webhooks');
  });

  it('skips HTTP calls but still persists when TOKEN_SVC_ADMIN_KEY is absent', async () => {
    delete process.env.TOKEN_SVC_ADMIN_KEY;
    await service.provisionOrg(makeOrg());
    expect(configRepo.save).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when token-svc POST /organizations returns non-2xx (not 409)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.save).toHaveBeenCalledTimes(1);
  });

  it('does not throw when fetch rejects (token-svc unreachable)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.save).toHaveBeenCalledTimes(1);
  });

  it('does not throw when fetch times out (AbortError)', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.save).toHaveBeenCalledTimes(1);
  });

  it('does not throw when PUT /webhooks fetch times out (AbortError)', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 200 })) // POST succeeds
      .mockRejectedValueOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
  });

  describe('provisionByOrgId', () => {
    it('returns org_not_found when the org is not in svc DB', async () => {
      orgReadRepo.findOne.mockResolvedValueOnce(null);
      const result = await service.provisionByOrgId(ORG_ID);
      expect(result).toBe('org_not_found');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('looks up the org and provisions it when found', async () => {
      const result = await service.provisionByOrgId(ORG_ID);
      expect(result).toBe('provisioned');
      expect(orgReadRepo.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [createUrl] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(createUrl).toBe(`http://token-svc:3001/v1/admin/organizations`);
    });
  });
});
