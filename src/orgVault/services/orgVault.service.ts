import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, LessThan, MoreThanOrEqual, Not, Repository } from 'typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import * as crypto from 'node:crypto';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, OrgVaultStatusENUM, RunStatusENUM, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { ResolvedSecretCacheService } from './resolvedSecretCache.service.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { VaultLockService } from './vaultLock.service.js';
import { VaultUnlockAttemptTrackerService } from './vaultUnlockAttemptTracker.service.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';
import { VaultEventBusService } from './vaultEventBus.service.js';
import { InitOrgVaultDTO } from '../dtos/initOrgVault.dto.js';
import { RotateOrgVaultDTO } from '../dtos/rotateOrgVault.dto.js';
import { RotatePreviewDTO } from '../dtos/rotatePreview.dto.js';
import { RotateCommitDTO } from '../dtos/rotateCommit.dto.js';
import { ResumeRotateOrgVaultDTO } from '../dtos/resumeRotation.dto.js';
import { VerifyOrgTokenDTO } from '../dtos/verifyOrgToken.dto.js';
import { RecoverOrgVaultDTO } from '../dtos/recoverOrgVault.dto.js';
import { AddRecoverySharesDTO } from '../dtos/addRecoveryShares.dto.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { buildCanary, verifyCanary } from '../utils/canary.util.js';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from '../utils/aesGcm.util.js';
import { generatePlatformOrgToken } from '../utils/tokenGenerator.util.js';
import { assertOrgTokenEntropy } from '../utils/tokenEntropy.util.js';
import { computeAdvisoryLockKey } from '../utils/advisoryLock.util.js';
import { split, combine } from 'shamir-secret-sharing';

/**
 * Vault KV custom_metadata key under which the migration task records the
 * pre-migration KV version of a SecretRef path. The MigrationSweeperService
 * reads this to roll a stuck MIGRATING row back to the EXACT prior version
 * rather than guessing `latest - 1`. Non-secret (an integer version string).
 */
/**
 * How many SecretRefs one run resolves at a time.
 *
 * Four, not "as many as there are": each ref costs 2-3 Vault round-trips, and
 * the point is to stop a 30-secret run taking ~450s serially — not to hand Vault
 * an unbounded fan-out from every worker at once. Small enough that N concurrent
 * runs stay well inside Vault's request budget.
 */
export const RESOLVE_SECRETS_CONCURRENCY = requirePosIntEnv('RESOLVE_SECRETS_CONCURRENCY', process.env['RESOLVE_SECRETS_CONCURRENCY'], 4, 1);

/**
 * Overall wall-clock bound on one resolve-secrets call.
 *
 * Per-call Vault timeouts bounded a single round-trip and nothing bounded the
 * batch, so the runner could be held far past the point where the run was going
 * to succeed. Expiry is a retryable 503 with Retry-After.
 */
export const RESOLVE_SECRETS_DEADLINE_MS = requirePosIntEnv('RESOLVE_SECRETS_DEADLINE_MS', process.env['RESOLVE_SECRETS_DEADLINE_MS'], 30_000, 1_000);

export const PRE_MIGRATION_VERSION_META_KEY = 'kf_pre_migration_version';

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
  /** Warning that old recovery shares are invalidated after rotation. */
  warning?: string;
}

/**
 * Result of `POST /vault/rotate/preview` — first half of the two-phase Rotate
 * (bug #34 + #36). Holds every secret the user must save BEFORE the
 * irreversible rewrap runs at commit time: the new token, the freshly
 * re-split recovery shares (matching the original totalShares/threshold),
 * and the pendingKekVersion they must reference when calling commit.
 *
 * Shares are returned once and never stored server-side. recovery_shares
 * metadata rows are NOT replaced until commit succeeds — until then, the
 * server still holds the OLD share metadata, so an abandoned preview leaves
 * recovery shares (the v1 ones) intact and usable.
 */
export interface RotatePreviewResult {
  orgVaultId: string;
  organizationId: string;
  /** The KEK version that will be promoted on commit (current + 1). */
  pendingKekVersion: number;
  /** The new org token. Echoed back regardless of who supplied it so the wizard always has it. */
  newToken: string;
  /** True when the server generated newToken (caller omitted it). False when the caller supplied it. */
  generatedToken: boolean;
  /** Freshly re-split recovery shares from K_derived_new. Empty when the org has no recovery config. */
  newShares: string[];
  /** Total share count copied from the existing recovery_shares metadata. 0 when no recovery config. */
  totalShares: number;
  /** Threshold copied from the existing recovery_shares metadata. 0 when no recovery config. */
  threshold: number;
  /** Holder hints copied from the existing recovery_shares metadata. */
  holderHints: string[];
  /** Warning surfaced to the wizard so the user knows what to save. */
  warning: string;
}

/**
 * Result of `POST /vault/rotate/commit` — second half of the two-phase
 * Rotate. After commit, the new KEK is the active version and the old
 * recovery share metadata has been replaced with rows matching the new
 * share set previewed earlier.
 */
export interface RotateCommitResult {
  orgVaultId: string;
  organizationId: string;
  kekVersion: number;
  rotatedAt: Date;
}

/**
 * Accepted result for async rotate-commit. Returned immediately (202)
 * while the rewrap task runs in the background. Clients subscribe to the
 * vault SSE stream (`/vault/events`) to track progress via
 * `rotation.started`, `rotation.progress`, and `rotation.completed`
 * (or `rotation.failed`) events keyed by `operationId`.
 */
export interface RotateCommitAcceptedResult {
  operationId: string;
}

export interface VerifyOrgTokenResult {
  valid: boolean;
}

export interface OrgVaultStatusResult {
  status: OrgVaultStatusENUM;
  kekVersion: number | null;
  cacheState: 'cached' | 'locked';
  migrationPending: boolean; // backward-compat boolean
  migrationPendingCount: number;
  pendingKekVersion: number | null;
  /** Threshold (m) from the org's recovery-share config. null when no recovery shares are configured. */
  recoveryThreshold: number | null;
  /** Total shares (n) from the org's recovery-share config. null when no recovery shares are configured. */
  recoveryTotalShares: number | null;
}

export interface RecoverOrgVaultResult {
  orgVaultId: string;
  organizationId: string;
  status: OrgVaultStatusENUM;
  kekVersion: number;
  /** Generated token returned once when caller did not supply newToken. Undefined otherwise. */
  generatedToken?: string;
  /**
   * Freshly regenerated recovery shares (one per holder) — issued once and
   * never persisted server-side. Recover atomically replaces the old shares
   * with new ones derived from the new K_derived so the org never enters a
   * "no recovery shares" state. Same threshold + totalShares + holderHints
   * as before recovery. Empty when the org had no recovery shares configured
   * pre-recover.
   */
  newShares?: string[];
  /** Warning about invalidated shares and cache state after recovery. */
  warning?: string;
}

export interface AddRecoverySharesResult {
  shares: string[];
  threshold: number;
  totalShares: number;
}

export interface MigrateAcceptedResult {
  operationId: string;
}

/**
 * Opaque handle for a held EXCLUSIVE per-org rotation advisory lock. Returned by
 * `acquireExclusiveRotationLock`; the holder MUST call `release()` exactly once
 * (idempotent — extra calls no-op). Hides the pinned TypeORM QueryRunner so its
 * lifetime lives in one place and never leaks across the async ownership-transfer
 * boundary (rotateCommit → runRotationTask). See SVC-BUG-143.
 */
interface ExclusiveRotationLockHandle {
  release: () => Promise<void>;
}

@Injectable()
export class OrgVaultService {
  private readonly logger = new Logger(OrgVaultService.name);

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

    @InjectRepository(SecretRef)
    private readonly secretRefWrite: Repository<SecretRef>,

    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,

    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRead: Repository<FlowRun>,
    // RES-SVC-12r: primary fallback for a replica miss on the bootstrap lookup.
    // The runner writes the run and calls resolve-secrets immediately, and a
    // lag-induced 404 reads as permanent — the run loses its secrets outright.
    @InjectRepository(FlowRun)
    private readonly flowRunPrimary: Repository<FlowRun>,

    private readonly kDerivedCache: KDerivedCacheService,
    // RES-SVC-13r: short-TTL plaintext cache. Memory-only, same heap and same
    // teardown as kDerivedCache — see ResolvedSecretCacheService for the posture.
    private readonly resolvedSecretCache: ResolvedSecretCacheService,
    private readonly vaultClient: VaultClient,

    @InjectDataSource()
    private readonly dataSource: DataSource,

    private readonly vaultEventBus: VaultEventBusService,

    private readonly unlockAttemptTracker: VaultUnlockAttemptTrackerService,

    // RES-X-4: appended LAST so every existing positional-arg test construction
    // (see orgVault.rotationLock.int-spec.ts) needs only one extra trailing stub
    // rather than a full re-index.
    private readonly orgVaultUnseal: OrgVaultUnsealService,
    private readonly vaultLock: VaultLockService,
  ) {}

  /**
   * Reject if the org vault is STRANDED — its Transit key is gone from Vault
   * (typically because dev Vault storage was wiped, bug #38). Mutating
   * operations against a stranded vault can't succeed: rotate/recover/migrate
   * all eventually call into Transit and 404. Throw early with a structured
   * code so the UI maps it to a clear localized message + runbook pointer.
   *
   * The matching reconciliation step lives in `OrgVaultReconcilerService`
   * (runs on `OnApplicationBootstrap`).
   */
  private assertNotStranded(orgVault: Pick<OrganizationVault, 'status'> | null): void {
    if (orgVault?.status === OrgVaultStatusENUM.STRANDED) {
      throw new ConflictException({
        code: 'VAULT_STRANDED',
        message: 'Vault is STRANDED — its Transit key was removed (typically a dev re-init). Operator must run the vault-dev-reinit.md cascade before further operations.',
      });
    }
  }

  /**
   * Assert that a load-bearing crypto field (canary ciphertext, wrapped DEK,
   * per-ref kekVersion, transit key name) is present before it is fed into a
   * derive/decrypt path. Replaces the non-null `!` assertions the V1 review
   * flagged: a missing field here means the persisted vault/ref state violates an
   * invariant (e.g. an ACTIVE vault with a null canary, or a PHASE2 ref with no
   * wrappedDek) — that must fail LOUDLY with a typed 500 + structured `code`,
   * never silently `undefined`-propagate into crypto where it would surface as an
   * opaque decrypt error or a wrong result.
   *
   * Narrows `value` to NonNullable<T> on the happy path (so callers drop the `!`).
   * The `code` identifies which invariant was violated; NO key material is
   * included (PATTERN-NOLOG-SECRET) — `code` is a constant, not a value.
   */
  private assertCryptoField<T>(value: T, code: string): NonNullable<T> {
    if (value === null || value === undefined) {
      throw new InternalServerErrorException({
        code,
        message: 'A required vault crypto field is missing — the vault/ref row violates an integrity invariant.',
      });
    }
    return value;
  }

  /**
   * The single lockout exception used by EVERY canary-verify oracle. Surfaced as
   * a 429 with a structured `VAULT_VERIFY_LOCKED_OUT` code so the wizard can show
   * a distinct "locked out, retry later" message rather than treating it like a
   * typo'd token. Returns `never` so callers can use it as a throw expression.
   */
  private throwLockedOut(): never {
    throw new HttpException(
      {
        code: 'VAULT_VERIFY_LOCKED_OUT',
        message: 'Too many failed vault-token attempts for this organization. Try again later.',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Shared canary-verify primitive for the THROWING oracles (rotate,
   * rotatePreview, rotateCommit, resumeRotation, addRecoveryShares). P0.2: each
   * of these derives K_derived from a user-supplied token and verifies it
   * against the stored canary — i.e. each is a token-guessing oracle, exactly
   * like verify-token. Routing them all through here gives them the SAME per-org
   * brute-force lockout that verify-token already has.
   *
   * Ordering is security-critical: the lockout is consulted FIRST, before any
   * key derivation, so a locked-out org never even attempts a decrypt (no
   * oracle, no crypto). On a canary mismatch we record the failure toward the
   * shared per-org counter and delegate to `onMismatch` (each caller throws its
   * own historical error code — TOKEN_INVALID / CANARY_MISMATCH / etc.). On
   * success we reset the counter and return the derived key for the caller's
   * downstream use.
   *
   * The token value is NEVER logged or returned in any error — only orgId-keyed
   * counter state changes.
   */
  private verifyTokenOrThrow(orgId: string, token: string, canaryCiphertext: string, canaryExpected: string, onMismatch: () => never): Buffer {
    // 1 — Lockout FIRST, before any derivation. Shared counter with verify-token.
    if (this.unlockAttemptTracker.isLockedOut(orgId)) {
      this.throwLockedOut();
    }

    // 2 — Derive + verify the canary.
    const kDerived = deriveKDerived(token, orgId);
    if (!verifyCanary(canaryCiphertext, canaryExpected, kDerived)) {
      // 3 — Mismatch: count toward the lockout, then surface the caller's error.
      this.unlockAttemptTracker.recordFailure(orgId);
      onMismatch();
    }

    // 4 — Success: reset the shared counter and hand the key back to the caller.
    this.unlockAttemptTracker.recordSuccess(orgId);
    return kDerived;
  }

  /**
   * Initialize an org vault: create the Transit key, derive K_derived from the
   * supplied (or generated) T_org, encrypt the canary, and optionally split
   * T_org into Shamir recovery shares.
   * Spec §4.3.
   */
  async initialize(orgId: string, dto: InitOrgVaultDTO, userId: string): Promise<InitOrgVaultResult> {
    // Step 1 — Verify no existing ACTIVE/LOCKED/STRANDED vault for this org.
    // STRANDED rows MUST be cleared via the operator runbook before re-init;
    // silently overwriting would orphan PHASE2 secret_refs without a paper
    // trail (and would conflict with the org_id unique constraint anyway).
    const existing = await this.orgVaultRead.findOne({ where: { organizationId: orgId } });
    this.assertNotStranded(existing);
    if (existing && (existing.status === OrgVaultStatusENUM.ACTIVE || existing.status === OrgVaultStatusENUM.LOCKED)) {
      throw new ConflictException(`Organization vault already exists for org "${orgId}" with status "${existing.status}". ` + 'Use the rotate endpoint to change the org token.');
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

    // Step 4b (RES-X-4 spec §5.1) — Create the DEDICATED per-org Transit key
    // K_derived auto-unseal seals under. Deliberately a SEPARATE key from
    // transitKeyName above: finalizeRotation advances org-kek's
    // min_decryption_version on every rotation, which would silently brick a
    // seal blob encrypted under a retired version. A dedicated key also gives
    // incident response a clean kill switch (disable/delete org-unseal-<orgId>
    // in Vault instantly and durably revokes auto-unseal without touching
    // secret decryptability) and keeps the Vault audit log unambiguous.
    const sealTransitKeyName = `org-unseal-${orgId}`;
    await this.vaultClient.transitCreateKey(sealTransitKeyName);

    // Step 5 — Create a Vault identity entity for the org.
    const { entityId } = await this.vaultClient.identityCreateEntity(`kf-org-${orgId}`, { org_id: orgId });

    // Step 6 — Encrypt the canary under K_derived.
    const canaryExpected = 'kf-canary-v1';
    const canaryCiphertext = buildCanary(kDerived, canaryExpected);

    // Step 7 — Shamir split if recovery config supplied.
    let shareStrings: string[] | undefined;
    if (dto.recovery) {
      // shamir-secret-sharing requires a plain Uint8Array (not a Buffer subclass).
      const rawShares: Uint8Array[] = await split(new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength), dto.recovery.totalShares, dto.recovery.threshold);
      shareStrings = rawShares.map((s) => Buffer.from(s).toString('base64'));

      // Persist share metadata (NO share material stored).
      for (let i = 0; i < dto.recovery.totalShares; i++) {
        await this.recoveryShareWrite.save({
          organizationId: orgId,
          shareIndex: i,
          totalShares: dto.recovery.totalShares,
          threshold: dto.recovery.threshold,
          holderHint: dto.recovery.holderHints?.[i] ?? undefined,
        });
      }
    }

    // Step 7b (RES-X-4 spec §5.5) — seal K_derived under the key created at
    // Step 4b. This IS the migration for brand-new orgs: every org initialized
    // after this feature ships seals on its very first call, so it never needs
    // the opportunistic-write convergence existing orgs rely on. Inlined here
    // (rather than routed through OrgVaultUnsealService.sealOpportunistically)
    // because the key already exists — going through the shared helper would
    // redundantly re-issue transitCreateKey. Best-effort: on failure, the vault
    // still initializes correctly with today's RAM-only behavior, and the next
    // opportunistic write (verifyToken / recover / addRecoveryShares /
    // finalizeRotation) converges it.
    let sealedKDerived: string | undefined;
    try {
      sealedKDerived = await this.vaultClient.transitEncrypt(sealTransitKeyName, kDerived);
    } catch (err) {
      this.logger.warn(`initialize: failed to seal K_derived for org ${orgId} (continuing without auto-unseal convergence): ${err instanceof Error ? err.message : String(err)}`);
    }

    // Step 8 — Persist the OrganizationVault row. autoUnsealEnabled is set
    // explicitly (not left to the DB DEFAULT TRUE) so the returned entity
    // reflects the real value rather than trusting TypeORM to read the
    // default back. Seal fields land in this SAME save when sealing above
    // succeeded — atomic with row creation, no separate follow-up write.
    const saved = await this.orgVaultWrite.save({
      organizationId: orgId,
      transitKeyName,
      kekVersion: 1,
      status: OrgVaultStatusENUM.ACTIVE,
      canaryCiphertext,
      canaryExpected,
      vaultEntityId: entityId,
      autoUnsealEnabled: true,
      ...(sealedKDerived != null ? { sealedKDerived, sealedKekVersion: 1, sealTransitKeyName } : {}),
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
      secretRefId: undefined,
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
      warning: dto.recovery ? undefined : 'No recovery shares configured. Loss of the org vault token cannot be recovered. Consider re-initializing with recovery shares.',
    };
  }

  /**
   * Rotate the org token: re-derive K_derived_new, begin re-encrypting all
   * SecretRefs from the old KEK version to the new one.
   * Spec §4.4.
   */
  async rotate(orgId: string, dto: RotateOrgVaultDTO, userId: string): Promise<RotateOrgVaultResult> {
    // Step 1 — Serialize the whole rotation under the per-org EXCLUSIVE advisory
    // lock, pinned to a single session (SVC-BUG-143). Contention → 409.
    return this.withExclusiveRotationLock(orgId, async () => {
      // Step 2 — Load OrganizationVault. Throw if not ACTIVE.
      // SVC-BUG-009: read from the WRITER (read-your-write) — a rotation deciding on a
      // stale kekVersion/pending/canary from a lagged replica desyncs the DB from Vault.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
        throw new ConflictException(`Vault for org "${orgId}" is not ACTIVE (status: ${orgVault?.status ?? 'NOT_FOUND'})`);
      }

      // Step 3+4 — Derive K_derived_old and verify it against the canary, behind
      // the shared per-org brute-force lockout (P0.2). Throws 429 if locked out
      // BEFORE deriving; throws TOKEN_INVALID (422) on a canary mismatch.
      const canaryCiphertext = this.assertCryptoField(orgVault.canaryCiphertext, 'VAULT_CANARY_MISSING');
      const kOld = this.verifyTokenOrThrow(orgId, dto.currentToken, canaryCiphertext, orgVault.canaryExpected, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });

      // Step 5 — Resolve newToken (platform-generate if omitted).
      let newToken: string;
      let generatedToken: string | undefined;
      if (dto.newToken) {
        assertOrgTokenEntropy(dto.newToken);
        newToken = dto.newToken;
      } else {
        generatedToken = generatePlatformOrgToken();
        newToken = generatedToken;
      }

      // Step 6 — Derive K_derived_new, then record the rotation intent and apply
      // it to Vault. applyTransitRotation persists pendingKekVersion FIRST and
      // reads Vault's real latest_version, so a retry after a part-way failure
      // converges on the version Vault already has instead of bumping a second
      // time. It also reflects the pending state onto `orgVault` so
      // finalizeRotation can read pendingCanaryCiphertext without a round-trip.
      const kNew = deriveKDerived(newToken, orgId);
      const oldKekVersion = orgVault.kekVersion;
      const pendingCanaryCiphertext = buildCanary(kNew, orgVault.canaryExpected);
      const newKekVersion = await this.applyTransitRotation(orgId, orgVault, pendingCanaryCiphertext, { allowResume: true });

      // Step 7 — Set cache to dual-version state.
      // setCurrent FIRST (setPrevious requires current to exist).
      this.kDerivedCache.setCurrent(orgId, {
        kDerived: kNew,
        kekVersion: newKekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotate',
      });
      this.kDerivedCache.setPrevious(orgId, {
        kDerived: kOld,
        kekVersion: oldKekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotate',
      });

      // Step 8 — Rewrap loop: PHASE2 refs with kekVersion < newKekVersion.
      await this.rewrapPhase2Refs(orgId, orgVault, kOld, kNew, newKekVersion);

      // Step 9 — Finalize.
      const rotatedAt = await this.finalizeRotation(orgId, orgVault, newKekVersion);

      // Step 10 — Audit log.
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_ROTATE,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
      });

      // Step 11 — Build response.
      return {
        orgVaultId: orgVault.orgVaultId,
        organizationId: orgId,
        kekVersion: newKekVersion,
        rotatedAt,
        generatedToken,
        warning: 'If recovery shares were configured, they are now invalidated and must be re-issued.',
      };
    });
  }

  /**
   * Phase 1 of the two-phase Rotate (bug #34 + #36).
   *
   * Generates the new token, derives K_derived_new, re-splits the recovery
   * shares from K_derived_new (preserving the existing totalShares /
   * threshold / holderHints from `recovery_shares`), rotates the Vault
   * Transit key, and persists `pendingKekVersion + pendingCanaryCiphertext`
   * on the org-vault row.
   *
   * Critically: NO rewrap, NO finalize, NO replacement of recovery_shares
   * metadata. All of that lives in `rotateCommit()`, which the wizard only
   * calls after the user has explicitly confirmed they saved both the new
   * token AND every new share. That's how we close bug #34 (lost token on
   * rewrap failure) and bug #36 (post-rotate Recover dead because shares
   * are still split from K_derived_old).
   *
   * Idempotency: if a prior preview is still pending (uncommitted), calling
   * preview again overwrites the pending state with a fresh token + shares.
   * The prior preview's secrets are discarded. Transit accumulates an extra
   * key version, which is harmless (min_decryption_version is only bumped
   * on finalize).
   */
  async rotatePreview(orgId: string, dto: RotatePreviewDTO, userId: string): Promise<RotatePreviewResult> {
    // Serialize under the per-org EXCLUSIVE rotation lock, pinned to one session
    // (SVC-BUG-143). Contention → 409.
    return this.withExclusiveRotationLock(orgId, async () => {
      // Vault must exist and be ACTIVE. (A vault mid-LOCKED has K_derived
      // already evicted from cache; the user should /verify-token first.)
      // SVC-BUG-009: mutation-path read from the WRITER (read-your-write vs a lagged replica).
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
        throw new ConflictException(`Vault for org "${orgId}" is not ACTIVE (status: ${orgVault?.status ?? 'NOT_FOUND'})`);
      }

      // Verify currentToken decrypts the canary — without this any caller could
      // spam pending state and rotate Transit at will. Behind the shared per-org
      // brute-force lockout (P0.2): 429 if locked out (before any derivation),
      // TOKEN_INVALID (422) on a canary mismatch.
      const canaryCiphertext = this.assertCryptoField(orgVault.canaryCiphertext, 'VAULT_CANARY_MISSING');
      const kOld = this.verifyTokenOrThrow(orgId, dto.currentToken, canaryCiphertext, orgVault.canaryExpected, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });

      // Resolve newToken: caller-supplied or platform-generated.
      let newToken: string;
      let generatedToken = false;
      if (dto.newToken) {
        assertOrgTokenEntropy(dto.newToken);
        newToken = dto.newToken;
      } else {
        newToken = generatePlatformOrgToken();
        generatedToken = true;
      }

      const kNew = deriveKDerived(newToken, orgId);

      // Re-split the recovery shares from K_derived_new using the metadata
      // the org configured at Init time. We DO NOT persist these new shares
      // anywhere — only the metadata rows (totalShares/threshold/holderHint)
      // get replaced, and only at commit time. If the org never configured
      // recovery, we just skip share generation entirely.
      const oldShareRows = await this.recoveryShareRead.find({
        where: { organizationId: orgId },
        order: { shareIndex: 'ASC' },
      });
      let newShares: string[] = [];
      let totalShares = 0;
      let threshold = 0;
      let holderHints: string[] = [];
      if (oldShareRows.length > 0) {
        totalShares = oldShareRows[0].totalShares;
        threshold = oldShareRows[0].threshold;
        holderHints = oldShareRows.map((r) => r.holderHint ?? '');
        const rawShares: Uint8Array[] = await split(new Uint8Array(kNew.buffer, kNew.byteOffset, kNew.byteLength), totalShares, threshold);
        newShares = rawShares.map((s) => Buffer.from(s).toString('base64'));
      }

      // Rotate the Vault Transit key. This creates v_new. Note: every
      // preview call rotates Transit — abandoned previews therefore leave
      // unused versions behind. That's fine — Transit version IDs are just
      // counters; only finalize bumps min_decryption_version. `allowResume:
      // false` keeps exactly that documented semantic: a second preview mints a
      // fresh version rather than reusing the abandoned one, because its new
      // token makes the prior pending canary obsolete either way.
      //
      // The pending state is persisted BEFORE Vault is touched and the version
      // comes from Vault's real latest_version, so a crashed-between-preview-and-
      // commit org can finish via /resume-rotation against a version that exists.
      const pendingCanaryCiphertext = buildCanary(kNew, orgVault.canaryExpected);
      const newKekVersion = await this.applyTransitRotation(orgId, orgVault, pendingCanaryCiphertext, { allowResume: false });

      // Populate dual-version cache so commit's rewrap doesn't have to
      // re-derive K from the user-supplied tokens.
      this.kDerivedCache.setCurrent(orgId, {
        kDerived: kNew,
        kekVersion: newKekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotate-preview',
      });
      this.kDerivedCache.setPrevious(orgId, {
        kDerived: kOld,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotate-preview',
      });

      // Audit log preview as a distinct event so the timeline can
      // distinguish "saw new secrets" from "actually rewrapped".
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_ROTATE,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
        errorReason: 'preview',
      });

      return {
        orgVaultId: orgVault.orgVaultId,
        organizationId: orgId,
        pendingKekVersion: newKekVersion,
        newToken,
        generatedToken,
        newShares,
        totalShares,
        threshold,
        holderHints,
        warning:
          newShares.length > 0
            ? 'Save the new token AND every new share before clicking Commit — they cannot be retrieved again. The previous recovery shares stay valid until commit succeeds.'
            : 'Save the new token before clicking Commit — it cannot be retrieved again. No recovery shares are configured for this org.',
      };
    });
  }

  /**
   * Phase 2 of the two-phase Rotate (bug #34 + #36).
   *
   * Verifies BOTH the original currentToken and the newToken the user just
   * saved (proving the wizard didn't lose either secret), runs the rewrap
   * loop against every PHASE2 ref, finalizes the rotation (promotes the
   * pending canary, bumps kekVersion, drops the previous cache entry), and
   * atomically replaces the `recovery_shares` metadata rows so the new
   * share set is the one the org will use for future recovery.
   *
   * The shape mirrors `resumeRotation` because the underlying work is
   * the same — both expect a vault with pendingKekVersion set and run
   * rewrap+finalize. Commit additionally replaces share metadata so the
   * org doesn't end up at "Recover broken" (bug #36) after rotation.
   *
   * If rewrap throws mid-flight, the user can re-call commit (idempotent —
   * already-rewrapped refs filter out via `LessThan(targetKekVersion)`) or
   * fall back to `/resume-rotation` because they hold both tokens.
   */
  async rotateCommit(orgId: string, dto: RotateCommitDTO, userId: string): Promise<RotateCommitAcceptedResult> {
    // Acquire the EXCLUSIVE rotation lock on a pinned session (SVC-BUG-143). On
    // the happy path its ownership TRANSFERS to the fire-and-forget
    // runRotationTask, whose finally releases it; the error paths below release
    // it themselves via `releaseLockOnError`.
    const lock = await this.acquireExclusiveRotationLock(orgId);

    let releaseLockOnError = true;
    try {
      // SVC-BUG-009: mutation-path read from the WRITER — rotateCommit must see the
      // pendingKekVersion/canary that rotatePreview just wrote, not a lagged replica.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.pendingKekVersion == null) {
        throw new ConflictException('NO_ROTATION_IN_PROGRESS');
      }
      const pendingKekVersion = orgVault.pendingKekVersion;

      // Verify currentToken against the live canary, behind the shared per-org
      // brute-force lockout (P0.2): 429 if locked out (before deriving),
      // TOKEN_INVALID (422) on a canary mismatch.
      const canaryCiphertext = this.assertCryptoField(orgVault.canaryCiphertext, 'VAULT_CANARY_MISSING');
      const kOld = this.verifyTokenOrThrow(orgId, dto.currentToken, canaryCiphertext, orgVault.canaryExpected, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });

      // Verify newToken against the pending canary written at preview.
      const kNew = deriveKDerived(dto.newToken, orgId);
      if (!orgVault.pendingCanaryCiphertext) {
        throw new ConflictException('NO_PENDING_CANARY');
      }
      if (!verifyCanary(orgVault.pendingCanaryCiphertext, orgVault.canaryExpected, kNew)) {
        throw new UnprocessableEntityException('NEWTOKEN_MISMATCH');
      }

      // Re-prime the cache in case the pod recycled between preview and
      // commit (setCurrent first — setPrevious requires current to exist).
      this.kDerivedCache.setCurrent(orgId, {
        kDerived: kNew,
        kekVersion: pendingKekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotate-commit',
      });
      this.kDerivedCache.setPrevious(orgId, {
        kDerived: kOld,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotate-commit',
      });

      // Generate operationId for SSE tracking.
      const operationId = crypto.randomUUID();

      // BUG-314: hand the task its OWN copies of kOld/kNew. The cache holds the
      // originals (setCurrent/setPrevious above); a concurrent verifyToken/lock/
      // rotate calling setCurrent→zeroEntry would zero the cached buffer IN PLACE,
      // corrupting the in-flight rewrap key to all-zero. Cloning decouples the
      // task's key material from the cache. (verifyToken/lock do NOT take the
      // rotation lock, so 143's serialization does not close this — the clone does.)
      //
      // FOLDED 3a-Minor: clone into consts BEFORE flipping releaseLockOnError=false.
      // Buffer.from can (only under OOM) throw during argument evaluation; doing the
      // clone while the release guard is still armed means such a throw is caught by
      // the finally and releases the lock, instead of leaking it after the flag flip.
      const kOldForTask = Buffer.from(kOld);
      const kNewForTask = Buffer.from(kNew);

      // Transfer lock ownership to the async task — do NOT release in
      // this finally block on the happy path.
      releaseLockOnError = false;
      // Fire-and-forget: the task owns its own error handling + lock release, but
      // log any error that still escapes (e.g. from its finally) so a background
      // rotation failure is observable rather than silently swallowed. Identifiers
      // + error only — never key material (PATTERN-NOLOG-SECRET).
      this.runRotationTask(orgId, orgVault, kOldForTask, kNewForTask, pendingKekVersion, userId, operationId, lock).catch((err: unknown) => {
        this.logger.error('runRotationTask escaped error', { orgId, operationId, err });
      });

      return { operationId };
    } finally {
      // Release only when ownership was NOT transferred to the task (an error
      // before the transfer point). release() is idempotent and unlocks on the
      // pinned holder session.
      if (releaseLockOnError) {
        await lock.release();
      }
    }
  }

  /**
   * Async rotation task spawned by `rotateCommit()`. Runs the rewrap loop
   * with progress events, finalizes the rotation, replaces recovery share
   * metadata, writes the audit log, and releases the advisory lock.
   *
   * Progress is published via VaultEventBusService so SSE subscribers can
   * track the operation in real time.
   */
  private async runRotationTask(orgId: string, orgVault: OrganizationVault, kOld: Buffer, kNew: Buffer, pendingKekVersion: number, userId: string, operationId: string, lock: ExclusiveRotationLockHandle): Promise<void> {
    const startMs = Date.now();
    let rewrapped = 0;
    let total = 0;

    try {
      // Rotation rewrap MUST read the rewrap set from the primary writer, not the
      // read replica: replica lag could exclude a just-committed PHASE2 ref, and
      // finalizeRotation then retires the old Transit key version, leaving that
      // ref's wrappedDek permanently undecryptable.
      // Count total PHASE2 refs that need rewrapping.
      total = await this.secretRefWrite.count({
        where: {
          organizationId: orgId,
          migrationState: SecretRefMigrationStateENUM.PHASE2,
          kekVersion: LessThan(pendingKekVersion),
        },
      });

      // Publish rotation.started.
      this.vaultEventBus.publish(orgId, 'rotation.started', { operationId, total });

      // Load all refs to rewrap (writer, see note above).
      const refs = await this.secretRefWrite.find({
        where: {
          organizationId: orgId,
          migrationState: SecretRefMigrationStateENUM.PHASE2,
          kekVersion: LessThan(pendingKekVersion),
        },
      });

      // Rewrap in batches of 50 with progress events and vault-status checks.
      for (const batch of this.chunks(refs, 50)) {
        // Before each batch: re-check vault status — if LOCKED, abort (spec §5.5).
        // SVC-BUG-009: read the WRITER so a mid-rotation LOCK is seen without replica lag.
        const freshVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
        if (!freshVault || freshVault.status === OrgVaultStatusENUM.LOCKED) {
          throw new Error('VAULT_LOCKED_DURING_ROTATION');
        }

        await Promise.all(
          batch.map(async (ref) => {
            // Create a short-lived child token for entity-templated Transit decrypt.
            const childTokenResult = await this.vaultClient.tokenCreate({
              policies: ['svc-org-vault-decrypt'],
              metadata: { org_id: orgId },
              ttlSeconds: 60,
            });
            // Transit-decrypt wrappedDek → innerBlob.
            const wrappedDek = this.assertCryptoField(ref.wrappedDek, 'SECRETREF_WRAPPED_DEK_MISSING');
            const innerBlobRaw = await this.vaultClient.transitDecrypt(orgVault.transitKeyName, wrappedDek, { childToken: childTokenResult.clientToken });
            const innerBlobOldB64 = innerBlobRaw.toString('utf8');
            const innerBlobOld = unpackAesGcm(innerBlobOldB64);
            // AES-GCM-decrypt DEK with K_derived_old.
            const dek = aesGcmDecrypt(innerBlobOld, kOld);
            // AES-GCM-encrypt DEK with K_derived_new.
            const innerBlobNew = aesGcmEncrypt(dek, kNew);
            const innerBlobNewB64 = packAesGcm(innerBlobNew);
            // Transit-encrypt inner blob with the new Transit key version.
            const wrappedDekNew = await this.vaultClient.transitEncrypt(orgVault.transitKeyName, Buffer.from(innerBlobNewB64, 'utf8'));
            // Update SecretRef row.
            await this.secretRefWrite.update({ secretRefId: ref.secretRefId, organizationId: orgId }, { wrappedDek: wrappedDekNew, kekVersion: pendingKekVersion });
          }),
        );

        rewrapped += batch.length;

        // Publish rotation.progress after each batch.
        this.vaultEventBus.publish(orgId, 'rotation.progress', { operationId, rewrapped, total });
      }

      // Finalize: promote pending → current, bump kekVersion, set rotatedAt.
      await this.finalizeRotation(orgId, orgVault, pendingKekVersion);

      // Bug #36 fix: atomically replace recovery_shares METADATA so future
      // Recover calls match the share set the user already saved at /rotate/preview.
      // Done in a single transaction so no observer ever sees "0 shares" mid-swap.
      //
      // V1: we DO NOT re-split K_derived_new here. The metadata rows store only
      // totalShares / threshold / holderHint (never share bytes), and the shares
      // the user holds are the ones returned in the /rotate/preview HTTP response
      // — any valid m-of-n share set reconstructs the same K_derived_new, so the
      // preview shares stay valid after commit. Generating a fresh share set just
      // to emit it over SSE was both dead work and a key-material exposure (SSE is
      // metadata-only). Only share-count METADATA goes on the completed event.
      const oldShareRows = await this.recoveryShareWrite.find({
        where: { organizationId: orgId },
        order: { shareIndex: 'ASC' },
      });
      let sharesPayload: Record<string, unknown> = {};
      if (oldShareRows.length > 0) {
        const { totalShares, threshold } = oldShareRows[0];
        const holderHints = oldShareRows.map((r) => r.holderHint ?? undefined);

        await this.dataSource.transaction(async (m) => {
          await m.delete(this.recoveryShareWrite.target, { organizationId: orgId });
          for (let i = 0; i < totalShares; i++) {
            await m.save(this.recoveryShareWrite.target, {
              organizationId: orgId,
              shareIndex: i,
              totalShares,
              threshold,
              holderHint: holderHints[i] ?? undefined,
            });
          }
        });

        // Metadata only — NO share material on the SSE event (PATTERN-NOLOG-SECRET).
        sharesPayload = { threshold, totalShares };
      }

      // Audit log.
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_ROTATE,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
        errorReason: 'commit',
      });

      const durationMs = Date.now() - startMs;

      // Publish rotation.completed.
      this.vaultEventBus.publish(orgId, 'rotation.completed', {
        operationId,
        rewrapped,
        total,
        durationMs,
        ...sharesPayload,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unknown';

      // Persist a KEK_ROTATE failure audit row so a background rewrap failure is
      // observable in the audit trail, not just on the (ephemeral) SSE stream.
      // errorReason carries the failure cause only — NEVER any key material
      // (PATTERN-NOLOG-SECRET). Best-effort: a logging failure must not mask the
      // original error nor abort the finally-block lock release.
      try {
        await this.secretAccessLogWrite.save({
          organizationId: orgId,
          secretRefId: undefined,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: userId,
          action: SecretAccessActionENUM.KEK_ROTATE,
          source: SecretAccessSourceENUM.SVC,
          succeeded: false,
          errorReason: `commit-failed: ${reason}`,
        });
      } catch (auditErr) {
        this.logger.error('runRotationTask: failed to write KEK_ROTATE failure audit row', { orgId, operationId, err: auditErr });
      }

      // Publish rotation.failed.
      this.vaultEventBus.publish(orgId, 'rotation.failed', {
        operationId,
        rewrapped,
        total,
        error: reason,
      });
    } finally {
      // BUG-314: kOld/kNew here are CLONES this task owns (rotateCommit passed
      // Buffer.from(...) copies), so a concurrent cache zeroEntry cannot corrupt
      // the rewrap key. Zero the clones for hygiene (parity with runMigrationTask)
      // then release the TRANSFERRED exclusive lock — release() unlocks on the same
      // pinned session that acquired it (SVC-BUG-143) and is idempotent.
      kOld.fill(0);
      kNew.fill(0);
      await lock.release();
    }
  }

  /**
   * Resume an in-progress rotation that was interrupted mid-sweep.
   * Spec §4.4.1.
   */
  async resumeRotation(orgId: string, dto: ResumeRotateOrgVaultDTO, userId: string): Promise<RotateOrgVaultResult> {
    // Step 1 — Check pendingKekVersion without holding the lock (fast pre-check).
    // SVC-BUG-009: read the WRITER — the pre-check decides whether a rotation is in
    // progress; a stale replica read here spuriously 404s NO_ROTATION_IN_PROGRESS.
    const orgVaultPre = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    if (!orgVaultPre) {
      throw new ConflictException('NO_ROTATION_IN_PROGRESS');
    }
    this.assertNotStranded(orgVaultPre);
    if (orgVaultPre.pendingKekVersion == null) {
      throw new ConflictException('NO_ROTATION_IN_PROGRESS');
    }

    // Step 2 — Serialize under the per-org EXCLUSIVE rotation lock, pinned to one
    // session (SVC-BUG-143). Contention → 409.
    return this.withExclusiveRotationLock(orgId, async () => {
      // Re-read inside the lock to get a consistent snapshot.
      // SVC-BUG-009: the "consistent snapshot" must come from the WRITER — the comment's
      // intent (a fresh, authoritative read) was defeated by reading the lagged replica.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      if (!orgVault || orgVault.pendingKekVersion == null) {
        throw new ConflictException('NO_ROTATION_IN_PROGRESS');
      }

      const pendingKekVersion = orgVault.pendingKekVersion;

      // Step 3 — Verify currentToken canary (K_derived_old), behind the shared
      // per-org brute-force lockout (P0.2): 429 if locked out (before deriving),
      // bare 422 on a canary mismatch (preserves the historical no-message form).
      const canaryCiphertext = this.assertCryptoField(orgVault.canaryCiphertext, 'VAULT_CANARY_MISSING');
      const kOld = this.verifyTokenOrThrow(orgId, dto.currentToken, canaryCiphertext, orgVault.canaryExpected, () => {
        throw new UnprocessableEntityException();
      });

      // Step 4 — Verify newToken against pendingCanaryCiphertext (K_derived_new).
      const kNew = deriveKDerived(dto.newToken, orgId);
      if (!orgVault.pendingCanaryCiphertext) {
        throw new ConflictException('NO_PENDING_CANARY');
      }
      if (!verifyCanary(orgVault.pendingCanaryCiphertext, orgVault.canaryExpected, kNew)) {
        throw new UnprocessableEntityException('NEWTOKEN_MISMATCH');
      }

      // Step 5 — Restore dual-version cache (setCurrent first, then setPrevious).
      this.kDerivedCache.setCurrent(orgId, {
        kDerived: kNew,
        kekVersion: pendingKekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotation-resume',
      });
      this.kDerivedCache.setPrevious(orgId, {
        kDerived: kOld,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'rotation-resume',
      });

      // Step 6 — Rewrap loop: only refs with kekVersion < pendingKekVersion.
      await this.rewrapPhase2Refs(orgId, orgVault, kOld, kNew, pendingKekVersion);

      // Step 7 — Finalize.
      const rotatedAt = await this.finalizeRotation(orgId, orgVault, pendingKekVersion);

      // Step 8 — Audit log.
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_ROTATE,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
        errorReason: 'resume-completed',
      });

      return {
        orgVaultId: orgVault.orgVaultId,
        organizationId: orgId,
        kekVersion: pendingKekVersion,
        rotatedAt,
        warning: 'Recovery shares may need to be re-issued if originally configured before this rotation.',
      };
    });
  }

  /**
   * Verify that the supplied T_org decrypts the canary and cache K_derived
   * if valid. Returns { valid: true } on success, { valid: false } on mismatch
   * (never throws a 4xx on a wrong token — caller decides how to surface it).
   * Spec §4.5.
   */
  async verifyToken(orgId: string, dto: VerifyOrgTokenDTO, userId: string): Promise<VerifyOrgTokenResult> {
    // Brute-force lockout (audit: verify-token is the T_org unlock oracle). Once
    // an org has accrued too many CONSECUTIVE failed attempts within the window
    // we refuse further attempts WITHOUT touching the canary — closing the
    // online dictionary-attack oracle. The route-level @Throttle bounds per-IP
    // velocity; this bounds per-org guesses across a (possibly distributed)
    // attacker. We surface a 429 (TooManyRequests) rather than the usual
    // { valid: false } so the wizard can show a distinct "locked out, retry
    // later" message instead of looking like a typo.
    if (this.unlockAttemptTracker.isLockedOut(orgId)) {
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: false,
        errorReason: 'locked-out',
      });
      // Same 429 every canary-verify oracle throws (shared primitive).
      this.throwLockedOut();
    }

    let internalReason: 'canary-mismatch' | 'aes-gcm-auth-fail' | 'internal-error' | 'no-vault-row' | 'stranded' = 'internal-error';
    try {
      // SVC-SEC-129: verifyToken now transitions LOCKED→ACTIVE on success (a mutation),
      // so read the row from the WRITER (read-your-write) — the transition decision must
      // act on the authoritative status, not a lagged replica.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      // SVC-BUG-004: assertNotStranded is called INSIDE this try (unlike
      // rotate/rotatePreview/rotateCommit/resumeRotation/recover/migrate,
      // which all call it before their try so the ConflictException reaches
      // the controller unmodified) because it needs the orgVault this same
      // try block fetches. The catch below must re-throw ConflictException
      // rather than collapse it to `valid: false` — see the re-throw there.
      if (orgVault?.status === OrgVaultStatusENUM.STRANDED) internalReason = 'stranded';
      this.assertNotStranded(orgVault);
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

      // Success path — populate cache and clear the brute-force counter.
      this.unlockAttemptTracker.recordSuccess(orgId);

      // SVC-SEC-129: a successful verify on a LOCKED vault must return it to ACTIVE.
      // Before the seal below, which is only ever written to an ACTIVE vault.
      const wasLocked = orgVault.status === OrgVaultStatusENUM.LOCKED;
      if (wasLocked) await this.vaultLock.unlock(orgId);

      this.kDerivedCache.setCurrent(orgId, {
        kDerived,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'verify-token',
      });

      // RES-X-4 spec §5.5 — a human just proved possession of T_org; write the
      // seal blob if absent/stale so the fleet converges without waiting for a
      // rotation. Best-effort — never fails verify-token over this.
      await this.orgVaultUnseal.sealOpportunistically(orgId, kDerived, orgVault.kekVersion, {
        autoUnsealEnabled: orgVault.autoUnsealEnabled,
        sealedKDerived: orgVault.sealedKDerived,
        sealedKekVersion: orgVault.sealedKekVersion,
        pendingKekVersion: orgVault.pendingKekVersion,
      });

      this.vaultEventBus.publish(orgId, 'vault.unlocked', {});

      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
        // SVC-SEC-129: mark WHICH verify unlocked the vault — established pattern
        // (adminLock stamps errorReason:'admin-lock' on its KEK_LOCK success row).
        errorReason: wasLocked ? 'unlocked-locked-to-active' : undefined,
      });

      return { valid: true };
    } catch (e) {
      // Count genuine verification failures (wrong token / no canary / auth
      // failure) toward the brute-force lockout. Do NOT count a STRANDED vault
      // (ConflictException from assertNotStranded): that is a persistent
      // operational condition, not a guess, so it must not spuriously lock the
      // org out of its own recovery flow.
      if (!(e instanceof ConflictException)) {
        this.unlockAttemptTracker.recordFailure(orgId);
      }
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: false,
        errorReason: internalReason,
      });
      // SVC-BUG-004: re-throw STRANDED so the structured 409 (VAULT_STRANDED)
      // reaches the client instead of being collapsed into {valid:false} —
      // the wizard needs to tell "wrong token" (silent retry) apart from
      // "vault unusable, run the vault-dev-reinit runbook" (operator prompt).
      if (e instanceof ConflictException) {
        throw e;
      }
      return { valid: false };
    }
  }

  /**
   * Return the current vault status for the org (no secrets returned).
   * Spec §4.2, §8.6.
   */
  async getStatus(orgId: string): Promise<OrgVaultStatusResult> {
    const orgVault = await this.orgVaultRead.findOne({ where: { organizationId: orgId } });
    if (!orgVault) {
      return {
        status: OrgVaultStatusENUM.UNINITIALIZED,
        kekVersion: null,
        cacheState: 'locked',
        migrationPending: false,
        migrationPendingCount: 0,
        pendingKekVersion: null,
        recoveryThreshold: null,
        recoveryTotalShares: null,
      };
    }
    const cacheBuf = this.kDerivedCache.getForKekVersion(orgId, orgVault.kekVersion);
    const cacheState: 'cached' | 'locked' = cacheBuf ? 'cached' : 'locked';
    const migrationPendingCount = await this.secretRefRead.count({
      where: { organizationId: orgId, migrationState: Not(SecretRefMigrationStateENUM.PHASE2) },
    });
    const recoveryRow = await this.recoveryShareRead.findOne({ where: { organizationId: orgId } });
    return {
      status: orgVault.status,
      kekVersion: orgVault.kekVersion,
      cacheState,
      migrationPending: migrationPendingCount > 0,
      migrationPendingCount,
      pendingKekVersion: orgVault.pendingKekVersion ?? null,
      recoveryThreshold: recoveryRow?.threshold ?? null,
      recoveryTotalShares: recoveryRow?.totalShares ?? null,
    };
  }

  /**
   * Lock the org vault, for every svc instance and durably, until somebody
   * presents T_org or enough recovery shares (ruling D14). Runs in progress may
   * finish; see {@link VaultLockService}. Spec §4.10.
   *
   * RES-X-4 C1 (spec §5.4, ruling §8.5): under auto-unseal, evicting only the
   * in-process cache is a no-op reversed by the next restart — or simply
   * bypassed entirely by a different, still-warm pod. /lock must durably
   * revoke, not just evict, or it stops meaning "locked" the moment a second
   * replica exists.
   */
  async lock(orgId: string, userId: string): Promise<{ status: 'LOCKED' }> {
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    // Never answer LOCKED for something that cannot be locked: without a vault,
    // secrets stay readable whatever this returns.
    if (!orgVault || orgVault.status === OrgVaultStatusENUM.UNINITIALIZED) {
      throw new NotFoundException('No vault for this org');
    }
    this.assertNotStranded(orgVault);

    await this.vaultLock.lock(orgId);
    this.vaultEventBus.publish(orgId, 'vault.locked', { actorType: 'ORG_ADMIN', actorId: userId });
    await this.secretAccessLogWrite.save({
      organizationId: orgId,
      secretRefId: undefined,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: userId,
      action: SecretAccessActionENUM.KEK_LOCK,
      source: SecretAccessSourceENUM.SVC,
      succeeded: true,
    });
    return { status: 'LOCKED' };
  }

  /**
   * Lock an org vault as a platform admin: evict K_derived from cache, update
   * vault status to LOCKED in the DB, emit a vault.locked event, and write an
   * audit log entry. Idempotent — already LOCKED or UNINITIALIZED vaults return
   * immediately without further writes.
   */
  async adminLock(orgId: string, actorId: string): Promise<{ status: 'LOCKED' }> {
    // SVC-BUG-009: read the gating vault row from the WRITER — a lock landing right
    // after a rotation/verify must decide on the current status, not a stale replica.
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    if (!orgVault) {
      throw new NotFoundException('No vault for this org');
    }

    // SVC-BUG-011: a STRANDED vault (its Transit key was removed) must NOT be
    // silently overwritten with LOCKED — that erases the stranded signal the
    // operator runbook depends on, and afterward a verify succeeds off the DB canary
    // while every real decrypt/rotate/migrate 404s (a more confusing failure than the
    // clear VAULT_STRANDED code). Every other mutating method asserts this first;
    // adminLock did not. Reject with the structured VAULT_STRANDED 409.
    this.assertNotStranded(orgVault);

    // Idempotent: already locked or uninitialized → no-op
    if (orgVault.status === OrgVaultStatusENUM.LOCKED || orgVault.status === OrgVaultStatusENUM.UNINITIALIZED) {
      return { status: 'LOCKED' };
    }

    // RES-X-4 C2 (spec §5.4, ruling §8.5): adminLock must delete the seal blob
    // too, not merely set status=LOCKED — a status flag alone is reversible by
    // anyone with Postgres write access, but the ciphertext is not. This is
    // what preserves the documented "the platform admin cannot unlock"
    // invariant against an attacker who has the DB. The same transaction hands
    // the blob to the runs in progress, if any, and it is deleted when they end.
    await this.vaultLock.lock(orgId);

    this.vaultEventBus.publish(orgId, 'vault.locked', { actorType: 'PLATFORM_ADMIN', actorId });

    await this.secretAccessLogWrite.save({
      organizationId: orgId,
      secretRefId: undefined,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId,
      action: SecretAccessActionENUM.KEK_LOCK,
      source: SecretAccessSourceENUM.SVC,
      succeeded: true,
      errorReason: 'admin-lock',
    });

    return { status: 'LOCKED' };
  }

  /**
   * Replace the full Shamir recovery share set for the org. Proves possession
   * of T_org by verifying the canary, re-splits K_derived into a new m-of-n
   * share set, and atomically replaces the old share metadata rows. The actual
   * share bytes are returned once and never stored server-side.
   */
  async addRecoveryShares(orgId: string, dto: AddRecoverySharesDTO, userId: string): Promise<AddRecoverySharesResult> {
    // Step 1 — Load OrganizationVault. SVC-BUG-009: read from the WRITER — this is a
    // mutation gate (it decides on status / pendingKekVersion / canary before
    // re-splitting shares), so a stale replica could mis-fire the gates.
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    if (!orgVault || !orgVault.canaryCiphertext) {
      throw new NotFoundException('No vault for this org');
    }

    // Step 2 — Reject STRANDED vaults.
    this.assertNotStranded(orgVault);

    // Step 3 — Reject if LOCKED (status code 423 surfaces as 409 ConflictException with body).
    if (orgVault.status === OrgVaultStatusENUM.LOCKED) {
      throw new ConflictException({ statusCode: 423, message: 'VAULT_LOCKED' });
    }

    // Step 4 — Reject if not ACTIVE.
    if (orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
      throw new ConflictException(`Vault for org "${orgId}" is not ACTIVE (status: ${orgVault.status})`);
    }

    // Step 5 — Reject if a rotation is in progress.
    if (orgVault.pendingKekVersion != null) {
      throw new ConflictException('ROTATION_IN_PROGRESS');
    }

    // Step 6 — Validate threshold <= totalShares.
    if (dto.threshold > dto.totalShares) {
      throw new UnprocessableEntityException('threshold must be <= totalShares');
    }

    // Step 7 — If holderHints supplied, length must match totalShares.
    if (dto.holderHints != null && dto.holderHints.length !== dto.totalShares) {
      throw new UnprocessableEntityException('holderHints.length must equal totalShares');
    }

    // Step 8+9 — Derive K_derived and verify the canary, behind the shared
    // per-org brute-force lockout (P0.2): 429 if locked out (before deriving),
    // ForbiddenException('TOKEN_INVALID') (403) on a canary mismatch.
    const kDerived = this.verifyTokenOrThrow(orgId, dto.orgToken, orgVault.canaryCiphertext, orgVault.canaryExpected, () => {
      throw new ForbiddenException('TOKEN_INVALID');
    });

    // RES-X-4 spec §5.5 — T_org possession just proved; opportunistically
    // converge the seal blob. Best-effort — never fails this call over it.
    await this.orgVaultUnseal.sealOpportunistically(orgId, kDerived, orgVault.kekVersion, {
      autoUnsealEnabled: orgVault.autoUnsealEnabled,
      sealedKDerived: orgVault.sealedKDerived,
      sealedKekVersion: orgVault.sealedKekVersion,
      pendingKekVersion: orgVault.pendingKekVersion,
    });

    // Step 10 — Shamir-split K_derived.
    const rawShares: Uint8Array[] = await split(new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength), dto.totalShares, dto.threshold);

    // Step 11 — Base64-encode each share.
    const shares = rawShares.map((s: Uint8Array) => Buffer.from(s).toString('base64'));

    // Step 12 — Atomically delete existing share rows and insert new ones.
    await this.dataSource.transaction(async (m) => {
      await m.delete(this.recoveryShareWrite.target, { organizationId: orgId });
      for (let i = 0; i < dto.totalShares; i++) {
        await m.save(this.recoveryShareWrite.target, {
          organizationId: orgId,
          shareIndex: i,
          totalShares: dto.totalShares,
          threshold: dto.threshold,
          holderHint: dto.holderHints?.[i] ?? undefined,
        });
      }
    });

    // Step 13 — Publish event.
    this.vaultEventBus.publish(orgId, 'shares.replaced', { threshold: dto.threshold, totalShares: dto.totalShares });

    // Step 14 — Audit log.
    await this.secretAccessLogWrite.save({
      organizationId: orgId,
      secretRefId: undefined,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: userId,
      action: SecretAccessActionENUM.KEK_RECOVER,
      source: SecretAccessSourceENUM.SVC,
      succeeded: true,
      errorReason: 'add-recovery-shares',
    });

    // Step 15 — Return shares (delivered once; never stored server-side).
    return { shares, threshold: dto.threshold, totalShares: dto.totalShares };
  }

  /**
   * Recover the org vault using Shamir shares: reassemble K_derived, verify the
   * canary, and immediately rotate to a new token (spec §7.3).
   * Phase 6.6.
   */
  async recover(orgId: string, dto: RecoverOrgVaultDTO, userId: string): Promise<RecoverOrgVaultResult> {
    // SECURITY (svc-21-F1): @Throttle on the route provides per-IP rate
    // limiting (5/min). recover() is deliberately NOT gated on the per-org
    // lockout because doing so would create a DoS: an attacker who spams
    // verify-token failures could lock the org out of its own last-resort
    // recovery path. The lockout guard on recover would be a fail-closed
    // vault that the org can never reopen without platform intervention.
    //
    // Instead: failures on this path DO count toward the shared counter so
    // bad-share attempts accelerate lockout on the token-verify oracles (which
    // are the actual brute-force targets). Recovery succeeds even when locked
    // out, preserving the escape hatch. This is the nuanced fix: recordFailure
    // on error paths + recordSuccess on the success path, but no isLockedOut gate.

    // Step 1 — Load OrganizationVault.
    // SVC-BUG-009: recover is a mutation path (it re-splits shares + rewraps); read the
    // WRITER so it acts on the authoritative kekVersion/canary, not a lagged replica.
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    if (!orgVault || !orgVault.canaryCiphertext) {
      throw new NotFoundException('No vault for this org');
    }
    // Capture the narrowed canary into a const closed over by the lock body below:
    // TS resets control-flow narrowing of mutable properties across the nested
    // arrow-function boundary, so `orgVault.canaryCiphertext` would widen back to
    // `string | undefined` inside the closure.
    const canaryCiphertext = orgVault.canaryCiphertext;
    // STRANDED rows have a missing Transit key — recover's internal rotate
    // would 404 anyway. Reject upfront with a clear code.
    this.assertNotStranded(orgVault);

    // Step 2 — Serialize the recover→rotate flow under the per-org EXCLUSIVE
    // rotation lock, pinned to one session (SVC-BUG-143). Contention → 409.
    return this.withExclusiveRotationLock(orgId, async () => {
      // Step 3 — SSS reconstruct K_derived_old from the supplied shares.
      let kDerivedOld: Buffer;
      try {
        const shareBufs = dto.shares.map((s) => new Uint8Array(Buffer.from(s, 'base64')));
        const reconstructed = await combine(shareBufs);
        kDerivedOld = Buffer.from(reconstructed);
      } catch {
        // SECURITY (svc-21-F1): SSS failure is a bad-share submission — count
        // it toward the per-org lockout so repeated bad-share brute-forcing is
        // bounded the same way bad T_org guesses on verify-token are bounded.
        this.unlockAttemptTracker.recordFailure(orgId);
        await this.secretAccessLogWrite.save({
          organizationId: orgId,
          secretRefId: undefined,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: userId,
          action: SecretAccessActionENUM.KEK_RECOVER,
          source: SecretAccessSourceENUM.SVC,
          succeeded: false,
          errorReason: 'sss-combine-failed',
        });
        throw new UnprocessableEntityException('SSS_COMBINE_FAILED');
      }

      // Step 4 — Verify reconstructed K_derived against canary.
      if (!verifyCanary(canaryCiphertext, orgVault.canaryExpected, kDerivedOld)) {
        // SECURITY (svc-21-F1): canary mismatch counts as a failed unlock
        // attempt — share brute-forcing is bounded by the same per-org lockout.
        this.unlockAttemptTracker.recordFailure(orgId);
        await this.secretAccessLogWrite.save({
          organizationId: orgId,
          secretRefId: undefined,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: userId,
          action: SecretAccessActionENUM.KEK_RECOVER,
          source: SecretAccessSourceENUM.SVC,
          succeeded: false,
          errorReason: 'canary-mismatch',
        });
        throw new UnprocessableEntityException('CANARY_MISMATCH');
      }

      // SECURITY (svc-21-F1): successful canary verification resets the
      // per-org consecutive-failure counter.
      this.unlockAttemptTracker.recordSuccess(orgId);

      // Enough shares are as good as the org token (D14), so they unlock too.
      // Here rather than at the end: the new key and its seal are only written
      // to an ACTIVE vault.
      if (orgVault.status === OrgVaultStatusENUM.LOCKED) {
        await this.vaultLock.unlock(orgId);
        this.vaultEventBus.publish(orgId, 'vault.unlocked', {});
      }

      // Step 5 — Append KEK_RECOVER success audit log FIRST.
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_RECOVER,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
      });

      // RES-X-4 spec §5.5 — possession of K_derived_OLD (at the CURRENT,
      // pre-rotation kekVersion) is proven right here. Seal it opportunistically
      // BEFORE attempting the rotate-to-new-token below: if the rewrap/finalize
      // that follows fails and leaves the vault in a pending-rotation state
      // (the documented svc-22-F5 failure mode), the org is still durably
      // auto-unsealable for its current version rather than losing this
      // convergence opportunity entirely. The NEW version gets its own seal
      // atomically inside finalizeRotation (C3) once the rotation completes.
      await this.orgVaultUnseal.sealOpportunistically(orgId, kDerivedOld, orgVault.kekVersion, {
        autoUnsealEnabled: orgVault.autoUnsealEnabled,
        sealedKDerived: orgVault.sealedKDerived,
        sealedKekVersion: orgVault.sealedKekVersion,
        pendingKekVersion: orgVault.pendingKekVersion,
      });

      // Step 6 — Resolve newToken.
      let newToken: string;
      let generatedToken: string | undefined;
      if (dto.newToken) {
        assertOrgTokenEntropy(dto.newToken);
        newToken = dto.newToken;
      } else {
        newToken = generatePlatformOrgToken();
        generatedToken = newToken;
      }
      const kDerivedNew = deriveKDerived(newToken, orgId);

      // Step 6a/6b — Persist the rotation marker, then apply it to Vault. Same
      // helper as rotate(): pending recorded first, version read back from Vault,
      // a retry after a part-way failure converges rather than double-bumping.
      // Recover's retry IS "re-invoke recover()" (see the catch below), so it
      // takes the resume branch.
      const pendingCanaryCiphertext = buildCanary(kDerivedNew, orgVault.canaryExpected);
      const newKekVersion = await this.applyTransitRotation(orgId, orgVault, pendingCanaryCiphertext, { allowResume: true });

      // Step 6c — Populate dual-version cache (setCurrent first, then setPrevious).
      this.kDerivedCache.setCurrent(orgId, {
        kDerived: kDerivedNew,
        kekVersion: newKekVersion,
        populatedAt: new Date(),
        populatedBy: 'recover',
      });
      this.kDerivedCache.setPrevious(orgId, {
        kDerived: kDerivedOld,
        kekVersion: orgVault.kekVersion,
        populatedAt: new Date(),
        populatedBy: 'recover',
      });

      // Step 6d — Rewrap PHASE2 refs using extracted helper.
      // Re-read vault row to have the latest persisted state (pendingCanaryCiphertext written above).
      // SVC-BUG-009: read the WRITER — this re-read exists to see the row THIS method just
      // wrote, so the read replica (which may not have it yet) is exactly the wrong source.
      const refreshed = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      try {
        await this.rewrapPhase2Refs(orgId, refreshed ?? orgVault, kDerivedOld, kDerivedNew, newKekVersion);

        // Step 6e — Finalize rotation (promotes pending canary, bumps kekVersion, drops previous cache).
        await this.finalizeRotation(orgId, refreshed ?? orgVault, newKekVersion);
      } catch (rewrapErr) {
        // svc-22-F5: if rewrap or finalize fails, pendingKekVersion remains set in
        // the DB, leaving the vault in a pending-rotation state.  The operator's
        // only recovery action is to invoke recover() again (the shares are still
        // valid because T_org_old can still be reconstructed from the same shares;
        // the pending canary is for T_org_new so the existing canary still matches
        // T_org_old).  Emit a rotation.failed SSE event and write a failed audit
        // row so the condition is observable rather than silent.
        const reason = rewrapErr instanceof Error ? rewrapErr.message : 'unknown';
        this.logger.error('recover: rewrap/finalize failed — vault left in pending-rotation state; re-invoke recover() to resume', { orgId, reason });
        try {
          await this.secretAccessLogWrite.save({
            organizationId: orgId,
            secretRefId: undefined,
            actorType: SecretAccessActorTypeENUM.USER,
            actorId: userId,
            action: SecretAccessActionENUM.KEK_ROTATE,
            source: SecretAccessSourceENUM.SVC,
            succeeded: false,
            errorReason: `recover-rewrap-failed: ${reason}`,
          });
        } catch (auditErr) {
          this.logger.error('recover: failed to write KEK_ROTATE failure audit row', { orgId, auditErr });
        }
        this.vaultEventBus.publish(orgId, 'rotation.failed', {
          operationId: `recover-${orgId}`,
          error: reason,
          hint: 'Re-invoke /recover with the same Shamir shares to resume the rewrap loop.',
        });
        throw rewrapErr;
      }

      // Step 7 — Append KEK_ROTATE with recovery-initiated reason.
      await this.secretAccessLogWrite.save({
        organizationId: orgId,
        secretRefId: undefined,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: userId,
        action: SecretAccessActionENUM.KEK_ROTATE,
        source: SecretAccessSourceENUM.SVC,
        succeeded: true,
        errorReason: 'recovery-initiated',
      });

      // Step 8 — Atomically regenerate recovery shares so the org never
      // enters a "no recovery shares" state after recover (the previous
      // shares are mathematically useless once K_derived rotates). Use the
      // same threshold + totalShares + holderHints the org had configured
      // before recovery. If the org had no shares configured pre-recover
      // (degenerate case — recover would be impossible), skip silently.
      // See meta task #36.
      const oldShareRows = await this.recoveryShareWrite.find({
        where: { organizationId: orgId },
        order: { shareIndex: 'ASC' },
      });
      let newShares: string[] | undefined;
      if (oldShareRows.length > 0) {
        const { totalShares, threshold } = oldShareRows[0];
        const holderHints = oldShareRows.map((r) => r.holderHint ?? undefined);

        const rawNewShares: Uint8Array[] = await split(new Uint8Array(kDerivedNew.buffer, kDerivedNew.byteOffset, kDerivedNew.byteLength), totalShares, threshold);
        newShares = rawNewShares.map((s) => Buffer.from(s).toString('base64'));

        // Replace metadata rows in a single transaction so no observer can
        // see a "0 shares" intermediate state.
        await this.dataSource.transaction(async (m) => {
          await m.delete(this.recoveryShareWrite.target, { organizationId: orgId });
          for (let i = 0; i < totalShares; i++) {
            await m.save(this.recoveryShareWrite.target, {
              organizationId: orgId,
              shareIndex: i,
              totalShares,
              threshold,
              holderHint: holderHints[i] ?? undefined,
            });
          }
        });
      }

      return {
        orgVaultId: orgVault.orgVaultId,
        organizationId: orgId,
        status: OrgVaultStatusENUM.ACTIVE,
        kekVersion: newKekVersion,
        generatedToken,
        newShares,
        warning: newShares
          ? 'Recovery completed. The previous T_org and old recovery shares are invalidated; new recovery shares are returned in this response — save them now (they cannot be retrieved again).'
          : 'Recovery completed. The previous T_org is invalidated.',
      };
    });
  }

  /**
   * Migrate all PHASE1 SecretRefs for the org to PHASE2: re-encrypt each
   * plaintext Vault KV value under a fresh per-ref DEK wrapped by K_derived
   * and the org Transit key.
   *
   * Per-ref state machine (crash-safe, re-entrant):
   *   PHASE1 → (claim via UPDATE WHERE state=PHASE1) → MIGRATING
   *   → read plaintext KV → encrypt → write ciphertext KV → UPDATE to PHASE2
   *   → best-effort destroy old plaintext version
   *
   * On any per-ref error: kvRollback to previous plaintext version, reset to
   * PHASE1, log failure, and continue to the next ref.  The overall call
   * completes with { migratedCount, skippedCount, failedCount }.
   *
   * Spec §4.8 + §8.3 + §8.4.
   */
  async migrate(orgId: string, userId: string): Promise<MigrateAcceptedResult> {
    // SVC-BUG-312: hold the EXCLUSIVE rotation lock for the migration's whole
    // duration. migrate() flips PHASE1→PHASE2 rows and then DESTROYS their prior
    // plaintext KV version; a rotation running concurrently takes a STATIC rewrap
    // snapshot (PHASE2 AND kekVersion < pendingKekVersion) BEFORE those new rows
    // exist, never rewraps them, then finalizeRotation retires the old Transit key
    // version — leaving the just-migrated refs permanently undecryptable with the
    // plaintext fallback already destroyed (silent secret loss). The exclusive lock
    // uses the SAME advisory key as rotation, so migrate and rotation are mutually
    // exclusive for the migration's duration (concurrent createPhase2/update-value
    // writers correctly 409 ROTATION_IN_PROGRESS meanwhile — same as rotation). On
    // the happy path ownership TRANSFERS to runMigrationTask (whose finally releases
    // it); the error paths below release it via releaseLockOnError.
    const lock = await this.acquireExclusiveRotationLock(orgId);

    let releaseLockOnError = true;
    try {
      // Step 1 — Load org vault, verify ACTIVE. Loaded INSIDE the lock so the
      // pendingKekVersion guard below is race-free against rotate/rotatePreview.
      // SVC-BUG-009: read the WRITER — the race-free guard is only as fresh as its source,
      // and a lagged replica reintroduces exactly the stale pendingKekVersion race.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
        throw new ConflictException('Org vault must be ACTIVE before migration');
      }

      // SVC-BUG-312: refuse to start when a rotation is pending (preview written,
      // pre-commit). kekVersion is unstable in that window and the migration would
      // stamp PHASE2 rows against a soon-to-be-retired version. Mirrors the
      // pendingKekVersion guard in addRecoveryShares; checked inside the lock.
      if (orgVault.pendingKekVersion != null) {
        throw new ConflictException('ROTATION_IN_PROGRESS');
      }

      // Step 2 — Require K_derived in cache (vault must be unlocked via verify-token).
      const kDerived = this.kDerivedCache.getForKekVersion(orgId, orgVault.kekVersion);
      if (!kDerived) {
        throw new ConflictException('VAULT_LOCKED — call /verify-token first');
      }

      // Step 3 — Capture K_derived in a new Buffer so the task holds a stable copy
      // even if the cache entry is later evicted or replaced. Cloned into a const
      // BEFORE the ownership transfer so an (OOM-only) throw during the clone is
      // still caught by the finally and releases the lock.
      const kDerivedSnapshot = Buffer.from(kDerived);

      // Step 4 — Generate operationId and spawn async task (fire-and-forget).
      // Log any error that escapes the task's own internal handling so a
      // background migration failure is observable. Identifiers + error only —
      // never key material (PATTERN-NOLOG-SECRET).
      const operationId = crypto.randomUUID();

      // Transfer lock ownership to the async task — the happy path must NOT release
      // in this finally; runMigrationTask's finally releases it.
      releaseLockOnError = false;
      this.runMigrationTask(orgId, orgVault, kDerivedSnapshot, userId, operationId, lock).catch((err: unknown) => {
        this.logger.error('runMigrationTask escaped error', { orgId, operationId, err });
      });

      // Step 5 — Return 202 Accepted immediately.
      return { operationId };
    } finally {
      // Release only when ownership was NOT transferred to the task (an error
      // before the transfer point). release() is idempotent and unlocks on the
      // pinned holder session.
      if (releaseLockOnError) {
        await lock.release();
      }
    }
  }

  /**
   * Async migration task spawned by `migrate()`. Loads all PHASE1 SecretRefs,
   * processes them in batches of 10, and publishes SSE progress events keyed by
   * operationId so subscribers can track the operation in real time.
   */
  private async runMigrationTask(orgId: string, orgVault: OrganizationVault, kDerived: Buffer, userId: string, operationId: string, lock: ExclusiveRotationLockHandle): Promise<void> {
    const startedAt = Date.now();

    // Accumulators declared before the try so the catch/finally and the
    // completed/failed event payloads can reference them (parity with
    // runRotationTask). CRITICAL (SVC-BUG-312 lock-leak fix): the first await
    // (secretRefRead.find) and the migration.started publish MUST live INSIDE
    // the try so that ANY throw on those lines — replica failover, pool
    // exhaustion, a transient DB error, or an event-bus failure — still reaches
    // the finally and releases the TRANSFERRED exclusive lock (+ zeroes
    // kDerived). If they ran before the try the lock would leak permanently,
    // deadlocking every subsequent rotation, migration, and Phase-2 secret
    // write org-wide (409 ROTATION_IN_PROGRESS).
    let total = 0;
    let migratedCount = 0;
    let failedCount = 0;

    try {
      // Step 1 — Load all PHASE1 refs for this org.
      const refs = await this.secretRefRead.find({
        where: { organizationId: orgId, migrationState: SecretRefMigrationStateENUM.PHASE1 },
      });

      total = refs.length;

      // Step 2 — Publish migration.started.
      this.vaultEventBus.publish(orgId, 'migration.started', { operationId, total });

      // Step 3 — Process in batches of 10 (parallel within each batch).
      for (const batch of this.chunks(refs, 10)) {
        await Promise.all(
          batch.map(async (ref) => {
            // Step 3a — Claim this ref atomically: PHASE1 → MIGRATING.
            // If affected=0, another process already claimed it; skip silently.
            // organizationId predicate is required for org-scoped writes — even
            // though secretRefId is unique, missing-org-filter-guard rejects PK-only
            // mutations on tenant-scoped tables (see CLAUDE.md → "Org-filter guard").
            const claim = await this.secretRefWrite.update({ secretRefId: ref.secretRefId, organizationId: orgId, migrationState: SecretRefMigrationStateENUM.PHASE1 }, { migrationState: SecretRefMigrationStateENUM.MIGRATING });
            if (!claim.affected) return;

            let prevVersion: number | null = null;
            // Per-ref DEK lives only for this ref's wrap; zero it in a finally so
            // it is overwritten even when a downstream Vault/DB call throws (parity
            // with resolveSecretsForRun). Declared here so the finally can see it.
            let dek: Buffer | undefined;
            try {
              // Step 3b — Read plaintext from Vault KV (latest version).
              const { value: plaintext, version } = await this.vaultClient.kvReadVersion(ref.vaultPath);
              prevVersion = version;

              // Step 3c — Generate a fresh DEK and encrypt the plaintext under it.
              dek = crypto.randomBytes(32);
              const valueCt = aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek);
              const valueCtPacked = packAesGcm(valueCt);

              // Step 3d — Wrap the DEK under K_derived, then Transit-encrypt the inner blob.
              const innerBlob = aesGcmEncrypt(dek, kDerived);
              const innerBlobPacked = packAesGcm(innerBlob);
              const wrappedDek = await this.vaultClient.transitEncrypt(orgVault.transitKeyName, Buffer.from(innerBlobPacked, 'utf8'));

              // Step 3d.1 — Durably record the pre-migration KV version in Vault
              // custom_metadata BEFORE overwriting the path. If the process crashes
              // between the next write and the DB PHASE2 commit, the row is left in
              // MIGRATING and the sweeper reads this back to roll the path to the
              // EXACT prior version instead of guessing `latest - 1`. The value is a
              // plain integer (non-secret).
              if (prevVersion != null) {
                await this.vaultClient.kvWriteCustomMetadata(ref.vaultPath, { [PRE_MIGRATION_VERSION_META_KEY]: String(prevVersion) });
              }

              // Step 3e — Write ciphertext to Vault KV (creates a new version).
              await this.vaultClient.kvWriteVersion(ref.vaultPath, valueCtPacked);

              // Step 3f — Persist PHASE2 + wrappedDek + kekVersion to DB, and
              // durably mark the retained plaintext KV version as awaiting
              // destroy in the SAME atomic UPDATE — if we crash before step 3g
              // confirms the destroy, the sweeper reads this marker and retries
              // (spec §8.5 step 3).
              await this.secretRefWrite.update(
                { secretRefId: ref.secretRefId, organizationId: orgId, migrationState: SecretRefMigrationStateENUM.MIGRATING },
                {
                  migrationState: SecretRefMigrationStateENUM.PHASE2,
                  wrappedDek,
                  kekVersion: orgVault.kekVersion,
                  ...(prevVersion != null ? { pendingKvDestroyVersion: prevVersion } : {}),
                },
              );

              // Step 3g — Best-effort destroy of the prior plaintext version.
              // On success, clear the pending marker and audit the retirement;
              // on failure the marker stays and the sweeper retries next tick.
              if (prevVersion != null) {
                const retainedVersion = prevVersion;
                this.vaultClient
                  .kvDestroyVersions(ref.vaultPath, [retainedVersion])
                  .then(async () => {
                    // Org-scoped clear via the raw-SQL NULL form (TypeORM
                    // update() skips `undefined` values — svc-22-F1).
                    await this.secretRefWrite.update({ secretRefId: ref.secretRefId, organizationId: orgId }, { pendingKvDestroyVersion: () => 'NULL' });
                    await this.secretAccessLogWrite.save({
                      organizationId: orgId,
                      secretRefId: ref.secretRefId,
                      actorType: SecretAccessActorTypeENUM.USER,
                      actorId: userId,
                      action: SecretAccessActionENUM.MIGRATION_DESTROY,
                      source: SecretAccessSourceENUM.SVC,
                      succeeded: true,
                    });
                  })
                  .catch((destroyErr: unknown) => {
                    // Marker stays set (unless only the audit write failed) —
                    // the sweeper's PHASE2 destroy-retry picks it up.
                    // Identifiers + error only — never key material (PATTERN-NOLOG-SECRET).
                    this.logger.warn('runMigrationTask: destroy of prior plaintext version failed or its marker could not be cleared (sweeper will retry)', { orgId, secretRefId: ref.secretRefId, prevVersion: retainedVersion, err: destroyErr });
                  });
              }

              // Step 3h — Audit log success.
              await this.secretAccessLogWrite.save({
                organizationId: orgId,
                secretRefId: ref.secretRefId,
                actorType: SecretAccessActorTypeENUM.USER,
                actorId: userId,
                action: SecretAccessActionENUM.MIGRATION_WRAP,
                source: SecretAccessSourceENUM.SVC,
                succeeded: true,
              });

              migratedCount++;
            } catch (err) {
              // Step 3i — Rollback: restore plaintext at prevVersion, reset ref to PHASE1.
              if (prevVersion != null) {
                await this.vaultClient.kvRollback(ref.vaultPath, prevVersion).catch((rollbackErr: unknown) => {
                  // Sweeper handles the retry if this also fails; log so it's observable.
                  // Identifiers + error only — never key material (PATTERN-NOLOG-SECRET).
                  this.logger.warn('runMigrationTask: best-effort KV rollback failed (sweeper will retry)', { orgId, secretRefId: ref.secretRefId, prevVersion, err: rollbackErr });
                });
              }
              await this.secretRefWrite.update(
                { secretRefId: ref.secretRefId, organizationId: orgId },
                {
                  migrationState: SecretRefMigrationStateENUM.PHASE1,
                  wrappedDek: () => 'NULL',
                  kekVersion: () => 'NULL',
                  // The row may already be PHASE2 + pendingKvDestroyVersion set
                  // (error after step 3f) — CK_secret_refs_pending_destroy_phase2
                  // forbids a PHASE1 row with the marker, so clear it here.
                  pendingKvDestroyVersion: () => 'NULL',
                },
              );

              // Step 3j — Audit log failure.
              await this.secretAccessLogWrite.save({
                organizationId: orgId,
                secretRefId: ref.secretRefId,
                actorType: SecretAccessActorTypeENUM.USER,
                actorId: userId,
                action: SecretAccessActionENUM.MIGRATION_WRAP,
                source: SecretAccessSourceENUM.SVC,
                succeeded: false,
                errorReason: err instanceof Error ? err.message : 'unknown',
              });

              failedCount++;
            } finally {
              // Zero the per-ref DEK on both success and failure paths. The DEK is
              // a fresh per-ref random key, never returned/referenced after this.
              dek?.fill(0);
            }
          }),
        );

        // Publish progress after each batch.
        this.vaultEventBus.publish(orgId, 'migration.progress', { operationId, migrated: migratedCount, total });
      }

      // Step 4 — Publish migration.completed.
      this.vaultEventBus.publish(orgId, 'migration.completed', {
        operationId,
        migrated: migratedCount,
        failed: failedCount,
        total,
        durationMs: Date.now() - startedAt,
      });
    } catch (err) {
      // Step 5 — Publish migration.failed on unexpected outer error.
      this.vaultEventBus.publish(orgId, 'migration.failed', {
        operationId,
        migrated: migratedCount,
        total,
        error: err instanceof Error ? err.message : 'unknown',
      });
    } finally {
      // Zero the K_derived snapshot once the migration task is fully done. This is
      // a dedicated copy taken in migrate() (Buffer.from(cache)), NOT the cache
      // buffer itself, so overwriting it here is safe and does not lock the vault.
      kDerived.fill(0);
      // SVC-BUG-312: release the TRANSFERRED exclusive rotation lock on the SAME
      // pinned session that acquired it. Idempotent — migrate() already transferred
      // ownership, so this is the sole release on the happy path.
      await lock.release();
    }
  }

  /**
   * Internal endpoint used by the runner to resolve SecretRef plaintext values
   * for a specific run. K_derived must be in cache (vault must be unlocked) or
   * the call fails with 503 VAULT_LOCKED.
   * Spec §5.2 + §5.3 (Phase 1 fallback) + §5.5 (runner-org binding).
   */
  async resolveSecretsForRun(runId: string, secretRefIds: string[], runner: { boundOrganizationId?: string | null }): Promise<{ secrets: Record<string, string> }> {
    // Step 2: load FlowRun, get organizationId.
    // Cross-org by design: this is the bootstrap lookup that DISCOVERS the run's
    // org from the runId. Spec §5.2 step 2. The runner-org binding check below
    // (§5.5) enforces that the resolved org matches the calling runner. The
    // `@cross-org:` marker opts this query out of the MissingOrgFilter guard.
    const flowRun = await findWithReplicaFallback('resolve_secrets', this.flowRunRead, this.flowRunPrimary, (repo) =>
      repo.findOne({
        where: { flowRunId: runId },
        comment: '@cross-org: bootstrap lookup of org from runId (resolveSecretsForRun)',
      }),
    );
    if (!flowRun) throw new NotFoundException('flow run not found');
    if (flowRun.status !== RunStatusENUM.RUNNING) {
      throw new ForbiddenException('RUN_NOT_ACTIVE');
    }
    const orgId = flowRun.organizationId;

    // Step 3: runner-org binding check (on-prem runners only; cloud has null boundOrganizationId).
    if (runner.boundOrganizationId != null && runner.boundOrganizationId !== orgId) {
      throw new ForbiddenException('RUNNER_ORG_MISMATCH');
    }

    // Step 4: load org vault + all requested refs. SecretRef lookup is scoped
    // by orgId (defense-in-depth at the SQL layer); the per-ref org-mismatch
    // check below is the application-layer paranoid safety net mandated by
    // spec §5.2 step 4a.
    // SVC-SEC-129: read the vault row from the WRITER so the LOCKED gate below acts
    // on the authoritative status, not a lagged replica (a replica-lag window would
    // otherwise re-open the exact bypass this gate closes).
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });

    // SVC-SEC-129: FAIL CLOSED on a LOCKED vault. Before this, resolveSecretsForRun
    // consulted only the per-pod K_derived cache (PHASE2) or nothing at all (PHASE1
    // reads plaintext straight from Vault KV) — so after a platform admin locked a
    // compromised org, pods with a still-warm cache kept decrypting AND every PHASE1
    // ref resolved everywhere, making the lock advisory for the precise incident it
    // exists for. Reject here, before any decrypt or plaintext KV read. (A null
    // orgVault is a Phase-1-only org with no vault row — legitimately resolvable.)
    // D14: a run that was in progress when the vault was locked may finish.
    const locked = orgVault?.status === OrgVaultStatusENUM.LOCKED;
    if (locked && !(await this.vaultLock.mayStillRead(orgId, runId))) {
      await this.appendAuditLog({
        organizationId: orgId,
        actorType: SecretAccessActorTypeENUM.WORKER,
        actorId: runId,
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: false,
        errorReason: 'vault-locked-on-resolve',
      });
      throw new ServiceUnavailableException('VAULT_LOCKED');
    }

    const refs = secretRefIds.length > 0 ? await this.secretRefRead.find({ where: { secretRefId: In(secretRefIds), organizationId: orgId } }) : [];

    // svc-flows-runs-6: fail fast on missing / cross-org refs. The SQL predicate
    // above already prevents any cross-org VALUE leak (correct), but a requested
    // ref that is absent or belongs to another org is silently filtered out — the
    // result map would then omit it and the runner executes with `undefined` for
    // that secret input, failing opaquely deep inside a component. Surface a clear
    // typed error (listing the missing ids) at resolve time instead. Pairs with
    // svc-flows-runs-3, which prevents new bad bindings from being persisted.
    // Compare against the DEDUPED requested set — the DTO does not enforce
    // ArrayUnique, so a duplicate id must not false-positive as "missing".
    const requestedIds = [...new Set(secretRefIds)];
    const foundIds = new Set(refs.map((r) => r.secretRefId));
    const missingIds = requestedIds.filter((id) => !foundIds.has(id));
    if (missingIds.length > 0) {
      throw new BadRequestException({
        code: 'SECRET_REF_NOT_FOUND',
        message: 'One or more secretRefIds not found in this organization',
        missingIds,
      });
    }

    // Pre-pass: assert no per-ref org-mismatch and no MIGRATING ref.
    for (const ref of refs) {
      if (ref.organizationId !== orgId) {
        throw new ForbiddenException('SecretRef does not belong to the run organization');
      }
      if (ref.migrationState === SecretRefMigrationStateENUM.MIGRATING) {
        throw new ServiceUnavailableException('MIGRATION_IN_PROGRESS');
      }
    }

    // RES-SVC-13r: resolve with BOUNDED CONCURRENCY under ONE overall deadline.
    //
    // The loop was strictly serial, and each ref costs 2-3 live Vault round-trips
    // bounded only per-call, so a 30-secret run could burn ~450s before anyone
    // gave up — with the runner blocked the whole time. Concurrency 4 keeps the
    // fan-out well inside Vault's tolerance while cutting that to a fraction.
    //
    // Three invariants are load-bearing and are pinned by tests:
    //  1. ONE audit row per ref, same action/succeeded as the serial version.
    //     Rows are appended inside each task, so an aborted batch still records
    //     exactly what it attempted.
    //  2. Zeroization runs per ref, in its own finally. Nothing here shortens a
    //     buffer's life or lets a sibling's failure skip it.
    //  3. The thrown error is the one the SERIAL version would have thrown: the
    //     failure belonging to the EARLIEST ref in `refs` order. Callers branch
    //     on these codes (VAULT_LOCKED, SECRET_VALUE_MISSING, VAULT_UNREACHABLE),
    //     so "whichever task lost the race" would be a silent contract change.
    //
    // allSettled, not Promise.all: a rejection from `all` returns while siblings
    // are still mid-decrypt, leaving key material live in a detached task. Every
    // task is allowed to finish so every finally runs before this method returns.
    const secrets: Record<string, string> = {};
    const failures = new Array<unknown>(refs.length);

    const runOne = async (ref: SecretRef, index: number): Promise<void> => {
      try {
        secrets[ref.secretRefId] = await this.resolveOneRef(ref, { orgId, runId, orgVault, locked });
      } catch (err) {
        failures[index] = err;
      }
    };

    await this.withResolveDeadline(runId, refs.length, this.runBounded(refs, RESOLVE_SECRETS_CONCURRENCY, runOne));

    // The earliest failing ref, in `refs` order — the one the serial loop would
    // have thrown. A non-Error rejection is wrapped rather than rethrown raw;
    // every typed exception this path produces already extends Error, so the
    // wrap only ever catches something pathological.
    const firstFailure = failures.find((f) => f !== undefined);
    if (firstFailure !== undefined) throw firstFailure instanceof Error ? firstFailure : new Error(`resolveSecretsForRun: non-Error rejection (${typeof firstFailure})`);

    return { secrets };
  }

  /**
   * Resolve ONE SecretRef to its plaintext. Extracted verbatim from the serial
   * loop in {@link resolveSecretsForRun}; the audit rows, typed errors and
   * zeroization ordering are unchanged.
   */
  private async resolveOneRef(ref: SecretRef, ctx: { orgId: string; runId: string; orgVault: OrganizationVault | null; locked: boolean }): Promise<string> {
    const { orgId, runId, orgVault, locked } = ctx;

    // A cached value short-circuits the whole Vault chain. The key carries
    // kekVersion, so a rotation or migration misses rather than serving stale
    // (see ResolvedSecretCacheService). A cache HIT still writes its audit row:
    // the row records that this run READ this secret, which is true either way,
    // and an access log with holes is worse than one with a cheap hit in it.
    // Under a lock nothing may be left in memory for others, so neither this
    // cache nor the key cache is used.
    const cached = locked ? undefined : this.resolvedSecretCache.get(orgId, ref.secretRefId, ref.kekVersion ?? null);
    if (cached !== undefined) {
      await this.appendAuditLog({
        organizationId: orgId,
        actorType: SecretAccessActorTypeENUM.WORKER,
        actorId: runId,
        action: ref.migrationState === SecretRefMigrationStateENUM.PHASE1 ? SecretAccessActionENUM.PHASE1_FALLBACK : SecretAccessActionENUM.DEK_UNWRAP,
        source: SecretAccessSourceENUM.SVC,
        secretRefId: ref.secretRefId,
        succeeded: true,
        errorReason: 'cache-hit',
      });
      return cached;
    }

    {
      if (ref.migrationState === SecretRefMigrationStateENUM.PHASE1) {
        // Step 4b: Phase 1 fallback — read plaintext directly from Vault KV.
        let value: string;
        try {
          ({ value } = await this.vaultClient.kvReadVersion(ref.vaultPath));
        } catch (err) {
          if (err instanceof NotFoundException) {
            await this.appendAuditLog({
              organizationId: orgId,
              actorType: SecretAccessActorTypeENUM.WORKER,
              actorId: runId,
              action: SecretAccessActionENUM.PHASE1_FALLBACK,
              source: SecretAccessSourceENUM.SVC,
              secretRefId: ref.secretRefId,
              succeeded: false,
              errorReason: 'vault-path-missing',
            });
            // SECURITY (audit 2026-05-21 svc-Vuln-5): do not include vaultPath
            // (or any other storage-topology field) in the thrown body. The
            // global exception filter spreads HttpException bodies into the
            // 422 response, so vaultPath would land in user-visible JSON. The
            // path is still captured in the audit log (appendAuditLog above).
            throw new UnprocessableEntityException({
              code: 'SECRET_VALUE_MISSING',
              message: `SecretRef ${ref.secretRefId} has no backing value in Vault`,
              secretRefId: ref.secretRefId,
            });
          }
          throw err;
        }
        await this.appendAuditLog({
          organizationId: orgId,
          actorType: SecretAccessActorTypeENUM.WORKER,
          actorId: runId,
          action: SecretAccessActionENUM.PHASE1_FALLBACK,
          source: SecretAccessSourceENUM.SVC,
          secretRefId: ref.secretRefId,
          succeeded: true,
        });
        if (!locked) this.resolvedSecretCache.set(orgId, ref.secretRefId, null, value);
        return value;
      }

      // Step 4c: Phase 2 chain decrypt.
      const refKekVersion = this.assertCryptoField(ref.kekVersion, 'SECRETREF_KEK_VERSION_MISSING');
      let kDerivedShared = locked ? await this.vaultLock.keyForRunInProgress(orgVault!, refKekVersion) : this.kDerivedCache.getForKekVersion(orgId, refKekVersion);
      // RES-X-4 spec §5.3: a cold-pod cache miss tries the Transit-sealed blob
      // BEFORE giving up. ensureUnsealed is single-flighted per org (safe
      // under this method's bounded-concurrency fan-out) and returns undefined
      // on ANY refusal or failure, so the VAULT_LOCKED path below is unchanged
      // when auto-unseal doesn't apply — no new failure mode.
      if (!kDerivedShared && !locked) {
        kDerivedShared = await this.orgVaultUnseal.ensureUnsealed(orgId, refKekVersion);
      }
      if (!kDerivedShared) {
        await this.appendAuditLog({
          organizationId: orgId,
          actorType: SecretAccessActorTypeENUM.WORKER,
          actorId: runId,
          action: SecretAccessActionENUM.KEK_VERIFY,
          source: SecretAccessSourceENUM.SVC,
          secretRefId: ref.secretRefId,
          succeeded: false,
          errorReason: 'cache-miss-on-resolve',
        });
        throw new ServiceUnavailableException('VAULT_LOCKED');
      }
      // SVC-BUG-010 (the finding's cited locus, read-path sibling of BUG-314):
      // getForKekVersion returns the cache buffer BY REFERENCE. A concurrent
      // rotation/verify (setCurrent → zeroEntry) zeroes it IN PLACE across the
      // tokenCreate/transitDecrypt awaits below, so the aesGcmDecrypt would run
      // against an all-zero key → a corrupt/failed resolve for a legitimate
      // concurrent run. Own a copy for the decrypt's duration; the copy is zeroed in
      // the finally below (the cache's shared buffer is deliberately never zeroed here).
      const kDerived = locked ? kDerivedShared : Buffer.from(kDerivedShared);

      // Guard the load-bearing crypto fields before the decrypt chain (replaces
      // the `orgVault!` / `ref.wrappedDek!` non-null assertions): a PHASE2 ref
      // with no wrappedDek, or a missing org-vault row, is an integrity-invariant
      // violation that must fail loudly + typed, not undefined-propagate.
      const transitKeyName = this.assertCryptoField(orgVault, 'VAULT_ROW_MISSING').transitKeyName;
      const wrappedDek = this.assertCryptoField(ref.wrappedDek, 'SECRETREF_WRAPPED_DEK_MISSING');

      let innerBlobBuf: Buffer;
      try {
        const childToken = await this.vaultClient.tokenCreate({
          policies: ['svc-org-vault-decrypt'],
          metadata: { org_id: orgId },
          ttlSeconds: 60,
        });
        innerBlobBuf = await this.vaultClient.transitDecrypt(transitKeyName, wrappedDek, { childToken: childToken.clientToken });
      } catch (err) {
        // RES-SVC-13: was a bare `catch {}`. Every failure here — Vault down, a
        // 403 from a mis-provisioned org policy, a malformed transit response —
        // became the same opaque VAULT_UNREACHABLE with the original error
        // discarded, so the one signal that told an operator WHICH of those it
        // was never reached a log. The caller-facing 503 is unchanged (it is the
        // right answer for the common case and callers depend on the code); the
        // original error is now logged and attached as `cause`.
        this.logger.error(`resolveSecretsForRun: transit decrypt failed for secretRef ${ref.secretRefId} org=${orgId}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
        throw new ServiceUnavailableException('VAULT_UNREACHABLE', { cause: err });
      }

      // Zeroize the DEK + intermediate plaintext buffers in a finally so they are
      // overwritten even when the KV read / decrypt throws partway through —
      // parity with the existing happy-path `.fill(0)`. NOTE: `plaintext` is
      // copied into `secrets` as a UTF-8 STRING (a separate allocation), so the
      // Buffer is no longer referenced and is safe to zero. `kDerived` here is the
      // OWNED per-ref COPY (SVC-BUG-010) — safe to zero; the cache's shared buffer
      // is never zeroed here.
      const innerBlob = unpackAesGcm(innerBlobBuf.toString('utf8'));
      const dek = aesGcmDecrypt(innerBlob, kDerived);
      let plaintext: Buffer | undefined;
      try {
        let valueCtRaw: string;
        try {
          const r = await this.vaultClient.kvReadVersion(ref.vaultPath);
          valueCtRaw = r.value;
        } catch (err) {
          if (err instanceof NotFoundException) {
            await this.appendAuditLog({
              organizationId: orgId,
              actorType: SecretAccessActorTypeENUM.WORKER,
              actorId: runId,
              action: SecretAccessActionENUM.DEK_UNWRAP,
              source: SecretAccessSourceENUM.SVC,
              secretRefId: ref.secretRefId,
              succeeded: false,
              errorReason: 'vault-path-missing',
            });
            // SECURITY (audit 2026-05-21 svc-Vuln-5): see PHASE1 branch above —
            // vaultPath stays out of the response body and lives only in the
            // audit log.
            throw new UnprocessableEntityException({
              code: 'SECRET_VALUE_MISSING',
              message: `SecretRef ${ref.secretRefId} has no backing value in Vault`,
              secretRefId: ref.secretRefId,
            });
          }
          throw new ServiceUnavailableException('VAULT_UNREACHABLE');
        }

        const valueCt = unpackAesGcm(valueCtRaw);
        plaintext = aesGcmDecrypt(valueCt, dek);
        const value = plaintext.toString('utf8');

        await this.appendAuditLog({
          organizationId: orgId,
          actorType: SecretAccessActorTypeENUM.WORKER,
          actorId: runId,
          action: SecretAccessActionENUM.DEK_UNWRAP,
          source: SecretAccessSourceENUM.SVC,
          secretRefId: ref.secretRefId,
          succeeded: true,
        });
        if (!locked) this.resolvedSecretCache.set(orgId, ref.secretRefId, refKekVersion, value);
        return value;
      } finally {
        // Best-effort zero of sensitive intermediates (runs on success AND error
        // once dek exists). SVC-BUG-010: also zero the OWNED K_derived copy — never
        // the cache's shared buffer (a concurrent rotation owns that one's lifecycle).
        dek.fill(0);
        innerBlobBuf.fill(0);
        plaintext?.fill(0);
        kDerived.fill(0);
      }
    }
  }

  /**
   * Run `task` over `items` with at most `limit` in flight, settling every task
   * even if one rejects. Rejections are the task's own to record — this only
   * schedules.
   */
  private async runBounded<T>(items: readonly T[], limit: number, task: (item: T, index: number) => Promise<void>): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        await task(items[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  }

  /**
   * Bound the CALLER's wait on a resolve batch.
   *
   * The batch is deliberately NOT cancelled on expiry: its tasks own the key
   * material and their `finally` blocks are what zeroize it, so tearing them
   * down here would trade a slow response for live plaintext in the heap. Each
   * in-flight Vault call already carries its own timeout, so the batch does
   * finish; this only stops the runner from waiting on it.
   */
  private async withResolveDeadline(runId: string, refCount: number, batch: Promise<void>): Promise<void> {
    // Detach a no-op catch so a late rejection can never become an unhandled one.
    batch.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        this.logger.error(`resolveSecretsForRun: exceeded the ${RESOLVE_SECRETS_DEADLINE_MS.toString()}ms overall deadline for run ${runId} (${refCount.toString()} refs) — batch continues in background to finish zeroizing`);
        reject(Object.assign(new ServiceUnavailableException('VAULT_UNREACHABLE'), { retryAfterSeconds: 5 }));
      }, RESOLVE_SECRETS_DEADLINE_MS);
      timer.unref();
    });
    try {
      await Promise.race([batch, deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Re-wrap all PHASE2 SecretRefs whose kekVersion is less than targetKekVersion.
   * Transit-decrypts the wrappedDek with kOld, re-encrypts with kNew, and persists
   * the new wrappedDek + targetKekVersion on each ref row.
   * Called by both rotate() and resumeRotation().
   */
  /**
   * Rotate the org's Transit key and return the KEK version the rest of the
   * rotation must target, persisting `pendingKekVersion` + `pendingCanaryCiphertext`
   * as it goes.
   *
   * Replaces three hand-rolled copies of
   * `await transitRotateKey(); const v = orgVault.kekVersion + 1; await persist(v)`
   * in rotate(), rotatePreview() and recover(). That shape had two defects:
   *
   *  1. **It never asked Vault.** `kekVersion + 1` is only the right answer while
   *     the DB and Vault are in step — precisely what a part-way rotation breaks.
   *     An abandoned preview already leaves Vault ahead by design, so the DB could
   *     name version N while the ciphertext the rewrap loop is about to write
   *     carries N+1. Vault is the authority; we read it, before and after.
   *
   *  2. **It applied to Vault before recording the intent.** Vault rotate
   *     succeeded → DB write failed → the caller retried → `kekVersion + 1`
   *     computed the SAME target while Vault bumped a SECOND time. Persisting the
   *     intended version first means a crash in that window leaves a marker the
   *     resume branch below recognises.
   *
   * `allowResume` is true for rotate()/recover(), whose retry IS "run the whole
   * rotation again", and false for rotatePreview(), which documents that every
   * call mints a fresh version and discards the prior preview's secrets.
   *
   * Resume is deliberately narrow: Vault already sits at `pendingKekVersion` AND
   * no ref has been rewrapped to it yet. A rotation that died mid-rewrap is
   * EXCLUDED, because those refs were wrapped under the abandoned attempt's
   * K_derived and resuming with a fresh token would strand them silently. Such an
   * attempt falls through to a fresh rotation, where the rewrap loop's
   * `LessThan(target)` filter picks the half-rewrapped refs back up and fails
   * loudly on unwrap — the same behaviour as today, which is the correct one for
   * an ambiguous state.
   */
  private async applyTransitRotation(orgId: string, orgVault: OrganizationVault, pendingCanaryCiphertext: string, opts: { allowResume: boolean }): Promise<number> {
    const latestBefore = await this.vaultClient.transitReadLatestVersion(orgVault.transitKeyName);

    // Vault behind the DB is never legitimate (a preview can leave Vault AHEAD;
    // nothing lowers it). It means a restored/recreated Transit key, and
    // proceeding would finalize to a version below the one refs already carry —
    // silent corruption. Fail loudly with a diagnosable code instead.
    if (latestBefore < orgVault.kekVersion) {
      this.logger.error('rotation: Vault Transit latest_version is BEHIND the recorded kekVersion — refusing to rotate', { orgId, latestBefore, kekVersion: orgVault.kekVersion });
      throw new ConflictException('VAULT_KEK_VERSION_BEHIND_DB');
    }

    const pending = orgVault.pendingKekVersion;
    if (opts.allowResume && pending != null && pending === latestBefore && latestBefore > orgVault.kekVersion && !(await this.hasRefsAtKekVersion(orgId, pending))) {
      // A prior attempt rotated Vault and then failed before rewrapping anything.
      // Re-persist the canary — this attempt's token may differ from that one's —
      // and reuse the version Vault already has instead of bumping again.
      this.logger.warn('rotation: Transit already at the pending version with no rewrapped refs — resuming instead of rotating again', { orgId, pendingKekVersion: pending });
      await this.orgVaultWrite.update({ organizationId: orgId }, { pendingKekVersion: pending, pendingCanaryCiphertext });
      orgVault.pendingKekVersion = pending;
      orgVault.pendingCanaryCiphertext = pendingCanaryCiphertext;
      return pending;
    }

    // Record the intent BEFORE touching Vault (see defect 2 above).
    const intended = latestBefore + 1;
    await this.orgVaultWrite.update({ organizationId: orgId }, { pendingKekVersion: intended, pendingCanaryCiphertext });

    await this.vaultClient.transitRotateKey(orgVault.transitKeyName);

    // Trust the read-back over the arithmetic: an out-of-band rotate can land the
    // version past `intended`, and the rewrap loop must target the version the
    // ciphertext it writes will actually carry.
    const latestAfter = await this.vaultClient.transitReadLatestVersion(orgVault.transitKeyName);
    if (latestAfter !== intended) {
      this.logger.warn('rotation: Transit landed on a different version than intended — targeting the actual one', { orgId, intended, latestAfter });
      await this.orgVaultWrite.update({ organizationId: orgId }, { pendingKekVersion: latestAfter, pendingCanaryCiphertext });
    }

    orgVault.pendingKekVersion = latestAfter;
    orgVault.pendingCanaryCiphertext = pendingCanaryCiphertext;
    return latestAfter;
  }

  /** True when any PHASE2 ref in this org has already been rewrapped to `kekVersion` or beyond. */
  private async hasRefsAtKekVersion(orgId: string, kekVersion: number): Promise<boolean> {
    // Writer, not the replica: this decides whether a resume is safe, and a
    // lagged replica reporting "none rewrapped" is exactly the wrong answer.
    const count = await this.secretRefWrite.count({
      where: {
        organizationId: orgId,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        kekVersion: MoreThanOrEqual(kekVersion),
      },
    });
    return count > 0;
  }

  private async rewrapPhase2Refs(orgId: string, orgVault: OrganizationVault, kOld: Buffer, kNew: Buffer, targetKekVersion: number): Promise<void> {
    // Read the rewrap set from the primary writer, NOT the read replica: a replica
    // miss here permanently bricks a just-committed ref once finalizeRotation retires
    // the old Transit key version (see runRotationTask for the full rationale).
    const refs = await this.secretRefWrite.find({
      where: {
        organizationId: orgId,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        kekVersion: LessThan(targetKekVersion),
      },
    });

    for (const batch of this.chunks(refs, 10)) {
      await Promise.all(
        batch.map(async (ref) => {
          // Create a short-lived child token for entity-templated Transit decrypt.
          const childTokenResult = await this.vaultClient.tokenCreate({
            policies: ['svc-org-vault-decrypt'],
            metadata: { org_id: orgId },
            ttlSeconds: 60,
          });
          // Transit-decrypt wrappedDek → innerBlob (base64 string from Vault).
          const wrappedDek = this.assertCryptoField(ref.wrappedDek, 'SECRETREF_WRAPPED_DEK_MISSING');
          const innerBlobRaw = await this.vaultClient.transitDecrypt(orgVault.transitKeyName, wrappedDek, { childToken: childTokenResult.clientToken });
          const innerBlobOldB64 = innerBlobRaw.toString('utf8');
          const innerBlobOld = unpackAesGcm(innerBlobOldB64);
          // AES-GCM-decrypt DEK with K_derived_old.
          const dek = aesGcmDecrypt(innerBlobOld, kOld);
          // AES-GCM-encrypt DEK with K_derived_new.
          const innerBlobNew = aesGcmEncrypt(dek, kNew);
          const innerBlobNewB64 = packAesGcm(innerBlobNew);
          // Transit-encrypt inner blob with the new Transit key version.
          const wrappedDekNew = await this.vaultClient.transitEncrypt(orgVault.transitKeyName, Buffer.from(innerBlobNewB64, 'utf8'));
          // Update SecretRef row.
          await this.secretRefWrite.update({ secretRefId: ref.secretRefId, organizationId: orgId }, { wrappedDek: wrappedDekNew, kekVersion: targetKekVersion });
        }),
      );
    }
  }

  /**
   * Finalize a completed rotation: set min_decryption_version on the Transit key,
   * promote pendingCanaryCiphertext → canaryCiphertext, bump kekVersion, clear pending
   * fields, set rotatedAt, and drop the previous K_derived cache entry.
   * Returns the rotatedAt timestamp.
   * Called by both rotate() and resumeRotation().
   */
  private async finalizeRotation(orgId: string, orgVault: OrganizationVault, newKekVersion: number): Promise<Date> {
    await this.vaultClient.transitConfigKey(orgVault.transitKeyName, {
      minDecryptionVersion: newKekVersion,
    });
    const rotatedAt = new Date();
    const pendingCanaryCiphertext = this.assertCryptoField(orgVault.pendingCanaryCiphertext, 'VAULT_PENDING_CANARY_MISSING');

    // RES-X-4 C3 (spec §5.4): re-seal the `current` slot at newKekVersion
    // atomically WITH the kekVersion bump — same UPDATE statement, not a
    // separate write, so a crash between the two can never leave a bumped
    // kekVersion sealed at the wrong (old) version, or a bump un-sealed
    // forever. Every caller of finalizeRotation (rotate, rotateCommit,
    // resumeRotation, recover) already calls kDerivedCache.setCurrent(orgId,
    // {kekVersion: newKekVersion, ...}) before reaching here, so the fresh
    // K_derived is available from the cache without threading it through yet
    // another parameter. `pendingKekVersion: undefined` is passed explicitly
    // rather than `orgVault.pendingKekVersion` (still the rotation's pending
    // value on this stale in-memory row) — this UPDATE is the moment that
    // clears it (the column itself is nullable via `() => 'NULL'` below).
    const kDerivedForSeal = this.kDerivedCache.getForKekVersion(orgId, newKekVersion);
    const sealFields = kDerivedForSeal
      ? await this.orgVaultUnseal.buildSealFields(orgId, kDerivedForSeal, newKekVersion, {
          autoUnsealEnabled: orgVault.autoUnsealEnabled,
          sealedKDerived: orgVault.sealedKDerived,
          sealedKekVersion: orgVault.sealedKekVersion,
          pendingKekVersion: undefined,
        })
      : {};

    const rotated = {
      kekVersion: newKekVersion,
      canaryCiphertext: pendingCanaryCiphertext,
      pendingCanaryCiphertext: () => 'NULL',
      pendingKekVersion: () => 'NULL',
      rotatedAt,
    };
    // The key is already rewrapped, so the new version must be recorded even if
    // the vault was locked meanwhile. A locked vault must not get a new seal
    // though: that would undo the lock for anyone who can unseal it.
    const { affected } = await this.orgVaultWrite.update({ organizationId: orgId, status: OrgVaultStatusENUM.ACTIVE }, { ...rotated, ...sealFields });
    if (affected === 0) await this.orgVaultWrite.update({ organizationId: orgId }, rotated);
    this.kDerivedCache.dropPrevious(orgId);
    return rotatedAt;
  }

  /**
   * Convenience wrapper for secretAccessLogWrite.save that accepts a partial
   * SecretAccessLog and fills in sensible defaults.
   */
  private async appendAuditLog(fields: Partial<SecretAccessLog>): Promise<void> {
    await this.secretAccessLogWrite.save({
      secretRefId: undefined,
      ...fields,
    } as SecretAccessLog);
  }

  /**
   * Acquire the EXCLUSIVE per-org rotation advisory lock on a DEDICATED, pinned
   * QueryRunner and return an opaque release handle.
   *
   * WHY A PINNED RUNNER (SVC-BUG-143): Postgres advisory locks are
   * session-scoped. The prior implementation acquired via `this.dataSource.query`
   * and released via a second `this.dataSource.query` — each call checks out a
   * FRESH pooled connection, so acquire landed on session A and release on
   * session B. Two failure modes resulted:
   *   1. LEAK — `pg_advisory_unlock` on a non-holder session silently returns
   *      false and no-ops; the lock stayed held on the idle acquire-session in
   *      the pool until reaped, 409-ing every subsequent rotation AND every
   *      Phase-2 secret write (SecretRefService.withRotationSharedLock) for the org.
   *   2. BROKEN MUTUAL EXCLUSION — advisory locks are re-entrant per session; a
   *      LIFO pool could hand the same holder session to a second concurrent
   *      rotation whose re-acquire returned acquired:true. Two rotations then ran
   *      with different kNew → rewrap races → permanent, silent DEK loss.
   * Pinning one QueryRunner for acquire→release closes both. Mirrors the SHARED
   * analogue already codified in SecretRefService.withRotationSharedLock.
   *
   * Throws ConflictException('ROTATION_IN_PROGRESS') if the lock is already held,
   * releasing the pinned runner before throwing so it is never leaked.
   *
   * DEADLOCK-AVOIDANCE INVARIANT: the pinned runner is used ONLY for the two lock
   * SQL statements. ALL work performed while the lock is held MUST use the normal
   * injected repositories / `this.dataSource` (which draw SEPARATE pooled
   * connections) — never the pinned runner. A held lock therefore costs +1
   * pooled connection for the operation's whole duration.
   */
  private async acquireExclusiveRotationLock(orgId: string): Promise<ExclusiveRotationLockHandle> {
    const lockKey = this.computeAdvisoryLockKey(orgId, 'rotation');
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let acquired = false;
    try {
      const probe = (await runner.query('SELECT pg_try_advisory_lock($1) AS acquired', [lockKey])) as Array<{ acquired: boolean }>;
      if (!probe[0]?.acquired) {
        throw new ConflictException('ROTATION_IN_PROGRESS');
      }
      acquired = true;
      let released = false;
      return {
        release: async () => {
          // Idempotent: a double release (e.g. an error path that already released
          // before ownership transfer) must not double-unlock or double-release.
          if (released) return;
          released = true;
          try {
            await runner.query('SELECT pg_advisory_unlock($1)', [lockKey]);
          } finally {
            await runner.release();
          }
        },
      };
    } finally {
      // Release the pinned runner HERE only on the failure path (probe threw or
      // the lock was not acquired). On success `acquired` is true and the returned
      // handle owns the runner's lifetime — do NOT release it here.
      if (!acquired) {
        await runner.release();
      }
    }
  }

  /**
   * Run `body` while holding the EXCLUSIVE per-org rotation advisory lock, then
   * release it in `finally` on every path. The synchronous (non-ownership-transfer)
   * form used by rotate / rotatePreview / resumeRotation / recover. See
   * acquireExclusiveRotationLock for the session-pinning rationale and the
   * deadlock-avoidance invariant (body work must never touch the pinned runner).
   */
  private async withExclusiveRotationLock<T>(orgId: string, body: () => Promise<T>): Promise<T> {
    const lock = await this.acquireExclusiveRotationLock(orgId);
    try {
      return await body();
    } finally {
      await lock.release();
    }
  }

  /**
   * Delegate to the shared util so SecretRefService can also probe rotation
   * locks without introducing a circular module dependency.
   */
  private computeAdvisoryLockKey(orgId: string, scope: string): string {
    return computeAdvisoryLockKey(orgId, scope);
  }

  /**
   * Splits an array into chunks of at most `size` items.
   */
  private chunks<T>(arr: T[], size: number): T[][] {
    const result: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
      result.push(arr.slice(i, i + size));
    }
    return result;
  }
}
