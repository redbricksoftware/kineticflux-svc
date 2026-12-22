/**
 * svc against a real Vault with the rights of the runbook and nothing else
 * (svc-919-07). What the vault operations need is covered by the other specs,
 * whose VaultPods have the same token; this one covers the boot and the rest.
 */
import { randomUUID } from 'node:crypto';
import type { OrganizationVault } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import { isVaultE2EEnabled } from '../../../test/helpers/vaultTestcontainer.js';
import { appRoleToken } from '../../../test/helpers/vaultPod.js';
import { connectorAppVaultPath } from '../../connector-apps/services/connectorOauthApp.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { StaticTokenProvider } from '../../secretRefs/services/vaultTokenProvider.js';
import { OrgVaultReconcilerService } from './orgVaultReconciler.service.js';
import { SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY, VaultPolicyProvisionerService } from './vaultPolicyProvisioner.service.js';

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('the Vault policy of svc', () => {
  const clientWith = async (policies: string[]) => new VaultClient({ baseUrl: process.env.VAULT_ADDR!, tokenProvider: new StaticTokenProvider(await appRoleToken(policies)), recordAccess: () => Promise.resolve() });
  const childToken = async (client: VaultClient) => (await client.tokenCreate({ policies: [SVC_ORG_VAULT_DECRYPT_POLICY], metadata: { org_id: 'x' }, ttlSeconds: 60 })).clientToken;
  let client: VaultClient;

  beforeAll(async () => {
    client = await clientWith(['svc-policy', SVC_ORG_VAULT_DECRYPT_POLICY]);
  });

  it('lets svc boot when organizations have vaults', async () => {
    const orgId = randomUUID();
    await client.transitCreateKey(`org-kek-${orgId}`);
    const find = jest.fn().mockResolvedValue([{ organizationId: orgId, transitKeyName: `org-kek-${orgId}` }]);
    await new VaultPolicyProvisionerService(client).onApplicationBootstrap();
    const reconciler = new OrgVaultReconcilerService({} as Repository<OrganizationVault>, { find } as unknown as Repository<OrganizationVault>, client);
    await expect(reconciler.reconcile()).resolves.toEqual({ scanned: 1, stranded: 0 });
  });

  it('does not let svc give itself other rights', async () => {
    await expect(client.writePolicy(SVC_ORG_VAULT_DECRYPT_POLICY, `${SVC_ORG_VAULT_DECRYPT_POLICY_BODY}path "*" { capabilities = ["sudo", "read"] }`)).rejects.toThrow(/403/);
    await expect(client.writePolicy('svc-policy', SVC_ORG_VAULT_DECRYPT_POLICY_BODY)).rejects.toThrow(/403/);
  });

  it('decrypts with a child token, which needs svc-org-vault-decrypt on the AppRole too', async () => {
    const key = `org-kek-${randomUUID()}`;
    await client.transitCreateKey(key);
    const sealed = await client.transitEncrypt(key, Buffer.from('dek'));
    await expect(client.transitDecrypt(key, sealed, { childToken: await childToken(client) })).resolves.toEqual(Buffer.from('dek'));

    const without = await clientWith(['svc-policy']);
    await expect(childToken(without)).rejects.toThrow(/40[03]/);
  });

  it.each([
    ['an OAuth app of a connector', () => connectorAppVaultPath(`vendor-${randomUUID()}`)],
    ['the platform key of a model provider', () => `assist/platform/${randomUUID()}`],
    ['a secret of an organization', () => `orgs/${randomUUID()}/${randomUUID()}`],
  ])('stores, reads and removes %s', async (_what, at) => {
    const path = at();
    const ctx = { actorType: 'SYSTEM' } as unknown as Parameters<VaultClient['read']>[1];
    await client.write(path, 'one', ctx);
    await client.write(path, 'two', ctx);
    await expect(client.read(path, ctx)).resolves.toBe('two');
    if (path.startsWith('orgs/')) await client.kvDestroyVersions(path, [1]);
    await client.kvDeleteMetadata(path, ctx);
    await expect(client.read(path, ctx)).rejects.toThrow();
  });
});
