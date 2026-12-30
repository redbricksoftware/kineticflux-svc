/**
 * Provisioning of token-svc on real Postgres and Vault: what a failure half way
 * leaves behind (svc-113-02), and which orgs the scheduler takes up (svc-113-03).
 */
import { randomUUID } from 'node:crypto';
import type { ConfigService } from '@nestjs/config';
import { Organization, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import type { DataSource } from 'typeorm';
import { startControl, startVaultPod, type VaultPod } from '../../../test/helpers/vaultPod.js';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';
import type { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { TokenWebhookConfig } from '../entities/token-webhook-config.entity.js';
import type { CreditLimitStateService } from './creditLimitState.service.js';
import type { UsageMetersService } from './usageMeters.service.js';
import { TokenSvcProvisioningScheduler } from './token-svc-provisioning.scheduler.js';
import { TokenSvcProvisioningService, type ProvisionResult } from './token-svc-provisioning.service.js';

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;
const env: Record<string, string> = { TOKEN_SVC_ADMIN_KEY: 'key', TOKEN_SVC_BASE_URL: 'http://token-svc.invalid', TOKEN_SVC_CALLBACK_BASE_URL: 'http://svc.invalid' };
const config = { get: (name: string) => env[name] } as unknown as ConfigService;

describeVault('provisioning of token-svc', () => {
  let control: DataSource;
  let pod: VaultPod;
  let service: TokenSvcProvisioningService;
  let org: Organization;
  let fetchSpy: jest.SpiedFunction<typeof fetch>;
  const orgIds: string[] = [];
  const realFetch = globalThis.fetch;

  const newOrg = async (): Promise<Organization> => {
    const name = `provisioning-${randomUUID()}`;
    const row = await control.getRepository(Organization).save({ name, slug: name } as Organization);
    orgIds.push(row.organizationId);
    return row;
  };
  const activeSecrets = () => control.getRepository(SecretRef).find({ where: { organizationId: org.organizationId, isActive: true }, order: { name: 'ASC' } });
  const configRow = () => control.getRepository(TokenWebhookConfig).findOneBy({ organizationId: org.organizationId });
  /** The secrets that the last PUT gave to token-svc. */
  const sentSecrets = () => {
    const put = fetchSpy.mock.calls.filter(([, init]) => init?.method === 'PUT' && typeof init.body === 'string' && init.body.includes('alertWebhookSecret')).at(-1);
    return JSON.parse(put![1]!.body as string) as { alertWebhookSecret: string; billingWebhookSecret: string };
  };

  beforeAll(async () => {
    control = await startControl();
    pod = await startVaultPod();
    service = new TokenSvcProvisioningService(
      pod.ds.getRepository(TokenWebhookConfig),
      pod.ds.getRepository(Organization),
      config,
      pod.secrets,
      { ensure: () => Promise.resolve() } as unknown as UsageMetersService,
      { learn: () => Promise.resolve() } as unknown as CreditLimitStateService,
    );
  });
  beforeEach(async () => {
    org = await newOrg();
    // Vault is real, token-svc is not.
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => ((input as string).startsWith('http://token-svc.invalid') ? Promise.resolve(new Response('{}', { status: 200 })) : realFetch(input, init)));
  });
  afterEach(() => {
    pod.setHook(undefined);
    fetchSpy.mockRestore();
  });
  afterAll(async () => {
    for (const id of orgIds) {
      for (const table of ['secret_access_logs', 'secret_refs', 'token_webhook_configs', 'organizations']) await control.query(`DELETE FROM "${table}" WHERE "organizationId" = $1`, [id]);
    }
    await pod.close();
    await control.destroy();
  });

  it('leaves nothing behind when the row cannot be saved, and works at the next try', async () => {
    pod.setHook(({ what }, when) => {
      if (when === 'before' && what.startsWith('INSERT INTO "token_webhook_configs"')) throw new Error('database gone');
    });
    await expect(service.provisionOrg(org)).resolves.toEqual({ done: false });
    pod.setHook(undefined);
    expect(await activeSecrets()).toEqual([]);

    await expect(service.provisionOrg(org)).resolves.toEqual({ done: true });
    const [alert, billing] = await activeSecrets();
    expect(await configRow()).toMatchObject({ tokenSvcOrgId: org.organizationId, alertWebhookSecretRefId: alert.secretRefId, billingWebhookSecretRefId: billing.secretRefId });
    await expect(pod.secrets.resolve(org.organizationId, alert.secretRefId, 'token-webhook-guard')).resolves.toBe(sentSecrets().alertWebhookSecret);
  });

  it('gets past a secret that an earlier version left behind under the same name', async () => {
    const left = await pod.secrets.create(org.organizationId, { name: `token-svc/alert-webhook-secret/${org.organizationId}`, kind: SecretKindENUM.WEBHOOK_SECRET, value: 'left behind' }, 'token-svc-provisioner');
    await expect(service.provisionOrg(org)).resolves.toEqual({ done: true });
    const refs = await activeSecrets();
    expect(refs).toHaveLength(2);
    expect(refs.map((r) => r.secretRefId)).not.toContain(left.secretRefId);
  });

  it('makes one row and one pair of secrets when two tries run at the same time', async () => {
    await expect(Promise.all([service.provisionOrg(org), service.provisionOrg(org)])).resolves.toEqual([{ done: true }, { done: true }]);
    const [alert, billing] = await activeSecrets();
    expect(await activeSecrets()).toHaveLength(2);
    expect(await configRow()).toMatchObject({ alertWebhookSecretRefId: alert.secretRefId, billingWebhookSecretRefId: billing.secretRefId });
    await expect(pod.secrets.resolve(org.organizationId, billing.secretRefId, 'token-webhook-guard')).resolves.toBe(sentSecrets().billingWebhookSecret);
  });

  it('gives secrets to a row that has none', async () => {
    await control.query(`INSERT INTO "token_webhook_configs" ("organizationId") VALUES ($1)`, [org.organizationId]);
    await expect(service.provisionOrg(org)).resolves.toEqual({ done: true });
    const [alert, billing] = await activeSecrets();
    expect(await configRow()).toMatchObject({ tokenSvcOrgId: org.organizationId, alertWebhookSecretRefId: alert.secretRefId, billingWebhookSecretRefId: billing.secretRefId });
  });

  it('takes up the orgs that token-svc has not confirmed, but not those just created or switched off', async () => {
    const [noRow, notConfirmed, confirmed, fresh, off] = [org, await newOrg(), await newOrg(), await newOrg(), await newOrg()];
    const runner = control.createQueryRunner();
    await runner.startTransaction();
    try {
      // Other specs leave orgs in this database; only the five here count. All of it is rolled back.
      await runner.query(
        `INSERT INTO "token_webhook_configs" ("organizationId", "tokenSvcOrgId") SELECT "organizationId", "organizationId" FROM "organizations" WHERE "organizationId" <> ALL($1) ON CONFLICT ("organizationId") DO UPDATE SET "tokenSvcOrgId" = EXCLUDED."tokenSvcOrgId"`,
        [[noRow, notConfirmed, fresh, off].map((o) => o.organizationId)],
      );
      await runner.query(`INSERT INTO "token_webhook_configs" ("organizationId") VALUES ($1)`, [notConfirmed.organizationId]);
      await runner.query(`UPDATE "organizations" SET "createdDate" = now() - interval '1 hour' WHERE "organizationId" = ANY($1)`, [[noRow, notConfirmed, confirmed, off].map((o) => o.organizationId)]);
      // On a new installation usage waits for its organization for half an hour at most.
      await runner.query(`UPDATE "organizations" SET "createdDate" = now() - interval '3 minutes' WHERE "organizationId" = $1`, [noRow.organizationId]);
      await runner.query(`UPDATE "organizations" SET "isActive" = false WHERE "organizationId" = $1`, [off.organizationId]);

      const provisionOrg = jest.fn<Promise<ProvisionResult>, [Organization]>().mockResolvedValue({ done: true });
      const lock = { acquire: () => Promise.resolve(true), release: () => Promise.resolve() } as unknown as RedisLeaderLockService;
      await new TokenSvcProvisioningScheduler(runner.manager.getRepository(Organization), { provisionOrg } as unknown as TokenSvcProvisioningService, config, lock).run();
      expect(provisionOrg.mock.calls.map(([o]) => o.organizationId).sort()).toEqual([noRow, notConfirmed].map((o) => o.organizationId).sort());
      expect(provisionOrg.mock.calls[0][0].name).toMatch(/^provisioning-/);
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  });
});
