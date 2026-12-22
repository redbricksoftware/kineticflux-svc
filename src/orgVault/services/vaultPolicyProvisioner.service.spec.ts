import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InternalServerErrorException, Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { VaultClient, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';
import { SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY, VaultPolicyProvisionerService } from './vaultPolicyProvisioner.service.js';

describe('VaultPolicyProvisionerService', () => {
  let svc: VaultPolicyProvisionerService;
  let vaultClient: { writePolicy: jest.Mock };

  beforeEach(async () => {
    vaultClient = { writePolicy: jest.fn().mockResolvedValue(undefined) };
    const mod: TestingModule = await Test.createTestingModule({
      providers: [VaultPolicyProvisionerService, { provide: VaultClient, useValue: vaultClient }],
    }).compile();
    svc = mod.get(VaultPolicyProvisionerService);
  });

  it('writes the wildcard svc-org-vault-decrypt policy on bootstrap', async () => {
    await svc.onApplicationBootstrap();
    expect(vaultClient.writePolicy).toHaveBeenCalledTimes(1);
    expect(vaultClient.writePolicy).toHaveBeenCalledWith(SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY);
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

  it('writes what the policy files for operators say, which is the only content they let svc write (svc-919-07)', () => {
    const file = (name: string) => readFileSync(join(process.cwd(), 'vault', name), 'utf8');
    expect(file('svc-org-vault-decrypt.hcl')).toBe(SVC_ORG_VAULT_DECRYPT_POLICY_BODY);
    expect(file('svc-policy.hcl')).toContain(`"policy" = [${JSON.stringify(SVC_ORG_VAULT_DECRYPT_POLICY_BODY)}]`);
  });

  // RES-SVC-6: the two failure causes are NOT the same. An unreachable Vault is
  // transient and must not make svc un-rollable; a denial is a misconfiguration
  // that will not fix itself.
  it('crashes svc boot when Vault DENIES the write (403) — a real misconfiguration', async () => {
    // statusFailure() maps a 4xx to a 500-class error: Vault answered, and the
    // answer was "no". Retrying the boot cannot change that.
    vaultClient.writePolicy.mockRejectedValueOnce(new InternalServerErrorException('Vault writePolicy(svc-org-vault-decrypt) failed (403)'));
    await expect(svc.onApplicationBootstrap()).rejects.toThrow(/Vault writePolicy.*403/);
  });

  it('crashes svc boot on any other unexpected failure', async () => {
    vaultClient.writePolicy.mockRejectedValueOnce(new Error('boom'));
    await expect(svc.onApplicationBootstrap()).rejects.toThrow('boom');
  });

  it('continues boot when Vault is UNREACHABLE, logging instead of crash-looping', async () => {
    // Before this, a Vault outage meant svc pods could not be rolled or scaled
    // at all — taking down auth, flow CRUD, run history and SSE, none of which
    // need Vault.
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vaultClient.writePolicy.mockRejectedValueOnce(new VaultUnavailableException('Vault writePolicy could not reach Vault: ECONNREFUSED', 0));

    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('event=vault_policy_provision_skipped'));
    warn.mockRestore();
  });
});
