import { Test, TestingModule } from '@nestjs/testing';
import { VaultClient } from '../../secretRefs/services/vault.client';
import {
  SVC_ORG_VAULT_DECRYPT_POLICY,
  SVC_ORG_VAULT_DECRYPT_POLICY_BODY,
  VaultPolicyProvisionerService,
} from './vaultPolicyProvisioner.service';

describe('VaultPolicyProvisionerService', () => {
  let svc: VaultPolicyProvisionerService;
  let vaultClient: { writePolicy: jest.Mock };

  beforeEach(async () => {
    vaultClient = { writePolicy: jest.fn().mockResolvedValue(undefined) };
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        VaultPolicyProvisionerService,
        { provide: VaultClient, useValue: vaultClient },
      ],
    }).compile();
    svc = mod.get(VaultPolicyProvisionerService);
  });

  it('writes the wildcard svc-org-vault-decrypt policy on bootstrap', async () => {
    await svc.onApplicationBootstrap();
    expect(vaultClient.writePolicy).toHaveBeenCalledTimes(1);
    expect(vaultClient.writePolicy).toHaveBeenCalledWith(
      SVC_ORG_VAULT_DECRYPT_POLICY,
      SVC_ORG_VAULT_DECRYPT_POLICY_BODY,
    );
  });

  it('policy body uses non-templated wildcards (not {{token.metadata.org_id}}) so it works on OSS Vault', () => {
    // Bug #35 regression guard: if someone re-introduces the Enterprise-only
    // Sentinel templating, this assertion catches it before it ships and 403s
    // every per-org Transit decrypt at runtime.
    expect(SVC_ORG_VAULT_DECRYPT_POLICY_BODY).toContain('transit/decrypt/org-kek-*');
    expect(SVC_ORG_VAULT_DECRYPT_POLICY_BODY).toContain('transit/rewrap/org-kek-*');
    expect(SVC_ORG_VAULT_DECRYPT_POLICY_BODY).not.toContain('{{token.metadata');
    expect(SVC_ORG_VAULT_DECRYPT_POLICY_BODY).not.toContain('identity.entity.metadata');
  });

  it('policy grants only the update capability — read/create/delete are not in scope', () => {
    // The svc-org-vault-decrypt policy is attached to short-lived per-request
    // child tokens. Vault's `transit/decrypt` and `transit/rewrap` operations
    // are POST requests that need the `update` capability; granting anything
    // broader would let a leaked child token rewrite Transit keys.
    const capabilityLines = SVC_ORG_VAULT_DECRYPT_POLICY_BODY.match(/capabilities\s*=\s*\[[^\]]*\]/g) ?? [];
    expect(capabilityLines).toHaveLength(2);
    for (const line of capabilityLines) {
      expect(line).toBe('capabilities = ["update"]');
    }
  });

  it('crashes svc boot if Vault write fails — better than serving traffic against an unprovisioned Vault', async () => {
    vaultClient.writePolicy.mockRejectedValueOnce(new Error('Vault writePolicy(svc-org-vault-decrypt) failed (503)'));
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/Vault writePolicy.*503/);
  });
});
