import { ConflictException, Injectable, NotImplementedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  OrganizationVault,
  OrgVaultRecoveryShare,
  OrgVaultStatusENUM,
  SecretAccessLog,
  SecretRef,
} from '@kineticflux/shared-dto';
import {
  SecretAccessActionENUM,
  SecretAccessActorTypeENUM,
  SecretAccessSourceENUM,
} from '@kineticflux/shared-dto/dist/secrets/secretAccessLog.entity';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { KDerivedCacheService } from './kDerivedCache.service';
import { InitOrgVaultDTO } from '../dtos/initOrgVault.dto';
import { RotateOrgVaultDTO } from '../dtos/rotateOrgVault.dto';
import { ResumeRotateOrgVaultDTO } from '../dtos/resumeRotation.dto';
import { VerifyOrgTokenDTO } from '../dtos/verifyOrgToken.dto';
import { RecoverOrgVaultDTO } from '../dtos/recoverOrgVault.dto';
import { deriveKDerived } from '../utils/hkdf.util';
import { buildCanary, verifyCanary } from '../utils/canary.util';
import { generatePlatformOrgToken } from '../utils/tokenGenerator.util';
import { assertOrgTokenEntropy } from '../utils/tokenEntropy.util';
import { split } from 'shamir-secret-sharing';

export interface InitOrgVaultResult {
  orgVaultId: string;
  organizationId: string;
  status: OrgVaultStatusENUM;
  kekVersion: number;
  /** Number of Shamir shares generated (0 when no recovery config supplied). */
  sharesGenerated: number;
  /** Generated token returned once when caller did not supply orgToken. Undefined otherwise. */
  generatedToken?: string;
  /** Recovery shares when recovery config was supplied. Delivered once; never stored. */
  recoveryShares?: string[];
  /** Warning message when no recovery shares were configured. */
  warning?: string;
}

export interface RotateOrgVaultResult {
  orgVaultId: string;
  organizationId: string;
  kekVersion: number;
  rotatedAt: Date;
  /** Generated token returned once when caller did not supply newToken. Undefined otherwise. */
  generatedToken?: string;
}

export interface VerifyOrgTokenResult {
  valid: boolean;
}

export interface OrgVaultStatusResult {
  orgVaultId: string;
  organizationId: string;
  status: OrgVaultStatusENUM;
  kekVersion: number;
  rotatedAt?: Date;
  pendingRotation: boolean;
}

export interface RecoverOrgVaultResult {
  orgVaultId: string;
  organizationId: string;
  status: OrgVaultStatusENUM;
  /** Generated token returned once when caller did not supply newToken. Undefined otherwise. */
  generatedToken?: string;
}

@Injectable()
export class OrgVaultService {
  constructor(
    @InjectRepository(OrganizationVault)
    private readonly orgVaultWrite: Repository<OrganizationVault>,

    @InjectRepository(OrganizationVault, 'read')
    private readonly orgVaultRead: Repository<OrganizationVault>,

    @InjectRepository(OrgVaultRecoveryShare)
    private readonly recoveryShareWrite: Repository<OrgVaultRecoveryShare>,

    @InjectRepository(OrgVaultRecoveryShare, 'read')
    private readonly recoveryShareRead: Repository<OrgVaultRecoveryShare>,

    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,

    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,

    private readonly kDerivedCache: KDerivedCacheService,
    private readonly vaultClient: VaultClient,
  ) {}

  /**
   * Initialize an org vault: create the Transit key, derive K_derived from the
   * supplied (or generated) T_org, encrypt the canary, and optionally split
   * T_org into Shamir recovery shares.
   * Spec §4.3.
   */
  async initialize(orgId: string, dto: InitOrgVaultDTO, userId: string): Promise<InitOrgVaultResult> {
    // Step 1 — Verify no existing ACTIVE/LOCKED vault for this org.
    const existing = await this.orgVaultRead.findOne({ where: { organizationId: orgId } });
    if (
      existing &&
      (existing.status === OrgVaultStatusENUM.ACTIVE || existing.status === OrgVaultStatusENUM.LOCKED)
    ) {
      throw new ConflictException(
        `Organization vault already exists for org "${orgId}" with status "${existing.status}". ` +
          'Use the rotate endpoint to change the org token.',
      );
    }

    // Step 2 — Resolve T_org.
    let orgToken: string;
    let generatedToken: string | undefined;
    if (dto.orgToken) {
      assertOrgTokenEntropy(dto.orgToken);
      orgToken = dto.orgToken;
    } else {
      generatedToken = generatePlatformOrgToken();
      orgToken = generatedToken;
    }

    // Step 3 — Derive K_derived (32-byte HKDF-SHA256).
    const kDerived = deriveKDerived(orgToken, orgId);

    // Step 4 — Create the per-org Transit key in Vault.
    const transitKeyName = `org-kek-${orgId}`;
    await this.vaultClient.transitCreateKey(transitKeyName);

    // Step 5 — Create a Vault identity entity for the org.
    const { entityId } = await this.vaultClient.identityCreateEntity(
      `kf-org-${orgId}`,
      { org_id: orgId },
    );

    // Step 6 — Encrypt the canary under K_derived.
    const canaryExpected = 'kf-canary-v1';
    const canaryCiphertext = buildCanary(kDerived, canaryExpected);

    // Step 7 — Shamir split if recovery config supplied.
    let shareStrings: string[] | undefined;
    if (dto.recovery) {
      // shamir-secret-sharing requires a plain Uint8Array (not a Buffer subclass).
      const rawShares: Uint8Array[] = await split(
        new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength),
        dto.recovery.totalShares,
        dto.recovery.threshold,
      );
      shareStrings = rawShares.map((s) => Buffer.from(s).toString('base64'));

      // Persist share metadata (NO share material stored).
      for (let i = 0; i < dto.recovery.totalShares; i++) {
        await this.recoveryShareWrite.save({
          organizationId: orgId,
          shareIndex: i,
          totalShares: dto.recovery.totalShares,
          threshold: dto.recovery.threshold,
          holderHint: dto.recovery.holderHints?.[i] ?? null,
        });
      }
    }

    // Step 8 — Persist the OrganizationVault row.
    const saved = await this.orgVaultWrite.save({
      organizationId: orgId,
      transitKeyName,
      kekVersion: 1,
      status: OrgVaultStatusENUM.ACTIVE,
      canaryCiphertext,
      canaryExpected,
      vaultEntityId: entityId,
    });

    // Step 9 — Populate K_derived cache.
    this.kDerivedCache.setCurrent(orgId, {
      kDerived,
      kekVersion: 1,
      populatedAt: new Date(),
      populatedBy: 'initialize',
    });

    // Step 10 — Audit log.
    await this.secretAccessLogWrite.save({
      organizationId: orgId,
      secretRefId: null,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: userId,
      action: SecretAccessActionENUM.KEK_INIT,
      source: SecretAccessSourceENUM.SVC,
      succeeded: true,
    });

    // Step 11 — Build response.
    return {
      orgVaultId: saved.orgVaultId,
      organizationId: saved.organizationId,
      status: saved.status,
      kekVersion: saved.kekVersion,
      sharesGenerated: dto.recovery?.totalShares ?? 0,
      generatedToken,
      recoveryShares: shareStrings,
      warning: dto.recovery
        ? undefined
        : 'No recovery shares configured. Loss of the org vault token cannot be recovered. Consider re-initializing with recovery shares.',
    };
  }

  /**
   * Rotate the org token: re-derive K_derived_new, begin re-encrypting all
   * SecretRefs from the old KEK version to the new one.
   * Phase 6.3 fills this in.
   */
  async rotate(orgId: string, dto: RotateOrgVaultDTO, userId: string): Promise<RotateOrgVaultResult> {
    throw new NotImplementedException('Phase 6.3');
  }

  /**
   * Resume an in-progress rotation that was interrupted mid-sweep.
   * Phase 6.4 fills this in.
   */
  async resumeRotation(orgId: string, dto: ResumeRotateOrgVaultDTO, userId: string): Promise<RotateOrgVaultResult> {
    throw new NotImplementedException('Phase 6.4');
  }

  /**
   * Verify that the supplied T_org decrypts the canary and cache K_derived
   * if valid. Returns { valid: true } on success, { valid: false } on mismatch
   * (never throws a 4xx on a wrong token — caller decides how to surface it).
   * Spec §4.5.
   */
  async verifyToken(orgId: string, dto: VerifyOrgTokenDTO, userId: string): Promise<VerifyOrgTokenResult> {
    let internalReason: 'canary-mismatch' | 'aes-gcm-auth-fail' | 'internal-error' | 'no-vault-row' = 'internal-error';
    try {
      const orgVault = await this.orgVaultRead.findOne({ where: { organizationId: orgId } });
      if (!orgVault || !orgVault.canaryCiphertext) {
        internalReason = 'no-vault-row';
        throw new Error('no vault row');
      }

      const kDerived = deriveKDerived(dto.orgToken, orgId);
      const isValid = verifyCanary(orgVault.canaryCiphertext, orgVault.canaryExpected, kDerived);

      if (!isValid) {
        internalReason = 'canary-mismatch';
        throw new Error('canary mismatch');
      }

      // Success path — populate cache.
      this.kDerivedCache.setCurrent(orgId, {
        kDerived,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'verify-token',
      });

      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: null,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
      });

      return { valid: true };
    } catch (e) {
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: null,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: false,
        errorReason: internalReason,
      });
      return { valid: false };
    }
  }

  /**
   * Return the current vault status for the org (no secrets returned).
   * Phase 6.5 fills this in.
   */
  async getStatus(orgId: string): Promise<OrgVaultStatusResult> {
    throw new NotImplementedException('Phase 6.5');
  }

  /**
   * Lock the org vault: evict K_derived from the in-process cache.
   * Phase 6.5 fills this in.
   */
  async lock(orgId: string, userId: string): Promise<{ locked: boolean }> {
    throw new NotImplementedException('Phase 6.5');
  }

  /**
   * Recover the org vault using Shamir shares: reassemble T_org, verify the
   * canary, re-derive K_derived, optionally set a new token.
   * Phase 6.6 fills this in.
   */
  async recover(orgId: string, dto: RecoverOrgVaultDTO, userId: string): Promise<RecoverOrgVaultResult> {
    throw new NotImplementedException('Phase 6.6');
  }

  /**
   * Trigger migration for the org: re-encrypt all SecretRefs that were created
   * before per-org vault isolation was introduced.
   * Phase 6.7 fills this in.
   */
  async migrate(orgId: string, userId: string): Promise<{ queued: boolean }> {
    throw new NotImplementedException('Phase 6.7');
  }

  /**
   * Internal endpoint used by the runner to resolve SecretRef plaintext values
   * for a specific run. K_derived must be in cache (vault must be unlocked) or
   * the call fails.
   * Phase 8 fills this in.
   */
  async resolveSecretsForRun(
    runId: string,
    secretRefIds: string[],
    runner: { boundOrganizationId?: string | null },
  ): Promise<{ secrets: Record<string, string> }> {
    throw new NotImplementedException('Phase 8');
  }
}
