import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { OrganizationVault, OrgVaultStatusENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretStore } from '../../secretRefs/services/secretStore.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { VaultHandoverService } from './vaultHandover.service.js';
import { verifyCanary } from '../utils/canary.util.js';
import { isSameVault } from '../utils/envelope.util.js';

/** SYSTEM actor id stamped on every KEK_AUTO_UNSEAL audit row — never a real user/worker id. */
const AUTO_UNSEAL_ACTOR_ID = 'auto-unseal';

/** How often a vault is read that changes meanwhile. */
const MAX_ATTEMPTS = 3;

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
  private readonly inFlight = new Map<string, Promise<Buffer | undefined>>();

  constructor(
    @InjectRepository(OrganizationVault)
    private readonly orgVaultWrite: Repository<OrganizationVault>,
    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,
    private readonly vault: SecretStore,
    private readonly kDerivedCache: KDerivedCacheService,
    private readonly handovers: VaultHandoverService,
  ) {}

  /**
   * K_derived for `orgId` at `requiredKekVersion`, from the cache or from what
   * is stored. The caller owns the returned copy. `undefined` on ANY refusal or
   * failure, so that callers fall through to VAULT_LOCKED / VAULT_UNREACHABLE
   * (spec §5.3: "no new failure mode").
   *
   * Two versions can be had: the vault's current one, from the sealed blob, and
   * while a key change is in progress the one it is moving to, which some
   * secrets are already under (svc-077-08). A version before the current one
   * has no secrets any more: the caller has an old row and reads it again.
   */
  async ensureUnsealed(orgId: string, requiredKekVersion: number): Promise<Buffer | undefined> {
    const cached = this.kDerivedCache.getForKekVersion(orgId, requiredKekVersion);
    if (cached) return cached;

    const flight = `${orgId}:${requiredKekVersion}`;
    let inFlight = this.inFlight.get(flight);
    if (!inFlight) {
      inFlight = this.doUnseal(orgId, requiredKekVersion).finally(() => {
        this.inFlight.delete(flight);
      });
      this.inFlight.set(flight, inFlight);
      // Everybody who waits has made a copy before the next macrotask.
      void inFlight.then((key) => key && setImmediate(() => key.fill(0)));
    }
    // Not from the cache: the key may have been dropped from it by now, and that
    // would look like a locked vault.
    const key = await inFlight;
    return key && Buffer.from(key);
  }

  /**
   * A key change can end between two of the reads below: its record is gone then, and what was the
   * next version is the current one. Whoever waits for the same flight may have seen that already,
   * and would take `undefined` for a locked vault. So a vault that has moved on is read again.
   */
  private async doUnseal(orgId: string, requiredKekVersion: number): Promise<Buffer | undefined> {
    try {
      // Spec §5.3 step 2 — read from the WRITER (read-your-writes), matching
      // every other mutation-adjacent gate in this codebase (SVC-SEC-129).
      let orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      for (let attempt = 1; ; attempt++) {
        // Not ACTIVE covers LOCKED, UNINITIALIZED and STRANDED.
        if (orgVault?.status !== OrgVaultStatusENUM.ACTIVE) return undefined;
        const key = await this.unsealFrom(orgVault, requiredKekVersion);
        if (key || attempt === MAX_ATTEMPTS) return key;
        const now = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
        if (isSameVault(orgVault, now) && orgVault.pendingKekVersion === now?.pendingKekVersion) return undefined;
        orgVault = now;
      }
    } catch (err) {
      // An unexpected error here must still degrade to VAULT_LOCKED, never
      // propagate out of a single-flight promise other callers are awaiting.
      this.logger.warn(`ensureUnsealed: unseal attempt failed for org ${orgId}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  private async unsealFrom(orgVault: OrganizationVault, requiredKekVersion: number): Promise<Buffer | undefined> {
    const orgId = orgVault.organizationId;
    let current: Buffer | undefined;
    let pending: Buffer | undefined;
    try {
      if (requiredKekVersion !== orgVault.kekVersion && requiredKekVersion !== orgVault.pendingKekVersion) return undefined;

      current = this.kDerivedCache.getForKekVersion(orgId, orgVault.kekVersion) ?? (await this.unsealCurrent(orgVault));
      if (!current || requiredKekVersion === orgVault.kekVersion) return current && Buffer.from(current);
      pending = await this.handovers.pendingKey(orgVault, current);
      if (pending) this.kDerivedCache.put(orgId, requiredKekVersion, pending);
      return pending && Buffer.from(pending);
    } finally {
      current?.fill(0);
      pending?.fill(0);
    }
  }

  private async unsealCurrent(orgVault: OrganizationVault): Promise<Buffer | undefined> {
    const orgId = orgVault.organizationId;
    // Opted out, no sealed blob yet, or a blob of another version.
    if (!orgVault.autoUnsealEnabled || orgVault.sealedKDerived == null || !orgVault.sealTransitKeyName || orgVault.sealedKekVersion !== orgVault.kekVersion) return undefined;

    let plaintext: Buffer;
    try {
      // Spec §5.1 — parent AppRole token, not a per-request child token.
      plaintext = await this.vault.transitDecryptServiceToken(orgVault.sealTransitKeyName, orgVault.sealedKDerived);
    } catch (err) {
      this.logger.warn(`ensureUnsealed: transitDecryptServiceToken failed for org ${orgId}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      return undefined;
    }

    // Spec §5.3 step 5 — verify against the canary BEFORE caching. A
    // tampered, rolled-back, or cross-org seal blob must fail closed HERE
    // rather than poison the cache with a wrong key and surface as an
    // opaque GCM failure somewhere far away. Deliberately does NOT touch
    // VaultUnlockAttemptTrackerService — this is a machine path, and a
    // corrupt/foreign blob must never lock out a human (spec §2.2).
    if (!orgVault.canaryCiphertext || !verifyCanary(orgVault.canaryCiphertext, orgVault.canaryExpected, plaintext)) {
      plaintext.fill(0);
      this.logger.error(`ensureUnsealed: canary mismatch on auto-unseal for org ${orgId} — sealed K_derived blob failed verification (tampered, rolled back, or cross-org)`);
      await this.audit(orgId, false, 'auto-unseal-canary-mismatch');
      return undefined;
    }
    this.kDerivedCache.put(orgId, orgVault.kekVersion, plaintext);
    await this.audit(orgId, true);
    return plaintext;
  }

  /**
   * Compute the seal-blob fields for a fresh K_derived at `kekVersion`, or
   * `{}` when sealing should be skipped or fails. Best-effort by design (spec
   * §5.5) — NEVER let a seal failure surface to the caller's user-facing
   * operation, so every failure here is caught + logged, not thrown.
   *
   * Returns fields rather than writing them so a caller that needs the write
   * to be atomic with something else (the end of a key change —
   * C1/§5.4) can merge them into its OWN single UPDATE statement.
   */
  async buildSealFields(
    orgId: string,
    kDerived: Buffer,
    kekVersion: number,
    orgVault: Pick<OrganizationVault, 'autoUnsealEnabled' | 'sealedKDerived' | 'sealedKekVersion'>,
  ): Promise<Partial<Pick<OrganizationVault, 'sealedKDerived' | 'sealedKekVersion' | 'sealTransitKeyName'>>> {
    if (!orgVault.autoUnsealEnabled) return {};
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
   * (initialize, verifyToken, recover, addRecoveryShares). The end of a key change
   * calls `buildSealFields` directly instead, so the seal lands in the SAME
   * statement as the kekVersion bump (C1/§5.4).
   */
  async sealOpportunistically(orgId: string, kDerived: Buffer, kekVersion: number, orgVault: Pick<OrganizationVault, 'autoUnsealEnabled' | 'sealedKDerived' | 'sealedKekVersion'>): Promise<void> {
    const fields = await this.buildSealFields(orgId, kDerived, kekVersion, orgVault);
    if (Object.keys(fields).length === 0) return;
    try {
      // Only while ACTIVE: a lock that landed meanwhile must not get its seal back.
      // Only at this version: a key change that ended meanwhile has stored a newer one.
      await this.orgVaultWrite.update({ organizationId: orgId, kekVersion, status: OrgVaultStatusENUM.ACTIVE }, fields);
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
