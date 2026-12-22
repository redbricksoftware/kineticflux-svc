import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { verifyCanary } from '../utils/canary.util.js';

/** SYSTEM actor id stamped on every KEK_AUTO_UNSEAL audit row — never a real user/worker id. */
const AUTO_UNSEAL_ACTOR_ID = 'auto-unseal';

/**
 * RES-X-4 (K_derived sealed persistence) — lazy unseal of K_derived from the
 * Transit-sealed blob on `organization_vaults`, per
 * docs/superpowers/specs/2026-08-18-kderived-sealed-persistence-design.md §5.
 *
 * Lives in its own service (not a method on OrgVaultService) so both
 * OrgVaultService (resolveSecretsForRun) AND SecretRefService (createPhase2 /
 * resolve) can call it without a circular module dependency: OrgVaultModule
 * already imports SecretRefsModule for VaultClient, so if this lived as a
 * method needing to be called FROM SecretRefsModule, SecretRefsModule would
 * need to import OrgVaultModule back — a cycle. Registering this service as a
 * provider OF SecretRefsModule (see secretRefs.module.ts) — where VaultClient
 * and the OrganizationVault/SecretAccessLog writer repos already live —
 * avoids that entirely: OrgVaultModule already has an edge to SecretRefsModule,
 * and SecretRefService is in the same module.
 */
@Injectable()
export class OrgVaultUnsealService {
  private readonly logger = new Logger(OrgVaultUnsealService.name);

  /**
   * Per-org single-flight (spec §5.3): a burst of concurrent resolves on a
   * cold pod must issue ONE transitDecrypt per org, not one per request — same
   * failure mode + fix as RES-SVC-13's AppRole login (vaultTokenProvider.ts).
   * Cleared in `finally` on BOTH outcomes so a rejected unseal never wedges
   * later callers onto a dead promise.
   */
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    @InjectRepository(OrganizationVault)
    private readonly orgVaultWrite: Repository<OrganizationVault>,
    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,
    private readonly vault: VaultClient,
    private readonly kDerivedCache: KDerivedCacheService,
  ) {}

  /**
   * Return K_derived for `orgId` at `requiredKekVersion`, unsealing from the
   * Transit-sealed blob if the in-process cache is cold. Returns `undefined`
   * on ANY refusal or failure — callers fall through to today's VAULT_LOCKED /
   * VAULT_UNREACHABLE unchanged (spec §5.3: "no new failure mode").
   *
   * Only ever unseals the `current` slot (the org's live kekVersion) — the
   * `previous` slot has no durable representation by design (spec §5.6), so a
   * caller asking for a stale (pre-rotation) version still needs a human
   * /verify-token even after this returns.
   */
  async ensureUnsealed(orgId: string, requiredKekVersion: number): Promise<Buffer | undefined> {
    // Fast path — already cached (e.g. a sibling ref in the same batch just
    // triggered the unseal). No Vault call.
    const cached = this.kDerivedCache.getForKekVersion(orgId, requiredKekVersion);
    if (cached) return cached;

    let inFlight = this.inFlight.get(orgId);
    if (!inFlight) {
      inFlight = this.doUnseal(orgId).finally(() => {
        this.inFlight.delete(orgId);
      });
      this.inFlight.set(orgId, inFlight);
    }
    await inFlight;

    // Re-check the cache rather than trust doUnseal's return: the unseal only
    // ever populates `current`, so a caller asking for an OLDER kekVersion
    // than the org's current one correctly still misses here and falls
    // through to VAULT_LOCKED (needs a human for that version).
    return this.kDerivedCache.getForKekVersion(orgId, requiredKekVersion);
  }

  private async doUnseal(orgId: string): Promise<void> {
    try {
      // Spec §5.3 step 2 — read from the WRITER (read-your-writes), matching
      // every other mutation-adjacent gate in this codebase (SVC-SEC-129).
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      if (!orgVault) return;

      // Spec §5.3 step 3 — refuse (fall through to VAULT_LOCKED) on any of:
      // not ACTIVE (covers LOCKED, UNINITIALIZED, AND STRANDED — a stranded
      // vault's Transit key is gone, so a decrypt would just 404 anyway);
      // opted out; no sealed blob yet; the blob is stale relative to the
      // vault's current kekVersion; or the org is mid-rotation (the dual-
      // version window is short and human-driven — previous has no durable
      // seal by design, spec §5.6).
      if (orgVault.status !== OrgVaultStatusENUM.ACTIVE) return;
      if (!orgVault.autoUnsealEnabled) return;
      if (orgVault.sealedKDerived == null || !orgVault.sealTransitKeyName) return;
      if (orgVault.sealedKekVersion !== orgVault.kekVersion) return;
      if (orgVault.pendingKekVersion != null) return;

      let plaintext: Buffer;
      try {
        // Spec §5.1 — parent AppRole token, not a per-request child token.
        plaintext = await this.vault.transitDecryptServiceToken(orgVault.sealTransitKeyName, orgVault.sealedKDerived);
      } catch (err) {
        // No new failure mode (spec §5.3): Vault down / denied here means the
        // caller sees the same VAULT_LOCKED / VAULT_UNREACHABLE it always did.
        this.logger.warn(`ensureUnsealed: transitDecryptServiceToken failed for org ${orgId}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
        return;
      }

      // Spec §5.3 step 5 — verify against the canary BEFORE caching. A
      // tampered, rolled-back, or cross-org seal blob must fail closed HERE
      // rather than poison the cache with a wrong key and surface as an
      // opaque GCM failure somewhere far away. Deliberately does NOT touch
      // VaultUnlockAttemptTrackerService — this is a machine path, and a
      // corrupt/foreign blob must never lock out a human (spec §2.2).
      const canaryCiphertext = orgVault.canaryCiphertext;
      if (!canaryCiphertext || !verifyCanary(canaryCiphertext, orgVault.canaryExpected, plaintext)) {
        plaintext.fill(0);
        this.logger.error(`ensureUnsealed: canary mismatch on auto-unseal for org ${orgId} — sealed K_derived blob failed verification (tampered, rolled back, or cross-org)`);
        await this.audit(orgId, false, 'auto-unseal-canary-mismatch');
        return;
      }

      this.kDerivedCache.setCurrent(orgId, {
        kDerived: plaintext,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'auto-unseal',
      });

      await this.audit(orgId, true);
    } catch (err) {
      // Defensive catch-all: an unexpected error here (e.g. the audit-log
      // write path) must still degrade to VAULT_LOCKED, never propagate out of
      // a single-flight promise other callers are awaiting.
      this.logger.warn(`ensureUnsealed: unseal attempt failed for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Compute the seal-blob fields for a fresh K_derived at `kekVersion`, or
   * `{}` when sealing should be skipped or fails. Best-effort by design (spec
   * §5.5) — NEVER let a seal failure surface to the caller's user-facing
   * operation, so every failure here is caught + logged, not thrown.
   *
   * Returns fields rather than writing them so a caller that needs the write
   * to be atomic with something else (finalizeRotation's kekVersion bump —
   * C1/§5.4) can merge them into its OWN single UPDATE statement.
   */
  async buildSealFields(
    orgId: string,
    kDerived: Buffer,
    kekVersion: number,
    orgVault: Pick<OrganizationVault, 'autoUnsealEnabled' | 'sealedKDerived' | 'sealedKekVersion' | 'pendingKekVersion'>,
  ): Promise<Partial<Pick<OrganizationVault, 'sealedKDerived' | 'sealedKekVersion' | 'sealTransitKeyName'>>> {
    if (!orgVault.autoUnsealEnabled) return {};
    // Mid-rotation orgs are skipped in both directions (spec §5.5) — the
    // caller is responsible for passing `pendingKekVersion: null` when this IS
    // the write that's finalizing the rotation (see finalizeRotation, C3).
    if (orgVault.pendingKekVersion != null) return {};
    // Already sealed at this exact version — nothing to do.
    if (orgVault.sealedKDerived != null && orgVault.sealedKekVersion === kekVersion) return {};

    const sealTransitKeyName = `org-unseal-${orgId}`;
    try {
      // Idempotent create: this key is normally created once, at initialize
      // (spec §5.1). For orgs initialized BEFORE this feature shipped, the key
      // does not exist yet — create-if-missing here is what makes "self-heal
      // on next unlock" (spec §6 step 5) actually true for pre-existing orgs.
      await this.vault.transitCreateKey(sealTransitKeyName);
      const sealedKDerived = await this.vault.transitEncrypt(sealTransitKeyName, kDerived);
      return { sealedKDerived, sealedKekVersion: kekVersion, sealTransitKeyName };
    } catch (err) {
      this.logger.warn(`buildSealFields: failed to seal K_derived for org ${orgId} (continuing without auto-unseal convergence): ${err instanceof Error ? err.message : String(err)}`);
      return {};
    }
  }

  /**
   * Self-contained opportunistic seal write: compute + persist in one call.
   * Used by the sites that are NOT already inside a single combined UPDATE
   * (initialize, verifyToken, recover, addRecoveryShares). finalizeRotation
   * calls `buildSealFields` directly instead, so the seal lands in the SAME
   * statement as the kekVersion bump (C1/§5.4).
   */
  async sealOpportunistically(orgId: string, kDerived: Buffer, kekVersion: number, orgVault: Pick<OrganizationVault, 'autoUnsealEnabled' | 'sealedKDerived' | 'sealedKekVersion' | 'pendingKekVersion'>): Promise<void> {
    const fields = await this.buildSealFields(orgId, kDerived, kekVersion, orgVault);
    if (Object.keys(fields).length === 0) return;
    try {
      // Only while ACTIVE: a lock that landed meanwhile must not get its seal back.
      await this.orgVaultWrite.update({ organizationId: orgId, status: OrgVaultStatusENUM.ACTIVE }, fields);
    } catch (err) {
      this.logger.warn(`sealOpportunistically: failed to persist seal blob for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async audit(orgId: string, succeeded: boolean, errorReason?: string): Promise<void> {
    try {
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: AUTO_UNSEAL_ACTOR_ID,
        action: SecretAccessActionENUM.KEK_AUTO_UNSEAL,
        source: SecretAccessSourceENUM.SVC,
        succeeded,
        errorReason,
      });
    } catch (err) {
      this.logger.error(`audit: failed to write KEK_AUTO_UNSEAL row for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
