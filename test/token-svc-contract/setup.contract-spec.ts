/** Setting up an organization, and what the token service refuses. */
import { randomBytes, randomUUID } from 'node:crypto';
import { AssistProviderENUM, type Organization } from '@kineticflux/shared-dto';
import { buildAssistUsage } from '../../src/assist/usage/assistUsageRecorder.service.js';
import { CreditLimitStateService } from '../../src/token-svc/services/creditLimitState.service.js';
import { TokenSvcProvisioningService } from '../../src/token-svc/services/token-svc-provisioning.service.js';
import { UsageMetersService } from '../../src/token-svc/services/usageMeters.service.js';
import { clientOf, closeDatabases, configOf, deployed, newOrganization, rows, usageOf } from './kit.js';

const client = clientOf(deployed);
afterAll(closeDatabases);

it('an organization is set up with its webhooks and the meters of svc, also twice', async () => {
  const org = { organizationId: randomUUID(), name: 'Contract' } as Organization;
  const updated: unknown[] = [];
  const configs = { findOneBy: () => Promise.resolve({ alertWebhookSecretRefId: 'a', billingWebhookSecretRefId: 'b' }), update: (...args: unknown[]) => Promise.resolve(void updated.push(args)) };
  const secret = randomBytes(32).toString('hex');
  const states: unknown[] = [];
  const limits = new CreditLimitStateService({ query: (_sql: string, params: unknown[]) => Promise.resolve(void states.push(params.slice(0, 2))) } as never, client);
  const service = new TokenSvcProvisioningService(
    configs as never,
    {} as never,
    configOf(deployed, { TOKEN_SVC_CALLBACK_BASE_URL: 'https://app.example.com' }),
    { resolve: () => Promise.resolve(secret) } as never,
    new UsageMetersService(client, configOf(deployed)),
    limits,
  );
  expect(await service.provisionOrg(org)).toEqual({ done: true });
  expect(await service.provisionOrg(org)).toEqual({ done: true });
  expect(updated).toHaveLength(2);
  // A new organization has no limits, and svc knows it from now on.
  expect(states[0]).toEqual([org.organizationId, false]);
  expect(await client.adminGet(`/v1/admin/organizations/${org.organizationId}/webhooks`)).toMatchObject({ alertWebhookUrl: `https://app.example.com/webhooks/token-svc/${org.organizationId}/alert` });
  expect(await rows(deployed.database, `SELECT slug, aggregation::text, is_active FROM meters WHERE slug IN ('flow-compute', 'connector-calls') ORDER BY slug`)).toEqual([
    { slug: 'connector-calls', aggregation: 'COUNT', is_active: true },
    { slug: 'flow-compute', aggregation: 'SUM', is_active: true },
  ]);
});

describe('usage that must be refused, as an error that svc does not repeat', () => {
  const body = (orgId: string) =>
    buildAssistUsage({
      organizationId: orgId,
      eventName: 'assist_turn',
      idempotencyKey: randomUUID(),
      source: 'org',
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-5-6',
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 },
      occurredAt: new Date(),
    });

  it('a hold that is no id', async () => {
    const orgId = await newOrganization(client);
    await expect(client.recordUsageAdmin({ ...body(orgId), creditReservationId: 'none' })).rejects.toMatchObject({ status: 400, message: expect.stringContaining('creditReservationId') as unknown });
  });

  it('an unknown organization', async () => {
    const orgId = randomUUID();
    await expect(client.recordUsageAdmin(body(orgId))).rejects.toMatchObject({ status: 404 });
    expect(await usageOf(deployed, orgId)).toEqual([]);
  });
});

describe('the admin key of svc', () => {
  /** As .env.example names them. */
  const PERMISSIONS = ['org:manage', 'catalog:write', 'credit:read'];
  const withKey = async (permissions: string[]) => {
    const { plaintext } = await client.adminPost<{ plaintext: string }>('/v1/admin/api-keys/scoped', { name: randomUUID(), keyClass: 'platform_ops', scopeMode: 'platform', permissions });
    return { ...deployed, adminKey: plaintext };
  };
  const setUp = (instance: typeof deployed, organizationId: string) => {
    const own = clientOf(instance);
    const configs = { findOneBy: () => Promise.resolve({ alertWebhookSecretRefId: 'a', billingWebhookSecretRefId: 'b' }), update: () => Promise.resolve() };
    const service = new TokenSvcProvisioningService(
      configs as never,
      {} as never,
      configOf(instance, { TOKEN_SVC_CALLBACK_BASE_URL: 'https://app.example.com' }),
      { resolve: () => Promise.resolve(randomBytes(32).toString('hex')) } as never,
      new UsageMetersService(own, configOf(instance)),
      new CreditLimitStateService({ query: () => Promise.resolve() } as never, own),
    );
    return service.provisionOrg({ organizationId, name: 'Contract' } as Organization);
  };
  const usage = (orgId: string) =>
    buildAssistUsage({
      organizationId: orgId,
      eventName: 'assist_turn',
      idempotencyKey: randomUUID(),
      source: 'org',
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-sonnet-5-6',
      usage: { inputTokens: 1, outputTokens: 1, cacheCreationTokens: 0, cacheReadTokens: 0 },
      occurredAt: new Date(),
    });

  it('needs three rights for all that svc does by itself', async () => {
    const instance = await withKey(PERMISSIONS);
    const own = clientOf(instance);
    const orgId = randomUUID();
    expect(await setUp(instance, orgId)).toEqual({ done: true });
    expect((await own.recordUsageAdmin(usage(orgId))).id).toEqual(expect.any(String));
    expect((await new UsageMetersService(own, configOf(instance)).recordFlowCompute({ orgId, flowRunId: randomUUID(), durationMs: 1, occurredAt: new Date().toISOString(), dimensions: { flowId: 'f', status: 'SUCCEEDED', attempts: 1 } })).blocks).toBe(1);
    expect(await own.creditCheck(orgId)).toMatchObject({ configured: false, canProceed: true });
    expect(await own.reserveCredits(orgId, '1')).toMatchObject({ canProceed: true });
  });

  it.each(PERMISSIONS)('and cannot do without %s', async (missing) => {
    const instance = await withKey(PERMISSIONS.filter((permission) => permission !== missing));
    const orgId = await newOrganization(client);
    if (missing === 'credit:read') await expect(clientOf(instance).creditCheck(orgId)).rejects.toMatchObject({ status: 403 });
    else expect(await setUp(instance, orgId)).toEqual({ done: false });
  });

  it('that is wrong is an outage for usage, not a refusal', async () => {
    const orgId = await newOrganization(client);
    await expect(clientOf({ ...deployed, adminKey: 'tok_admin_wrong' }).recordUsageAdmin(usage(orgId))).rejects.toMatchObject({ status: 401 });
  });
});

it('an organization that the token service does not know has no limits: its runs start, and their usage waits', async () => {
  expect(await client.creditCheck(randomUUID())).toMatchObject({ configured: false, canProceed: true });
});
