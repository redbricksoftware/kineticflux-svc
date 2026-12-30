import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TokenSvcProvisioningService } from './token-svc-provisioning.service.js';
import { Repository } from 'typeorm';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import { Organization } from '@kineticflux/shared-dto';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { CreditLimitStateService } from './creditLimitState.service.js';
import type { UsageMetersService } from './usageMeters.service.js';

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

/** SecretRefService whose transaction keeps what it saved only if the body does not throw. */
function makeSecretRefSvc(alertSecret = 'alert-secret-hex', billingSecret = 'billing-secret-hex') {
  const saved: TokenWebhookConfig[] = [];
  const em = {
    query: jest.fn().mockResolvedValue([]),
    findOneBy: jest.fn().mockResolvedValue(null),
    save: jest.fn().mockImplementation((_entity: unknown, row: TokenWebhookConfig) => {
      saved.push(row);
      return Promise.resolve(row);
    }),
  };
  const refIds: Record<string, string> = { alert: ALERT_REF_ID, billing: BILLING_REF_ID };
  return {
    em,
    saved,
    transactionWithNewSecrets: jest.fn((_orgId: string, wanted: Record<string, { value: string }>, _actor: string, body: (em: unknown, secrets: unknown) => Promise<unknown>) =>
      body(em, { create: (key: string) => Promise.resolve({ ref: { secretRefId: refIds[key] }, value: wanted[key].value }) }),
    ),
    markInactive: jest.fn().mockResolvedValue(undefined),
    resolve: jest.fn().mockImplementation((_orgId: string, refId: string) => Promise.resolve(refId === ALERT_REF_ID ? alertSecret : billingSecret)),
  };
}

describe('TokenSvcProvisioningService', () => {
  let service: TokenSvcProvisioningService;
  let configRepo: jest.Mocked<Pick<Repository<TokenWebhookConfig>, 'findOneBy' | 'update'>>;
  let orgReadRepo: jest.Mocked<Pick<Repository<Organization>, 'findOne'>>;
  let secretRefSvc: ReturnType<typeof makeSecretRefSvc>;
  let fetchMock: jest.SpyInstance;

  const meters = { ensure: jest.fn() };
  const creditLimits = { learn: jest.fn() };

  let configSvc: ConfigService;

  beforeEach(() => {
    meters.ensure.mockReset().mockResolvedValue(undefined);
    creditLimits.learn.mockReset().mockResolvedValue(undefined);
    configRepo = {
      findOneBy: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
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
      meters as unknown as UsageMetersService,
      creditLimits as unknown as CreditLimitStateService,
    );
    fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
  });

  afterEach(() => {
    fetchMock.mockRestore();
  });

  // svc-20-F3 + 1780235888000: new rows store vault-backed secretRefIds only.
  it('persists a TokenWebhookConfig row on provisionOrg (new org) with secretRefIds only', async () => {
    await service.provisionOrg(makeOrg());
    expect(secretRefSvc.saved).toHaveLength(1);
    const [saved] = secretRefSvc.saved;
    expect(saved.organizationId).toBe(ORG_ID);
    expect(saved.alertWebhookSecretRefId).toBe(ALERT_REF_ID);
    expect(saved.billingWebhookSecretRefId).toBe(BILLING_REF_ID);
    // Plaintext columns no longer exist on the entity or the saved object.
    expect(saved).not.toHaveProperty('alertWebhookSecret');
    expect(saved).not.toHaveProperty('billingWebhookSecret');
  });

  it('vaults two random secrets in the transaction of the row, and sends these to token-svc', async () => {
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: true });
    expect(secretRefSvc.transactionWithNewSecrets).toHaveBeenCalledTimes(1);
    const [, wanted] = secretRefSvc.transactionWithNewSecrets.mock.calls[0];
    for (const key of ['alert', 'billing']) expect(wanted[key]).toMatchObject({ kind: 'WEBHOOK_SECRET', name: `token-svc/${key}-webhook-secret/${ORG_ID}`, value: expect.stringMatching(/^[0-9a-f]{64}$/) as string });
    const body = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string) as WebhookBody;
    expect([body.alertWebhookSecret, body.billingWebhookSecret]).toEqual([wanted.alert.value, wanted.billing.value]);
    expect(configRepo.update).toHaveBeenCalledWith({ organizationId: ORG_ID }, { tokenSvcOrgId: ORG_ID });
  });

  it('takes the row and secrets of another try that was faster', async () => {
    secretRefSvc.em.findOneBy.mockResolvedValue({ organizationId: ORG_ID, tokenSvcOrgId: null, alertWebhookSecretRefId: ALERT_REF_ID, billingWebhookSecretRefId: BILLING_REF_ID });
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: true });
    expect(secretRefSvc.saved).toHaveLength(0);
    const body = JSON.parse((fetchMock.mock.calls[1] as [string, RequestInit])[1].body as string) as WebhookBody;
    expect(body.alertWebhookSecret).toBe('alert-secret-hex');
  });

  it('reuses existing vault-backed secrets when org already has a TokenWebhookConfig with secretRefIds', async () => {
    const existing = {
      organizationId: ORG_ID,
      tokenSvcOrgId: ORG_ID,
      alertWebhookSecretRefId: ALERT_REF_ID,
      billingWebhookSecretRefId: BILLING_REF_ID,
    };
    (configRepo.findOneBy as jest.Mock).mockResolvedValue(existing);
    secretRefSvc = makeSecretRefSvc('resolved-alert', 'resolved-billing');
    service = new TokenSvcProvisioningService(
      configRepo as unknown as Repository<TokenWebhookConfig>,
      orgReadRepo as unknown as Repository<Organization>,
      configSvc,
      secretRefSvc as unknown as SecretRefService,
      meters as unknown as UsageMetersService,
      creditLimits as unknown as CreditLimitStateService,
    );
    await service.provisionOrg(makeOrg());
    expect(secretRefSvc.saved).toHaveLength(0);
    const [, webhookInit] = fetchMock.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(webhookInit.body as string) as WebhookBody;
    expect(body.alertWebhookSecret).toBe('resolved-alert');
    expect(body.billingWebhookSecret).toBe('resolved-billing');
  });

  it('makes secrets for an existing row that has none', async () => {
    const row = { organizationId: ORG_ID, tokenSvcOrgId: ORG_ID, alertWebhookSecretRefId: null, billingWebhookSecretRefId: null };
    (configRepo.findOneBy as jest.Mock).mockResolvedValue(row);
    secretRefSvc.em.findOneBy.mockResolvedValueOnce(row);
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: true });
    expect(secretRefSvc.saved).toEqual([{ organizationId: ORG_ID, tokenSvcOrgId: null, alertWebhookSecretRefId: ALERT_REF_ID, billingWebhookSecretRefId: BILLING_REF_ID }]);
    expect(secretRefSvc.resolve).not.toHaveBeenCalled();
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

  it('knows the credit limits also when token-svc takes no webhook address of svc', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 201 })).mockResolvedValueOnce(new Response('{"message":"alertWebhookUrl is not public"}', { status: 400 }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
    expect(creditLimits.learn).toHaveBeenCalledWith(ORG_ID);
  });

  it('makes sure of the meters and learns the credit limits, once token-svc knows the organization', async () => {
    creditLimits.learn.mockImplementation(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      return Promise.resolve();
    });
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: true });
    expect(meters.ensure).toHaveBeenCalledTimes(1);
    expect(creditLimits.learn).toHaveBeenCalledWith(ORG_ID);
  });

  it('is not done while the meters are missing, so the scheduler comes again', async () => {
    meters.ensure.mockRejectedValue(new Error('token-svc 503'));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
    expect(configRepo.update).not.toHaveBeenCalled();
  });

  it('treats a 409 on POST /organizations as already-exists and continues to PUT /webhooks', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'conflict' }), { status: 409 })).mockResolvedValueOnce(new Response(JSON.stringify({}), { status: 200 }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: true });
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
    expect(secretRefSvc.saved).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when token-svc POST /organizations returns non-2xx (not 409)', async () => {
    fetchMock.mockResolvedValueOnce(new Response('Internal Server Error', { status: 500 }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
    expect(secretRefSvc.saved).toHaveLength(1);
  });

  it('does not log a secret that token-svc sends back, nor its whole answer (svc-963-01)', async () => {
    const key = `ghp_${'aB3dE6gH9k'.repeat(4).slice(0, 36)}`;
    fetchMock.mockResolvedValueOnce(new Response(`refused for ${key}, ${'so '.repeat(500)}`, { status: 500 }));
    await service.provisionOrg(makeOrg());
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('returned 500'));
    expect(errorSpy).toHaveBeenLastCalledWith(expect.stringContaining('refused for [REDACTED], so'));
    expect(String(errorSpy.mock.lastCall?.[0]).length).toBeLessThan(700);

    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 409 }));
    fetchMock.mockImplementationOnce((_url: string, init: RequestInit) => Promise.resolve(new Response(`cannot save ${init.body as string}`, { status: 422 })));
    await service.provisionOrg(makeOrg());
    const [, wanted] = secretRefSvc.transactionWithNewSecrets.mock.lastCall!;
    const logged = String(errorSpy.mock.lastCall?.[0]);
    expect(logged).toContain('returned 422');
    expect(logged).toContain('cannot save {"alertWebhookUrl"');
    for (const { value } of Object.values(wanted)) expect(logged).not.toContain(value.slice(0, 12));
  });

  it.each<[string, Record<string, string>, number]>([
    ['the header of its throttler', { 'Retry-After-admin': '3' }, 3_000],
    ['the usual header', { 'Retry-After': '2' }, 2_000],
    ['no header', {}, 1_000],
  ])('says how long to wait when token-svc is over its rate limit: %s (svc-936-07)', async (_what, headers, retryAfterMs) => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 429, headers }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false, retryAfterMs });
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 409 })).mockResolvedValueOnce(new Response('{}', { status: 429, headers }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false, retryAfterMs });
  });

  it('logs a failure to save and sends nothing', async () => {
    secretRefSvc.em.save.mockRejectedValueOnce(new Error('connection refused to postgres'));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('connection refused to postgres'));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not throw when fetch rejects (token-svc unreachable)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
    expect(secretRefSvc.saved).toHaveLength(1);
  });

  it('does not throw when fetch times out (AbortError)', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
    expect(secretRefSvc.saved).toHaveLength(1);
  });

  it('does not throw when PUT /webhooks fetch times out (AbortError)', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response('{}', { status: 200 })) // POST succeeds
      .mockRejectedValueOnce(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    await expect(service.provisionOrg(makeOrg())).resolves.toEqual({ done: false });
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
