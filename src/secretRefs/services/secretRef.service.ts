import { ConflictException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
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
import { decryptToken, decryptValue, encryptValue, openUnderKey, removeTransitLayer, sealUnderKey, isSameValue, isSameVault } from '../../orgVault/utils/envelope.util.js';
import { SecretValuePurgeService } from './secretValuePurge.service.js';

export interface UpdateSecretRefPayload {
  name?: string;
  value?: string;
  /** The value that `value` was made from: if the secret has another one by now, it stays ({@link SecretValueSupersededException}). */
  replaces?: string;
}

/** The secret has got a newer value while this one was on its way, and keeps it (svc-919-02). */
export class SecretValueSupersededException extends ConflictException {
  constructor(secretRefId: string) {
    super({ code: 'SECRET_VALUE_SUPERSEDED', message: `Secret ${secretRefId} has got a newer value meanwhile; this one was not stored`, secretRefId });
  }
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

/** How often a read or a write starts again because the row it was based on has changed meanwhile. */
const MAX_ATTEMPTS = 5;

/** A value encrypted for a PHASE2 secret: what goes to Vault KV, and what goes to the row. */
interface EncryptedValue {
  stored: string;
  wrappedDek: string;
  kekVersion: number;
}

/** A read that failed. `audit` is recorded only when the read is not tried again. */
class ReadFailure extends Error {
  constructor(
    readonly reason: Error,
    readonly audit?: () => Promise<void>,
  ) {
    super(reason.message, { cause: reason });
  }
}

const isPhase2Ref = (ref: SecretRef): boolean => ref.migrationState === SecretRefMigrationStateENUM.PHASE2 || ref.wrappedDek != null;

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
    private readonly values: SecretValuePurgeService,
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
    return this.kDerivedCache.getForKekVersion(organizationId, kekVersion) ?? this.orgVaultUnseal.ensureUnsealed(organizationId, kekVersion);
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

    // Determine if this org has Phase 2 vault initialized. SVC-BUG-009: read the
    // gating vault row from the WRITER — a create landing right after a rotation/lock
    // must not wrap under a stale kekVersion or mis-fire the LOCKED gate off the replica.
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });

    // SVC-BUG-313: a persisted-LOCKED vault is a Phase-2 vault that has been locked
    // (adminLock sets status=LOCKED in the row). It must NEVER accept a plaintext
    // Phase-1 write. Genuine Phase-1 is only "no vault" or UNINITIALIZED.
    if (orgVault?.status === OrgVaultStatusENUM.LOCKED) {
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }
    // svc-100-05 / svc-101-06: the same goes for a STRANDED one. The organization
    // chose encryption, so a plaintext secret must not appear without a word.
    this.assertNotStranded(orgVault);

    const isPhase2 = orgVault?.status === OrgVaultStatusENUM.ACTIVE;

    if (isPhase2) {
      return this.createPhase2(organizationId, secretRefId, dto, actorUserId, em);
    }

    // Phase 1 fallback: write plaintext to Vault KV.
    return this.createPhase1(organizationId, secretRefId, dto, actorUserId, ipAddress, em);
  }

  private assertNotStranded(orgVault: OrganizationVault | null): void {
    if (orgVault?.status === OrgVaultStatusENUM.STRANDED) {
      throw new ConflictException("VAULT_STRANDED — the organization's KEK is gone from Vault; secrets cannot be written (see runbooks/vault-dev-reinit.md)");
    }
  }

  /** The vault row for a PHASE2 write, from the writer, or a refusal. */
  private async readWritableVault(organizationId: string): Promise<OrganizationVault> {
    const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });
    this.assertNotStranded(orgVault);
    if (!orgVault || orgVault.status === OrgVaultStatusENUM.UNINITIALIZED || (await this.isLockedForCaller(orgVault))) {
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }
    return orgVault;
  }

  /**
   * Encrypt a value under a new DEK, and the DEK under the organization's current
   * key and KEK. Undefined when a key change has ended since the vault row was
   * read: that key is gone, so the write starts again from the new row.
   */
  private async encrypt(orgVault: OrganizationVault, value: string): Promise<EncryptedValue | undefined> {
    // RES-X-4: auto-unseal can recover the key from the Transit-sealed blob.
    const kDerived = await this.ownedKey(orgVault, orgVault.kekVersion);
    if (!kDerived) {
      const { organizationId } = orgVault;
      if (!isSameVault(orgVault, await this.orgVaultWrite.findOne({ where: { organizationId } }))) return undefined;
      throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
    }
    const dek = crypto.randomBytes(32);
    try {
      return { stored: encryptValue(value, dek), wrappedDek: await sealUnderKey(this.vault, orgVault.transitKeyName, dek, kDerived), kekVersion: orgVault.kekVersion };
    } finally {
      dek.fill(0);
      kDerived.fill(0);
    }
  }

  /**
   * Whether the vault is still as it was when a PHASE2 value was encrypted for
   * it. Holds the row until the transaction ends, so the end of a key change,
   * which needs it for itself, either comes first and is seen here, or waits
   * and then sees the secret this transaction writes. That replaces an advisory
   * lock held across the Vault calls, which cost each write one or two more
   * connections and refused all writes during a key change (svc-101-03).
   */
  private async vaultUnchanged(em: EntityManager, orgVault: OrganizationVault | null, organizationId: string): Promise<boolean> {
    const now = await em.findOne(OrganizationVault, { where: { organizationId }, lock: { mode: 'pessimistic_read' } });
    return isSameVault(now, orgVault);
  }

  /** The value, or the vault, kept changing while it was being written. Nothing was written. */
  private keepsChanging(): ConflictException {
    return new ConflictException('SECRET_WRITE_CONFLICT — the secret or its vault is being changed; try again');
  }

  /**
   * Phase 2 create. The value is written to a reserved path first; the row, its
   * audit entry and the claim on the path are one transaction, so whatever
   * fails, there is either a readable secret or nothing (SecretValuePurgeService).
   *
   * When `em` is provided, that transaction is the caller's (used by
   * ConnectorInstanceService.update to make a rotation atomic with the
   * ConnectorInstance row save). If it rolls back, the path is still listed and
   * is destroyed by the sweep.
   */
  private async createPhase2(organizationId: string, secretRefId: string, dto: CreateSecretRefDTO, actorUserId: string, em?: EntityManager): Promise<SecretRef> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const orgVault = await this.readWritableVault(organizationId);
      const encrypted = await this.encrypt(orgVault, dto.value);
      if (!encrypted) continue;
      const { stored, wrappedDek, kekVersion } = encrypted;
      const vaultPath = await this.values.reserve(organizationId);
      await this.vault.kvWriteVersion(vaultPath, stored);

      const insert = async (m: EntityManager): Promise<SecretRef | undefined> => {
        if (!(await this.vaultUnchanged(m, orgVault, organizationId)) || !(await this.values.claim(m, organizationId, vaultPath))) return undefined;
        const row = await m.save(SecretRef, { secretRefId, organizationId, name: dto.name, kind: dto.kind, vaultPath, wrappedDek, kekVersion, migrationState: SecretRefMigrationStateENUM.PHASE2, isActive: true });
        await m.save(SecretAccessLog, this.dekWrapAudit(organizationId, secretRefId, actorUserId));
        return row;
      };
      const saved = await this.insertRow(insert, organizationId, secretRefId, em);
      if (saved) return saved;
    }
    throw this.keepsChanging();
  }

  /** Phase 1 create: the value is stored in Vault KV as it is. Otherwise like {@link createPhase2}. */
  private async createPhase1(organizationId: string, secretRefId: string, dto: CreateSecretRefDTO, actorUserId: string, ipAddress?: string, em?: EntityManager): Promise<SecretRef> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const vaultPath = await this.values.reserve(organizationId);
      await this.vault.write(vaultPath, dto.value, { organizationId, secretRefId, actorType: SecretAccessActorTypeENUM.USER, actorId: actorUserId, source: SecretAccessSourceENUM.SVC, ipAddress });
      const insert = async (m: EntityManager): Promise<SecretRef | undefined> => {
        if (!(await this.values.claim(m, organizationId, vaultPath))) return undefined;
        return m.save(SecretRef, { secretRefId, organizationId, name: dto.name, kind: dto.kind, vaultPath, migrationState: SecretRefMigrationStateENUM.PHASE1, isActive: true });
      };
      const saved = await this.insertRow(insert, organizationId, secretRefId, em);
      if (saved) return saved;
    }
    throw this.keepsChanging();
  }

  private async insertRow(insert: (m: EntityManager) => Promise<SecretRef | undefined>, organizationId: string, secretRefId: string, em?: EntityManager): Promise<SecretRef | undefined> {
    let saved: SecretRef | undefined;
    try {
      saved = await (em ? insert(em) : this.dataSource.transaction(insert));
    } catch (err) {
      rethrowSecretRefNameCollision(err);
    }
    // secretrefser-1-3: emit secretref.created INLINE only on the standalone
    // (self-committing) path. When `em` is supplied we are inside the caller's
    // STILL-OPEN outer transaction (reissueActive → reissueOAuthInstance.util),
    // and KFEventEmitterV2 dispatches @OnEvent consumers SYNCHRONOUSLY on their
    // own connections — so emitting here lets a consumer durably record a create
    // that a later step then rolls back. The transaction OWNER emits it AFTER
    // commit instead (reissueActive for its own txn; the util for the caller's).
    if (saved && !em) await this.events.sendMessage('secretref.created', { secretRefId, organizationId });
    return saved;
  }

  private dekWrapAudit(organizationId: string, secretRefId: string, actorUserId: string) {
    return { organizationId, secretRefId, actorType: SecretAccessActorTypeENUM.USER, actorId: actorUserId, source: SecretAccessSourceENUM.SVC, action: SecretAccessActionENUM.DEK_WRAP, succeeded: true };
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
   * happen outside the txn (Vault is external); a value whose row never commits
   * is destroyed by the sweep of SecretValuePurgeService.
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
   * Update an active SecretRef. Only `name` and `value` are mutable, and only
   * the columns that belong to them are written, to a row locked for it: a
   * delete, rename or key change that happens meanwhile is not undone
   * (svc-100-04, svc-101-04).
   *
   * A new value goes to a new Vault path, and one transaction moves the row
   * there. In a Phase 2 ACTIVE org it is encrypted, also for a ref that was
   * PHASE1; the plaintext it had is destroyed (svc-101-05). When the vault is
   * NOT ACTIVE, a genuinely Phase-1 ref (plaintext by design) gets a new
   * plaintext, but a PHASE2 ref FAILS CLOSED (VAULT_LOCKED / VAULT_STRANDED /
   * SECRET_REF_UNREADABLE).
   *
   * A value that was stored by somebody else since this call began is newer and
   * stays: {@link SecretValueSupersededException} (svc-919-02).
   */
  async update(organizationId: string, secretRefId: string, payload: UpdateSecretRefPayload, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    let saved: SecretRef;
    try {
      saved = payload.value === undefined ? await this.rename(organizationId, secretRefId, payload.name) : await this.replaceValue(organizationId, secretRefId, { ...payload, value: payload.value }, actorUserId, ipAddress);
    } catch (err) {
      // A rename onto a name another ACTIVE ref already holds (F2).
      rethrowSecretRefNameCollision(err);
    }
    // Invalidate BEFORE the event: any listener (and any concurrent resolve
    // racing this return) must already be unable to read the superseded value.
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
    await this.events.sendMessage('secretref.updated', { secretRefId, organizationId });
    return saved;
  }

  private async rename(organizationId: string, secretRefId: string, name: string | undefined): Promise<SecretRef> {
    return this.dataSource.transaction(async (m) => {
      const ref = await this.lockActiveRef(m, organizationId, secretRefId);
      if (name === undefined) return ref;
      await m.update(SecretRef, { secretRefId, organizationId }, { name });
      return Object.assign(ref, { name });
    });
  }

  private async lockActiveRef(m: EntityManager, organizationId: string, secretRefId: string): Promise<SecretRef> {
    const ref = await m.findOne(SecretRef, { where: { secretRefId, organizationId, isActive: true }, lock: { mode: 'pessimistic_write' } });
    if (!ref) throw new NotFoundException('SecretRef not found');
    return ref;
  }

  /** How many values the secret has had. In a transaction that holds the row it cannot change any more. */
  private async valueVersion(m: Pick<EntityManager, 'query'>, organizationId: string, secretRefId: string): Promise<number | undefined> {
    const rows: Array<{ valueVersion: number }> = await m.query(`SELECT "valueVersion" FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, organizationId]);
    return rows[0]?.valueVersion;
  }

  private async replaceValue(organizationId: string, secretRefId: string, { value, name, replaces }: UpdateSecretRefPayload & { value: string }, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    // Once, not at every attempt: whatever makes this start again, a value that
    // was stored since then is newer. And before anything else is read.
    const version = await this.valueVersion(this.dataSource, organizationId, secretRefId);
    if (replaces !== undefined) {
      const ref = await this.repo.findOne({ where: { secretRefId, organizationId, isActive: true } });
      if (!ref) throw new NotFoundException('SecretRef not found');
      const now = await this.readCurrent(ref, actorUserId);
      if (now === value) return this.rename(organizationId, secretRefId, name);
      if (now !== replaces) throw new SecretValueSupersededException(secretRefId);
    }
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const before = await this.repo.findOne({ where: { secretRefId, organizationId, isActive: true } });
      if (!before) throw new NotFoundException('SecretRef not found');
      // SVC-BUG-009: gate the LOCKED-check + phase routing on the WRITER (read-your-write).
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });
      // SVC-BUG-313: a persisted-LOCKED vault takes no write until an admin
      // unlocks it. A run in progress may still store the token it just refreshed.
      if (await this.isLockedForCaller(orgVault)) {
        // The unlock takes a run's permission away too, because it is not needed any more.
        if (!isSameVault(orgVault, await this.orgVaultWrite.findOne({ where: { organizationId } }))) continue;
        throw new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be written');
      }
      const encryptWith = this.vaultForNewValue(before, orgVault);
      const encrypted = encryptWith && (await this.encrypt(encryptWith, value));
      if (encryptWith && !encrypted) continue;

      const vaultPath = await this.values.reserve(organizationId);
      if (encrypted) await this.vault.kvWriteVersion(vaultPath, encrypted.stored);
      else await this.vault.write(vaultPath, value, { organizationId, secretRefId, actorType: SecretAccessActorTypeENUM.USER, actorId: actorUserId, source: SecretAccessSourceENUM.SVC, ipAddress });

      const moved = await this.dataSource.transaction(async (m) => {
        if (!(await this.vaultUnchanged(m, orgVault, organizationId))) return undefined;
        const ref = await this.lockActiveRef(m, organizationId, secretRefId);
        // Migrated meanwhile: it must not become plaintext again.
        if (!encrypted && isPhase2Ref(ref)) return undefined;
        if ((await this.valueVersion(m, organizationId, secretRefId)) !== version) return 'superseded';
        if (!(await this.values.claim(m, organizationId, vaultPath))) return undefined;
        const left = ref.vaultPath;
        const changes = {
          vaultPath,
          ...(name === undefined ? {} : { name }),
          ...(encrypted ? { wrappedDek: encrypted.wrappedDek, kekVersion: encrypted.kekVersion, migrationState: SecretRefMigrationStateENUM.PHASE2 } : { migrationState: SecretRefMigrationStateENUM.PHASE1 }),
        };
        // `pendingKvDestroyVersion` is about the path the ref leaves, which is destroyed as a whole.
        await m.update(SecretRef, { secretRefId, organizationId }, { ...changes, pendingKvDestroyVersion: () => 'NULL' });
        await m.query(`UPDATE "secret_refs" SET "valueVersion" = "valueVersion" + 1 WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, organizationId]);
        await this.values.discard(m, organizationId, left);
        // F7: the audit row describes a re-wrap that landed, so it commits with it.
        if (encrypted) await m.save(SecretAccessLog, this.dekWrapAudit(organizationId, secretRefId, actorUserId));
        return { ref: Object.assign(ref, changes, { pendingKvDestroyVersion: undefined }), left };
      });
      if (moved === 'superseded') {
        await this.values.purge(organizationId, vaultPath);
        throw new SecretValueSupersededException(secretRefId);
      }
      if (moved) {
        await this.values.purge(organizationId, moved.left);
        return moved.ref;
      }
    }
    throw this.keepsChanging();
  }

  /**
   * The vault to encrypt a new value with, undefined when it is stored as
   * plaintext, or a refusal. LOCKED here means: for a run in progress.
   */
  private vaultForNewValue(ref: SecretRef, orgVault: OrganizationVault | null): OrganizationVault | undefined {
    const refIsPhase2 = isPhase2Ref(ref);
    if (orgVault && (orgVault.status === OrgVaultStatusENUM.ACTIVE || (orgVault.status === OrgVaultStatusENUM.LOCKED && refIsPhase2))) return orgVault;
    // secretrefser-1-1: never replace an encrypted value with a plaintext.
    if (refIsPhase2 && orgVault?.status === OrgVaultStatusENUM.STRANDED) {
      throw new ConflictException(`VAULT_STRANDED — the organization's KEK is gone from Vault; PHASE2 secret ${ref.secretRefId} cannot be re-encrypted (see runbooks/vault-dev-reinit.md)`);
    }
    if (refIsPhase2) throw new ConflictException(`SECRET_REF_UNREADABLE — secret ${ref.secretRefId} is PHASE2 but its vault is ${orgVault?.status ?? 'absent'}; refusing to store its value as plaintext`);
    return undefined;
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
    // a lagging replica turned a healthy reconnect into a 404 at the runner. Not a
    // scoping bypass: the writer query carries the identical predicate.
    const where = { secretRefId, organizationId, isActive: true };
    const ref = (await this.readRepo.findOne({ where })) ?? (await this.repo.findOne({ where }));
    if (!ref) throw new NotFoundException(`SecretRef ${secretRefId} not found or inactive`);
    return this.readCurrent(ref, callerContext);
  }

  /** The value of a secret whose row may be old. */
  private async readCurrent(row: SecretRef, callerContext: string): Promise<string> {
    let ref = row;
    const { organizationId, secretRefId } = row;
    const where = { secretRefId, organizationId, isActive: true };
    for (let attempt = 1; ; attempt++) {
      // SVC-BUG-009 / SVC-SEC-131: read the vault row from the WRITER. This row drives an
      // AUTHORIZATION gate (the LOCKED check in readValue), and a gate served off a
      // lagging replica re-opens the very window it exists to close. Same rationale as
      // create()'s gate at the top of this file and resolveSecretsForRun's in orgVault.service.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });
      try {
        return await this.readValue(ref, orgVault, callerContext);
      } catch (err) {
        if (!(err instanceof ReadFailure)) throw err;
        // The row may be old: from a lagging replica, or because the secret got a
        // new value, or its key was changed, since it was read. Then what it
        // points to is gone. Read it again from the writer (svc-100-02). The same
        // goes for the vault row: a key change or a lock that has ended since takes
        // the way to the key with it.
        const fresh = attempt < MAX_ATTEMPTS ? await this.repo.findOne({ where }) : null;
        if (!fresh || (isSameValue(ref, fresh) && isSameVault(orgVault, await this.orgVaultWrite.findOne({ where: { organizationId } })))) {
          await err.audit?.();
          throw err.reason;
        }
        ref = fresh;
      }
    }
  }

  /** One attempt of {@link resolve}, from the row as it was read. */
  private async readValue(ref: SecretRef, orgVault: OrganizationVault | null, callerContext: string): Promise<string> {
    const { organizationId, secretRefId } = ref;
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
      throw new ReadFailure(new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be read'), () => this.recordResolveRefusalAudit(organizationId, secretRefId, callerContext, 'vault-locked-on-resolve'));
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
    if (isPhase2Ref(ref)) {
      const readable = (orgVault?.status === OrgVaultStatusENUM.ACTIVE || locked) && ref.migrationState === SecretRefMigrationStateENUM.PHASE2 && ref.wrappedDek != null && ref.kekVersion != null;
      if (!readable) {
        // ConflictException (409) matches the VAULT_LOCKED gate above so callers'
        // existing catch/envelope handling is unchanged — every one of them
        // log-and-rethrows. The message names the actual condition so an operator
        // can tell "run the vault-dev-reinit cascade" from "this row is corrupt".
        const reason =
          orgVault?.status === OrgVaultStatusENUM.STRANDED
            ? `VAULT_STRANDED — the organization's KEK is gone from Vault; PHASE2 secret ${secretRefId} cannot be decrypted (see runbooks/vault-dev-reinit.md)`
            : `SECRET_REF_UNREADABLE — secret ${secretRefId} is PHASE2 but its vault is ${orgVault?.status ?? 'absent'} and/or its wrapped DEK is missing; refusing to return the stored ciphertext`;
        throw new ReadFailure(new ConflictException(reason), () => this.recordResolveRefusalAudit(organizationId, secretRefId, callerContext, 'phase2-ref-unreadable-on-resolve'));
      }
      return this.readEncryptedValue(ref, orgVault, callerContext);
    }

    // svc-101-01: a ref that an earlier version of svc left in the middle of its
    // migration. Its path may hold plaintext or ciphertext; the sweeper sorts it out.
    if (ref.migrationState === SecretRefMigrationStateENUM.MIGRATING) {
      throw new ReadFailure(new ServiceUnavailableException('MIGRATION_IN_PROGRESS'));
    }

    // Phase 1: plaintext KV read. actorId is the caller-supplied context so each
    // call site is attributable in the secret_access_logs table (XC-secrets-F1).
    try {
      return await this.vault.read(ref.vaultPath, { organizationId, secretRefId, actorType: SecretAccessActorTypeENUM.SYSTEM, actorId: callerContext, source: SecretAccessSourceENUM.SVC });
    } catch (err) {
      throw new ReadFailure(err as Error);
    }
  }

  private async readEncryptedValue(ref: SecretRef, orgVault: OrganizationVault, callerContext: string): Promise<string> {
    const { organizationId, secretRefId } = ref;
    // SVC-BUG-008: the key of the REF's own version, which during a key change is
    // not always the vault's.
    const kDerived = await this.ownedKey(orgVault, ref.kekVersion!);
    if (!kDerived) {
      throw new ReadFailure(new ConflictException('VAULT_LOCKED — admin must run /verify-token before secrets can be read'));
    }
    let dek: Buffer | undefined;
    let value: string;
    try {
      const childToken = await decryptToken(this.vault, organizationId);
      dek = openUnderKey(await removeTransitLayer(this.vault, orgVault.transitKeyName, ref.wrappedDek!, childToken), kDerived);
      value = decryptValue((await this.vault.kvReadVersion(ref.vaultPath)).value, dek);
    } catch (err) {
      throw new ReadFailure(err as Error, () => this.recordDekUnwrapAudit(organizationId, secretRefId, callerContext, false, (err as Error)?.message));
    } finally {
      dek?.fill(0);
      kDerived.fill(0);
    }
    // SVC-SEC-004: these reads bypass VaultClient.execute(), which audits the
    // Phase-1 ones, so they are recorded here.
    await this.recordDekUnwrapAudit(organizationId, secretRefId, callerContext, true);
    return value;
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
      ipAddress,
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

    // Hard branch: the DELETE audit, the removal of the row and the entry that
    // has its value destroyed are one transaction, and the value is destroyed
    // after it: all versions of it, the original plaintext included (F3). So a
    // removal that is rolled back keeps its value, and one that commits leaves
    // nothing behind even if Vault is down now: the sweep destroys it later.
    const vaultPath = await this.dataSource.transaction(async (m) => {
      // Read under a lock: a write in progress may just have moved it.
      const row = await m.findOne(SecretRef, { where: { secretRefId, organizationId }, lock: { mode: 'pessimistic_write' } });
      if (!row) throw new NotFoundException('SecretRef not found');
      const { vaultPath } = row;
      await m.save(SecretAccessLog, deleteAudit);
      await this.values.discard(m, organizationId, vaultPath);
      await m.remove(SecretRef, row);
      return vaultPath;
    });
    await this.values.purge(organizationId, vaultPath);
    await this.events.sendMessage('secretref.deleted', {
      secretRefId,
      organizationId,
      hardDeleted: true,
    });
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
    return { hardDeleted: true };
  }
}
