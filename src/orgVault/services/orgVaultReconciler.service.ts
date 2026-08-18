import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Not, Repository } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM } from '@kineticflux/shared-dto';
import { VaultClient, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';

/**
 * Boot-time reconciler that detects "stranded" vault rows — rows in
 * `organization_vaults` whose `transitKeyName` no longer exists in Vault.
 *
 * The classic surface is dev: a developer runs `docker volume rm vault-data`
 * to recover from a sealed-state mishap (bug #39), which drops every Transit
 * key. The Postgres rows are left intact and structurally healthy; the UI
 * still shows ACTIVE; but the very first Transit decrypt against the
 * vanished KEK 404s. PHASE2 `secret_refs` encrypted under the dropped KEK
 * are mathematically un-decryptable.
 *
 * Why mark + don't auto-delete: deleting the row would cascade-delete
 * `secret_refs`, which in turn references `connector_instances`, `triggers`,
 * `flow_secret_bindings`, etc. That cascade is operator-judgment territory
 * — silently nuking user data on every boot would be hostile. Marking
 * STRANDED makes the inconsistency loud in the UI and blocks further
 * mutating operations until the operator runs the documented re-init
 * cascade (`meta/processes/runbooks/vault-dev-reinit.md`).
 *
 * Runs AFTER `VaultPolicyProvisionerService` in `OnApplicationBootstrap`
 * order, and splits failure the same way it does (RES-SVC-6): an unreachable
 * Vault logs and CONTINUES — svc must stay rollable during a Vault outage, and
 * an un-run reconcile only delays marking rows STRANDED, which the next boot
 * does. Anything else (a 4xx from Vault, a DB failure) still throws: those are
 * real misconfigurations, and fail-fast beats serving traffic against a state
 * we could not verify.
 *
 * Failure mode handled gracefully: an empty Transit mount (404 from
 * `transitListKeys()`) returns `[]` rather than throwing. The reconciler
 * then marks every ACTIVE/LOCKED row STRANDED, which is correct: that's
 * exactly the post-re-init state.
 */
@Injectable()
export class OrgVaultReconcilerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OrgVaultReconcilerService.name);

  constructor(
    @InjectRepository(OrganizationVault)
    private readonly orgVaultWrite: Repository<OrganizationVault>,
    @InjectRepository(OrganizationVault, 'read')
    private readonly orgVaultRead: Repository<OrganizationVault>,
    private readonly vaultClient: VaultClient,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      const result = await this.reconcile();
      if (result.stranded === 0) {
        this.logger.log(`Vault reconcile OK — ${result.scanned} active vault row(s) all resolve to live Transit keys`);
      } else {
        this.logger.warn(`Vault reconcile marked ${result.stranded} of ${result.scanned} vault row(s) STRANDED — ` + `their Transit keys are missing from Vault. Operator must run vault-dev-reinit.md cascade.`);
      }
    } catch (err) {
      if (err instanceof VaultUnavailableException) {
        this.logger.warn(`event=vault_reconcile_skipped — Vault is unreachable, continuing boot without reconciling stranded vault rows; the next boot retries: ${err.message}`);
        return;
      }
      this.logger.error(`Vault reconcile failed: ${(err as Error).message}`);
      throw err;
    }
  }

  /**
   * Public for testability. Returns counts so callers (and tests) can assert
   * behavior without scraping logs.
   */
  async reconcile(): Promise<{ scanned: number; stranded: number }> {
    // Only ACTIVE + LOCKED rows are candidates. UNINITIALIZED has no Transit
    // key to begin with; STRANDED rows were already detected on a prior boot
    // — re-checking them is harmless but the WHERE clause keeps the work
    // proportional to the live-vault count.
    const candidates = await this.orgVaultRead.find({
      where: { status: In([OrgVaultStatusENUM.ACTIVE, OrgVaultStatusENUM.LOCKED]) },
      select: {
        orgVaultId: true,
        organizationId: true,
        transitKeyName: true,
        status: true,
      },
    });

    if (candidates.length === 0) {
      return { scanned: 0, stranded: 0 };
    }

    const liveKeys = new Set(await this.vaultClient.transitListKeys());
    const strandedIds = candidates.filter((v) => !liveKeys.has(v.transitKeyName)).map((v) => v.orgVaultId);

    if (strandedIds.length === 0) {
      return { scanned: candidates.length, stranded: 0 };
    }

    // Single UPDATE; org-scoping not applicable here because the platform
    // reconciler is intentionally cross-org. The id list pre-filters to the
    // exact rows we're flipping, so this is safe.
    await this.orgVaultWrite.update({ orgVaultId: In(strandedIds), status: Not(OrgVaultStatusENUM.STRANDED) }, { status: OrgVaultStatusENUM.STRANDED });

    for (const orgVault of candidates) {
      if (!liveKeys.has(orgVault.transitKeyName)) {
        this.logger.warn(`Marked org_vault ${orgVault.orgVaultId} (org=${orgVault.organizationId}) STRANDED — ` + `transit key "${orgVault.transitKeyName}" not found in Vault`);
      }
    }

    return { scanned: candidates.length, stranded: strandedIds.length };
  }
}
