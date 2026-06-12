import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TokenSvcProvisioningService } from './token-svc-provisioning.service.js';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { Organization } from '@kineticflux/shared-dto';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { SecretRef } from '@kineticflux/shared-dto';

jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_NAME = 'Test Org';
const ALERT_REF_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const BILLING_REF_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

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

/** Build a mock SecretRefService with create() and resolve() stubs. */
function makeSecretRefSvc(alertSecret = 'alert-secret-hex', billingSecret = 'billing-secret-hex'): jest.Mocked<Pick<SecretRefService, 'create' | 'resolve'>> {
  let callCount = 0;
  return {
    create: jest.fn().mockImplementation(() => {
      callCount++;
      // First call → alert ref, second call → billing ref.
      const id = callCount === 1 ? ALERT_REF_ID : BILLING_REF_ID;
      return Promise.resolve({ secretRefId: id } as SecretRef);
    }),
    resolve: jest.fn().mockImplementation((_orgId: string, refId: string) => {
      return Promise.resolve(refId === ALERT_REF_ID ? alertSecret : billingSecret);
    }),
  };
}

describe('TokenSvcProvisioningService', () => {
  let service: TokenSvcProvisioningService;
  let configRepo: jest.Mocked<Pick<Repository<TokenWebhookConfig>, 'findOneBy' | 'create' | 'save'>>;
  let orgReadRepo: jest.Mocked<Pick<Repository<Organization>, 'findOne'>>;
  let secretRefSvc: ReturnType<typeof makeSecretRefSvc>;
  let fetchMock: jest.SpyInstance;

  let configSvc: ConfigService;

  beforeEach(() => {
    configRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation((data: Partial<TokenWebhookConfig>) => ({ ...data })),
      save: jest.fn().mockImplementation((entity: TokenWebhookConfig) => Promise.resolve(entity)),
    };
    orgReadRepo = {
      findOne: jest.fn().mockResolvedValue(makeOrg()),
    };
    configSvc = {
      get: jest.fn((key: string) => {
        if (key === 'TOKEN_SVC_BASE_URL') return 'http://token-svc:3001';
        if (key === 'TOKEN_SVC_ADMIN_KEY') return 'tok_admin_testkey';
        if (key === 'TOKEN_SVC_CALLBACK_BASE_URL') return 'https://svc.example.com';
        return undefined;
      }),
    } as unknown as ConfigService;
    secretRefSvc = makeSecretRefSvc();
    service = new TokenSvcProvisioningService(
      configRepo as unknown as Repository<TokenWebhookConfig>,
      orgReadRepo as unknown as Repository<Organization>,
      configSvc,
      secretRefSvc as unknown as SecretRefService,
    );
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  // svc-20-F3: new rows store vault-backed secretRefIds, NOT plaintext.
  it('persists a TokenWebhookConfig row on provisionOrg (new org) with secretRefIds, not plaintext', async () => {
    await service.provisionOrg(makeOrg());
    expect(configRepo.save).toHaveBeenCalledTimes(1);
    const saved = configRepo.save.mock.calls[0][0] as TokenWebhookConfig;
    expect(saved.organizationId).toBe(ORG_ID);
    // Must store secretRefIds
    expect(saved.alertWebhookSecretRefId).toBe(ALERT_REF_ID);
    expect(saved.billingWebhookSecretRefId).toBe(BILLING_REF_ID);
    // Plaintext columns must be null on new rows
    expect(saved.alertWebhookSecret).toBeNull();
    expect(saved.billingWebhookSecret).toBeNull();
  });

  it('calls secretRefService.create twice to vault the two secrets', async () => {
    await service.provisionOrg(makeOrg());
    expect(secretRefSvc.create).toHaveBeenCalledTimes(2);
    const [, alertDto] = secretRefSvc.create.mock.calls[0] as unknown as [string, { kind: string; value: string }, string];
    const [, billingDto] = secretRefSvc.create.mock.calls[1] as unknown as [string, { kind: string; value: string }, string];
    expect(alertDto.kind).toBe('WEBHOOK_SECRET');
    expect(billingDto.kind).toBe('WEBHOOK_SECRET');
    // The plaintext value must be a 64-char hex string (32 random bytes)
    expect(alertDto.value).toMatch(/^[0-9a-f]{64}$/);
    expect(billingDto.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it('reuses existing vault-backed secrets when org already has a TokenWebhookConfig with secretRefIds', async () => {
    const existing = {
      organizationId: ORG_ID,
      tokenSvcOrgId: ORG_ID,
      alertWebhookSecretRefId: ALERT_REF_ID,
      billingWebhookSecretRefId: BILLING_REF_ID,
      alertWebhookSecret: null,
      billingWebhookSecret: null,
    };
    (configRepo.findOneBy as jest.Mock).mockResolvedValue(existing);
    secretRefSvc = makeSecretRefSvc('resolved-alert', 'resolved-billing');
    service = new TokenSvcProvisioningService(
      configRepo as unknown as Repository<TokenWebhookConfig>,
      orgReadRepo as unknown as Repository<Organization>,
      configSvc,
      secretRefSvc as unknown as SecretRefService,
    );
    await service.provisionOrg(makeOrg());
    expect(configRepo.save).not.toHaveBeenCalled();
    const [, webhookInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(webhookInit.body as string) as WebhookBody;
    expect(body.alertWebhookSecret).toBe('resolved-alert');
    expect(body.billingWebhookSecret).toBe('resolved-billing');
  });

  it('falls back to legacy plaintext when secretRefIds are absent (pre-migration rows)', async () => {
    const legacyRow = {
      organizationId: ORG_ID,
      tokenSvcOrgId: ORG_ID,
      alertWebhookSecretRefId: null,
      billingWebhookSecretRefId: null,
      alertWebhookSecret: 'aa'.repeat(32),
      billingWebhookSecret: 'bb'.repeat(32),
    };
    (configRepo.findOneBy as jest.Mock).mockResolvedValue(legacyRow);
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
    // Secrets passed to token-svc are the resolved plaintext values
    expect(typeof webhookBody.alertWebhookSecret).toBe('string');
    expect(typeof webhookBody.billingWebhookSecret).toBe('string');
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
    // Override configSvc to return undefined for TOKEN_SVC_ADMIN_KEY.
    (configSvc.get as jest.Mock).mockImplementation((key: string) => {
      if (key === 'TOKEN_SVC_ADMIN_KEY') return undefined;
      if (key === 'TOKEN_SVC_BASE_URL') return 'http://token-svc:3001';
      if (key === 'TOKEN_SVC_CALLBACK_BASE_URL') return 'https://svc.example.com';
      return undefined;
    });
    await service.provisionOrg(makeOrg());
    expect(configRepo.save).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when token-svc POST /organizations returns non-2xx (not 409)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }));
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    expect(configRepo.save).toHaveBeenCalledTimes(1);
  });

  it('surfaces DB-save failures distinctly — re-throws inside the outer no-throw boundary', async () => {
    // W13: DB save errors should be distinctly logged (not silently swallowed).
    // provisionOrg has an outer try/catch no-throw guarantee for the caller,
    // but the inner DB-save error is re-thrown into that outer catch, where it
    // gets logged as error (not warn). Verify the save path was attempted and
    // that the call still resolves (outer catch absorbs it).
    const dbErr = new Error('connection refused to postgres');
    (configRepo.save as jest.Mock).mockRejectedValueOnce(dbErr);
    // provisionOrg must not propagate — outer try/catch ensures no-throw.
    await expect(service.provisionOrg(makeOrg())).resolves.not.toThrow();
    // DB save was attempted.
    expect(configRepo.save).toHaveBeenCalledTimes(1);
    // The distinct error logger should have been called with the DB error.
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('failed to persist TokenWebhookConfig'), expect.objectContaining({ error: dbErr.message }));
    // fetch was NOT called because we bailed early on DB error.
    expect(fetchMock).not.toHaveBeenCalled();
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
