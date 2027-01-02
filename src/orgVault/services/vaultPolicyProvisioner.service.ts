import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { secretStoreKind } from '../../secretRefs/secretStore.config.js';
import { SecretStore, VaultUnavailableException } from '../../secretRefs/services/secretStore.js';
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
 * the DI graph but BEFORE the HTTP server accepts traffic.
 *
 * Failure handling splits by cause (RES-SVC-6):
 *
 *  - **Vault unreachable** (timeout / connection refused / 5xx) — log and
 *    CONTINUE. Crashing here meant svc could not be rolled or scaled at all
 *    during a Vault outage, taking down auth, flow CRUD, run history and SSE,
 *    none of which need Vault. The policy is re-provisioned on the next boot,
 *    and until then only per-request decrypts fail — which they would anyway
 *    while Vault is down.
 *  - **Vault answered with a denial** (403, or any other 4xx) — RETHROW and
 *    crash. That is a real misconfiguration (wrong AppRole, missing
 *    capability), it will not fix itself, and serving traffic against a Vault
 *    that will 403 every per-request decrypt is worse than failing loudly.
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

  /** With SECRET_STORE=vault, which is asked below, the store is a VaultClient. */
  constructor(@Inject(SecretStore) private readonly vaultClient: VaultClient) {}

  async onApplicationBootstrap(): Promise<void> {
    if (secretStoreKind() !== 'vault') return;
    try {
      await this.vaultClient.writePolicy(SVC_ORG_VAULT_DECRYPT_POLICY, SVC_ORG_VAULT_DECRYPT_POLICY_BODY);
      this.logger.log(`Provisioned Vault ACL policy "${SVC_ORG_VAULT_DECRYPT_POLICY}" (wildcard form)`);
    } catch (err) {
      if (err instanceof VaultUnavailableException) {
        this.logger.warn(
          `event=vault_policy_provision_skipped — Vault is unreachable, continuing boot without provisioning "${SVC_ORG_VAULT_DECRYPT_POLICY}"; ` + `per-request decrypts will fail until Vault returns, and the next boot re-provisions: ${err.message}`,
        );
        return;
      }
      this.logger.error(`Failed to provision Vault ACL policy "${SVC_ORG_VAULT_DECRYPT_POLICY}": ${(err as Error).message}`);
      throw err;
    }
  }
}
