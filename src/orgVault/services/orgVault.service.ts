import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Injectable, InternalServerErrorException, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, LessThan, MoreThanOrEqual, Not, QueryFailedError, type QueryRunner, Repository } from 'typeorm';
import { InjectDataSource } from '@nestjs/typeorm';
import * as crypto from 'node:crypto';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, OrgVaultStatusENUM, RunStatusENUM, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { notForFlows, SecretReservedException } from '../../secretRefs/secretRefNames.js';
import { VaultClient, VaultOperationError, VaultUnavailableException } from '../../secretRefs/services/vault.client.js';
import { type OldValues, SecretValuePurgeService } from '../../secretRefs/services/secretValuePurge.service.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { ResolvedSecretCacheService } from './resolvedSecretCache.service.js';
import { KDerivedCacheService } from './kDerivedCache.service.js';
import { vaultOperationError, VaultOperationService } from './vaultOperation.service.js';
import { OldSecretPathService } from './oldSecretPath.service.js';
import { KekRetirementService } from './kekRetirement.service.js';
import { type ReturnTo, returnToShares, type VaultHandover, VaultHandoverService } from './vaultHandover.service.js';
import { VaultLockService } from './vaultLock.service.js';
import { VaultUnlockAttemptTrackerService } from './vaultUnlockAttemptTracker.service.js';
import { OrgVaultUnsealService } from './orgVaultUnseal.service.js';
import { VaultEventBusService } from './vaultEventBus.service.js';
import { InitOrgVaultDTO } from '../dtos/initOrgVault.dto.js';
import { RotateOrgVaultDTO } from '../dtos/rotateOrgVault.dto.js';
import { RotatePreviewDTO } from '../dtos/rotatePreview.dto.js';
import { CancelRotationDTO } from '../dtos/cancelRotation.dto.js';
import { RotateCommitDTO } from '../dtos/rotateCommit.dto.js';
import { ResumeRotateOrgVaultDTO } from '../dtos/resumeRotation.dto.js';
import { VerifyOrgTokenDTO } from '../dtos/verifyOrgToken.dto.js';
import { RecoverOrgVaultDTO } from '../dtos/recoverOrgVault.dto.js';
import { AddRecoverySharesDTO } from '../dtos/addRecoveryShares.dto.js';
import { deriveKDerived } from '../utils/hkdf.util.js';
import { buildCanary, verifyCanary } from '../utils/canary.util.js';
import { decryptToken, decryptValue, encryptValue, openUnderKey, removeTransitLayer, sealUnderKey, isSameValue, isSameVault } from '../utils/envelope.util.js';
import { generatePlatformOrgToken } from '../utils/tokenGenerator.util.js';
import { assertOrgTokenEntropy } from '../utils/tokenEntropy.util.js';
import { computeAdvisoryLockKey, lockValues, tryLockValues } from '../utils/advisoryLock.util.js';
import { split, combine } from 'shamir-secret-sharing';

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

/**
 * Vault KV custom_metadata key under which the migration task of EARLIER
 * versions of svc recorded the KV version it was about to overwrite. Only the
 * MigrationSweeperService still reads it, for the refs they left MIGRATING.
 */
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
  /**
   * The new token, when it is not the one the caller sent: generated, or that of
   * the unfinished change this call completed. The same call returns it again
   * until it has been used for the first time.
   */
  generatedToken?: string;
  /** Recovery shares of the new key, when the org has recovery shares. Any earlier ones are dead. Never stored. */
  newShares?: string[];
  /** What the caller has to do with the above. */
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
  /**
   * Since when the vault has a generated token that nobody has shown yet, or null.
   * Its answer may have been lost, and then the vault must not be locked: nobody
   * could unlock it any more. Any use of the token, like verify-token, ends it.
   */
  newTokenUnconfirmedSince: Date | null;
  /** What changes have replaced and Vault still has. */
  oldData: OldDataStatus;
}

/**
 * What still exists of before the last changes (svc-919-05): replaced and deleted
 * values, and KEK versions with which a database of before a key change can still
 * be opened by whoever has the token of then.
 */
export interface OldDataStatus extends OldValues {
  oldKeyUsable: boolean;
  /** When the last of it is due to be destroyed. In the past when Vault has failed since. Null when nothing is left. */
  destroyedBy: Date | null;
}

export interface RecoverOrgVaultResult {
  orgVaultId: string;
  organizationId: string;
  status: OrgVaultStatusENUM;
  kekVersion: number;
  /** The new token, when it is not the one the caller sent. See {@link RotateOrgVaultResult.generatedToken}. */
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

/** How many secrets are encrypted at the same time, and then stored in one transaction. */
const REWRAP_BATCH = 10;
/** The same at the end of a key change, which others wait for. */
const END_BATCH = 50;
/** With so few secrets left, the end of a key change does them itself. */
const LAST_SECRETS = 2 * END_BATCH;
/** How long the end of a key change may keep others from writing secrets before it lets them in again, not counting its last batch (svc-930-02). */
const END_HOLD_MS = 500;
/** How often, and how many times in all, the end of a key change looks again at a secret that an earlier version of svc is just writing. */
const BUSY_PAUSE_MS = 100;
const BUSY_ATTEMPTS = 300;
const MIGRATE_BATCH = 10;
/**
 * How many wrong keys may be tried for a lost answer (svc-921-02), within the
 * window of the lockout. It has a count of its own, because a wrong token at
 * verify-token must not take the answer away; and a higher one, because the
 * answer is gone for good after ten minutes.
 */
const MAX_LOST_ANSWER_GUESSES = 20;
/** How long a request that destroys old data works on it; the sweep does the rest. */
const DESTROY_NOW_MS = 20_000;
/** How many unreadable secrets a message names. The body has all. */
const NAMED_SECRETS = 10;
/** How often a read starts again because the row it was based on has changed meanwhile. */
const MAX_READ_ATTEMPTS = 5;

/**
 * A change of the organization's key in progress. It owns both keys: they are
 * not in any cache, and are zeroed by whoever began it, after all work with
 * them has settled (svc-074-02, svc-076-01, svc-077-02).
 */
interface KeyChange {
  orgVault: OrganizationVault;
  kOld: Buffer;
  kNew: Buffer;
  newToken: string;
  toKekVersion: number;
  /** Proves on every write that the change in progress is still this one. */
  pendingCanary: string;
  /** Whoever began it. Undefined when an earlier version of svc did. */
  begunBy: ReturnTo | undefined;
}

interface UnreadableSecret {
  secretRefId: string;
  name: string;
  isActive: boolean;
}

/** What an org asked for when its key change is of another kind. */
type KeyChangeReason = 'commit' | 'resume-completed' | 'recovery-initiated' | undefined;

interface VaultForRun {
  orgVault: OrganizationVault | null;
  locked: boolean;
}

/** A read that failed. `audit` is recorded only when the read is not tried again. */
class ReadFailure extends Error {
  constructor(
    readonly reason: Error,
    readonly audit?: Partial<SecretAccessLog>,
  ) {
    super(reason.message, { cause: reason });
  }
}

/** Who reads the secrets of a run: a worker of ours, or an on-prem agent, which gets the values themselves. */
export interface SecretReader {
  boundOrganizationId?: string | null;
  agent?: { agentId: string; ipAddress: string };
}

const actorOf = ({ agent }: SecretReader, runId: string): Partial<SecretAccessLog> =>
  agent ? { actorType: SecretAccessActorTypeENUM.AGENT, actorId: agent.agentId, flowRunId: runId, ...(agent.ipAddress ? { ipAddress: agent.ipAddress } : {}) } : { actorType: SecretAccessActorTypeENUM.WORKER, actorId: runId };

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
    private readonly handovers: VaultHandoverService,
    private readonly values: SecretValuePurgeService,
    private readonly keks: KekRetirementService,
    private readonly operations: VaultOperationService,
    private readonly oldPaths: OldSecretPathService,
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

  /** {@link verifyTokenOrThrow} for the token in use. Whoever shows it has it, so it is never returned to anybody again (ruling D52). */
  private async proveCurrentToken(orgVault: OrganizationVault, token: string, onMismatch: () => never): Promise<Buffer> {
    const { organizationId, kekVersion } = orgVault;
    const key = this.verifyTokenOrThrow(organizationId, token, this.assertCryptoField(orgVault.canaryCiphertext, 'VAULT_CANARY_MISSING'), orgVault.canaryExpected, onMismatch);
    try {
      await this.handovers.tokenShown(organizationId, kekVersion);
    } catch (err) {
      key.fill(0);
      throw err;
    }
    return key;
  }

  /**
   * Initialize an org vault: create the Transit key, derive K_derived from the
   * supplied (or generated) T_org, encrypt the canary, and optionally split
   * T_org into Shamir recovery shares.
   * Spec §4.3.
   *
   * `retryKey` is a random key of the caller. If the answer is lost, the same
   * person with the same key gets the token again, and shares that work, for ten
   * minutes and until somebody has shown the token (web-910-02, as after rotate).
   */
  async initialize(orgId: string, dto: InitOrgVaultDTO, userId: string, retryKey?: string): Promise<InitOrgVaultResult> {
    const kRetry = retryKey === undefined ? undefined : deriveKDerived(`initialize:${retryKey}`, orgId);
    try {
      return await this.initializeOnce(orgId, dto, userId, kRetry);
    } finally {
      kRetry?.fill(0);
    }
  }

  /** The answer of an initialize whose own answer was lost, to the same person with the same key (web-910-02). */
  private async initializedAlready(orgId: string, dto: InitOrgVaultDTO, userId: string, kRetry: Buffer | undefined): Promise<InitOrgVaultResult | undefined> {
    if (!kRetry) return undefined;
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    const done = orgVault && (await this.lostResult(orgVault, kRetry, [`init:${userId}`, `init-own:${userId}`], this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_INIT)));
    if (!done) return undefined;
    try {
      const shares = await this.splitKey(done.kNew, await this.shareRows(orgId));
      return this.initResult(orgVault, done.newToken === dto.orgToken ? undefined : done.newToken, shares);
    } finally {
      done.kNew.fill(0);
    }
  }

  private initResult(orgVault: OrganizationVault, generatedToken: string | undefined, shares: string[]): InitOrgVaultResult {
    return {
      orgVaultId: orgVault.orgVaultId,
      organizationId: orgVault.organizationId,
      status: orgVault.status,
      kekVersion: orgVault.kekVersion,
      sharesGenerated: shares.length,
      generatedToken,
      recoveryShares: shares.length > 0 ? shares : undefined,
      warning: shares.length > 0 ? undefined : 'No recovery shares configured. Loss of the org vault token cannot be recovered. Consider re-initializing with recovery shares.',
    };
  }

  private async initializeOnce(orgId: string, dto: InitOrgVaultDTO, userId: string, kRetry: Buffer | undefined): Promise<InitOrgVaultResult> {
    // Step 1 — Verify no existing ACTIVE/LOCKED/STRANDED vault for this org.
    // STRANDED rows MUST be cleared via the operator runbook before re-init;
    // silently overwriting would orphan PHASE2 secret_refs without a paper
    // trail (and would conflict with the org_id unique constraint anyway).
    const existing = await this.orgVaultRead.findOne({ where: { organizationId: orgId } });
    this.assertNotStranded(existing);
    if (existing && (existing.status === OrgVaultStatusENUM.ACTIVE || existing.status === OrgVaultStatusENUM.LOCKED)) {
      const again = await this.initializedAlready(orgId, dto, userId, kRetry);
      if (again) return again;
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

    const lostAnswer = kRetry && { fromCanaryCiphertext: buildCanary(kRetry, canaryExpected), sealedToken: await sealUnderKey(this.vaultClient, transitKeyName, Buffer.from(orgToken, 'utf8'), kRetry) };

    // Step 8 — The vault row, the share metadata (NO share material) and the
    // audit entry, all or nothing: an org whose vault exists but whose caller got
    // an error would not have its token. autoUnsealEnabled is set explicitly (not
    // left to the DB DEFAULT TRUE) so the returned entity reflects the real value.
    let saved: OrganizationVault;
    try {
      saved = await this.dataSource.transaction(async (em) => {
        const row = await em.save(OrganizationVault, {
          organizationId: orgId,
          transitKeyName,
          kekVersion: 1,
          status: OrgVaultStatusENUM.ACTIVE,
          canaryCiphertext,
          canaryExpected,
          vaultEntityId: entityId,
          autoUnsealEnabled: true,
          ...(sealedKDerived != null ? { sealedKDerived, sealedKekVersion: 1, sealTransitKeyName } : {}),
        } as OrganizationVault);
        if (dto.recovery) await this.replaceShareRows(em, orgId, dto.recovery);
        if (lostAnswer) await this.handovers.recordInitialized(em, orgId, { kekVersion: 1, canaryCiphertext }, lostAnswer, generatedToken ? `init:${userId}` : `init-own:${userId}`);
        await em.save(SecretAccessLog, this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_INIT));
        return row;
      });
    } catch (err) {
      // Two at once: the other one has the vault, and its token is the one that counts.
      if (err instanceof QueryFailedError && (err as QueryFailedError & { code?: string }).code === '23505') {
        const again = await this.initializedAlready(orgId, dto, userId, kRetry);
        if (again) return again;
        throw new ConflictException(`Organization vault already exists for org "${orgId}"`);
      }
      throw err;
    }

    // Step 9 — Populate K_derived cache.
    this.kDerivedCache.put(orgId, 1, kDerived);
    kDerived.fill(0);

    return this.initResult(saved, generatedToken, shareStrings ?? []);
  }

  /**
   * Rotate the org token in one call: a new K_derived, and every SecretRef
   * re-encrypted under it. Spec §4.4.
   *
   * Every way to change the key (this, preview + commit, resume, recover) is
   * the same operation: {@link beginKeyChange} records it, {@link completeKeyChange}
   * carries it out. If it stops anywhere in between, every secret stays
   * readable, and the holder of the current token, the new token or the
   * recovery shares of either finishes it, on any instance. This call repeated
   * with the same `currentToken` does that too.
   */
  async rotate(orgId: string, dto: RotateOrgVaultDTO, userId: string): Promise<RotateOrgVaultResult> {
    // Serialize under the per-org EXCLUSIVE advisory lock, pinned to a single
    // session (SVC-BUG-143). Contention → 409.
    return this.withExclusiveRotationLock(orgId, async () => {
      // The answer of the call that did it was lost: give it again. Before anything
      // that can refuse this call: if the vault was locked meanwhile (svc-919-04),
      // or the organization locked out (svc-921-02), nobody could ever unlock it
      // without that answer.
      const stored = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(stored);
      const again = stored && (await this.answerAgain(stored, dto.currentToken, dto.newToken, userId));
      if (again) return again;
      const orgVault = this.assertActive(orgId, stored);

      const kOld = await this.proveCurrentToken(orgVault, dto.currentToken, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });
      const change = await this.beginKeyChange(orgVault, kOld, dto.newToken, 'token');
      const { rotatedAt, toSave } = await this.completeForCaller(change, userId, dto.newToken, { label: 'rotate', returnTo: 'token' });
      return { orgVaultId: orgVault.orgVaultId, organizationId: orgId, kekVersion: change.toKekVersion, rotatedAt, ...toSave };
    });
  }

  /**
   * Phase 1 of the two-phase Rotate (bug #34 + #36): record the change and
   * return the new token and new recovery shares, so that the user saves them
   * BEFORE anything is encrypted with them. Nothing else is changed until
   * {@link rotateCommit}; the current token and shares stay valid, and
   * {@link cancelRotation} gives the change up.
   *
   * Calling it again replaces the change by a new one, unless some secrets are
   * already under its key (a commit that failed): then the token of that change
   * is returned again, because replacing it would lose them (svc-077-05).
   */
  async rotatePreview(orgId: string, dto: RotatePreviewDTO, userId: string): Promise<RotatePreviewResult> {
    return this.withExclusiveRotationLock(orgId, async () => {
      const orgVault = await this.loadActiveVault(orgId);
      const kOld = await this.proveCurrentToken(orgVault, dto.currentToken, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });
      const change = await this.beginKeyChange(orgVault, kOld, dto.newToken, 'token');
      try {
        this.assertNotOfOthers(change, 'token', dto.newToken);
        const rows = await this.shareRows(orgId);
        const newShares = await this.splitKey(change.kNew, rows);

        // Distinct from the entry of the commit, so the timeline can tell "saw
        // new secrets" from "actually rewrapped".
        await this.secretAccessLogWrite.save(this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_ROTATE, { errorReason: 'preview' }));

        return {
          orgVaultId: orgVault.orgVaultId,
          organizationId: orgId,
          pendingKekVersion: change.toKekVersion,
          newToken: change.newToken,
          generatedToken: change.newToken !== dto.newToken,
          newShares,
          totalShares: rows[0]?.totalShares ?? 0,
          threshold: rows[0]?.threshold ?? 0,
          holderHints: rows.map((r) => r.holderHint ?? ''),
          warning:
            newShares.length > 0
              ? 'Save the new token AND every new share before clicking Commit — they cannot be retrieved again. The previous recovery shares stay valid until commit succeeds.'
              : 'Save the new token before clicking Commit — it cannot be retrieved again. No recovery shares are configured for this org.',
        };
      } finally {
        this.zeroKeys(change);
      }
    });
  }

  /**
   * Give up a change of the key that was begun but has not touched any secret,
   * like a preview whose new token was not saved (svc-077-08). With secrets
   * under the new key already, the change can only be completed: 409.
   */
  async cancelRotation(orgId: string, dto: CancelRotationDTO, userId: string): Promise<{ status: OrgVaultStatusENUM; kekVersion: number }> {
    return this.withExclusiveRotationLock(orgId, async () => {
      const orgVault = await this.loadActiveVault(orgId);
      if (orgVault.pendingKekVersion == null) throw new ConflictException('NO_ROTATION_IN_PROGRESS');
      const kOld = await this.proveCurrentToken(orgVault, dto.currentToken, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });
      kOld.fill(0);

      await this.dataSource.transaction(async (em) => {
        await this.lockUntouchedVault(em, orgVault);
        await em.update(OrganizationVault, { organizationId: orgId }, { pendingCanaryCiphertext: () => 'NULL', pendingKekVersion: () => 'NULL' });
        await this.handovers.discard(em, orgId);
        await em.save(SecretAccessLog, this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_ROTATE, { errorReason: 'cancelled' }));
      });
      return { status: orgVault.status, kekVersion: orgVault.kekVersion };
    });
  }

  /**
   * Phase 2 of the two-phase Rotate (bug #34 + #36). Requires BOTH tokens, which
   * proves that the user has saved the new one, and completes the change in the
   * background. Call it again, or `/resume-rotation`, if it fails.
   */
  async rotateCommit(orgId: string, dto: RotateCommitDTO, userId: string): Promise<RotateCommitAcceptedResult> {
    // On the happy path the ownership of the lock TRANSFERS to the
    // fire-and-forget runRotationTask, whose finally releases it; the error
    // paths below release it themselves.
    const lock = await this.acquireExclusiveRotationLock(orgId);
    let releaseLockOnError = true;
    try {
      // SVC-BUG-009: from the WRITER, to see what rotatePreview just wrote.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.pendingKekVersion == null) throw new ConflictException('NO_ROTATION_IN_PROGRESS');
      const kOld = await this.proveCurrentToken(orgVault, dto.currentToken, () => {
        throw new UnprocessableEntityException('TOKEN_INVALID');
      });
      const change = this.continueKeyChange(orgVault, kOld, this.verifyNewToken(orgVault, dto.newToken), await this.recordedChange(orgVault));

      const operationId = crypto.randomUUID();
      await this.operations.start(orgId, operationId, 'rotation');
      releaseLockOnError = false;
      this.runRotationTask(change, userId, operationId, lock).catch((err: unknown) => {
        this.logger.error('runRotationTask escaped error', { orgId, operationId, err });
      });
      return { operationId };
    } finally {
      if (releaseLockOnError) await lock.release();
    }
  }

  /**
   * The background part of `rotateCommit()`. Progress is published through
   * VaultEventBusService so SSE subscribers can follow it.
   */
  private async runRotationTask(change: KeyChange, userId: string, operationId: string, lock: ExclusiveRotationLockHandle): Promise<void> {
    const orgId = change.orgVault.organizationId;
    const startMs = Date.now();
    const progress = { rewrapped: 0, total: 0 };
    try {
      progress.total = await this.secretRefWrite.count({ where: this.refsBelow(orgId, change.toKekVersion) });
      this.vaultEventBus.publish(orgId, 'rotation.started', { operationId, total: progress.total });
      await this.completeKeyChange(change, userId, {
        label: 'commit',
        reason: 'commit',
        onProgress: (rewrapped) => {
          progress.rewrapped = rewrapped;
          // Secrets written during the change are done again.
          progress.total = Math.max(progress.total, rewrapped);
          this.vaultEventBus.publish(orgId, 'rotation.progress', { operationId, ...progress });
        },
      });
      // Metadata only — NO share material on the SSE event (PATTERN-NOLOG-SECRET).
      const [shares] = await this.shareRows(orgId).catch(() => []);
      await this.operations.end(orgId, operationId, { done: progress.rewrapped, total: progress.total });
      this.vaultEventBus.publish(orgId, 'rotation.completed', {
        operationId,
        ...progress,
        durationMs: Date.now() - startMs,
        ...(shares ? { threshold: shares.threshold, totalShares: shares.totalShares } : {}),
      });
    } catch (err) {
      this.logger.error(`vault rotation ${operationId} of org ${orgId} failed: ${err instanceof Error ? err.message : String(err)}`);
      await this.operations.end(orgId, operationId, { done: progress.rewrapped, total: progress.total }, vaultOperationError(err));
      this.vaultEventBus.publish(orgId, 'rotation.failed', { operationId, ...progress, error: err instanceof Error ? err.message : 'unknown' });
    } finally {
      this.zeroKeys(change);
      await lock.release();
    }
  }

  /**
   * Complete a change of the key that was interrupted. Spec §4.4.1. One of the
   * two tokens is enough: the record of the change gives the other key to the
   * holder of either (VaultHandoverService).
   */
  async resumeRotation(orgId: string, dto: ResumeRotateOrgVaultDTO, userId: string): Promise<RotateOrgVaultResult> {
    if (!dto.currentToken && !dto.newToken) throw new BadRequestException('Send currentToken, newToken or both');
    return this.withExclusiveRotationLock(orgId, async () => {
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.pendingKekVersion == null) {
        // This call has done it already, and its answer was lost (svc-942-01).
        const again = orgVault && dto.currentToken ? await this.answerAgain(orgVault, dto.currentToken, dto.newToken, userId) : undefined;
        if (again) return again;
        throw new ConflictException('NO_ROTATION_IN_PROGRESS');
      }
      const handover = await this.recordedChange(orgVault);

      let kOld = dto.currentToken
        ? await this.proveCurrentToken(orgVault, dto.currentToken, () => {
            throw new UnprocessableEntityException();
          })
        : undefined;
      let newToken = dto.newToken ? this.verifyNewToken(orgVault, dto.newToken) : undefined;
      if (newToken === undefined && kOld) {
        if (handover?.returnTo && handover.returnTo !== 'token') {
          kOld.fill(0);
          throw this.recoveryInProgress();
        }
        newToken = handover && (await this.handovers.openToken(orgVault, handover, kOld));
        if (newToken === undefined) throw this.needsNewToken();
      }
      if (!kOld && newToken !== undefined) {
        kOld = handover && (await this.handovers.openFromKey(orgVault, handover, deriveKDerived(newToken, orgId)));
        if (!kOld) throw new ConflictException({ code: 'ROTATION_NEEDS_CURRENT_TOKEN', message: 'This rotation can only be completed with the token that was in use when it began.' });
      }

      if (orgVault.status === OrgVaultStatusENUM.LOCKED) await this.unlock(orgVault, kOld!);
      const change = this.continueKeyChange(orgVault, kOld!, newToken!, handover);
      const { rotatedAt, toSave } = await this.completeForCaller(change, userId, dto.newToken, { label: 'resume', reason: 'resume-completed', returnTo: 'token' });
      return { orgVaultId: orgVault.orgVaultId, organizationId: orgId, kekVersion: change.toKekVersion, rotatedAt, ...toSave };
    });
  }

  /**
   * Verify that the supplied T_org decrypts the canary and cache K_derived
   * if valid. Returns { valid: true } on success, { valid: false } on mismatch
   * (never throws a 4xx on a wrong token — caller decides how to surface it),
   * and throws when Vault or Postgres fails.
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

      // Somebody has the token in use, so from now on it is not returned again (D52).
      await this.handovers.tokenShown(orgId, orgVault.kekVersion);

      // Success path — populate cache and clear the brute-force counter.
      this.unlockAttemptTracker.recordSuccess(orgId);

      // SVC-SEC-129: a successful verify on a LOCKED vault must return it to ACTIVE.
      const wasLocked = orgVault.status === OrgVaultStatusENUM.LOCKED;
      if (wasLocked) await this.unlock(orgVault, kDerived);
      // RES-X-4 spec §5.5 — a human just proved possession of T_org; write the
      // seal blob if absent/stale so the fleet converges without waiting for a
      // rotation. Best-effort — never fails verify-token over this.
      else await this.orgVaultUnseal.sealOpportunistically(orgId, kDerived, orgVault.kekVersion, orgVault);

      this.kDerivedCache.put(orgId, orgVault.kekVersion, kDerived);
      kDerived.fill(0);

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
      // org out of its own recovery flow. Nor a failure of Vault or Postgres.
      const isGuess = !(e instanceof ConflictException) && internalReason !== 'internal-error';
      if (isGuess) {
        this.unlockAttemptTracker.recordFailure(orgId);
      }
      await this.auditFailure(this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_VERIFY, { succeeded: false, errorReason: internalReason }));
      // SVC-BUG-004: re-throw STRANDED so the structured 409 (VAULT_STRANDED)
      // reaches the client instead of being collapsed into {valid:false} —
      // the wizard needs to tell "wrong token" (silent retry) apart from
      // "vault unusable, run the vault-dev-reinit runbook" (operator prompt).
      // The same goes for a failure that says nothing about the token.
      if (!isGuess) throw e;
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
        newTokenUnconfirmedSince: null,
        oldData: await this.oldData(orgId),
      };
    }
    const cacheState: 'cached' | 'locked' = this.kDerivedCache.has(orgId, orgVault.kekVersion) ? 'cached' : 'locked';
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
      newTokenUnconfirmedSince: await this.handovers.unconfirmedSince(orgId),
      oldData: await this.oldData(orgId),
    };
  }

  private async oldData(orgId: string): Promise<OldDataStatus> {
    const [old, oldKeyUntil] = await Promise.all([this.values.oldValues(orgId), this.keks.oldKeyUsableUntil(orgId)]);
    const due = [old.destroyedBy, oldKeyUntil].flatMap((d) => (d ? [d.getTime()] : []));
    return { ...old, oldKeyUsable: oldKeyUntil !== null, destroyedBy: due.length > 0 ? new Date(Math.max(...due)) : null };
  }

  /**
   * Destroy now what changes have replaced, instead of after the set time
   * (svc-919-05): because an old token or a value has leaked, or because no
   * plaintext may be left after a migration. Afterwards no backup and no replica
   * of before the last changes can be used any more. Returns what is left when
   * Vault fails or there is too much: that is due, and the sweep does it.
   */
  async destroyOldData(orgId: string, userId: string): Promise<OldDataStatus> {
    // What an earlier svc left is not on the list yet.
    const deadline = Date.now() + DESTROY_NOW_MS;
    await this.oldPaths.sweep(orgId, deadline);
    await this.dataSource.transaction(async (em) => {
      await this.values.stopKeeping(em, orgId);
      await this.keks.stopKeeping(em, orgId);
      await em.save(SecretAccessLog, this.vaultAudit(orgId, userId, SecretAccessActionENUM.DELETE, { errorReason: 'destroy-old-data' }));
    });
    await this.keks.sweep(orgId);
    await this.values.sweep(orgId, deadline);
    return this.oldData(orgId);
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
    if (dto.threshold > dto.totalShares) {
      throw new UnprocessableEntityException('threshold must be <= totalShares');
    }
    if (dto.holderHints != null && dto.holderHints.length !== dto.totalShares) {
      throw new UnprocessableEntityException('holderHints.length must equal totalShares');
    }

    // Not while the key changes: the shares would be of the key that is replaced.
    return this.withExclusiveRotationLock(orgId, async () => {
      // SVC-BUG-009: read from the WRITER — this is a mutation gate.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      if (!orgVault || !orgVault.canaryCiphertext) {
        throw new NotFoundException('No vault for this org');
      }
      this.assertNotStranded(orgVault);
      // Status code 423 surfaces as 409 ConflictException with body.
      if (orgVault.status === OrgVaultStatusENUM.LOCKED) {
        throw new ConflictException({ statusCode: 423, message: 'VAULT_LOCKED' });
      }
      if (orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
        throw new ConflictException(`Vault for org "${orgId}" is not ACTIVE (status: ${orgVault.status})`);
      }
      if (orgVault.pendingKekVersion != null) {
        throw new ConflictException('ROTATION_IN_PROGRESS');
      }

      // Behind the shared per-org brute-force lockout (P0.2): 429 if locked out
      // (before deriving), 403 on a canary mismatch.
      const kDerived = await this.proveCurrentToken(orgVault, dto.orgToken, () => {
        throw new ForbiddenException('TOKEN_INVALID');
      });
      try {
        // RES-X-4 spec §5.5 — T_org possession just proved; opportunistically
        // converge the seal blob. Best-effort — never fails this call over it.
        await this.orgVaultUnseal.sealOpportunistically(orgId, kDerived, orgVault.kekVersion, orgVault);

        const shares = await this.splitKey(kDerived, [dto]);
        await this.dataSource.transaction(async (em) => {
          await this.lockUntouchedVault(em, orgVault);
          await this.replaceShareRows(em, orgId, dto);
          await em.save(SecretAccessLog, this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_RECOVER, { errorReason: 'add-recovery-shares' }));
        });
        this.vaultEventBus.publish(orgId, 'shares.replaced', { threshold: dto.threshold, totalShares: dto.totalShares });
        // Delivered once; never stored server-side.
        return { shares, threshold: dto.threshold, totalShares: dto.totalShares };
      } finally {
        kDerived.fill(0);
      }
    });
  }

  /**
   * Recover the org vault using Shamir shares: reassemble K_derived, verify the
   * canary, and immediately change to a new token (spec §7.3).
   *
   * Repeating it with the same shares is always right (ruling D15): it finishes
   * what an earlier call began, with the token that call recorded, and if that
   * call was finished but its answer lost, it returns the token again, for ten
   * minutes (ruling D52).
   */
  async recover(orgId: string, dto: RecoverOrgVaultDTO, userId: string): Promise<RecoverOrgVaultResult> {
    // SECURITY (svc-21-F1): deliberately NOT gated on the per-org lockout: an
    // attacker who spams verify-token failures could lock the org out of its own
    // last-resort recovery path. Failures here DO count toward the shared
    // counter, so bad-share attempts accelerate the lockout of the token-verify
    // oracles; success resets it.
    if (dto.newToken) assertOrgTokenEntropy(dto.newToken);
    return this.withExclusiveRotationLock(orgId, async () => {
      // SVC-BUG-009: from the WRITER, and inside the lock.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      if (!orgVault || !orgVault.canaryCiphertext) {
        throw new NotFoundException('No vault for this org');
      }
      this.assertNotStranded(orgVault);

      let kShares: Buffer;
      try {
        kShares = Buffer.from(await combine(dto.shares.map((s) => new Uint8Array(Buffer.from(s, 'base64')))));
      } catch {
        return await this.refuseShares(orgId, userId, 'sss-combine-failed', 'SSS_COMBINE_FAILED');
      }

      // Whose shares are they?
      const handover = orgVault.pendingKekVersion == null ? undefined : await this.recordedChange(orgVault);
      const ofPendingKey = orgVault.pendingCanaryCiphertext != null && verifyCanary(orgVault.pendingCanaryCiphertext, orgVault.canaryExpected, kShares);
      const ofCurrentKey = !ofPendingKey && verifyCanary(orgVault.canaryCiphertext, orgVault.canaryExpected, kShares);
      const returnTo = returnToShares(dto.shares);
      const done = ofPendingKey || ofCurrentKey ? undefined : await this.lostResult(orgVault, kShares, [returnTo, 'token'], this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_RECOVER));
      if (!ofPendingKey && !ofCurrentKey && !done) {
        return this.refuseShares(orgId, userId, 'canary-mismatch', 'CANARY_MISMATCH');
      }
      let kOld: Buffer | undefined;
      if (ofPendingKey) {
        // The shares of a preview whose commit did not finish.
        kOld = handover && (await this.handovers.openFromKey(orgVault, handover, kShares));
        if (!kOld) throw new ConflictException({ code: 'ROTATION_NEEDS_CURRENT_TOKEN', message: 'This rotation can only be completed with the token or the recovery shares that were in use when it began.' });
      }
      this.unlockAttemptTracker.recordSuccess(orgId);
      if (!done) await this.handovers.sharesShown(orgId, orgVault.kekVersion);

      // Enough shares are as good as the org token (D14), so they unlock too.
      // Here rather than at the end: a key is only changed in an ACTIVE vault.
      // The seal of the current key comes before the change (RES-X-4 spec §5.5):
      // if that stops, the org can still be auto-unsealed at its current version.
      const kCurrent = done?.kNew ?? kOld ?? kShares;
      if (orgVault.status === OrgVaultStatusENUM.LOCKED) await this.unlock(orgVault, kCurrent);
      else await this.orgVaultUnseal.sealOpportunistically(orgId, kCurrent, orgVault.kekVersion, orgVault);
      if (!done) await this.secretAccessLogWrite.save(this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_RECOVER));

      const result = { orgVaultId: orgVault.orgVaultId, organizationId: orgId, status: OrgVaultStatusENUM.ACTIVE };
      if (done) return { ...result, kekVersion: orgVault.kekVersion, ...(await this.secretsToSave(orgId, done.kNew, done.newToken, dto.newToken)) };

      kOld ??= kShares;
      const change = await this.beginKeyChange(orgVault, kOld, dto.newToken, returnTo, ofPendingKey);
      try {
        const { toSave } = await this.completeForCaller(change, userId, dto.newToken, { label: 'recover-rewrap', reason: 'recovery-initiated', returnTo });
        return { ...result, kekVersion: change.toKekVersion, ...toSave };
      } catch (err) {
        this.vaultEventBus.publish(orgId, 'rotation.failed', {
          operationId: `recover-${orgId}`,
          error: err instanceof Error ? err.message : 'unknown',
          hint: 'Re-invoke /recover with the same Shamir shares to complete it.',
        });
        throw err;
      }
    });
  }

  private async refuseShares(orgId: string, userId: string, errorReason: string, message: string): Promise<never> {
    this.unlockAttemptTracker.recordFailure(orgId);
    await this.secretAccessLogWrite.save(this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_RECOVER, { succeeded: false, errorReason }));
    throw new UnprocessableEntityException(message);
  }

  /**
   * Migrate all PHASE1 SecretRefs for the org to PHASE2: every plaintext value
   * is encrypted under a DEK of its own, and that under K_derived and the org
   * Transit key. Spec §4.8 + §8.3.
   *
   * One secret at a time goes from the one state to the other in one database
   * transaction. The encrypted value is written to a new Vault path before it,
   * and the plaintext is destroyed some time after it, like every value that was
   * replaced ({@link destroyOldData}), so there is no state in between, and
   * nothing to roll back when something fails (svc-076-03, svc-077-03).
   */
  async migrate(orgId: string, userId: string): Promise<MigrateAcceptedResult> {
    // One migration, or key change, at a time. The happy path TRANSFERS the lock
    // to runMigrationTask, whose finally releases it.
    const lock = await this.acquireExclusiveRotationLock(orgId);
    let releaseLockOnError = true;
    try {
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      this.assertNotStranded(orgVault);
      if (!orgVault || orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
        throw new ConflictException('Org vault must be ACTIVE before migration');
      }
      const kDerived = await this.orgVaultUnseal.ensureUnsealed(orgId, orgVault.kekVersion);
      if (!kDerived) {
        throw new ConflictException('VAULT_LOCKED — call /verify-token first');
      }

      const operationId = crypto.randomUUID();
      await this.operations.start(orgId, operationId, 'migration');
      releaseLockOnError = false;
      this.runMigrationTask(orgVault, kDerived, userId, operationId, lock).catch((err: unknown) => {
        this.logger.error('runMigrationTask escaped error', { orgId, operationId, err });
      });
      return { operationId };
    } finally {
      if (releaseLockOnError) await lock.release();
    }
  }

  private async runMigrationTask(orgVault: OrganizationVault, kDerived: Buffer, userId: string, operationId: string, lock: ExclusiveRotationLockHandle): Promise<void> {
    const orgId = orgVault.organizationId;
    const startedAt = Date.now();
    // Everything that can throw is inside the try: the finally releases the
    // TRANSFERRED lock, and a leaked one blocks every later key change.
    let total = 0;
    let migrated = 0;
    let failed = 0;
    try {
      const refs = await this.secretRefWrite.find({ where: { organizationId: orgId, migrationState: SecretRefMigrationStateENUM.PHASE1 } });
      total = refs.length;
      this.vaultEventBus.publish(orgId, 'migration.started', { operationId, total });

      for (const batch of this.chunks(refs, MIGRATE_BATCH)) {
        await Promise.all(
          batch.map(async (ref) => {
            try {
              if (await this.migrateOne(orgVault, ref, kDerived, userId)) migrated++;
            } catch (err) {
              failed++;
              await this.auditFailure(this.vaultAudit(orgId, userId, SecretAccessActionENUM.MIGRATION_WRAP, { secretRefId: ref.secretRefId, succeeded: false, errorReason: err instanceof Error ? err.message : 'unknown' }));
            }
          }),
        );
        this.vaultEventBus.publish(orgId, 'migration.progress', { operationId, migrated, total });
      }
      const incomplete = failed > 0 ? { code: 'MIGRATION_INCOMPLETE', message: `${failed} of ${total} secrets could not be encrypted. They are unchanged and can still be used; repeat this.` } : undefined;
      await this.operations.end(orgId, operationId, { done: migrated, failed, total }, incomplete);
      this.vaultEventBus.publish(orgId, 'migration.completed', { operationId, migrated, failed, total, durationMs: Date.now() - startedAt });
    } catch (err) {
      this.logger.error(`vault migration ${operationId} of org ${orgId} failed: ${err instanceof Error ? err.message : String(err)}`);
      await this.operations.end(orgId, operationId, { done: migrated, failed, total }, vaultOperationError(err));
      this.vaultEventBus.publish(orgId, 'migration.failed', { operationId, migrated, total, error: err instanceof Error ? err.message : 'unknown' });
    } finally {
      kDerived.fill(0);
      await lock.release();
    }
  }

  /** False when the secret has got a new value or was deleted meanwhile: then there is nothing to do any more. */
  private async migrateOne(orgVault: OrganizationVault, ref: SecretRef, kDerived: Buffer, userId: string): Promise<boolean> {
    const vaultPath = await this.values.reserve(ref.organizationId);
    let migrated = false;
    try {
      migrated = await this.migrateTo(vaultPath, orgVault, ref, kDerived, userId);
      return migrated;
    } finally {
      if (!migrated) await this.values.abandon(ref.organizationId, [vaultPath]);
    }
  }

  private async migrateTo(vaultPath: string, orgVault: OrganizationVault, ref: SecretRef, kDerived: Buffer, userId: string): Promise<boolean> {
    const { organizationId, secretRefId, vaultPath: plaintextPath } = ref;
    const { value, version } = await this.vaultClient.kvReadVersion(plaintextPath);
    const dek = crypto.randomBytes(32);
    let wrappedDek: string;
    try {
      wrappedDek = await sealUnderKey(this.vaultClient, orgVault.transitKeyName, dek, kDerived);
      await this.vaultClient.kvWriteVersion(vaultPath, encryptValue(value, dek));
    } finally {
      dek.fill(0);
    }
    // The plaintext is given up below, so prove first that what replaces it can
    // be read, from what is stored and in the way a reader does it.
    const opened = openUnderKey(await removeTransitLayer(this.vaultClient, orgVault.transitKeyName, wrappedDek, await decryptToken(this.vaultClient, organizationId)), kDerived);
    try {
      if (decryptValue((await this.vaultClient.kvReadVersion(vaultPath)).value, opened) !== value) throw new Error('the encrypted value does not read back');
    } finally {
      opened.fill(0);
    }

    // An earlier version of svc stores a new plaintext at the same path, and the database does not see it (svc-925-07).
    if ((await this.vaultClient.kvCurrentVersion(plaintextPath)) !== version) throw new Error('the secret got a new value meanwhile');

    return this.dataSource.transaction(async (em) => {
      const now = await em.findOne(OrganizationVault, { where: { organizationId }, lock: { mode: 'pessimistic_read' } });
      if (now?.status !== OrgVaultStatusENUM.ACTIVE || now.kekVersion !== orgVault.kekVersion) throw new Error('VAULT_CHANGED_DURING_MIGRATION');
      await lockValues(em, [secretRefId]);
      await this.values.allowMove(em, organizationId);
      const { affected } = await em.update(
        SecretRef,
        { secretRefId, organizationId, migrationState: SecretRefMigrationStateENUM.PHASE1, vaultPath: plaintextPath },
        { migrationState: SecretRefMigrationStateENUM.PHASE2, vaultPath, wrappedDek, kekVersion: orgVault.kekVersion },
      );
      if (!affected) return false;
      if (!(await this.values.claim(em, organizationId, vaultPath))) throw new Error('the new path was destroyed before it was used');
      await this.values.discard(em, organizationId, plaintextPath, true);
      await em.save(SecretAccessLog, this.vaultAudit(organizationId, userId, SecretAccessActionENUM.MIGRATION_WRAP, { secretRefId }));
      return true;
    });
  }

  /**
   * Internal endpoint used by the runner to resolve SecretRef plaintext values
   * for a specific run. K_derived must be in cache (vault must be unlocked) or
   * the call fails with 503 VAULT_LOCKED.
   * Spec §5.2 + §5.3 (Phase 1 fallback) + §5.5 (runner-org binding).
   */
  async resolveSecretsForRun(runId: string, secretRefIds: string[], runner: SecretReader): Promise<{ secrets: Record<string, string> }> {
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
    //
    // SVC-SEC-129: FAIL CLOSED on a LOCKED vault. Before this, resolveSecretsForRun
    // consulted only the per-pod K_derived cache (PHASE2) or nothing at all (PHASE1
    // reads plaintext straight from Vault KV) — so after a platform admin locked a
    // compromised org, pods with a still-warm cache kept decrypting AND every PHASE1
    // ref resolved everywhere, making the lock advisory for the precise incident it
    // exists for. Reject here, before any decrypt or plaintext KV read. (A null
    // orgVault is a Phase-1-only org with no vault row — legitimately resolvable.)
    // D14: a run that was in progress when the vault was locked may finish.
    const vault = await this.vaultForRun(orgId, runId, runner);
    if (!vault) {
      await this.appendAuditLog({
        organizationId: orgId,
        ...actorOf(runner, runId),
        action: SecretAccessActionENUM.KEK_VERIFY,
        source: SecretAccessSourceENUM.SVC,
        succeeded: false,
        errorReason: 'vault-locked-on-resolve',
      });
      throw new ServiceUnavailableException('VAULT_LOCKED');
    }

    // From the writer: what a new value has replaced still exists for some time, so a
    // lagging replica would not fail but return the old value (svc-919-05).
    const refs = secretRefIds.length > 0 ? await this.secretRefWrite.find({ where: { secretRefId: In(secretRefIds), organizationId: orgId } }) : [];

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

    // Pre-pass: assert no per-ref org-mismatch.
    for (const ref of refs) {
      if (ref.organizationId !== orgId) {
        throw new ForbiddenException('SecretRef does not belong to the run organization');
      }
    }

    // A flow saved before that was refused, or whose secret has become the token of a connection since (svc-944-05).
    if ((await notForFlows(this.dataSource, orgId, requestedIds)).size > 0) throw new SecretReservedException();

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
        secrets[ref.secretRefId] = await this.resolveOneRef(ref, orgId, runId, vault, runner);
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

  /** The vault row as it is now, or undefined when it is locked and the run may not read (D14). */
  private async vaultForRun(orgId: string, runId: string, reader: SecretReader): Promise<VaultForRun | undefined> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
      const locked = orgVault?.status === OrgVaultStatusENUM.LOCKED;
      // An agent gets nothing after a lock (D16): what it was sent before that is what it has.
      if (!locked || (!reader.agent && (await this.vaultLock.mayStillRead(orgId, runId)))) return { orgVault, locked };
      // An unlock takes the permission away too, because it is not needed any more: look once more.
    }
    return undefined;
  }

  /**
   * Resolve ONE SecretRef to its plaintext, with one audit row. The row may be
   * old, because the secret got a new value, or its key was changed, since it was
   * read. Then what it points to is gone, and it is
   * read again from the writer (svc-100-02). The same goes for the vault row: a
   * key change or a lock that has ended since takes the way to the key with it.
   */
  private async resolveOneRef(ref: SecretRef, orgId: string, runId: string, vault: VaultForRun, reader: SecretReader): Promise<string> {
    let ctx = vault;
    const audit = (entry: Partial<SecretAccessLog>) => this.appendAuditLog({ organizationId: orgId, ...actorOf(reader, runId), source: SecretAccessSourceENUM.SVC, secretRefId: ref.secretRefId, ...entry });
    let row = ref;
    for (let attempt = 1; ; attempt++) {
      const action = row.migrationState === SecretRefMigrationStateENUM.PHASE1 ? SecretAccessActionENUM.PHASE1_FALLBACK : SecretAccessActionENUM.DEK_UNWRAP;
      // A cached value short-circuits the whole Vault chain. A cache HIT still
      // writes its audit row: the row records that this run READ this secret,
      // which is true either way, and an access log with holes is worse than one
      // with a cheap hit in it. Under a lock nothing may be left in memory for
      // others, so neither this cache nor the key cache is used.
      const cached = ctx.locked ? undefined : this.resolvedSecretCache.get(orgId, row.secretRefId, row.vaultPath);
      if (cached !== undefined) {
        await audit({ action, succeeded: true, errorReason: 'cache-hit' });
        return cached;
      }
      try {
        const value = await this.readRef(row, orgId, ctx);
        await audit({ action, succeeded: true });
        if (!ctx.locked) this.resolvedSecretCache.set(orgId, row.secretRefId, row.vaultPath, value);
        return value;
      } catch (err) {
        if (!(err instanceof ReadFailure)) throw err;
        const again = attempt < MAX_READ_ATTEMPTS;
        const freshVault = again ? await this.vaultForRun(orgId, runId, reader) : undefined;
        const fresh = freshVault ? await this.secretRefWrite.findOne({ where: { secretRefId: row.secretRefId, organizationId: orgId } }) : null;
        if (!fresh || !freshVault || (isSameValue(fresh, row) && isSameVault(freshVault.orgVault, ctx.orgVault))) {
          if (err.audit) await audit({ succeeded: false, ...err.audit });
          throw err.reason;
        }
        row = fresh;
        ctx = freshVault;
      }
    }
  }

  /** One attempt of {@link resolveOneRef}, from the row as it was read. */
  private async readRef(ref: SecretRef, orgId: string, { orgVault, locked }: VaultForRun): Promise<string> {
    // Left in the middle of its migration by an earlier version of svc: its path
    // may hold plaintext or ciphertext. The sweeper sorts it out.
    if (ref.migrationState === SecretRefMigrationStateENUM.MIGRATING) {
      throw new ReadFailure(new ServiceUnavailableException('MIGRATION_IN_PROGRESS'));
    }
    if (ref.migrationState === SecretRefMigrationStateENUM.PHASE1) {
      return this.readStoredValue(ref, SecretAccessActionENUM.PHASE1_FALLBACK, (err) => err);
    }

    const refKekVersion = this.assertCryptoField(ref.kekVersion, 'SECRETREF_KEK_VERSION_MISSING');
    const transitKeyName = this.assertCryptoField(orgVault, 'VAULT_ROW_MISSING').transitKeyName;
    const wrappedDek = this.assertCryptoField(ref.wrappedDek, 'SECRETREF_WRAPPED_DEK_MISSING');
    // RES-X-4 spec §5.3: a cold-pod cache miss tries the Transit-sealed blob
    // BEFORE giving up. ensureUnsealed is single-flighted (safe under this
    // method's bounded-concurrency fan-out) and returns undefined on ANY refusal
    // or failure. The key is this call's own copy.
    const kDerived = locked ? await this.vaultLock.keyForRunInProgress(orgVault!, refKekVersion) : await this.orgVaultUnseal.ensureUnsealed(orgId, refKekVersion);
    if (!kDerived) {
      throw new ReadFailure(new ServiceUnavailableException('VAULT_LOCKED'), { action: SecretAccessActionENUM.KEK_VERIFY, errorReason: 'cache-miss-on-resolve' });
    }

    let dek: Buffer | undefined;
    try {
      let inner: Buffer;
      try {
        inner = await removeTransitLayer(this.vaultClient, transitKeyName, wrappedDek, await decryptToken(this.vaultClient, orgId));
      } catch (err) {
        // RES-SVC-13: log the original error and attach it as `cause`; the
        // caller-facing 503 is the right answer for the common case.
        this.logger.error(`resolveSecretsForRun: transit decrypt failed for secretRef ${ref.secretRefId} org=${orgId}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
        throw new ReadFailure(new ServiceUnavailableException('VAULT_UNREACHABLE', { cause: err }));
      }
      dek = this.readable(() => openUnderKey(inner, kDerived));
      const openedDek = dek;
      const stored = await this.readStoredValue(ref, SecretAccessActionENUM.DEK_UNWRAP, () => new ServiceUnavailableException('VAULT_UNREACHABLE'));
      return this.readable(() => decryptValue(stored, openedDek));
    } finally {
      // On success AND error: every copy of key material this call made.
      dek?.fill(0);
      kDerived.fill(0);
    }
  }

  private readable<T>(decrypt: () => T): T {
    try {
      return decrypt();
    } catch (err) {
      throw new ReadFailure(err as Error);
    }
  }

  private async readStoredValue(ref: SecretRef, action: SecretAccessActionENUM, unavailable: (err: Error) => Error): Promise<string> {
    try {
      return (await this.vaultClient.kvReadVersion(ref.vaultPath)).value;
    } catch (err) {
      if (!(err instanceof NotFoundException)) throw new ReadFailure(unavailable(err as Error));
      // SECURITY (audit 2026-05-21 svc-Vuln-5): do not include vaultPath (or any
      // other storage-topology field) in the thrown body. The global exception
      // filter spreads HttpException bodies into the 422 response.
      const body = { code: 'SECRET_VALUE_MISSING', message: `SecretRef ${ref.secretRefId} has no backing value in Vault`, secretRefId: ref.secretRefId };
      throw new ReadFailure(new UnprocessableEntityException(body), { action, errorReason: 'vault-path-missing' });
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

  // ---- Changing the key ------------------------------------------------------
  //
  // The state is in Postgres, in three places, and every step below is one
  // transaction that finds them as the step before left them or does nothing:
  //
  //  - the vault row: `kekVersion` and `canaryCiphertext` are the key in use,
  //    `pendingKekVersion` and `pendingCanaryCiphertext` the one it is changing to;
  //  - the handover: how the holder of either key gets the other one;
  //  - each secret: `kekVersion` says under which of the two keys it is.
  //
  // The vault row is also the lock. Whoever writes a secret holds it FOR SHARE
  // and has checked the version; whoever begins, ends or cancels a change holds
  // it FOR UPDATE. The advisory lock on top only spares a second caller the work:
  // nothing depends on it, because it is lost with its database session while
  // the process goes on.
  //
  // Transit is always ahead of Postgres, which is harmless: a version that
  // nothing refers to costs nothing. The versions before are retired only after
  // the last secret has left them.

  /** The vault for an operation of an ACTIVE org, from the WRITER (SVC-BUG-009). */
  private async loadActiveVault(orgId: string): Promise<OrganizationVault> {
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId: orgId } });
    this.assertNotStranded(orgVault);
    return this.assertActive(orgId, orgVault);
  }

  private assertActive(orgId: string, orgVault: OrganizationVault | null): OrganizationVault {
    if (!orgVault || orgVault.status !== OrgVaultStatusENUM.ACTIVE) {
      throw new ConflictException(`Vault for org "${orgId}" is not ACTIVE (status: ${orgVault?.status ?? 'NOT_FOUND'})`);
    }
    return orgVault;
  }

  /**
   * LOCKED to ACTIVE, for a caller who has just proved possession of the current
   * key (D14). The seal goes with it in one transaction: an ACTIVE vault without
   * one works only on the instances that were told the token.
   */
  private async unlock(orgVault: OrganizationVault, kDerived: Buffer): Promise<void> {
    const seal = await this.orgVaultUnseal.buildSealFields(orgVault.organizationId, kDerived, orgVault.kekVersion, { autoUnsealEnabled: orgVault.autoUnsealEnabled });
    await this.vaultLock.unlock(orgVault.organizationId, orgVault.kekVersion, seal);
    orgVault.status = OrgVaultStatusENUM.ACTIVE;
    this.vaultEventBus.publish(orgVault.organizationId, 'vault.unlocked', {});
  }

  /** The record of the change in progress. Undefined for one that an earlier version of svc began. */
  private async recordedChange(orgVault: OrganizationVault): Promise<VaultHandover | undefined> {
    const handover = await this.handovers.find(orgVault.organizationId);
    return handover?.toKekVersion === orgVault.pendingKekVersion ? handover : undefined;
  }

  /** Throws unless `newToken` is the one of the change in progress. */
  private verifyNewToken(orgVault: OrganizationVault, newToken: string): string {
    if (!orgVault.pendingCanaryCiphertext) throw new ConflictException('NO_PENDING_CANARY');
    this.verifyTokenOrThrow(orgVault.organizationId, newToken, orgVault.pendingCanaryCiphertext, orgVault.canaryExpected, () => {
      throw new UnprocessableEntityException('NEWTOKEN_MISMATCH');
    }).fill(0);
    return newToken;
  }

  private needsNewToken(): ConflictException {
    return new ConflictException({ code: 'ROTATION_NEEDS_NEW_TOKEN', message: 'Some secrets are already encrypted with the new token of an unfinished rotation. Complete it with both tokens (resume).' });
  }

  /** The answer of a rotation that is complete, for whoever repeats the request that completed it. */
  private async answerAgain(orgVault: OrganizationVault, currentToken: string, newToken: string | undefined, userId: string): Promise<RotateOrgVaultResult | undefined> {
    const { orgVaultId, organizationId, kekVersion, rotatedAt } = orgVault;
    const done = await this.lostAnswerToToken(orgVault, currentToken, this.vaultAudit(organizationId, userId, SecretAccessActionENUM.KEK_ROTATE));
    return done && { orgVaultId, organizationId, kekVersion, rotatedAt: rotatedAt ?? new Date(), ...(await this.secretsToSave(organizationId, done.kNew, done.newToken, newToken)) };
  }

  /** {@link lostResult} for a token. It says whether a token is the one of before, so it is limited, like every place that does. */
  private async lostAnswerToToken(orgVault: OrganizationVault, token: string, audit: SecretAccessLog): Promise<{ newToken: string; kNew: Buffer } | undefined> {
    const guesses = `lost-answer:${orgVault.organizationId}`;
    const callers: ReturnTo[] = ['token'];
    if (this.unlockAttemptTracker.isLockedOut(guesses, Date.now(), MAX_LOST_ANSWER_GUESSES) || !(await this.handovers.returnable(orgVault, callers))) return undefined;
    const kGiven = deriveKDerived(token, orgVault.organizationId);
    try {
      const done = await this.lostResult(orgVault, kGiven, callers, audit);
      if (done) this.unlockAttemptTracker.recordSuccess(guesses);
      else this.unlockAttemptTracker.recordFailure(guesses);
      return done;
    } finally {
      kGiven.fill(0);
    }
  }

  /**
   * The new token of a change that is complete, for a caller whose answer was
   * lost (ruling D52, {@link ReturnTo}). It is recorded who got it: no entry, no token.
   */
  private async lostResult(orgVault: OrganizationVault, kGiven: Buffer, callers: readonly ReturnTo[], audit: SecretAccessLog): Promise<{ newToken: string; kNew: Buffer } | undefined> {
    const handover = await this.handovers.returnable(orgVault, callers);
    if (!handover || !this.handovers.isFromKey(orgVault, handover, kGiven)) return undefined;
    const newToken = await this.handovers.openToken(orgVault, handover, kGiven);
    if (newToken === undefined) return undefined;
    const kNew = deriveKDerived(newToken, orgVault.organizationId);
    if (!verifyCanary(orgVault.canaryCiphertext ?? '', orgVault.canaryExpected, kNew)) return undefined;
    const recorded = await this.dataSource.transaction(async (em) => {
      if (!(await this.handovers.mayReturn(em, orgVault, callers, 'FOR UPDATE'))) return false;
      await em.save(SecretAccessLog, { ...audit, errorReason: 'returned-again' });
      return true;
    });
    return recorded ? { newToken, kNew } : undefined;
  }

  /**
   * The shares have begun a recovery, and this is the old token. It does not get
   * the new one (svc-921-03), and may not end the recovery without it either: the
   * old token may have leaked, and ten minutes later nobody could return the new
   * one to whoever has the shares (svc-925-02).
   */
  private assertNotOfOthers(change: KeyChange, caller: ReturnTo, sentToken: string | undefined): void {
    if (caller === 'token' && change.begunBy !== undefined && change.begunBy !== 'token' && change.newToken !== sentToken) throw this.recoveryInProgress();
  }

  private recoveryInProgress(): ConflictException {
    return new ConflictException({ code: 'RECOVERY_IN_PROGRESS', message: 'A recovery was interrupted. Repeat it with the recovery shares it was begun with; they get its new token.' });
  }

  /** What the caller of a key change does not have yet. Made before the change, so that nothing can fail after it. */
  private async secretsToSave(orgId: string, kNew: Buffer, newToken: string, sent: string | undefined): Promise<{ generatedToken?: string; newShares?: string[]; warning: string }> {
    const generatedToken = newToken === sent ? undefined : newToken;
    const shares = await this.splitKey(kNew, await this.shareRows(orgId));
    const newShares = shares.length > 0 ? shares : undefined;
    const notes = ['The previous token and recovery shares are invalidated.'];
    if (generatedToken && sent) notes.push('The new token is NOT the one you sent: an unfinished change was completed with the token it had begun with.');
    if (generatedToken) notes.push('Save the new token now, and verify it. If this answer gets lost, the same request returns it again, but only within ten minutes and only until it is used.');
    if (newShares) notes.push('Save the new recovery shares now: they cannot be retrieved again.');
    return { generatedToken, newShares, warning: notes.join(' ') };
  }

  private continueKeyChange(orgVault: OrganizationVault, kOld: Buffer, newToken: string, handover: VaultHandover | undefined): KeyChange {
    return {
      orgVault,
      kOld,
      kNew: deriveKDerived(newToken, orgVault.organizationId),
      newToken,
      toKekVersion: this.assertCryptoField(orgVault.pendingKekVersion, 'VAULT_PENDING_VERSION_MISSING'),
      pendingCanary: this.assertCryptoField(orgVault.pendingCanaryCiphertext, 'VAULT_PENDING_CANARY_MISSING'),
      begunBy: handover?.returnTo ?? undefined,
    };
  }

  /**
   * Record a change to `requestedToken`, or to a generated one. Takes over `kOld`.
   *
   * A change that is already recorded is continued, with ITS token, when some
   * secrets are under its key (a new one would lose them: svc-074-03, svc-076-02,
   * svc-077-01), when it is to the same token, or when `keepRecorded`. Otherwise
   * nobody needs it any more and the new one replaces it.
   *
   * If the process dies in here, either nothing is recorded, or the change is and
   * no secret has been touched.
   */
  private async beginKeyChange(orgVault: OrganizationVault, kOld: Buffer, requestedToken: string | undefined, caller: ReturnTo, keepRecorded = false): Promise<KeyChange> {
    try {
      return await this.recordKeyChange(orgVault, kOld, requestedToken, caller, keepRecorded);
    } catch (err) {
      kOld.fill(0);
      throw err;
    }
  }

  private async recordKeyChange(orgVault: OrganizationVault, kOld: Buffer, requestedToken: string | undefined, caller: ReturnTo, keepRecorded: boolean): Promise<KeyChange> {
    const orgId = orgVault.organizationId;
    if (orgVault.pendingKekVersion != null) {
      const handover = await this.recordedChange(orgVault);
      const recorded = handover && (await this.handovers.openToken(orgVault, handover, kOld));
      const underWay = await this.hasRefsAtKekVersion(this.secretRefWrite.manager, orgId, orgVault.pendingKekVersion);
      if (recorded !== undefined && (keepRecorded || underWay || recorded === requestedToken)) return this.continueKeyChange(orgVault, kOld, recorded, handover);
      if (underWay) {
        const pendingCanary = orgVault.pendingCanaryCiphertext ?? '';
        const requestedIsRecorded = requestedToken !== undefined && verifyCanary(pendingCanary, orgVault.canaryExpected, deriveKDerived(requestedToken, orgId));
        if (requestedIsRecorded) return this.continueKeyChange(orgVault, kOld, requestedToken, handover);
        throw this.needsNewToken();
      }
    }

    if (requestedToken) assertOrgTokenEntropy(requestedToken);
    const newToken = requestedToken ?? generatePlatformOrgToken();
    const kNew = deriveKDerived(newToken, orgId);
    const toKekVersion = await this.nextTransitVersion(orgVault);
    const pendingCanary = buildCanary(kNew, orgVault.canaryExpected);
    const sealed = await this.handovers.seal(orgVault, kOld, newToken, kNew);
    await this.dataSource.transaction(async (em) => {
      await this.lockUntouchedVault(em, orgVault);
      await this.handovers.record(em, orgId, { kekVersion: toKekVersion, canaryCiphertext: pendingCanary }, sealed, caller);
      await em.update(OrganizationVault, { organizationId: orgId }, { pendingKekVersion: toKekVersion, pendingCanaryCiphertext: pendingCanary });
    });
    return { orgVault, kOld, kNew, newToken, toKekVersion, pendingCanary, begunBy: caller };
  }

  /**
   * A Transit version of the org's KEK that no other change has used. Vault is
   * asked, not computed from the row: an earlier change that was given up, or
   * died, has left it further ahead.
   */
  private async nextTransitVersion(orgVault: OrganizationVault): Promise<number> {
    const latest = await this.vaultClient.transitReadLatestVersion(orgVault.transitKeyName);
    // Never legitimate: it means a restored or recreated Transit key.
    if (latest < orgVault.kekVersion) {
      this.logger.error('rotation: Vault Transit latest_version is BEHIND the recorded kekVersion — refusing to rotate', { orgId: orgVault.organizationId, latest, kekVersion: orgVault.kekVersion });
      throw new ConflictException('VAULT_KEK_VERSION_BEHIND_DB');
    }
    let version = latest;
    // More than once only for a change that an earlier version of svc recorded
    // before it had rotated Transit.
    while (version <= Math.max(latest, orgVault.pendingKekVersion ?? 0)) {
      await this.vaultClient.transitRotateKey(orgVault.transitKeyName);
      version = await this.vaultClient.transitReadLatestVersion(orgVault.transitKeyName);
    }
    return version;
  }

  /** Lock the vault row for a step that is only right if nothing happened since `seen` was read and no secret is under the pending key. */
  private async lockUntouchedVault(em: EntityManager, seen: OrganizationVault): Promise<void> {
    const { organizationId } = seen;
    const now = await em.findOne(OrganizationVault, { where: { organizationId }, lock: { mode: 'pessimistic_write' } });
    if (now?.status !== OrgVaultStatusENUM.ACTIVE) throw new ConflictException(`Vault for org "${organizationId}" is not ACTIVE (status: ${now?.status ?? 'NOT_FOUND'})`);
    if (now.canaryCiphertext !== seen.canaryCiphertext || (now.pendingCanaryCiphertext ?? null) !== (seen.pendingCanaryCiphertext ?? null)) throw new ConflictException('ROTATION_IN_PROGRESS');
    if (now.pendingKekVersion != null && (await this.hasRefsAtKekVersion(em, organizationId, now.pendingKekVersion))) throw this.needsNewToken();
  }

  /** True when any PHASE2 ref is under the key of `kekVersion` or a later one. */
  private async hasRefsAtKekVersion(em: EntityManager, orgId: string, kekVersion: number): Promise<boolean> {
    return (await em.count(SecretRef, { where: { organizationId: orgId, migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: MoreThanOrEqual(kekVersion) } })) > 0;
  }

  private refsBelow(orgId: string, kekVersion: number) {
    return { organizationId: orgId, migrationState: SecretRefMigrationStateENUM.PHASE2, kekVersion: LessThan(kekVersion) };
  }

  /** {@link completeKeyChange} for a caller who waits for the result, with what they have to save. */
  private async completeForCaller(change: KeyChange, userId: string, sentToken: string | undefined, { returnTo, ...opts }: { label: string; reason?: KeyChangeReason; returnTo: ReturnTo }) {
    try {
      this.assertNotOfOthers(change, returnTo, sentToken);
      const toSave = await this.secretsToSave(change.orgVault.organizationId, change.kNew, change.newToken, sentToken);
      return { toSave, rotatedAt: await this.completeKeyChange(change, userId, { ...opts, returnTo: toSave.generatedToken ? returnTo : undefined }) };
    } finally {
      this.zeroKeys(change);
    }
  }

  /**
   * Re-encrypt every secret under the new key and make it the current one.
   * Whatever interrupts it, the secrets done so far stay done and the rest stays
   * as it was, and the next call continues.
   *
   * Secrets that are written meanwhile are still written under the old key, so
   * after a pass it looks again. The end holds the vault row, does the last few
   * itself while the writers wait, and has then found none left.
   *
   * It does not hold that row for longer than {@link END_HOLD_MS} at a time
   * (svc-930-02): what it has done by then stays done, the writers who wait get
   * in, and it goes on. Once a pass has not halved what is left, secrets are
   * written faster than it works beside the writers. Then it does only that, so
   * that it ends whatever is written: each time, each writer who waits stores one
   * secret, and it does some hundred.
   */
  private async completeKeyChange(change: KeyChange, userId: string, opts: { label: string; reason?: KeyChangeReason; returnTo?: ReturnTo; onProgress?: (rewrapped: number) => void }): Promise<Date> {
    const { orgVault, toKekVersion } = change;
    const orgId = orgVault.organizationId;
    try {
      // An earlier version of svc recorded the change before it rotated Transit.
      while ((await this.vaultClient.transitReadLatestVersion(orgVault.transitKeyName)) < toKekVersion) await this.vaultClient.transitRotateKey(orgVault.transitKeyName);

      let rewrapped = 0;
      let rotatedAt: Date | undefined;
      let before = Infinity;
      let besideWriters = true;
      let busy = 0;
      while (!rotatedAt) {
        // From the WRITER: a ref that a lagging replica does not show would not be
        // done, and its key version is retired in the end.
        let refs = besideWriters ? await this.secretRefWrite.find({ where: this.refsBelow(orgId, toKekVersion) }) : [];
        if (refs.length > before / 2) {
          besideWriters = false;
          refs = [];
        }
        before = refs.length;
        const unreadable: UnreadableSecret[] = [];
        for (const batch of this.chunks(refs, REWRAP_BATCH)) {
          const skipped = await this.rewrapBatch(change, batch);
          unreadable.push(...skipped);
          rewrapped += batch.length - skipped.length;
          opts.onProgress?.(rewrapped);
        }
        if (unreadable.length > 0) throw this.unreadableSecrets(unreadable);
        const end = await this.finalizeKeyChange(change, userId, opts, besideWriters ? LAST_SECRETS : Infinity);
        if (end === 'busy') {
          // Its session hangs. What is done stays done, and the same call continues it.
          if (++busy === BUSY_ATTEMPTS) throw new ConflictException('SECRET_WRITE_IN_PROGRESS — another process has been writing a secret for a long time; try again');
          await new Promise((resolve) => setTimeout(resolve, BUSY_PAUSE_MS));
        } else rotatedAt = end;
      }

      this.kDerivedCache.put(orgId, toKekVersion, change.kNew);
      this.kDerivedCache.dropBelow(orgId, toKekVersion);
      return rotatedAt;
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'unknown';
      this.logger.error(`changing the key of org ${orgId} was interrupted and can be continued: ${reason}`);
      // errorReason carries the failure cause only — NEVER any key material (PATTERN-NOLOG-SECRET).
      await this.auditFailure(this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_ROTATE, { succeeded: false, errorReason: `${opts.label}-failed: ${reason}` }));
      throw err;
    }
  }

  /** They stop the change (ruling D53): under the old key they are lost for good when it ends. Named all at once, so that they can be repaired in one go. */
  private unreadableSecrets(secrets: UnreadableSecret[]): UnprocessableEntityException {
    const names = secrets.slice(0, NAMED_SECRETS).map((s) => `"${s.name}"${s.isActive ? '' : ' (deleted, but still used by a flow)'}`);
    if (secrets.length > names.length) names.push(`${secrets.length - names.length} more`);
    return new UnprocessableEntityException({
      code: 'SECRET_UNREADABLE',
      message: `The key cannot be changed, because these secrets cannot be decrypted with the current one: ${names.join(', ')}. Give each a new value, or delete it, and then repeat this. Nothing was lost by the attempt.`,
      secrets,
    });
  }

  /**
   * Re-encrypt the DEKs of some secrets, and store them all in one transaction
   * that checks that the change is still this one, or in the one of `end`, which
   * holds the vault row. Returns the secrets that cannot be decrypted, which stay
   * as they are.
   */
  private async rewrapBatch(change: KeyChange, refs: SecretRef[], end?: { em: EntityManager; childToken: string }): Promise<UnreadableSecret[]> {
    const { orgVault, kOld, kNew, toKekVersion } = change;
    const organizationId = orgVault.organizationId;
    // A wrong key here would encrypt what nobody can decrypt.
    if (!verifyCanary(change.pendingCanary, orgVault.canaryExpected, kNew)) throw new InternalServerErrorException('ROTATION_KEY_DAMAGED');
    const childToken = end?.childToken ?? (await decryptToken(this.vaultClient, organizationId));
    // allSettled: the keys are zeroed when this method has returned, so nothing may still use them.
    const results = await Promise.allSettled(
      refs.map(async (ref) => {
        const wrappedDek = this.assertCryptoField(ref.wrappedDek, 'SECRETREF_WRAPPED_DEK_MISSING');
        const unreadable: UnreadableSecret = { secretRefId: ref.secretRefId, name: ref.name, isActive: ref.isActive };
        let inner: Buffer;
        try {
          inner = await removeTransitLayer(this.vaultClient, orgVault.transitKeyName, wrappedDek, childToken);
        } catch (err) {
          // Vault has looked at it and cannot decrypt it. Anything else, like a missing right or an outage, says nothing about the secret.
          if (err instanceof VaultOperationError && err.vaultStatus === 400) return { ref, unreadable };
          throw err;
        }
        let dek: Buffer;
        try {
          dek = openUnderKey(inner, kOld);
        } catch {
          return { ref, unreadable };
        }
        try {
          return { ref, rewrapped: await sealUnderKey(this.vaultClient, orgVault.transitKeyName, dek, kNew) };
        } finally {
          dek.fill(0);
        }
      }),
    );
    const settled = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
    const done = settled.flatMap(({ ref, rewrapped }) => (rewrapped === undefined ? [] : [{ ref, wrappedDek: rewrapped }]));
    if (done.length > 0) {
      const store = async (em: EntityManager) => {
        // The database refuses it from anybody who does not say so: see the migration that creates the handovers.
        await em.query(`SELECT set_config('kf.vault_key_change', $1, true)`, [organizationId]);
        for (const { ref, wrappedDek } of done) {
          // Only from the DEK that was read: a secret that has got a new value
          // meanwhile keeps it, and is seen by the next pass.
          await em.update(SecretRef, { secretRefId: ref.secretRefId, organizationId, migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: ref.wrappedDek }, { wrappedDek, kekVersion: toKekVersion });
        }
      };
      if (end) await store(end.em);
      else {
        await this.dataSource.transaction(async (em) => {
          await this.lockVaultInChange(em, change, 'pessimistic_read');
          await lockValues(
            em,
            done.map(({ ref }) => ref.secretRefId),
          );
          await store(em);
        });
      }
    }
    const failure = results.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason instanceof Error ? failure.reason : new Error(String(failure.reason));
    return settled.flatMap(({ unreadable }) => (unreadable ? [unreadable] : []));
  }

  /** The vault row, if it is still in this change. A lock (D14) interrupts the change too: it is continued by whoever unlocks the vault. */
  private async lockVaultInChange(em: EntityManager, change: KeyChange, mode: 'pessimistic_read' | 'pessimistic_write'): Promise<OrganizationVault> {
    const now = await em.findOne(OrganizationVault, { where: { organizationId: change.orgVault.organizationId }, lock: { mode } });
    if (now?.status === OrgVaultStatusENUM.LOCKED) throw new ConflictException('VAULT_LOCKED_DURING_ROTATION');
    this.assertNotStranded(now);
    if (!now || now.pendingCanaryCiphertext !== change.pendingCanary) throw new ConflictException('ROTATION_IN_PROGRESS');
    return now;
  }

  /**
   * Make the new key the current one, in one transaction with its seal
   * (RES-X-4 C3), its audit entry and the end of the handover. When some secrets
   * are still under the old key and they are `atMost` so many, it does them
   * first. Returns undefined when there are more, or when it could not do all of
   * them in {@link END_HOLD_MS}, and 'busy' when an earlier version of svc is just
   * writing one of them; those that it has done stay done.
   *
   * It does not end without a seal when the current key has one: only the
   * instance that did the change could then open the vault, until somebody
   * enters the token. Not ended, every instance can read everything.
   */
  private async finalizeKeyChange(change: KeyChange, userId: string, { reason, returnTo }: { reason?: KeyChangeReason; returnTo?: ReturnTo }, atMost: number): Promise<Date | 'busy' | undefined> {
    const { orgVault, kNew, toKekVersion, pendingCanary } = change;
    const orgId = orgVault.organizationId;
    // From this change's own key, not from a cache (svc-077-09).
    const sealFields = await this.orgVaultUnseal.buildSealFields(orgId, kNew, toKekVersion, { autoUnsealEnabled: orgVault.autoUnsealEnabled });
    const childToken = await decryptToken(this.vaultClient, orgId);
    return this.dataSource.transaction(async (em) => {
      const now = await this.lockVaultInChange(em, change, 'pessimistic_write');
      const until = performance.now() + END_HOLD_MS;
      if (now.autoUnsealEnabled && now.sealedKDerived != null && sealFields.sealedKDerived == null) throw new VaultUnavailableException('VAULT_SEAL_FAILED', 0);
      const left = await em.find(SecretRef, { where: this.refsBelow(orgId, toKekVersion) });
      if (left.length > atMost) return undefined;
      const unreadable: UnreadableSecret[] = [];
      for (const batch of this.chunks(left, END_BATCH)) {
        if (performance.now() > until) return undefined;
        const free = await tryLockValues(
          em,
          batch.map((ref) => ref.secretRefId),
        );
        unreadable.push(
          ...(await this.rewrapBatch(
            change,
            batch.filter((ref) => free.has(ref.secretRefId)),
            { em, childToken },
          )),
        );
      }
      if (unreadable.length > 0) throw this.unreadableSecrets(unreadable);
      if (left.length > 0 && (await em.count(SecretRef, { where: this.refsBelow(orgId, toKekVersion) })) > 0) return 'busy';
      const rotatedAt = new Date();
      await this.handovers.complete(em, orgVault, { kekVersion: toKekVersion, canaryCiphertext: pendingCanary }, returnTo);
      await em.update(OrganizationVault, { organizationId: orgId }, { kekVersion: toKekVersion, canaryCiphertext: pendingCanary, pendingCanaryCiphertext: () => 'NULL', pendingKekVersion: () => 'NULL', rotatedAt, ...sealFields });
      if (!returnTo) await this.handovers.discard(em, orgId);
      await this.keks.record(em, orgId, toKekVersion);
      await em.save(SecretAccessLog, this.vaultAudit(orgId, userId, SecretAccessActionENUM.KEK_ROTATE, { errorReason: reason }));
      return rotatedAt;
    });
  }

  private zeroKeys(change: KeyChange): void {
    change.kOld.fill(0);
    change.kNew.fill(0);
  }

  // ---- Recovery shares -------------------------------------------------------

  private async shareRows(orgId: string): Promise<OrgVaultRecoveryShare[]> {
    return this.recoveryShareWrite.find({ where: { organizationId: orgId }, order: { shareIndex: 'ASC' } });
  }

  /** New shares of a key, as many as the org has configured, or none. */
  private async splitKey(kDerived: Buffer, config: ReadonlyArray<{ totalShares: number; threshold: number }>): Promise<string[]> {
    if (config.length === 0) return [];
    // shamir-secret-sharing requires a plain Uint8Array (not a Buffer subclass).
    const shares = await split(new Uint8Array(kDerived.buffer, kDerived.byteOffset, kDerived.byteLength), config[0].totalShares, config[0].threshold);
    return shares.map((s) => Buffer.from(s).toString('base64'));
  }

  /** Metadata only; the shares themselves are never stored. */
  private async replaceShareRows(em: EntityManager, orgId: string, config: { totalShares: number; threshold: number; holderHints?: string[] }): Promise<void> {
    await em.delete(OrgVaultRecoveryShare, { organizationId: orgId });
    for (let i = 0; i < config.totalShares; i++) {
      await em.save(OrgVaultRecoveryShare, { organizationId: orgId, shareIndex: i, totalShares: config.totalShares, threshold: config.threshold, holderHint: config.holderHints?.[i] ?? undefined });
    }
  }

  // ---- Audit -----------------------------------------------------------------

  /** An entry for something a user did. Where it reports success, save it in the transaction that made it so. */
  private vaultAudit(organizationId: string, userId: string, action: SecretAccessActionENUM, fields: Partial<SecretAccessLog> = {}): SecretAccessLog {
    return { organizationId, secretRefId: undefined, actorType: SecretAccessActorTypeENUM.USER, actorId: userId, action, source: SecretAccessSourceENUM.SVC, succeeded: true, ...fields } as SecretAccessLog;
  }

  /** Best effort: it must not hide the failure it is about. */
  private async auditFailure(entry: SecretAccessLog): Promise<void> {
    try {
      await this.secretAccessLogWrite.save(entry);
    } catch (err) {
      this.logger.error(`failed to write a ${entry.action} failure audit row for org ${entry.organizationId}`, err);
    }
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
    const lockKey = computeAdvisoryLockKey(orgId, 'rotation');
    // The second method is not in TypeORM's types; its Postgres runner has it.
    const runner = this.dataSource.createQueryRunner() as QueryRunner & { releasePostgresConnection: (err: unknown) => Promise<void> };
    await runner.connect();
    let acquired: boolean;
    try {
      const probe = (await runner.query('SELECT pg_try_advisory_lock($1) AS acquired', [lockKey])) as Array<{ acquired: boolean }>;
      acquired = probe[0]?.acquired === true;
    } catch (err) {
      // The session may hold the lock all the same. With an error the pool closes
      // the connection instead of reusing it, and the lock ends with the session.
      await runner.releasePostgresConnection(err);
      throw err;
    }
    if (!acquired) {
      await runner.release();
      throw new ConflictException('ROTATION_IN_PROGRESS');
    }
    let released = false;
    return {
      release: async () => {
        // Idempotent: a double release must not double-unlock or double-release.
        if (released) return;
        released = true;
        try {
          await runner.query('SELECT pg_advisory_unlock($1)', [lockKey]);
        } catch (err) {
          // Not an error for the caller, whose operation has ended by now.
          this.logger.warn(`closing the connection that holds the rotation lock of org ${orgId}, because the unlock failed: ${err instanceof Error ? err.message : String(err)}`);
          await runner.releasePostgresConnection(err);
          return;
        }
        await runner.release();
      },
    };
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
