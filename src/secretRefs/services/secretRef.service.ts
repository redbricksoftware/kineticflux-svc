import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateSecretRefDTO, FlowSecretBinding, OrganizationVault, OrgVaultStatusENUM, SecretAccessLog, SecretRef, SecretAccessActorTypeENUM, SecretAccessSourceENUM, uuidv7 } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { DataSource, EntityManager, QueryFailedError, Repository } from 'typeorm';
import * as crypto from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { InjectDataSource } from '@nestjs/typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { VaultClient } from './vault.client.js';
import { KDerivedCacheService } from '../../orgVault/services/kDerivedCache.service.js';
import { ResolvedSecretCacheService } from '../../orgVault/services/resolvedSecretCache.service.js';
import { OrgVaultUnsealService } from '../../orgVault/services/orgVaultUnseal.service.js';
import { VaultLockService } from '../../orgVault/services/vaultLock.service.js';
import { currentVaultRunId } from '../../orgVault/vaultRunContext.js';
import { aesGcmDecrypt, aesGcmEncrypt, packAesGcm, unpackAesGcm } from '../../orgVault/utils/aesGcm.util.js';
import { computeAdvisoryLockKey } from '../../orgVault/utils/advisoryLock.util.js';

export interface UpdateSecretRefPayload {
  name?: string;
  value?: string;
}

/**
 * The partial unique index that enforces "at most one ACTIVE SecretRef per
 * (organizationId, name)" — `CREATE UNIQUE INDEX "UQ_secret_refs_org_name" ON
 * secret_refs ("organizationId", name) WHERE "isActive" = true` (InitialSchema).
 */
const UQ_SECRET_REFS_ORG_NAME = 'UQ_secret_refs_org_name';

/**
 * Translate a Postgres unique-violation (SQLSTATE 23505) on
 * `UQ_secret_refs_org_name` into the 409 the controller documents
 * (`@ApiConflictResponse` on the create route — the controller exposes only
 * GET/POST/DELETE; `update()` reuses this translation but is service-internal,
 * not an HTTP route). Rethrow
 * anything else untouched. Without this, a duplicate name — a double-submitted
 * create, or a rename onto a name that is already taken — escaped as a raw
 * `QueryFailedError`, which `GlobalExceptionFilter` has no 23505 mapping for
 * and therefore reported as a 500.
 *
 * Constraint-name + SQLSTATE, not message-substring: the same shape
 * `templateNameCollision.ts` settled on, and narrow enough that a deadlock or a
 * PK violation still propagates as itself (a 409 is non-retryable, so widening
 * this would defeat callers' retry logic on transient failures).
 */
function rethrowSecretRefNameCollision(err: unknown): never {
  const pg = err as QueryFailedError & { code?: string; constraint?: string };
  if (err instanceof QueryFailedError && pg.code === '23505' && pg.constraint === UQ_SECRET_REFS_ORG_NAME) {
    throw new ConflictException('A secret with that name already exists in this organization');
  }
  throw err;
}

@Injectable()
export class SecretRefService {
  private readonly logger = new Logger(SecretRefService.name);

  constructor(
    // F5: `readRepo` serves the query paths (list, listVariableNamesForFlow,
    // resolveByVariableName) and the FIRST attempt inside resolve(). resolve()
    // is the busiest read in the service — every credential-bearing vertex of
    // every run goes through it — so keeping it on the replica is deliberate.
    // But the two writers that immediately precede a resolve, `reissueActive`
    // (OAuth reconnect) and `finalizeRotation`, both make replica lag
    // user-visible: a missing row 404s at the runner, and a pre-rotation
    // kekVersion reports VAULT_LOCKED for a perfectly healthy secret. resolve()
    // therefore falls back to `repo` (the WRITER) on exactly those two signals —
    // a replica miss, and a K_derived cache miss for the replica's kekVersion.
    // `resolveByVariableName` carries the same miss-fallback for its own
    // name → secretRefId lookup (Assist creates a ref and dereferences it moments
    // later), so `list` and `listVariableNamesForFlow` are the only pure-replica
    // readers left — both are display-only and tolerate lag.
    // The trade-off: one extra writer round-trip on paths that were about to
    // throw, in exchange for not failing correct requests. The fallback carries
    // the identical (secretRefId, organizationId, isActive) predicate, so it is
    // never a scoping bypass.
    @InjectRepository(SecretRef, 'read')
    private readonly readRepo: Repository<SecretRef>,
    @InjectRepository(SecretRef) private readonly repo: Repository<SecretRef>,
    @InjectRepository(FlowSecretBinding)
    private readonly bindingRepo: Repository<FlowSecretBinding>,
    // SVC-BUG-009 + SVC-SEC-131: EVERY org-vault read in this service comes from the
    // WRITER. Each one feeds a gate — create/update's LOCKED check and phase routing,
    // and (since SVC-SEC-131) resolve()'s LOCKED check — so read-your-write is a
    // correctness requirement, not an optimization. The 'read' replica injection was
    // removed with SVC-SEC-131: resolve() was its only consumer.
    @InjectRepository(OrganizationVault)
    private readonly orgVaultWrite: Repository<OrganizationVault>,
    @InjectRepository(SecretAccessLog)
    private readonly secretAccessLogWrite: Repository<SecretAccessLog>,
    private readonly vault: VaultClient,
    private readonly events: KFEventEmitterV2,
    private readonly kDerivedCache: KDerivedCacheService,
    // RES-SVC-13r: resolves may hold this ref's plaintext for up to the cache
    // TTL. Every mutation below invalidates it SYNCHRONOUSLY rather than via the
    // secretref.updated event — a user who rotates a credential must never see
    // the old value come back out, and an event hop is a window where they can.
    private readonly resolvedSecretCache: ResolvedSecretCacheService,
    @InjectDataSource()
    private readonly dataSource: DataSource,
    // RES-X-4: appended LAST — see orgVault.service.ts's constructor comment
    // for why (minimizes churn on positional-arg test construction).
    private readonly orgVaultUnseal: OrgVaultUnsealService,
    private readonly vaultLock: VaultLockService,
  ) {}

  /** LOCKED, and not on behalf of a run that was already in progress (D14). */
  private async isLockedForCaller(orgVault: OrganizationVault | null): Promise<boolean> {
    return orgVault?.status === OrgVaultStatusENUM.LOCKED && !(await this.vaultLock.mayStillRead(orgVault.organizationId, currentVaultRunId()));
  }

  /**
   * A copy of K_derived at `kekVersion` that the caller owns and zeroes. The
   * shared caches are off limits while the vault is locked.
   */
  private async ownedKey(orgVault: OrganizationVault, kekVersion: number): Promise<Buffer | undefined> {
    if (orgVault.status === OrgVaultStatusENUM.LOCKED) return this.vaultLock.keyForRunInProgress(orgVault, kekVersion);
    const { organizationId } = orgVault;
    const shared = this.kDerivedCache.getForKekVersion(organizationId, kekVersion) ?? (await this.orgVaultUnseal.ensureUnsealed(organizationId, kekVersion));
    return shared && Buffer.from(shared);
  }

  async list(organizationId: string, kind?: string): Promise<SecretRef[]> {
    return this.readRepo.find({
      where: {
        organizationId,
        isActive: true,
        ...(kind ? { kind: kind as SecretRef['kind'] } : {}),
      },
      order: { name: 'ASC' },
    });
  }

  /**
   * Org-scoped metadata lookup of a single ACTIVE SecretRef. Returns the row
   * (name, kind, migration state — never the secret value) or null.
   *
   * Purpose is validation, not consumption: callers use it to check that a
   * caller-supplied secretRefId actually names a live secret in the request's
   * org before binding something to it, without paying for (or auditing) the
   * decrypting `resolve` path. Because the predicate is org-scoped, a ref owned
   * by another tenant is indistinguishable from one that does not exist.
   *
   * Replica first, writer on a miss — same rationale as `resolve`: a ref
   * created moments earlier (Assist creating a secret then immediately binding
   * a connector instance to it) must not read as missing because of lag. The
   * fallback carries the identical (secretRefId, organizationId, isActive)
   * predicate, so it is never a scoping bypass.
   */
  async findActiveInOrg(organizationId: string, secretRefId: string): Promise<SecretRef | null> {
    const where = { secretRefId, organizationId, isActive: true };
    return (await this.readRepo.findOne({ where })) ?? (await this.repo.findOne({ where }));
  }

  /**
   * List the user-facing names of secrets bound to a specific flow within a
   * specific organization. Returns names only — never values.
   *
   * The query joins SecretRefs to FlowSecretBindings and filters by BOTH
   * organizationId AND flowId. Filtering by only one (the langflow regression)
   * would leak variable names across orgs/flows. Distinct-on the secretRef
   * because a single secret can be bound to multiple node fields in the same
   * flow.
   *
   * Used by the Assist `list_user_variables` tool so the LLM can see what
   * credentials the user has already provided and avoid re-prompting.
   */
  async listVariableNamesForFlow(organizationId: string, flowId: string): Promise<Array<{ variableName: string; displayName: string | null; kind: string | null }>> {
    const rows = await this.readRepo
      .createQueryBuilder('sr')
      .innerJoin(FlowSecretBinding, 'fsb', 'fsb.secretRefId = sr.secretRefId')
      .where('sr.organizationId = :organizationId', { organizationId })
      .andWhere('sr.isActive = TRUE')
      .andWhere('fsb.flowId = :flowId', { flowId })
      .select('sr.name', 'name')
      .addSelect('sr.kind', 'kind')
      .distinct(true)
      .orderBy('sr.name', 'ASC')
      .getRawMany<{ name: string; kind: string | null }>();
    return rows.map((r) => ({
      variableName: r.name,
      displayName: r.name,
      kind: r.kind ?? null,
    }));
  }

  async create(organizationId: string, dto: CreateSecretRefDTO, actorUserId: string, ipAddress?: string, em?: EntityManager): Promise<SecretRef> {
    const secretRefId = uuidv7();
    // Suffix-only path under the `secret/` KV mount. The `secret/data/` (KV v2
    // data endpoint) prefix is added by the VaultClient — stored paths must
    // NOT include it. See svc/src/secretRefs/services/vault.client.ts.
    const vaultPath = `orgs/${organizationId}/${secretRefId}`;

    // Determine if this org has Phase 2 vault initialized. SVC-BUG-009: read the
    // gating vault row from the WRITER — a create landing right after a rotation/lock
    // must not wrap under a stale kekVersion or mis-fire the LOCKED gate off the replica.
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });

    // SVC-BUG-313: a persisted-LOCKED vault is a Phase-2 vault that has been locked
    // (adminLock sets status=LOCKED in the row). It must NEVER accept a plaintext
    // Phase-1 write. Without this hard-fail, `isPhase2` is false for a LOCKED vault
    // and create() silently routes to createPhase1 — writing plaintext to a vault
    // that is supposed to be encrypted, then resolve() (ACTIVE + PHASE2) later
    // tries a GCM decrypt of that plaintext and fails. Genuine Phase-1 is only
    // "no vault" or UNINITIALIZED. (STRANDED plaintext-write is the adjacent
    // BUG-011, left to the vault med sweep.)
    if (orgVault?.status === OrgVaultStatusENUM.LOCKED) {
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }

    const isPhase2 = orgVault?.status === OrgVaultStatusENUM.ACTIVE;

    if (isPhase2) {
      return this.createPhase2(organizationId, secretRefId, vaultPath, dto, actorUserId, em);
    }

    // Phase 1 fallback: write plaintext to Vault KV.
    return this.createPhase1(organizationId, secretRefId, vaultPath, dto, actorUserId, ipAddress, em);
  }

  /**
   * Phase 2 create: DEK inner-wrap under K_derived, Transit outer-wrap.
   * Checks rotation advisory lock first; throws ConflictException when locked or
   * when K_derived is not cached.
   *
   * When `em` is provided, the row insert and audit log INSERT run via the
   * caller's EntityManager so they participate in the caller's outer
   * transaction (used by ConnectorInstanceService.update to make SecretRef
   * rotation atomic with the ConnectorInstance row save). Vault writes still
   * happen outside the txn (Vault is external) — if the txn rolls back, the
   * caller is responsible for the compensating vault delete.
   */
  /**
   * Run `body` while holding a SHARED rotation advisory lock for the org, so the
   * full encrypt + Vault-KV-write + row-insert is serialized against a concurrent
   * rotation (which takes the EXCLUSIVE lock).
   *
   * The previous probe-and-release pattern (try-lock then immediately unlock,
   * then do the writes unlocked) was a TOCTOU: a writer could land after a
   * rotation's rewrap snapshot, keep the old kekVersion, and become permanently
   * undecryptable once finalizeRotation retired that Transit key version.
   *
   * Advisory locks are session-scoped, so the lock and its release MUST run on
   * the SAME connection — we pin a dedicated QueryRunner for the lock lifetime.
   * The non-blocking `_shared` try preserves the fail-fast UX: if rotation holds
   * the exclusive lock, the shared try fails and we throw ROTATION_IN_PROGRESS.
   * Concurrent writers all hold the shared lock and do not block each other.
   */
  private async withRotationSharedLock<T>(organizationId: string, body: () => Promise<T>): Promise<T> {
    const rotationLockKey = computeAdvisoryLockKey(organizationId, 'rotation');
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    // F6: set when the unlock itself failed, so the outer finally destroys the
    // connection rather than releasing it. See the comment on that branch.
    let unlockError: unknown;
    try {
      const probe = (await runner.query('SELECT pg_try_advisory_lock_shared($1) AS acquired', [rotationLockKey])) as Array<{ acquired: boolean }>;
      if (!probe[0].acquired) {
        throw new ConflictException('ROTATION_IN_PROGRESS — retry after rotation completes');
      }
      try {
        return await body();
      } finally {
        // F6: an unlock that throws from a `finally` REPLACES the body's outcome —
        // a successful create would surface as the unlock's error, and a real
        // failure would be masked by it. Catch and record instead; the body's
        // result (or error) propagates untouched either way.
        try {
          await runner.query('SELECT pg_advisory_unlock_shared($1)', [rotationLockKey]);
        } catch (err) {
          unlockError = err;
          this.logger.error('Shared rotation advisory unlock failed — destroying the pooled connection so the lock cannot outlive it', {
            organizationId,
            message: (err as Error)?.message,
          });
        }
      }
    } finally {
      // F6: advisory locks are SESSION-scoped. Returning a session that still
      // holds the shared lock to the pool leaks it for the life of that pooled
      // client — and the shared lock blocks the EXCLUSIVE rotation lock, so the
      // org can never be rotated again. TypeORM's PostgresQueryRunner exposes
      // `releasePostgresConnection(err)`, which forwards the error to pg-pool;
      // pg-pool then DESTROYS the client instead of reusing it. Destroying ends
      // the backend session, and Postgres frees every advisory lock the session
      // held. That is the strongest guarantee the driver offers — there is no
      // QueryRunner.destroy(). A healthy runner still takes the ordinary
      // release() path, so this costs nothing when the unlock succeeded.
      const destroyable = runner as typeof runner & { releasePostgresConnection?: (err?: unknown) => Promise<void> };
      if (unlockError !== undefined && typeof destroyable.releasePostgresConnection === 'function') {
        await destroyable.releasePostgresConnection(unlockError);
      } else {
        await runner.release();
      }
    }
  }

  /**
   * Re-read the org-vault row from the WRITER while the shared rotation lock is
   * held, and re-assert that it is still writable.
   *
   * F4: create()/update() read the vault row for phase ROUTING before taking the
   * lock. A rotation that commits in that window bumps `kekVersion`, so the
   * pre-lock snapshot is stale by the time the crypto runs —
   * `getForKekVersion(staleVersion)` misses the cache and the write dies with
   * "VAULT_LOCKED — admin must run /verify-token", which is both wrong (nothing
   * is locked) and unactionable (verifying the token would not have helped). The
   * lock is what makes a snapshot trustworthy, so the authoritative read has to
   * happen inside it.
   *
   * The re-read is also a GATE, not just a refresh: an admin lock or a
   * reconciler STRANDED marking that landed in the same window must stop the
   * write here rather than let it proceed under a key that is gone.
   */
  private async readOrgVaultUnderLock(organizationId: string): Promise<OrganizationVault> {
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });
    if (orgVault?.status === OrgVaultStatusENUM.STRANDED) {
      throw new ConflictException("VAULT_STRANDED — the organization's KEK is gone from Vault; secrets cannot be written (see runbooks/vault-dev-reinit.md)");
    }
    if (!orgVault || orgVault.status === OrgVaultStatusENUM.UNINITIALIZED || (await this.isLockedForCaller(orgVault))) {
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }
    return orgVault;
  }

  /**
   * Serialize concurrent value-updates of the SAME SecretRef against each other.
   *
   * secretrefser-1-2: `withRotationSharedLock` excludes a concurrent ROTATION, but
   * two sibling value-updates of the same ref BOTH hold the SHARED rotation lock
   * (shared locks do not block each other), and SecretRef has no `@VersionColumn`,
   * so their `kvWriteVersion` + row-save pairs can interleave: the KV ends up under
   * DEK_B while the row still carries wrappedDek_A → `resolve()`'s AES-GCM auth-tag
   * fails and the credential is unreadable. An EXCLUSIVE per-ref advisory lock
   * (keyed on `secretRefId`) held across that pair makes the two updates serialize
   * — one fully lands before the other reads/writes.
   *
   * Nested INSIDE `withRotationSharedLock`, so the acquisition order is ALWAYS
   * rotation-shared → per-ref. Rotation only ever contends the rotation key and a
   * per-ref update only contends the per-ref key, so the two lock classes share no
   * cross-dependency → no deadlock. This is a BLOCKING acquire (a sibling update
   * queues briefly behind us rather than failing) because the critical section is a
   * few bounded Vault/DB round-trips; unlike rotation's fail-fast shared try, an
   * update should not spuriously 409 a user.
   *
   * Session-scoped like the rotation lock: pin a dedicated QueryRunner for the
   * lock's lifetime and DESTROY the pooled connection if the unlock throws, so the
   * lock can never outlive the connection (mirrors withRotationSharedLock's F6).
   */
  private async withSecretRefUpdateLock<T>(secretRefId: string, body: () => Promise<T>): Promise<T> {
    const lockKey = computeAdvisoryLockKey(secretRefId, 'secretref-update');
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    let unlockError: unknown;
    try {
      // BLOCKING exclusive acquire — serialize behind any sibling update of this ref.
      await runner.query('SELECT pg_advisory_lock($1)', [lockKey]);
      try {
        return await body();
      } finally {
        try {
          await runner.query('SELECT pg_advisory_unlock($1)', [lockKey]);
        } catch (err) {
          unlockError = err;
          this.logger.error('Per-ref secretref update advisory unlock failed — destroying the pooled connection so the lock cannot outlive it', {
            // WS-4b: `refId`, not `secretRefId`, to stay clear of KFLogger's
            // redaction key patterns (this is a non-secret row id).
            refId: secretRefId,
            message: (err as Error)?.message,
          });
        }
      }
    } finally {
      // Same session-scoped-lock hygiene as withRotationSharedLock (F6): a leaked
      // per-ref lock would 409 every later update of this ref. Destroy the pooled
      // connection on unlock failure; otherwise release it normally.
      const destroyable = runner as typeof runner & { releasePostgresConnection?: (err?: unknown) => Promise<void> };
      if (unlockError !== undefined && typeof destroyable.releasePostgresConnection === 'function') {
        await destroyable.releasePostgresConnection(unlockError);
      } else {
        await runner.release();
      }
    }
  }

  private async createPhase2(organizationId: string, secretRefId: string, vaultPath: string, dto: CreateSecretRefDTO, actorUserId: string, em?: EntityManager): Promise<SecretRef> {
    // Hold the shared rotation lock across the entire encrypt + KV-write + row
    // insert so a create cannot slip between a rotation's rewrap snapshot and
    // finalizeRotation (see withRotationSharedLock for the full rationale).
    return this.withRotationSharedLock(organizationId, async () => {
      // F4: create()'s org-vault read happened BEFORE the lock and is only good
      // enough for phase routing — createPhase2 deliberately takes no vault
      // argument so it cannot use it. Read under the lock for the values the
      // crypto actually depends on (kekVersion, transitKeyName) — see
      // readOrgVaultUnderLock.
      const lockedVault = await this.readOrgVaultUnderLock(organizationId);

      // Require K_derived in cache — admin must run /verify-token first, unless
      // RES-X-4 auto-unseal can durably recover it from the Transit-sealed
      // blob (spec §5.3). Returns undefined on any refusal/failure, so the
      // VAULT_LOCKED throw below is unchanged when auto-unseal doesn't apply.
      const kDerived = this.kDerivedCache.getForKekVersion(organizationId, lockedVault.kekVersion) ?? (await this.orgVaultUnseal.ensureUnsealed(organizationId, lockedVault.kekVersion));
      if (!kDerived) {
        throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
      }

      // Generate fresh DEK, encrypt value, inner-wrap DEK, transit-encrypt inner blob.
      const dek = crypto.randomBytes(32);
      const valueCt = aesGcmEncrypt(Buffer.from(dto.value, 'utf8'), dek);
      const valueCtPacked = packAesGcm(valueCt);
      const innerBlob = aesGcmEncrypt(dek, kDerived);
      const innerBlobPacked = packAesGcm(innerBlob);
      const wrappedDek = await this.vault.transitEncrypt(lockedVault.transitKeyName, Buffer.from(innerBlobPacked, 'utf8'));

      // Write the encrypted value blob to Vault KV (never the plaintext).
      await this.vault.kvWriteVersion(vaultPath, valueCtPacked);

      // Persist SecretRef row. When the caller passed an EntityManager, route
      // through it so the row save joins the outer transaction (rotation path).
      // Otherwise use the default writer repo (standalone create path).
      const refPayload = {
        secretRefId,
        organizationId,
        name: dto.name,
        kind: dto.kind,
        vaultPath,
        wrappedDek,
        kekVersion: lockedVault.kekVersion,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        isActive: true,
      };
      try {
        const saved = em ? await em.save(SecretRef, refPayload) : await this.repo.save(refPayload);

        // Audit DEK_WRAP. Same em routing as the row write above so audit is atomic
        // with the row insert.
        const auditPayload = {
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          action: SecretAccessActionENUM.DEK_WRAP,
          succeeded: true,
        };
        if (em) {
          await em.save(SecretAccessLog, auditPayload);
        } else {
          await this.secretAccessLogWrite.save(auditPayload);
        }

        // secretrefser-1-3: emit secretref.created INLINE only on the standalone
        // (self-committing) path. When `em` is supplied we are inside the caller's
        // STILL-OPEN outer transaction (reissueActive → reissueOAuthInstance.util),
        // and KFEventEmitterV2 dispatches @OnEvent consumers SYNCHRONOUSLY on their
        // own connections — so emitting here lets a consumer durably record a create
        // that a later step then rolls back. The transaction OWNER emits it AFTER
        // commit instead (reissueActive for its own txn; the util for the caller's).
        if (!em) {
          await this.events.sendMessage('secretref.created', { secretRefId, organizationId });
        }
        return saved;
      } catch (err) {
        // Compensating PURGE so a Vault KV entry without a row doesn't linger.
        // `vaultPath` is minted from a fresh uuidv7 `secretRefId` on every
        // create, so the path is brand new and belongs to a row that will never
        // exist — destroying it outright (all versions + metadata) is correct,
        // where the version-only soft delete would leave the orphan recoverable
        // (F3, same class as the hard-delete branch of softDelete).
        // Best-effort — swallow vault failures so a vault outage during cleanup
        // doesn't mask the original error.
        await this.vault
          .kvDeleteMetadata(vaultPath, {
            organizationId,
            secretRefId,
            actorType: SecretAccessActorTypeENUM.SYSTEM,
            actorId: actorUserId,
            source: SecretAccessSourceENUM.SVC,
          })
          .catch(() => {});
        rethrowSecretRefNameCollision(err);
      }
    });
  }

  /**
   * Phase 1 create: write plaintext to Vault KV. Existing behavior.
   *
   * When `em` is provided, the SecretRef row insert runs via the caller's
   * EntityManager so it participates in the caller's outer transaction (used
   * by ConnectorInstanceService.update to keep SecretRef rotation atomic with
   * the ConnectorInstance row save — the partial unique index on
   * (orgId, name) WHERE isActive=true would otherwise reject the new INSERT
   * because the old ref is still active outside any txn). Vault writes still
   * happen outside the txn (Vault is external). The compensating vault delete
   * fires on insert failure within this method; the caller is responsible for
   * the same compensating delete if the outer txn rolls back after this
   * method returns successfully.
   */
  private async createPhase1(organizationId: string, secretRefId: string, vaultPath: string, dto: CreateSecretRefDTO, actorUserId: string, ipAddress?: string, em?: EntityManager): Promise<SecretRef> {
    await this.vault.write(vaultPath, dto.value, {
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: actorUserId,
      source: SecretAccessSourceENUM.SVC,
      ipAddress,
    });
    try {
      const refPayload = {
        secretRefId,
        organizationId,
        name: dto.name,
        kind: dto.kind,
        vaultPath,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        isActive: true,
      };
      const saved = em ? await em.save(SecretRef, refPayload) : await this.repo.save(refPayload);
      // secretrefser-1-3: see createPhase2 — on the em path the caller's outer txn
      // is still open, so defer the emit; the transaction owner emits it post-commit.
      if (!em) {
        await this.events.sendMessage('secretref.created', {
          secretRefId,
          organizationId,
        });
      }
      return saved;
    } catch (err) {
      // Compensating PURGE so a Vault entry without a row doesn't linger. The
      // path is freshly minted for a row that will never exist, and this branch
      // holds the user's PLAINTEXT — the version-only soft delete would leave it
      // readable via kvReadVersion (F3).
      await this.vault
        .kvDeleteMetadata(vaultPath, {
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          ipAddress,
        })
        .catch(() => {});
      rethrowSecretRefNameCollision(err);
    }
  }

  /**
   * Atomically REISSUE the single active SecretRef for a deterministic
   * `(organizationId, name)` slot: mark any prior active ref inactive and create
   * the new one inside ONE transaction, so the partial unique index
   * `UQ_secret_refs_org_name (organizationId, name) WHERE isActive=true` never
   * rejects the new INSERT.
   *
   * SVC-BUG-244: this is the OAuth-reconnect recovery primitive. Every non-Slack
   * OAuth callback derives a DETERMINISTIC secret name from a stable vendor
   * identity (e.g. `Zendesk OAuth — <subdomain>`, `Intercom OAuth`), so the
   * SECOND connect of the same account would otherwise INSERT a second active
   * row for the same `(org, name)` → `QueryFailedError` → 500. Because v1 does
   * NOT auto-refresh tokens, reconnect is the ONLY token-recovery path after a
   * revoked/expired token, so that 500 strands the account permanently.
   *
   * The prior ref is located by the EXACT unique-index columns
   * `(organizationId, name, isActive=true)` — NEVER via a connector-instance
   * linkage — so the "exactly one active ref per `(org, name)`" invariant holds
   * regardless of each vendor's instance model (constant-name vendors like
   * Intercom/Airtable included, where a single name is reused across reconnects).
   *
   * `markInactive(old)` + `create(new)` run in the SAME transaction: the old ref
   * MUST flip `isActive=false` before the new INSERT runs, otherwise two active
   * rows would momentarily share `(org, name)` and the partial index rejects the
   * insert (a write left OUTSIDE the txn is the exact failure mode this guards).
   * When the caller supplies an `EntityManager` the work joins their outer txn;
   * otherwise this opens its own `dataSource.transaction`. Vault writes still
   * happen outside the txn (Vault is external) — `create`'s own compensating
   * delete handles a row-insert failure.
   *
   * Mirrors `SlackOauthService`'s markInactive+create pattern and
   * `ConnectorInstanceService.update`'s rotation txn. Purely ADDITIVE — it
   * composes the existing `create()` + `markInactive()` and does NOT alter
   * `create`'s LOCKED-gate / phase routing, `resolve`, or `softDelete`.
   */
  async reissueActive(organizationId: string, dto: CreateSecretRefDTO, actorUserId: string, em?: EntityManager): Promise<SecretRef> {
    const run = async (mgr: EntityManager): Promise<SecretRef> => {
      // Two reconnects at once would both find the same prior ref, or none, and the second
      // insert would fail with "A secret with that name already exists". Held to the end of the txn.
      await mgr.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`secret-ref-reissue:${organizationId}`]);
      // Locate any prior ACTIVE ref for this exact (org, name) slot — the columns
      // of the partial unique index. Read through the txn manager so it sees the
      // latest committed state on the write connection.
      const prior = await mgr.findOne(SecretRef, { where: { organizationId, name: dto.name, isActive: true } });
      if (prior) {
        // Free the (org, name) slot in the SAME txn as the create below.
        await this.markInactive(mgr, organizationId, prior.secretRefId, actorUserId);
      }
      // create() threads `mgr` into the row insert + audit so they commit
      // atomically with the markInactive above. Because it runs on the em path it
      // does NOT emit secretref.created inline (secretrefser-1-3); the transaction
      // owner emits that AFTER commit.
      return this.create(organizationId, dto, actorUserId, undefined, mgr);
    };
    // secretrefser-1-3: when the CALLER owns the transaction (em supplied), the
    // caller owns the post-commit secretref.created emission too — see
    // reissueOAuthInstance.util, which emits it alongside connector_instance.* after
    // ITS commit. When we open our OWN transaction here, emit AFTER it commits so a
    // rolled-back reissue never fires a phantom created event.
    if (em) {
      return run(em);
    }
    const created = await this.dataSource.transaction(run);
    await this.events.sendMessage('secretref.created', { secretRefId: created.secretRefId, organizationId });
    return created;
  }

  /**
   * Update a SecretRef. Only `name` and `value` are mutable.
   *
   * When `value` is provided and the org is Phase 2 ACTIVE, a new DEK inner-wrap
   * is generated (mirrors `create` Phase 2 logic). When `value` is provided and
   * the vault is NOT ACTIVE, routing depends on the EXISTING ref's phase
   * (secretrefser-1-1): a genuinely Phase-1 ref (plaintext by design) has its
   * plaintext overwritten via `vault.write`, but an EXISTING PHASE2 ref FAILS
   * CLOSED (VAULT_LOCKED / VAULT_STRANDED / SECRET_REF_UNREADABLE) — never
   * plaintext-overwrite ciphertext, which would corrupt the credential. Name-only
   * updates skip all Vault writes.
   */
  async update(organizationId: string, secretRefId: string, payload: UpdateSecretRefPayload, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    const ref = await this.repo.findOne({ where: { secretRefId, organizationId } });
    if (!ref) throw new NotFoundException('SecretRef not found');

    // Apply name change if provided.
    if (payload.name !== undefined) {
      ref.name = payload.name;
    }

    // Apply value change if provided.
    if (payload.value !== undefined) {
      // SVC-BUG-009: gate the LOCKED-check + phase routing on the WRITER (read-your-write)
      // so a value update right after a rotation/lock never wraps under a stale kekVersion.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });

      // SVC-BUG-313: a persisted-LOCKED vault must NOT accept a plaintext write.
      // Without this hard-fail, `isPhase2` is false and update() takes the Phase-1
      // branch, plaintext-overwriting the ciphertext KV path of an existing PHASE2
      // ref — which resolve() (ACTIVE + PHASE2 + wrappedDek) can then never unwrap.
      // The write must wait until an admin re-unlocks the vault via /verify-token.
      // A run in progress may still store the token it just refreshed.
      if (await this.isLockedForCaller(orgVault)) {
        throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
      }

      // secretrefser-1-1 (write-side twin of resolve()'s refIsPhase2 read gate): a
      // ref whose STORED value is ALREADY ciphertext. Either marker alone counts, so
      // a half-migrated row (only one of the two set) is treated as encrypted rather
      // than guessed — identical to resolve()'s refIsPhase2.
      const refIsPhase2 = ref.migrationState === SecretRefMigrationStateENUM.PHASE2 || ref.wrappedDek != null;

      const isPhase2 = orgVault?.status === OrgVaultStatusENUM.ACTIVE || (orgVault?.status === OrgVaultStatusENUM.LOCKED && refIsPhase2);

      if (isPhase2) {
        // Hold the shared rotation lock across the encrypt + KV-write + row save
        // (TOCTOU vs a concurrent rotation — see withRotationSharedLock), and INSIDE
        // it the per-ref update lock so sibling value-updates of THIS ref serialize
        // rather than desyncing the KV DEK from the row's wrappedDek (secretrefser-1-2).
        // The order is always rotation-shared → per-ref, so the two lock classes can
        // never deadlock.
        return this.withRotationSharedLock(organizationId, () => this.withSecretRefUpdateLock(secretRefId, () => this.rewritePhase2Value(organizationId, secretRefId, ref, payload.value!, actorUserId)));
      }

      // secretrefser-1-1: LOCKED already threw above, so a non-ACTIVE vault here is
      // STRANDED / UNINITIALIZED / absent — it CANNOT re-wrap. An EXISTING PHASE2 ref
      // must NOT fall to the plaintext branch below: overwriting its ciphertext KV
      // path with cleartext (while migrationState stays PHASE2) CORRUPTS the
      // credential — resolve() then fails closed (VAULT_STRANDED / unreadable) and a
      // plaintext secret sits at a ciphertext path, unreadable by every caller. FAIL
      // CLOSED instead, mirroring resolve()'s read-side gate. Only a genuinely
      // Phase-1 ref (plaintext by design) may take the plaintext overwrite.
      if (refIsPhase2) {
        if (orgVault?.status === OrgVaultStatusENUM.STRANDED) {
          throw new ConflictException(`VAULT_STRANDED — the organization's KEK is gone from Vault; PHASE2 secret ${secretRefId} cannot be re-encrypted (see runbooks/vault-dev-reinit.md)`);
        }
        throw new ConflictException(`SECRET_REF_UNREADABLE — secret ${secretRefId} is PHASE2 but its vault is ${orgVault?.status ?? 'absent'}; refusing to plaintext-overwrite its ciphertext`);
      }

      // Phase 1 fallback: a genuinely Phase-1 ref (plaintext by design) on a
      // Phase-1 / non-Phase-2 vault — overwrite plaintext in Vault KV via legacy write.
      await this.vault.write(ref.vaultPath, payload.value, {
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: actorUserId,
        source: SecretAccessSourceENUM.SVC,
        ipAddress,
      });
    }

    // Name-only and Phase-1 value updates land here. A rename onto a name
    // another ACTIVE ref already holds trips UQ_secret_refs_org_name — map it to
    // the documented 409 rather than letting a raw 23505 surface as a 500 (F2).
    let saved: SecretRef;
    try {
      saved = await this.repo.save(ref);
    } catch (err) {
      rethrowSecretRefNameCollision(err);
    }
    // Invalidate BEFORE the event: any listener (and any concurrent resolve
    // racing this return) must already be unable to read the superseded value.
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
    await this.events.sendMessage('secretref.updated', { secretRefId, organizationId });
    return saved;
  }

  /**
   * Phase-2 value re-wrap for update(): fresh DEK, encrypt value, inner-wrap the
   * DEK under K_derived, Transit outer-wrap, KV-write the ciphertext, then persist
   * the DEK_WRAP audit + row-save atomically. Extracted from update()'s value path
   * so the shared rotation lock AND the per-ref update lock (secretrefser-1-2) can
   * compose around it without deep inline nesting. MUST run inside both locks.
   */
  private async rewritePhase2Value(organizationId: string, secretRefId: string, ref: SecretRef, newValue: string, actorUserId: string): Promise<SecretRef> {
    // F4: update()'s `orgVault` was read before the lock and only routed the phase
    // decision; re-read under the lock for the crypto inputs.
    const lockedVault = await this.readOrgVaultUnderLock(organizationId);

    // RES-X-4: same class of cache-miss gate as createPhase2 — an org whose
    // K_derived can be durably auto-unsealed should be able to UPDATE a PHASE2
    // secret exactly as freely as it can CREATE one; leaving only createPhase2
    // wired would make update() the one write path still requiring a human.
    const kDerived = await this.ownedKey(lockedVault, lockedVault.kekVersion);
    if (!kDerived) {
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }

    const dek = crypto.randomBytes(32);
    const valueCt = aesGcmEncrypt(Buffer.from(newValue, 'utf8'), dek);
    const valueCtPacked = packAesGcm(valueCt);
    const innerBlob = aesGcmEncrypt(dek, kDerived);
    kDerived.fill(0);
    const innerBlobPacked = packAesGcm(innerBlob);
    const wrappedDek = await this.vault.transitEncrypt(lockedVault.transitKeyName, Buffer.from(innerBlobPacked, 'utf8'));

    // Capture the current KV version BEFORE overwriting it, so we can restore it if
    // the row save fails. Without this, a save failure leaves the KV holding
    // ciphertext encrypted under the NEW DEK while the row still references the OLD
    // wrappedDek — resolve() could then never unwrap the value (H4). 404 means there
    // is no prior version to restore (first write), which is fine.
    let priorKvVersion: number | null = null;
    try {
      priorKvVersion = (await this.vault.kvReadVersion(ref.vaultPath)).version;
    } catch {
      // No prior version (404) or transient read failure — nothing to roll back to.
      // Leave priorKvVersion null so the catch below is a no-op.
    }

    await this.vault.kvWriteVersion(ref.vaultPath, valueCtPacked);

    ref.wrappedDek = wrappedDek;
    ref.kekVersion = lockedVault.kekVersion;
    ref.migrationState = SecretRefMigrationStateENUM.PHASE2;

    try {
      // F7: the DEK_WRAP audit and the row save run in ONE transaction. They used to
      // be two independent writes with the audit first, so a failed row save left a
      // `succeeded: true` DEK_WRAP row describing a re-wrap that never landed — the
      // audit trail claimed the secret was now under a new DEK while the row still
      // pointed at the old one. createPhase2 already threads both through a single
      // EntityManager and softDelete (SVC-SEC-011) makes the same guarantee. The
      // compensating KV restore stays OUTSIDE the txn (Vault is not transactional).
      const saved = await this.dataSource.transaction(async (m) => {
        await m.save(SecretAccessLog, {
          organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          action: SecretAccessActionENUM.DEK_WRAP,
          succeeded: true,
        });
        return m.save(SecretRef, ref);
      });
      await this.events.sendMessage('secretref.updated', { secretRefId, organizationId });
      return saved;
    } catch (err) {
      // Compensating restore: roll the KV back to the version that the still-current
      // row's wrappedDek can unwrap. Best-effort — swallow restore failures so a
      // Vault hiccup during cleanup doesn't mask the original error. Mirrors
      // createPhase2's compensating-cleanup intent.
      if (priorKvVersion !== null) {
        await this.vault.kvRollback(ref.vaultPath, priorKvVersion).catch(() => {});
      }
      rethrowSecretRefNameCollision(err);
    }
  }

  /**
   * AssistService-only entry point: encrypt a plaintext provided through an
   * inline form and persist a SecretRef the LLM can reference by name. Never
   * called from a route the LLM has visibility into — the secret value comes
   * straight from the frontend on a separate (redacted) channel.
   *
   * Returns the user-facing variableName (== SecretRef.name) plus the
   * SecretRef id for downstream binding.
   */
  async createFromForm(organizationId: string, flowId: string, actorUserId: string, plaintext: string, displayName?: string): Promise<{ variableName: string; secretRefId: string }> {
    // Build a stable, distinguishable variable name. Pattern aligns with the
    // Assist tool contract: KF_VAR_<slug>_<rand>. The slug comes from the
    // displayName when provided so users can recognize the variable later.
    const slugSource =
      (displayName ?? 'secret')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'secret';
    const rand = randomUUID().split('-')[0];
    const variableName = `KF_VAR_${slugSource}_${rand}`;
    const created = await this.create(
      organizationId,
      {
        name: variableName,
        kind: SecretKindENUM.GENERIC,
        value: plaintext,
      },
      actorUserId,
    );
    // flowId is captured for the audit trail / future binding; the bindings
    // table is rebuilt by FlowService.update when the secret is wired into a
    // node, so no immediate insert here.
    void flowId;
    return { variableName: created.name, secretRefId: created.secretRefId };
  }

  /**
   * Reads and decrypts the raw string value of a SecretRef owned by the given org.
   *
   * Handles both Phase 1 (plaintext KV read) and Phase 2 (DEK inner-wrap + AES-GCM
   * decrypt). Called from connector credential resolvers, ADP proxy, webhook ingress,
   * webhook-poll guard, S3 signed-URL service, Assist org-key resolver, and Assist
   * user-key resolver.
   *
   * @param callerContext - Optional caller identifier written to the Phase-1 access
   *   log as `actorId`. Defaults to `'secret-ref-resolver'`. Pass a caller-specific
   *   string (e.g. `'runner-credential-resolver'`) so access logs are attributable.
   *   Non-breaking — existing callers that omit it get the default.
   *
   * @throws NotFoundException when no SecretRef matches the id (including soft-deleted/inactive rows — see isActive: true filter).
   * @throws ConflictException when the org's vault is Phase 2 ACTIVE but K_derived is not in cache.
   */
  async resolve(organizationId: string, secretRefId: string, callerContext = 'secret-ref-resolver'): Promise<string> {
    // Filter `isActive: true` at the access layer so soft-deleted refs (rotated-out
    // credentials marked inactive but retained for audit) cannot be decrypted. If
    // an instance row is somehow pointed at a soft-deleted ref (race during rotation,
    // bad rollback, buggy migration), fail loudly instead of decrypting stale creds.
    // Other callers (list, audit, restore) may legitimately need to see inactive
    // refs and use their own repo lookups — this filter is scoped to resolve() only.
    //
    // F5: the row read stays on the REPLICA for the hot path (this is the busiest
    // secret-read in the service — every vertex of every run goes through it),
    // but a replica MISS falls back to the writer. `reissueActive` creates a ref
    // and the OAuth-reconnect flow resolves it almost immediately afterwards, so
    // a lagging replica turned a healthy reconnect into a 404 at the runner. The
    // fallback only fires when the replica found nothing, so it costs one extra
    // round-trip on a path that was going to throw anyway — and it is not a
    // scoping bypass: the writer query carries the identical
    // (secretRefId, organizationId, isActive) predicate.
    let ref = await this.readRepo.findOne({ where: { secretRefId, organizationId, isActive: true } });
    if (!ref) {
      ref = await this.repo.findOne({ where: { secretRefId, organizationId, isActive: true } });
    }
    if (!ref) throw new NotFoundException(`SecretRef ${secretRefId} not found or inactive`);

    // SVC-BUG-009 / SVC-SEC-131: read the vault row from the WRITER. This row drives an
    // AUTHORIZATION gate (the LOCKED check immediately below), and a gate served off a
    // lagging replica re-opens the very window it exists to close. Same rationale as
    // create()'s gate at the top of this file and resolveSecretsForRun's in orgVault.service.
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });

    // SVC-SEC-131: FAIL CLOSED on a LOCKED vault — the read-path sibling of the
    // SVC-SEC-129 gate in OrgVaultService.resolveSecretsForRun. SVC-SEC-129 gated
    // only the run-secrets path; resolve() is the OTHER secret read path (runner
    // credential resolution, ADP mTLS proxy, webhook HMAC secrets, S3 signed URLs,
    // Assist LLM keys — ~18 call sites), and it consulted `orgVault.status` for
    // Phase-2 ROUTING only. A LOCKED vault therefore made isPhase2 false and fell
    // straight through to the Phase-1 plaintext KV read at the bottom of this
    // method, so after a platform admin locked a compromised org every caller kept
    // receiving secrets — the lock was advisory for the precise incident it exists
    // for. Reject BEFORE any decrypt or plaintext read. (A null orgVault is a
    // Phase-1-only org with no vault row — legitimately resolvable.)
    //
    // ConflictException (409), not orgVault's ServiceUnavailable (503): every other
    // VAULT_LOCKED throw in THIS service is a 409, and callers already handle that
    // contract. Both are non-retryable-by-the-caller; an admin must /verify-token.
    //
    // D14: a run that was in progress when the vault was locked may finish.
    const locked = orgVault?.status === OrgVaultStatusENUM.LOCKED;
    if (await this.isLockedForCaller(orgVault)) {
      await this.recordResolveRefusalAudit(organizationId, secretRefId, callerContext, 'vault-locked-on-resolve');
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be read');
    }

    // FAIL CLOSED when the ref is Phase-2 but the Phase-2 read cannot be performed.
    //
    // A PHASE2 ref's KV path holds the aes-gcm-packed CIPHERTEXT written by
    // kvWriteVersion — NOT a secret anyone can use. The Phase-1 fallback at the
    // bottom of this method is a raw vault.read() of that SAME path, so every
    // condition that makes `isPhase2` false for a Phase-2 ref (a STRANDED vault
    // after a Vault storage wipe, a vault row that regressed to UNINITIALIZED, a
    // half-migrated row whose wrappedDek went missing) used to fall straight
    // through and hand that ciphertext blob back to the caller AS the secret.
    // resolve()'s ~18 call sites do not — and cannot — tell the difference: the
    // connector credential resolver, the ADP mTLS proxy, the webhook HMAC
    // verifier and the S3 signed-URL signer all forward the returned string to a
    // third party as an API key / signing secret. Silent auth failures against
    // vendors, or worse a ciphertext blob written into an outbound request, are
    // the observable result.
    //
    // The write side of this invariant is the in-file BUG-011 note (createPhase1
    // must never plaintext-write a STRANDED vault); this is its read-side twin.
    // A ref counts as Phase-2 if EITHER marker is set, so a row with only one of
    // the two also refuses rather than guessing.
    const refIsPhase2 = ref.migrationState === SecretRefMigrationStateENUM.PHASE2 || ref.wrappedDek != null;
    const canReadPhase2 = (orgVault?.status === OrgVaultStatusENUM.ACTIVE || locked) && ref.migrationState === SecretRefMigrationStateENUM.PHASE2 && ref.wrappedDek != null;
    if (refIsPhase2 && !canReadPhase2) {
      await this.recordResolveRefusalAudit(organizationId, secretRefId, callerContext, 'phase2-ref-unreadable-on-resolve');
      // ConflictException (409) matches the VAULT_LOCKED gate above so callers'
      // existing catch/envelope handling is unchanged — every one of them
      // log-and-rethrows. The message names the actual condition so an operator
      // can tell "run the vault-dev-reinit cascade" from "this row is corrupt".
      if (orgVault?.status === OrgVaultStatusENUM.STRANDED) {
        throw new ConflictException(`VAULT_STRANDED — the organization's KEK is gone from Vault; PHASE2 secret ${secretRefId} cannot be decrypted (see runbooks/vault-dev-reinit.md)`);
      }
      throw new ConflictException(`SECRET_REF_UNREADABLE — secret ${secretRefId} is PHASE2 but its vault is ${orgVault?.status ?? 'absent'} and/or its wrapped DEK is missing; refusing to return the stored ciphertext`);
    }

    // Phase 2 read requires all three — vault ACTIVE, ref already migrated to PHASE2, and DEK
    // present. The migration state machine guarantees wrappedDek != null iff migrationState ==
    // PHASE2; the redundancy is defense in depth against transient migration states where one but
    // not the other might be temporarily set. See orgVault.service.ts Step 4f (atomic update) and
    // Step 4i (rollback nulls wrappedDek atomically with state reset to PHASE1).
    const isPhase2 = canReadPhase2;

    if (isPhase2) {
      // Phase 2: transit-decrypt the wrapped DEK, then AES-GCM decrypt the value blob.
      //
      // SVC-BUG-008: the ref's inner blob was AES-GCM-wrapped under the K_derived
      // for the REF's own kekVersion (set on createPhase2 / rewrap), which may be
      // the vault's `previous` version during/just-after a KEK rotation (the vault
      // bumps kekVersion before every ref is rewrapped). Fetch K_derived by
      // ref.kekVersion, NOT orgVault.kekVersion — the cache holds current AND
      // previous keyed by version, so keying on the vault's current version would
      // decrypt under the wrong (or missing) key → GCM auth-tag failure whenever the
      // ref lags a just-rotated vault. orgVault.kekVersion stays the Phase-2 gate above.
      //
      // A PHASE2 ref always carries a non-null kekVersion (DB CHECK constraint +
      // the isPhase2 gate above), so this guard is defensive: a corrupt row must
      // fail loudly rather than fetch K_derived under `undefined`.
      if (ref.kekVersion == null) {
        throw new ConflictException('VAULT_LOCKED — secret ref is missing its key version; admin must re-verify the vault');
      }
      // Snapshot NOW, while narrowed to `number` — `ref` is reassigned to `fresh`
      // below in one branch, and TS cannot carry the null-check narrowing through
      // that reassignment. Whenever this method reaches the ensureUnsealed call
      // further down, `ref` is still this original object (reassignment only
      // happens alongside a cache HIT, which would already have exited that
      // branch), so `refKekVersion` and `ref.kekVersion` stay in lockstep.
      const refKekVersion = ref.kekVersion;
      let kDerivedShared = locked ? await this.vaultLock.keyForRunInProgress(orgVault, refKekVersion) : this.kDerivedCache.getForKekVersion(organizationId, refKekVersion);
      if (!kDerivedShared && !locked) {
        // F5: a cache miss for THIS ref's kekVersion has two causes that look
        // identical from here — the vault genuinely needs /verify-token, or the
        // replica handed us a pre-rotation row whose kekVersion finalizeRotation
        // has already retired (the cache holds only current + previous, so the
        // retired version is gone while the rewrapped row is still only on the
        // writer). Re-read the row from the writer once and retry before
        // reporting VAULT_LOCKED — an operator sent to /verify-token for a
        // healthy secret has no way to discover the real cause.
        const fresh = await this.repo.findOne({ where: { secretRefId, organizationId, isActive: true } });
        if (fresh?.kekVersion != null && fresh.kekVersion !== refKekVersion) {
          kDerivedShared = this.kDerivedCache.getForKekVersion(organizationId, fresh.kekVersion);
          if (kDerivedShared) ref = fresh;
        }
      }
      // RES-X-4 spec §5.3: still cold after the stale-replica retry above — try
      // durably auto-unsealing from the Transit-sealed blob before giving up.
      // Returns undefined on any refusal/failure, so the VAULT_LOCKED throw
      // below is unchanged when auto-unseal doesn't apply.
      if (!kDerivedShared && !locked) {
        kDerivedShared = await this.orgVaultUnseal.ensureUnsealed(organizationId, refKekVersion);
      }
      if (!kDerivedShared) {
        throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be read');
      }
      // SVC-BUG-010 (read-path sibling of the closed BUG-314): getForKekVersion
      // returns the cache buffer BY REFERENCE. A concurrent rotation/verify
      // (setCurrent → zeroEntry, or adminLock → drop) zeroes that buffer IN PLACE
      // while this resolve is suspended at the tokenCreate/transitDecrypt awaits
      // below, so the in-flight aesGcmDecrypt would run against an all-zero key →
      // corrupt/failed plaintext for a legitimate concurrent read. Own a copy for
      // the decrypt's duration (mirrors runRotationTask's clone-before-use) and zero
      // the COPY in finally — never the cache's shared buffer.
      const kDerived = locked ? kDerivedShared : Buffer.from(kDerivedShared);
      // SVC-SEC-004: Phase-1 reads self-audit through vault.read → execute() →
      // recordAccess, but Phase-2's tokenCreate/transitDecrypt/kvReadVersion calls
      // all BYPASS execute(), so a migrated org's credential resolutions would leave
      // NO audit trail. Emit a DEK_UNWRAP row here — the read-side mirror of the
      // DEK_WRAP write audit (createPhase2) — with succeeded=true on success and
      // succeeded=false when the unwrap throws (SVC-SEC-012: the failed access
      // attempt must NOT vanish). The crypto/return behaviour below is unchanged.
      try {
        // Canonical tokenCreate pattern — mirrors OrgVaultService.resolveSecrets() exactly.
        // A short-lived child token scoped to the decrypt policy is safer than using the
        // long-lived service token directly, and avoids reaching into VaultClient internals.
        // See OrgVaultService around line 921 for the canonical usage.
        const childToken = await this.vault.tokenCreate({
          policies: ['svc-org-vault-decrypt'],
          metadata: { org_id: organizationId },
          ttlSeconds: 60,
        });
        const innerBlobBuf = await this.vault.transitDecrypt(orgVault.transitKeyName, ref.wrappedDek!, { childToken: childToken.clientToken });
        const innerBlob = unpackAesGcm(innerBlobBuf.toString('utf8'));
        const dek = aesGcmDecrypt(innerBlob, kDerived);
        const { value: valueCtPacked } = await this.vault.kvReadVersion(ref.vaultPath);
        const valueCt = unpackAesGcm(valueCtPacked);
        const plainBuf = aesGcmDecrypt(valueCt, dek);
        await this.recordDekUnwrapAudit(organizationId, secretRefId, callerContext, true);
        return plainBuf.toString('utf8');
      } catch (err) {
        // Audit the failed unwrap (succeeded=false) BEFORE re-throwing the original
        // vault/crypto error unchanged — callers observe the same error they did
        // pre-audit, but the failed read attempt is now recorded.
        await this.recordDekUnwrapAudit(organizationId, secretRefId, callerContext, false, (err as Error)?.message);
        throw err;
      } finally {
        // SVC-BUG-010: zero the OWNED copy (never the cache's shared buffer, which a
        // concurrent rotation/verify owns the lifecycle of).
        kDerived.fill(0);
      }
    }

    // Phase 1: plaintext KV read. actorId is the caller-supplied context so each
    // call site is attributable in the secret_access_logs table (XC-secrets-F1).
    return this.vault.read(ref.vaultPath, {
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.SYSTEM,
      actorId: callerContext,
      source: SecretAccessSourceENUM.SVC,
    });
  }

  /**
   * Write a resolve()-refusal audit row (KEK_VERIFY, succeeded=false). Shared by
   * the two fail-closed read gates: the LOCKED-vault gate (SVC-SEC-131) and the
   * PHASE2-ref-on-a-non-ACTIVE-vault gate (F1). Both refuse a credential read on
   * vault state, so both must leave the same shape of trail. SYSTEM actor +
   * caller-supplied actorId so each resolve() call site is attributable,
   * matching the Phase-1 vault.read access-log shape.
   *
   * Reliability (SVC-SEC-012): the write is AWAITED so a persistence failure is
   * observed synchronously rather than silently fire-and-forget dropped, but it
   * is wrapped in try/catch so an audit-infra hiccup NEVER fails the resolve
   * (the credential read has already succeeded / the real error is already in
   * flight on the failure path) AND never vanishes silently — a failed audit
   * write is surfaced at ERROR level for alerting. A single INSERT keeps the
   * hot resolve loop's added latency to one bounded round-trip, same as the
   * DEK_WRAP write path.
   */
  private async recordResolveRefusalAudit(organizationId: string, secretRefId: string, actorId: string, errorReason: string): Promise<void> {
    try {
      await this.secretAccessLogWrite.save({
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId,
        source: SecretAccessSourceENUM.SVC,
        // KEK_VERIFY deliberately mirrors the SVC-SEC-129 gate in orgVault.service
        // so ONE audit query surfaces every vault-state refusal across both
        // secret-read paths; `errorReason` distinguishes which gate fired
        // ('vault-locked-on-resolve' vs 'phase2-ref-unreadable-on-resolve').
        action: SecretAccessActionENUM.KEK_VERIFY,
        succeeded: false,
        errorReason,
      });
    } catch (auditErr) {
      // Same policy as recordDekUnwrapAudit: never silently drop, never let the
      // audit sink change the outcome — the refusal below throws regardless.
      this.logger.error('SecretAccessLog resolve-refusal insert failed — audit entry dropped', {
        message: (auditErr as Error)?.message,
        // WS-4b: `refId`, not `secretRefId` — the latter is close enough to
        // KFLogger's redaction key patterns to risk being scrubbed (or to
        // create the false impression this non-secret id is protected). The
        // value is a SecretRef row id, never the plaintext secret.
        refId: secretRefId,
        organizationId,
        errorReason,
      });
    }
  }

  private async recordDekUnwrapAudit(organizationId: string, secretRefId: string, actorId: string, succeeded: boolean, errorReason?: string): Promise<void> {
    try {
      await this.secretAccessLogWrite.save({
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId,
        source: SecretAccessSourceENUM.SVC,
        action: SecretAccessActionENUM.DEK_UNWRAP,
        succeeded,
        errorReason,
      });
    } catch (auditErr) {
      // No silent drop (SVC-SEC-012): audit-trail loss is a compliance gap worth
      // alerting on. Log at ERROR with structured fields; do NOT rethrow — the
      // resolve outcome must not hinge on the audit sink's availability.
      this.logger.error('SecretAccessLog DEK_UNWRAP insert failed — audit entry dropped', {
        message: (auditErr as Error)?.message,
        // WS-4b: see recordResolveRefusalAudit above — `refId`, not `secretRefId`.
        refId: secretRefId,
        organizationId,
        succeeded,
      });
    }
  }

  /**
   * Resolves the plaintext value of a SecretRef by its user-facing variableName
   * (== SecretRef.name, e.g. `KF_VAR_<slug>_<rand>`), org-scoped. Thin wrapper over
   * resolve() that first maps name → secretRefId.
   *
   * Used by the Assist credential tools (create_connector_instance, test_credentials)
   * to DEREFERENCE a `{ variableName }` credential reference into the real value
   * server-side. The plaintext stays on the server — it is written to the connector
   * envelope / passed to the test adapter, but is NEVER returned to the model. The
   * `{ variableName }` indirection keeps raw secrets out of the LLM during collection;
   * this resolver closes the loop on the trusted server side.
   *
   * @throws NotFoundException when no active SecretRef with that name exists in the org.
   */
  async resolveByVariableName(organizationId: string, variableName: string, callerContext = 'assist-creds-ref-resolver'): Promise<string> {
    // F5, one level up: the name → secretRefId map stays on the REPLICA, but a
    // replica MISS falls back to the writer. The Assist credential flow creates a
    // ref and dereferences it moments later (the user supplies a value, then
    // create_connector_instance / test_credentials passes the `{ variableName }`
    // back), so a lagging replica 404s a ref that certainly exists — and resolve()'s
    // own F5 fallback cannot rescue it, because the miss happens here, before
    // resolve() is ever reached. The kekVersion half of F5 needs no mirror: this
    // method hands off a secretRefId and resolve() owns the row read from there.
    // Not a scoping bypass — the writer query carries the identical
    // (organizationId, name, isActive) predicate.
    let ref = await this.readRepo.findOne({ where: { organizationId, name: variableName, isActive: true } });
    if (!ref) {
      ref = await this.repo.findOne({ where: { organizationId, name: variableName, isActive: true } });
    }
    if (!ref) throw new NotFoundException(`SecretRef variable "${variableName}" not found or inactive`);
    return this.resolve(organizationId, ref.secretRefId, callerContext);
  }

  /**
   * Flip a SecretRef row's `isActive` to false using the caller's
   * EntityManager so the change joins their outer transaction. Writes a DELETE
   * audit log entry through the same EntityManager.
   *
   * Used by ConnectorInstanceService.update during credential rotation: the
   * old ref must become inactive in the SAME txn that inserts the new ref,
   * otherwise the partial unique index
   * UQ_secret_refs_org_name (WHERE isActive = true) rejects the new row
   * because two active rows would share (orgId, name).
   *
   * Does NOT touch Vault — the rotation path performs best-effort vault
   * cleanup AFTER the outer txn commits via the existing `softDelete` (which
   * is idempotent on an already-inactive row: it sees isActive=false, checks
   * bindings, then either no-ops the save or hard-removes + vault.delete).
   */
  async markInactive(em: EntityManager, organizationId: string, secretRefId: string, actorUserId: string): Promise<void> {
    const result = await em.update(SecretRef, { secretRefId, organizationId }, { isActive: false });
    // affected===0 means the (id, org) pair didn't match a row — surface this
    // loudly so a stale oldSecretRefId in the rotation path doesn't silently
    // skip the unique-index-collision fix.
    if (result.affected === 0) {
      throw new NotFoundException(`SecretRef ${secretRefId} not found in org ${organizationId} (markInactive)`);
    }
    await em.save(SecretAccessLog, {
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: actorUserId,
      source: SecretAccessSourceENUM.SVC,
      action: SecretAccessActionENUM.DELETE,
      succeeded: true,
    });
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
  }

  async softDelete(organizationId: string, secretRefId: string, actorUserId: string, ipAddress?: string): Promise<{ hardDeleted: boolean }> {
    const ref = await this.repo.findOne({
      where: { secretRefId, organizationId },
    });
    if (!ref) throw new NotFoundException('SecretRef not found');

    const bindingCount = await this.bindingRepo.count({
      where: { secretRefId, organizationId },
    });

    // SVC-SEC-011: a credential deletion — the most sensitive lifecycle op — MUST
    // leave a durable DELETE SecretAccessLog row on BOTH branches. Previously only
    // the sibling markInactive() audited; softDelete audited neither the retain
    // branch nor the hard-delete branch, so audit completeness hinged on which entry
    // point performed the deletion. Unlike the read hot-path (where an audit-write
    // failure is logged-not-fatal, WS-4b), a delete is a destructive user mutation:
    // an audit-write failure MUST FAIL THE DELETE. The mutation + audit therefore run
    // in ONE transaction so a dropped audit row rolls the deletion back (retryable)
    // rather than leaving an unaudited destructive change. Shape mirrors markInactive.
    const deleteAudit = {
      organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: actorUserId,
      source: SecretAccessSourceENUM.SVC,
      action: SecretAccessActionENUM.DELETE,
      succeeded: true,
    };

    if (bindingCount > 0) {
      // Retain branch: flip isActive=false + write the DELETE audit atomically.
      await this.dataSource.transaction(async (m) => {
        await m.update(SecretRef, { secretRefId, organizationId }, { isActive: false });
        await m.save(SecretAccessLog, deleteAudit);
      });
      await this.events.sendMessage('secretref.deleted', {
        secretRefId,
        organizationId,
        hardDeleted: false,
      });
      this.resolvedSecretCache.invalidate(organizationId, secretRefId);
      return { hardDeleted: false };
    }

    // Hard branch: write the DELETE audit + remove the row atomically, THEN the
    // best-effort external Vault purge (Vault is not transactional). Ordering the
    // Vault purge AFTER the commit means a rolled-back removal (e.g. audit-write
    // failure) never orphans a live row whose Vault path was already destroyed —
    // the prior order (vault delete then repo.remove) could leave exactly that.
    //
    // F3: `kvDeleteMetadata`, NOT `vault.delete`. The controller documents this
    // branch as "the row and Vault path are hard-deleted", but `vault.delete` is
    // a KV-v2 soft delete of the CURRENT version only — every prior version
    // (the original Phase-1 plaintext, every pre-update value) stayed readable
    // via kvReadVersion(path, n), and the path's metadata persisted. Deleting
    // the KV metadata destroys all versions + metadata in one irreversible call,
    // which is what "hard delete" has to mean for credential material.
    await this.dataSource.transaction(async (m) => {
      await m.save(SecretAccessLog, deleteAudit);
      await m.remove(SecretRef, ref);
    });
    await this.vault
      .kvDeleteMetadata(ref.vaultPath, {
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: actorUserId,
        source: SecretAccessSourceENUM.SVC,
        ipAddress,
      })
      .catch((err) => {
        // SVC-SEC-011 (hard-branch observability): the row + DELETE audit already
        // committed, so the deletion STANDS; a failed best-effort Vault delete leaves
        // ORPHANED Vault material. Surface it at ERROR (structured) instead of silently
        // swallowing so ops can reconcile the orphaned path. Never rethrow — the delete
        // is already done and must not appear to fail.
        this.logger.error('softDelete: best-effort Vault delete failed after row removal — Vault material may be orphaned', {
          message: (err as Error)?.message,
          secretRefId,
          organizationId,
        });
      });
    await this.events.sendMessage('secretref.deleted', {
      secretRefId,
      organizationId,
      hardDeleted: true,
    });
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
    return { hardDeleted: true };
  }
}
