import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { VaultClient } from '../../secretRefs/services/vault.client.js';

/**
 * Name of the ACL policy svc attaches to every per-request child token it
 * mints via `tokenCreate({ policies: [SVC_ORG_VAULT_DECRYPT_POLICY], ... })`.
 * Must match the policy attached at `OrgVaultService.tokenCreate` call sites.
 */
export const SVC_ORG_VAULT_DECRYPT_POLICY = 'svc-org-vault-decrypt';

/**
 * Wildcard form of the org-vault decrypt policy.
 *
 * Spec `vault-deployment.md` §9.4 originally documented a templated form:
 *
 *   path "transit/decrypt/{{token.metadata.org_id}}-*"
 *
 * That templating only resolves in Vault Enterprise Sentinel policies, not in
 * OSS ACL policies — the OSS ACL engine supports `identity.entity.*` but NOT
 * `token.metadata.*`. On OSS Vault the templated path silently resolves to
 * an empty string and every `transit/decrypt/...` call 403s (bug #35).
 *
 * The wildcard form below drops the per-org policy-level isolation. That
 * isolation was defense-in-depth: the actual cryptographic gate is the
 * K_derived inner-wrap (spec §4.7), which AES-GCM-fails on tag mismatch when
 * a buggy svc passes the wrong orgId. Without the templated policy, a
 * compromised svc could decrypt any org's KEK; with the wildcard policy plus
 * inner-wrap, the same compromise only gets you wrapped DEKs that you still
 * cannot decrypt because you don't hold K_derived for that org.
 *
 * If/when we move to Vault Enterprise the templated form can be re-enabled
 * here. Until then, this is the production-correct policy body.
 */
export const SVC_ORG_VAULT_DECRYPT_POLICY_BODY = `path "transit/decrypt/org-kek-*" {
  capabilities = ["update"]
}

path "transit/rewrap/org-kek-*" {
  capabilities = ["update"]
}
`;

/**
 * Boot-time provisioner that idempotently writes the `svc-org-vault-decrypt`
 * ACL policy so per-request child tokens can decrypt/rewrap against the
 * `org-kek-<orgId>` Transit keys. Removes the manual operator step from
 * `vault-deployment.md` §9.4 — closes bug #33.
 *
 * Runs on `OnApplicationBootstrap` so it lands AFTER Nest finishes wiring
 * the DI graph but BEFORE the HTTP server accepts traffic. Failures throw,
 * which crashes svc fast — preferable to silently serving requests against
 * a Vault that doesn't know about the policy and will 403 every per-request
 * decrypt at runtime.
 *
 * Idempotent by construction: `VaultClient.writePolicy()` uses PUT, which
 * unconditionally replaces the policy body. Re-running on every boot costs
 * one Vault round-trip but converges on the intended state regardless of
 * what was there before. That property also lets the runbook drop the
 * "did you remember to write the policy?" checklist item.
 */
@Injectable()
export class VaultPolicyProvisionerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VaultPolicyProvisionerService.name);

  constructor(private readonly vaultClient: VaultClient) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.vaultClient.writePolicy(SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY);
      this.logger.log(`Provisioned Vault ACL policy "${SVC_ORG_VAULT_DECRYPT_POLICY}" (wildcard form)`);
    } catch (err) {
      this.logger.error(`Failed to provision Vault ACL policy "${SVC_ORG_VAULT_DECRYPT_POLICY}": ${(err as Error).message}`);
      throw err;
    }
  }
}
