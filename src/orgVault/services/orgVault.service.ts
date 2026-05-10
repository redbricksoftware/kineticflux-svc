import { Injectable, NotImplementedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  OrganizationVault,
  OrgVaultRecoveryShare,
  OrgVaultStatusENUM,
  SecretAccessLog,
  SecretRef,
} from '@kineticflux/shared-dto';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { KDerivedCacheService } from './kDerivedCache.service';
import { InitOrgVaultDTO } from '../dtos/initOrgVault.dto';
import { RotateOrgVaultDTO } from '../dtos/rotateOrgVault.dto';
import { ResumeRotateOrgVaultDTO } from '../dtos/resumeRotation.dto';
import { VerifyOrgTokenDTO } from '../dtos/verifyOrgToken.dto';
import { RecoverOrgVaultDTO } from '../dtos/recoverOrgVault.dto';

export interface InitOrgVaultResult {
  orgVaultId: string;
  organizationId: string;
  status: OrgVaultStatusENUM;
  kekVersion: number;
  /** Generated token returned once when caller did not supply orgToken. Undefined otherwise. */
  generatedToken?: string;
  /** Recovery shares when recovery config was supplied. */
  recoveryShares?: string[];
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
   * Phase 6.1 fills this in.
   */
  async initialize(orgId: string, dto: InitOrgVaultDTO, userId: string): Promise<InitOrgVaultResult> {
    throw new NotImplementedException('Phase 6.1');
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
   * Phase 6.2 fills this in.
   */
  async verifyToken(orgId: string, dto: VerifyOrgTokenDTO, userId: string): Promise<VerifyOrgTokenResult> {
    throw new NotImplementedException('Phase 6.2');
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
