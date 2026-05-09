import { Logger } from '@nestjs/common';
import { TokenSvcProvisioningService } from './token-svc-provisioning.service';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity';
import { Organization } from '@kineticflux/shared-dto';

// Suppress logger output in tests.
jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

const ORG_ID = '11111111-1111-1111-1111-111111111111';

function makeOrg(): Organization {
  return { organizationId: ORG_ID, name: 'Test Org' } as Organization;
}

describe('TokenSvcProvisioningService', () => {
  let service: TokenSvcProvisioningService;
  let configRepo: jest.Mocked<Pick<Repository<TokenWebhookConfig>, 'upsert'>>;
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    configRepo = { upsert: jest.fn().mockResolvedValue(undefined) };
    service = new TokenSvcProvisioningService(
      configRepo as unknown as Repository<TokenWebhookConfig>,
    );
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({}), { status: 200 }),
    );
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
    // Secrets are 64-char hex strings (32 bytes * 2).
    expect(row.alertWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(row.billingWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(row.alertWebhookSecret).not.toBe(row.billingWebhookSecret);
  });

  it('calls token-svc PUT /webhooks with correct URLs and secrets', async () => {
    await service.provisionOrg(makeOrg());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`http://token-svc:3001/v1/admin/organizations/${ORG_ID}/webhooks`);
    expect(init.method).toBe('PUT');
    const body = JSON.parse(init.body as string);
    expect(body.alertWebhookUrl).toBe(`https://svc.example.com/webhooks/token-svc/${ORG_ID}/alert`);
    expect(body.billingWebhookUrl).toBe(`https://svc.example.com/webhooks/token-svc/${ORG_ID}/billing`);
    expect(body.alertWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(body.billingWebhookSecret).toMatch(/^[0-9a-f]{64}$/);
    const authHeader = (init.headers as Record<string, string>)['X-Admin-Key'];
    expect(authHeader).toBe('tok_admin_testkey');
  });

  it('skips the HTTP call but still upserts when TOKEN_SVC_ADMIN_KEY is absent', async () => {
    delete process.env.TOKEN_SVC_ADMIN_KEY;
    await service.provisionOrg(makeOrg());
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when the token-svc PUT returns a non-2xx status', async () => {
    fetchMock.mockResolvedValue(new Response('Internal Server Error', { status: 500 }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    // The row is still upserted.
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
  });

  it('does not throw when fetch rejects (token-svc unreachable)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.upsert).toHaveBeenCalledTimes(1);
  });
});
