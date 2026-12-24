import { personOrNull } from '../../shared/events/personOrNull.js';
import { ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateSecretRefDTO, Flow, FlowSecretBinding, OrganizationVault, OrgVaultStatusENUM, SecretAccessLog, SecretMadeForENUM, SecretRef, SecretAccessActorTypeENUM, SecretAccessSourceENUM, PermissionENUM, uuidv7 } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { DataSource, EntityManager, In, QueryFailedError, Repository } from 'typeorm';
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
import { lockValues } from '../../orgVault/utils/advisoryLock.util.js';
import { decryptToken, decryptValue, encryptValue, openUnderKey, removeTransitLayer, sealUnderKey, isSameValue, isSameVault } from '../../orgVault/utils/envelope.util.js';
import { SecretValuePurgeService } from './secretValuePurge.service.js';
import { isForAnyUse, mayBeReadBy, notForFlows, SecretReservedException, VALUE_SET_BY_PERSON } from '../secretRefNames.js';

export interface UpdateSecretRefPayload {
  name?: string;
  value?: string;
  /** The value that `value` was made from: if the secret has another one by now, it stays ({@link SecretValueSupersededException}). */
  replaces?: string;
}

/** `secret_refs.valueVersion` of a secret that still has the value it was made with. */
const FIRST_VALUE_VERSION = 0;

/** A person who changes a secret, and what they may do in its organization, or in every one. */
export interface SecretCaller {
  userId: string;
  may: (permission: PermissionENUM, everywhere?: boolean) => boolean;
  ipAddress?: string;
}

/** What has a secret. */
interface SecretUses {
  connection: boolean;
  trigger: boolean;
  flow: boolean;
  assist: boolean;
  billing: boolean;
  /** The Assist of the person who asks. */
  ownAssist: boolean;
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

/** A secret to create. A person's has no `madeFor`: only code of svc says that. */
export type NewSecret = CreateSecretRefDTO & { madeFor?: SecretMadeForENUM };

/** What a transaction needs to create its secrets: {@link SecretRefService.transactionWithNewSecrets}. */
export interface NewSecrets {
  /** Name all secrets that the transaction will create besides the `wanted` ones, by a key each. For a key that is known already nothing changes, also not its value. */
  require(more: Record<string, NewSecret>): void;
  /** Insert one. Returns the value too, because it is the one of the first run. `numbered`: its name gets its id, because it is taken. */
  create(key: string, numbered?: boolean): Promise<{ ref: SecretRef; value: string }>;
}

/** A value that is stored, for a secret that has no row yet. */
interface PreparedSecret {
  secretRefId: string;
  dto: NewSecret;
  /** The vault it was prepared for. */
  orgVault: OrganizationVault | null;
  /** Null: stored as plaintext. */
  encrypted: EncryptedValue | null;
  vaultPath: string;
}

class MoreSecretsWanted extends Error {
  constructor(readonly missing: Array<[string, CreateSecretRefDTO]>) {
    super('the transaction begins again with more secrets');
  }
}

/** The vault has changed, or the value was destroyed because it took too long: it has to be prepared again. */
class PreparedForAnotherVault extends Error {}

/** A read that failed. `audit` is recorded only when the read is not tried again. */
class ReadFailure extends Error {
  constructor(
    readonly reason: Error,
    readonly audit?: () => Promise<void>,
  ) {
    super(reason.message, { cause: reason });
  }
}

/** For a secret whose name another one has. */
export const numberedName = (name: string, secretRefId: string): string => `${name} (${secretRefId})`;

const isPhase2Ref = (ref: SecretRef): boolean => ref.migrationState === SecretRefMigrationStateENUM.PHASE2 || ref.wrappedDek != null;

/** With a code, by which callers know it (agentSecrets.service.ts `problemOf`). The text is for people. */
function vaultLocked(verb: 'written' | 'read'): ConflictException {
  return new ConflictException({ statusCode: 409, error: 'Conflict', code: 'VAULT_LOCKED', message: `VAULT_LOCKED — admin must run /verify-token before secrets can be ${verb}` });
}

@Injectable()
export class SecretRefService {
  private readonly logger = new Logger(SecretRefService.name);

  constructor(
    // The replica serves only what is displayed or looked up as metadata. A value
    // is always read by a row from the writer: see resolve().
    @InjectRepository(SecretRef, 'read')
    private readonly readRepo: Repository<SecretRef>,
    @InjectRepository(SecretRef) private readonly repo: Repository<SecretRef>,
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

  /** Which of these secrets saving a flow refuses, and a run too. */
  async notBindable(organizationId: string, secretRefIds: string[]): Promise<Set<string>> {
    return notForFlows(this.dataSource, organizationId, secretRefIds);
  }

  /**
   * The ids of the active secrets with these names that a flow may use. What is missing from the
   * answer does not exist, or is not for flows. From the writer, as {@link resolveByVariableName}.
   */
  async idsForFlowsByName(organizationId: string, names: string[]): Promise<Map<string, string>> {
    const refs = await this.repo.find({ where: { organizationId, name: In(names), isActive: true }, select: { secretRefId: true, name: true, madeFor: true } });
    return new Map(refs.filter(isForAnyUse).map((r) => [r.name, r.secretRefId]));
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

  async create(organizationId: string, dto: NewSecret, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    return this.transactionWithNewSecrets(organizationId, { it: dto }, actorUserId, async (_em, secrets) => (await secrets.create('it')).ref, ipAddress);
  }

  /**
   * A transaction of the caller that creates secrets, so that these exist exactly
   * if the rest of it does.
   *
   * To encrypt and store a value takes Vault and further connections to the
   * database. A transaction that waits for a second connection while it holds one
   * can wait for ever when enough others do the same (svc-919-08), so all of that
   * is done before the transaction begins. `wanted` has what is known by then.
   * If `body` finds out that it needs more, it says so with
   * {@link NewSecrets.require}; then, and when the vault has changed since the
   * values were encrypted, the transaction is rolled back and begins again.
   *
   * So `body` can run more than once: it must use `em` for all it does, open no
   * other connection, and change nothing outside that a second run cannot repeat.
   * The vault row is locked before it begins, so it may lock any other row.
   */
  async transactionWithNewSecrets<T>(organizationId: string, wanted: Record<string, NewSecret>, actorUserId: string, body: (em: EntityManager, secrets: NewSecrets) => Promise<T>, ipAddress?: string): Promise<T> {
    const wantedNow = new Map(Object.entries(wanted));
    const prepared = new Map<string, PreparedSecret>();
    const unused = new Set<string>();
    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS;) {
        for (const [key, dto] of wantedNow) {
          if (prepared.has(key)) continue;
          const secret = await this.prepare(organizationId, dto, actorUserId, ipAddress);
          prepared.set(key, secret);
          unused.add(secret.vaultPath);
        }
        const created: SecretRef[] = [];
        const secretsOf = (em: EntityManager): NewSecrets => ({
          require: (more) => {
            const missing = Object.entries(more).filter(([key]) => !wantedNow.has(key));
            if (missing.length > 0) throw new MoreSecretsWanted(missing);
          },
          create: async (key, numbered) => {
            const secret = prepared.get(key);
            if (!secret) throw new Error(`secret "${key}" was not required before it was created`);
            const dto = numbered ? { ...secret.dto, name: numberedName(secret.dto.name, secret.secretRefId) } : secret.dto;
            const ref = await this.insertPrepared(em, organizationId, { ...secret, dto }, actorUserId);
            created.push(ref);
            return { ref, value: secret.dto.value };
          },
        });
        try {
          const result = await this.dataSource.transaction(async (em) => {
            // The end of a key change takes the vault row and then the secrets. Take them
            // in that order here too, whatever `body` does first (svc-928-02).
            await this.lockVault(em, organizationId);
            return body(em, secretsOf(em));
          });
          // secretrefser-1-3: consumers run synchronously on connections of their own, so only after the commit.
          for (const { vaultPath } of created) unused.delete(vaultPath);
          for (const { secretRefId } of created) await this.events.sendMessage('secretref.created', { secretRefId, organizationId, actorUserId: personOrNull(actorUserId) });
          return result;
        } catch (err) {
          if (err instanceof MoreSecretsWanted) {
            for (const [key, dto] of err.missing) wantedNow.set(key, dto);
          } else if (err instanceof PreparedForAnotherVault) {
            prepared.clear();
            attempt++;
          } else rethrowSecretRefNameCollision(err);
        }
      }
      throw this.keepsChanging();
    } finally {
      await this.values.abandon(organizationId, [...unused]);
    }
  }

  private assertNotStranded(orgVault: OrganizationVault | null): void {
    if (orgVault?.status === OrgVaultStatusENUM.STRANDED) {
      throw new ConflictException("VAULT_STRANDED — the organization's KEK is gone from Vault; secrets cannot be written (see runbooks/vault-dev-reinit.md)");
    }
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
      throw vaultLocked('written');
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
    return isSameVault(await this.lockVault(em, organizationId), orgVault);
  }

  private async lockVault(em: EntityManager, organizationId: string): Promise<OrganizationVault | null> {
    return em.findOne(OrganizationVault, { where: { organizationId }, lock: { mode: 'pessimistic_read' } });
  }

  /** The value, or the vault, kept changing while it was being written. Nothing was written. */
  private keepsChanging(): ConflictException {
    return new ConflictException('SECRET_WRITE_CONFLICT — the secret or its vault is being changed; try again');
  }

  /**
   * Store a value at a reserved path, encrypted if the organization has a vault.
   * Until a transaction has given the path to a secret, the value is nobody's, and
   * the sweep destroys it (SecretValuePurgeService).
   */
  private async prepare(organizationId: string, dto: NewSecret, actorUserId: string, ipAddress?: string): Promise<PreparedSecret> {
    const secretRefId = uuidv7();
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      // SVC-BUG-009: from the WRITER, because it decides whether and how to encrypt.
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });
      // SVC-BUG-313, svc-100-05, svc-101-06: a LOCKED or STRANDED vault NEVER takes a
      // plaintext write. Plaintext is only for "no vault" and UNINITIALIZED.
      this.assertNotStranded(orgVault);
      if (orgVault?.status === OrgVaultStatusENUM.LOCKED) throw vaultLocked('written');
      const encrypted = orgVault?.status === OrgVaultStatusENUM.ACTIVE ? await this.encrypt(orgVault, dto.value) : null;
      if (encrypted === undefined) continue;
      const vaultPath = await this.store(organizationId, secretRefId, dto.value, encrypted, actorUserId, ipAddress);
      return { secretRefId, dto, orgVault, encrypted, vaultPath };
    }
    throw this.keepsChanging();
  }

  /** Write a value to a new path. Unless a secret gets it then, the caller must {@link SecretValuePurgeService.abandon} it. */
  private async store(organizationId: string, secretRefId: string, value: string, encrypted: { stored: string } | null | undefined, actorUserId: string, ipAddress?: string): Promise<string> {
    const vaultPath = await this.values.reserve(organizationId);
    try {
      if (encrypted) await this.vault.kvWriteVersion(vaultPath, encrypted.stored);
      else await this.vault.write(vaultPath, value, { organizationId, secretRefId, actorType: SecretAccessActorTypeENUM.USER, actorId: actorUserId, source: SecretAccessSourceENUM.SVC, ipAddress });
    } catch (err) {
      await this.values.abandon(organizationId, [vaultPath]); // it may have been written all the same
      throw err;
    }
    return vaultPath;
  }

  /** The row, its audit entry and the claim on its path. */
  /** `valueChangedAt` is when a sign-in was last renewed: here at the vendor, without a new value (D125). */
  async restartAge(organizationId: string, secretRefId: string): Promise<void> {
    await this.dataSource.query(`UPDATE "secret_refs" SET "valueChangedAt" = now() WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, organizationId]);
  }

  /** For a new secret with the refresh token of another one: that token is no younger now (D125). */
  async takeAgeOf(em: EntityManager, organizationId: string, secretRefId: string, fromSecretRefId: string): Promise<void> {
    await em.query(`UPDATE "secret_refs" s SET "valueChangedAt" = old."valueChangedAt" FROM "secret_refs" old WHERE s."secretRefId" = $1 AND s."organizationId" = $3 AND old."secretRefId" = $2 AND old."organizationId" = $3`, [
      secretRefId,
      fromSecretRefId,
      organizationId,
    ]);
  }

  private async insertPrepared(em: EntityManager, organizationId: string, { secretRefId, dto, orgVault, encrypted, vaultPath }: PreparedSecret, actorUserId: string): Promise<SecretRef> {
    if (!(await this.vaultUnchanged(em, orgVault, organizationId)) || !(await this.values.claim(em, organizationId, vaultPath))) throw new PreparedForAnotherVault();
    const row = { secretRefId, organizationId, name: dto.name, kind: dto.kind, madeFor: dto.madeFor ?? null, vaultPath, isActive: true, allowedOnAgents: dto.allowedOnAgents === true && !dto.madeFor };
    if (!encrypted) return em.save(SecretRef, { ...row, migrationState: SecretRefMigrationStateENUM.PHASE1 });
    const saved = await em.save(SecretRef, { ...row, wrappedDek: encrypted.wrappedDek, kekVersion: encrypted.kekVersion, migrationState: SecretRefMigrationStateENUM.PHASE2 });
    await em.save(SecretAccessLog, this.dekWrapAudit(organizationId, secretRefId, actorUserId));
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
   * Only one that svc made for the same purpose is the prior ref. A person can have
   * given a secret of their own this name: that one stays as it is, and the new one
   * gets another name ({@link numberedName}, svc-994-01).
   *
   * `markInactive(old)` + `create(new)` run in the SAME transaction: the old ref
   * MUST flip `isActive=false` before the new INSERT runs, otherwise two active
   * rows would momentarily share `(org, name)` and the partial index rejects the
   * insert (a write left OUTSIDE the txn is the exact failure mode this guards).
   * `inTransaction` is what the caller has to do with the new ref in that same
   * transaction. It may run more than once: {@link transactionWithNewSecrets}.
   */
  async reissueActive<T>(organizationId: string, dto: NewSecret & { madeFor: SecretMadeForENUM }, actorUserId: string, inTransaction: (em: EntityManager, secret: SecretRef) => Promise<T>): Promise<T> {
    return this.transactionWithNewSecrets(organizationId, { it: dto }, actorUserId, async (em, secrets) => {
      // Two reconnects at once would both find the same prior ref, or none, and the second
      // insert would fail with "A secret with that name already exists". Held to the end of the txn.
      await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`secret-ref-reissue:${organizationId}`]);
      // It may have been deleted while the user was at the vendor. (svc-973-05)
      const live: unknown[] = await em.query(`SELECT 1 FROM "organizations" WHERE "organizationId" = $1 AND "deletedDate" IS NULL FOR SHARE`, [organizationId]);
      if (live.length === 0) throw new NotFoundException('Organization not found');
      // The prior ACTIVE ref for this exact (org, name) slot — the columns of the partial unique index — that svc made for the same purpose.
      // Locked, so that one that is being deleted counts as gone, and none can be deleted before it is marked below.
      // No stronger than the update that marks it: linking a connection to it need not wait.
      const prior = await em.findOne(SecretRef, { where: { organizationId, name: dto.name, isActive: true, madeFor: dto.madeFor }, lock: { mode: 'for_no_key_update' } });
      if (prior) await this.markInactive(em, organizationId, prior.secretRefId, actorUserId);
      // Another one only has the name. Not locked: whoever links it to a connection updates it (TRG_connector_instances_made_for).
      const taken = !prior && (await em.existsBy(SecretRef, { organizationId, name: dto.name, isActive: true }));
      return inTransaction(em, (await secrets.create('it', taken)).ref);
    });
  }

  /**
   * Update an active SecretRef. Only `name` and `value` are mutable, and only
   * the columns that belong to them are written, to a row locked for it: a
   * delete, rename or key change that happens meanwhile is not undone
   * (svc-100-04, svc-101-04).
   *
   * A new value goes to a new Vault path, and one transaction moves the row
   * there. In a Phase 2 ACTIVE org it is encrypted, also for a ref that was
   * PHASE1. What it had is destroyed some time later (svc-101-05, svc-919-05). When the vault is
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
    await this.events.sendMessage('secretref.updated', { secretRefId, organizationId, actorUserId: personOrNull(actorUserId) });
    return saved;
  }

  /**
   * A new value for a secret, from a person who has it. This is the way out for
   * one that cannot be decrypted any more, which stops a key change (ruling
   * D53, svc-919-06), so nothing of the old value is needed. That can also be a
   * deleted one that a flow still uses; it stays deleted.
   *
   * The right to manage secrets is not always enough: {@link assertMayChange}.
   */
  async setValue(organizationId: string, secretRefId: string, value: string, caller: SecretCaller): Promise<SecretRef> {
    await this.assertMayChange(organizationId, secretRefId, caller, 'set');
    const saved = await this.replaceValue(organizationId, secretRefId, { value }, caller.userId, caller.ipAddress, caller);
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
    await this.events.sendMessage('secretref.updated', { secretRefId, organizationId, actorUserId: caller.userId });
    return saved;
  }

  /**
   * Whether a person with the right to manage secrets may replace or delete this
   * one. Who can do that decides what the things that use it do, so for those
   * they need the right to manage them too (svc-934-01). What svc made a
   * secret for counts too when nothing uses it, but not what it is called.
   *
   * The change itself asks again, in its transaction: something may have begun to
   * use the secret since (svc-944-04).
   */
  async assertMayChange(organizationId: string, secretRefId: string, caller: SecretCaller, change: 'set' | 'delete'): Promise<void> {
    const ref = await this.repo.findOne({ where: { secretRefId, organizationId } });
    if (!ref) throw new NotFoundException('SecretRef not found');
    await this.checkMayChange(this.dataSource, ref, caller, change);
  }

  private async checkMayChange(m: Pick<EntityManager, 'query'>, ref: SecretRef, caller: SecretCaller, change: 'set' | 'delete'): Promise<void> {
    const used = await this.usesOf(m, ref.organizationId, ref.secretRefId, caller.userId);
    const { CONNECTOR_MANAGE, FLOW_EDIT, ASSIST_ORG_CONFIGURE, ASSIST_PLATFORM_CONFIGURE, SECRET_MANAGE } = PermissionENUM;
    const { CONNECTION, OAUTH, ASSIST_USER, ASSIST_ORG, BILLING } = SecretMadeForENUM;
    const is = (madeFor: SecretMadeForENUM) => ref.madeFor === madeFor;
    const managesAssist = caller.may(ASSIST_ORG_CONFIGURE) || caller.may(ASSIST_PLATFORM_CONFIGURE);
    if ((used.connection || is(CONNECTION) || is(OAUTH)) && !caller.may(CONNECTOR_MANAGE)) throw new ForbiddenException('These are the credentials of a connector instance: changing them also requires CONNECTOR_MANAGE');
    if ((used.trigger || used.flow) && !caller.may(FLOW_EDIT)) throw new ForbiddenException('This is a webhook secret of a flow: changing it also requires FLOW_EDIT');
    if ((used.assist || is(ASSIST_ORG)) && !managesAssist) throw new ForbiddenException('This is the Assist key of the organization: changing it also requires ASSIST_ORG_CONFIGURE');
    if (is(ASSIST_USER) && !used.ownAssist) {
      if (change === 'set') throw new ForbiddenException('This is the Assist key of another person: only they can change it');
      // They may have left, and an unreadable key stops every key change (svc-944-01).
      if (!managesAssist) throw new ForbiddenException('This is the Assist key of another person: deleting it also requires ASSIST_ORG_CONFIGURE');
    }
    // Whoever knows it can report usage and payments to svc in the name of the billing service.
    if ((used.billing || is(BILLING)) && !caller.may(SECRET_MANAGE, true)) throw new ForbiddenException('This secret belongs to billing: only platform staff can change it');
  }

  /** What has this secret, except versions of flows (FlowSecretBinding). What is deleted does not count. */
  private async usesOf(m: Pick<EntityManager, 'query'>, organizationId: string, secretRefId: string, userId: string | null = null): Promise<SecretUses> {
    const [used]: SecretUses[] = await m.query(
      `SELECT EXISTS (SELECT 1 FROM "connector_instances" WHERE "organizationId" = $2 AND "secretRefId" = $1) AS "connection",
              EXISTS (SELECT 1 FROM "triggers" WHERE "organizationId" = $2 AND ("signingSecretRefId" = $1 OR "pollingSecretRefId" = $1) AND "deletedDate" IS NULL) AS "trigger",
              EXISTS (SELECT 1 FROM "flows" WHERE "organizationId" = $2 AND "webhookSecretRefId" = $1 AND "deletedDate" IS NULL) AS "flow",
              EXISTS (SELECT 1 FROM "assist_org_configs" WHERE "organizationId" = $2 AND "apiKeySecretRefId" = $1) AS "assist",
              EXISTS (SELECT 1 FROM "token_webhook_configs" WHERE "organizationId" = $2 AND ("alertWebhookSecretRefId" = $1 OR "billingWebhookSecretRefId" = $1)) AS "billing",
              EXISTS (SELECT 1 FROM "assist_user_configs" WHERE "organizationId" = $2 AND "apiKeySecretRefId" = $1 AND "userId" = $3) AS "ownAssist"`,
      [secretRefId, organizationId, userId],
    );
    return used;
  }

  private async rename(organizationId: string, secretRefId: string, name: string | undefined): Promise<SecretRef> {
    return this.dataSource.transaction(async (m) => {
      const ref = await this.lockRef(m, { secretRefId, organizationId, isActive: true });
      if (name === undefined) return ref;
      await m.update(SecretRef, { secretRefId, organizationId }, { name });
      return Object.assign(ref, { name });
    });
  }

  /** Whether agents may have this secret (D16). Only a person's own: what svc made for itself never leaves it like that. */
  async setAllowedOnAgents(organizationId: string, secretRefId: string, allowedOnAgents: boolean, actorUserId: string): Promise<SecretRef> {
    const saved = await this.dataSource.transaction(async (m) => {
      const ref = await this.lockRef(m, { secretRefId, organizationId, isActive: true });
      if (allowedOnAgents && !isForAnyUse(ref)) throw new SecretReservedException();
      await m.update(SecretRef, { secretRefId, organizationId }, { allowedOnAgents });
      return Object.assign(ref, { allowedOnAgents });
    });
    await this.events.sendMessage('secretref.updated', { secretRefId, organizationId, actorUserId: personOrNull(actorUserId) });
    return saved;
  }

  private async lockRef(m: EntityManager, where: { secretRefId: string; organizationId: string; isActive?: boolean }): Promise<SecretRef> {
    const ref = await m.findOne(SecretRef, { where, lock: { mode: 'pessimistic_write' } });
    if (!ref) throw new NotFoundException('SecretRef not found');
    return ref;
  }

  /** How many values the secret has had, and where the one of now is. In a transaction that holds the row it cannot change any more. */
  private async valueState(m: Pick<EntityManager, 'query'>, organizationId: string, secretRefId: string): Promise<{ valueVersion: number; vaultPath: string; migrationState: SecretRefMigrationStateENUM } | undefined> {
    const rows: Array<{ valueVersion: number; vaultPath: string; migrationState: SecretRefMigrationStateENUM }> = await m.query(`SELECT "valueVersion", "vaultPath", "migrationState" FROM "secret_refs" WHERE "secretRefId" = $1 AND "organizationId" = $2`, [
      secretRefId,
      organizationId,
    ]);
    return rows[0];
  }

  private async replaceValue(organizationId: string, secretRefId: string, { value, name, replaces }: UpdateSecretRefPayload & { value: string }, actorUserId: string, ipAddress?: string, person?: SecretCaller): Promise<SecretRef> {
    // setValue also repairs deleted ones.
    const which = { secretRefId, organizationId, ...(person ? {} : { isActive: true }) };
    // Once, not at every attempt: whatever makes this start again, a value that
    // was stored since then is newer. And before anything else is read.
    const start = await this.valueState(this.dataSource, organizationId, secretRefId);
    // An earlier version of svc stores a new plaintext at the path the secret has.
    // The database does not see that, but Vault counts it (svc-925-07).
    const plaintextPath = start?.migrationState === SecretRefMigrationStateENUM.PHASE1 ? start.vaultPath : undefined;
    const plaintextVersion = async () => (plaintextPath === undefined ? undefined : this.vault.kvCurrentVersion(plaintextPath));
    const plaintextAtStart = await plaintextVersion();
    if (replaces !== undefined) {
      const ref = await this.repo.findOne({ where: { secretRefId, organizationId, isActive: true } });
      if (!ref) throw new NotFoundException('SecretRef not found');
      const now = await this.readCurrent(ref, actorUserId);
      if (now === value) return this.rename(organizationId, secretRefId, name);
      if (now !== replaces) throw new SecretValueSupersededException(secretRefId);
    }
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const before = await this.repo.findOne({ where: which });
      if (!before) throw new NotFoundException('SecretRef not found');
      // SVC-BUG-009: gate the LOCKED-check + phase routing on the WRITER (read-your-write).
      const orgVault = await this.orgVaultWrite.findOne({ where: { organizationId } });
      // SVC-BUG-313: a persisted-LOCKED vault takes no write until an admin
      // unlocks it. A run in progress may still store the token it just refreshed.
      if (await this.isLockedForCaller(orgVault)) {
        // The unlock takes a run's permission away too, because it is not needed any more.
        if (!isSameVault(orgVault, await this.orgVaultWrite.findOne({ where: { organizationId } }))) continue;
        throw vaultLocked('written');
      }
      const encryptWith = this.vaultForNewValue(before, orgVault);
      const encrypted = encryptWith && (await this.encrypt(encryptWith, value));
      if (encryptWith && !encrypted) continue;

      const vaultPath = await this.store(organizationId, secretRefId, value, encrypted, actorUserId, ipAddress);
      let moved: { ref: SecretRef } | 'superseded' | undefined;
      try {
        const plaintextNow = await plaintextVersion();
        moved = await this.dataSource.transaction(async (m) => {
          if (!(await this.vaultUnchanged(m, orgVault, organizationId))) return undefined;
          await lockValues(m, [secretRefId]);
          const ref = await this.lockRef(m, which);
          if (person) await this.checkMayChange(m, ref, person, 'set');
          // Migrated meanwhile: it must not become plaintext again.
          if (!encrypted && isPhase2Ref(ref)) return undefined;
          if ((await this.valueState(m, organizationId, secretRefId))?.valueVersion !== start?.valueVersion) return 'superseded';
          if (ref.vaultPath === plaintextPath && plaintextNow !== plaintextAtStart) return 'superseded';
          if (!(await this.values.claim(m, organizationId, vaultPath))) return undefined;
          const left = ref.vaultPath;
          const leavesPlaintext = !isPhase2Ref(ref);
          await this.values.allowMove(m, organizationId);
          const changes = {
            vaultPath,
            ...(name === undefined ? {} : { name }),
            ...(encrypted ? { wrappedDek: encrypted.wrappedDek, kekVersion: encrypted.kekVersion, migrationState: SecretRefMigrationStateENUM.PHASE2 } : { migrationState: SecretRefMigrationStateENUM.PHASE1 }),
          };
          // `pendingKvDestroyVersion` is about the path the ref leaves, which is destroyed as a whole.
          await m.update(SecretRef, { secretRefId, organizationId }, { ...changes, pendingKvDestroyVersion: () => 'NULL' });
          await m.query(`UPDATE "secret_refs" SET "valueVersion" = "valueVersion" + 1, "valueChangedAt" = now() WHERE "secretRefId" = $1 AND "organizationId" = $2`, [secretRefId, organizationId]);
          await this.values.discard(m, organizationId, left, leavesPlaintext);
          // F7: the audit row describes a re-wrap that landed, so it commits with it.
          const audit = this.dekWrapAudit(organizationId, secretRefId, actorUserId);
          if (person) await m.save(SecretAccessLog, { ...audit, action: encrypted ? audit.action : SecretAccessActionENUM.WRITE, ipAddress, errorReason: VALUE_SET_BY_PERSON });
          else if (encrypted) await m.save(SecretAccessLog, audit);
          return { ref: Object.assign(ref, changes, { pendingKvDestroyVersion: undefined }) };
        });
      } finally {
        if (typeof moved !== 'object') await this.values.abandon(organizationId, [vaultPath]);
      }
      if (moved === 'superseded') throw new SecretValueSupersededException(secretRefId);
      if (moved) return moved.ref;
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
   * SecretRef id for downstream binding, and which of its values this one is.
   */
  async createFromForm(organizationId: string, flowId: string, actorUserId: string, plaintext: string, displayName?: string): Promise<{ variableName: string; secretRefId: string; valueVersion: number }> {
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
    return { variableName: created.name, secretRefId: created.secretRefId, valueVersion: FIRST_VALUE_VERSION };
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
    // From the writer. What a new value has replaced still exists for some time,
    // so a lagging replica would not fail but return the old value (svc-919-05),
    // and it does not have a ref that has just been created (F5).
    const ref = await this.repo.findOne({ where: { secretRefId, organizationId, isActive: true } });
    if (!ref) throw new NotFoundException(`SecretRef ${secretRefId} not found or inactive`);
    if (!mayBeReadBy(ref, callerContext)) throw new SecretReservedException();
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
        // The row may be old, because the secret got a new value, or its key was
        // changed, since it was read. Read it again (svc-100-02). The same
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
      throw new ReadFailure(vaultLocked('read'), () => this.recordResolveRefusalAudit(organizationId, secretRefId, callerContext, 'vault-locked-on-resolve'));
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
      throw new ReadFailure(vaultLocked('read'));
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
    // From the writer: the Assist credential flow creates a ref and dereferences
    // it moments later, and a name can have moved on to another ref.
    const ref = await this.repo.findOne({ where: { organizationId, name: variableName, isActive: true } });
    if (!ref) throw new NotFoundException(`SecretRef variable "${variableName}" not found or inactive`);
    // Whoever names it could read it, as with a flow: `resolve` refuses what svc made.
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

  /**
   * Delete a secret that nothing uses. When a version of a flow has it, it is only
   * marked, so that the flow still names it. What needs its value is a refusal,
   * whoever asks, also when a flow has it too: a mark alone would take the value
   * away from that as well (svc-944-03).
   *
   * @param caller the person who asks for it; absent when svc removes a secret of its own that it has replaced.
   */
  async softDelete(organizationId: string, secretRefId: string, actorUserId: string, ipAddress?: string, caller?: SecretCaller): Promise<{ hardDeleted: boolean }> {
    const inUse = () => new ConflictException({ code: 'SECRET_IN_USE', message: 'A connection, trigger, webhook, Assist or billing uses this secret' });
    // SVC-SEC-011: the deletion and its audit row are one transaction, so that a
    // lost audit row fails the delete. So is the entry that has the value
    // destroyed when the time to keep it is over: all versions of it, the original
    // plaintext included (F3). A removal that is rolled back keeps its value.
    const removal = this.dataSource.transaction(async (m) => {
      // The lock also holds up whatever wants to begin to use it: a foreign key takes one too.
      const row = await this.lockRef(m, { secretRefId, organizationId });
      if (caller) await this.checkMayChange(m, row, caller, 'delete');
      const { ownAssist: _own, ...uses } = await this.usesOf(m, organizationId, secretRefId);
      if (Object.values(uses).some(Boolean)) throw inUse();
      // A deleted trigger keeps its row, and that a foreign key to its signature (svc-951-05).
      await m.query(`UPDATE "triggers" SET "signingSecretRefId" = NULL WHERE "organizationId" = $1 AND "signingSecretRefId" = $2`, [organizationId, secretRefId]);
      // The Assist of a person without their key is that of the organization. Ollama needs
      // none: who changed to it still has the old one in the row (svc-951-05).
      await m.query(`UPDATE "assist_user_configs" SET "apiKeySecretRefId" = NULL WHERE "organizationId" = $1 AND "apiKeySecretRefId" = $2 AND "provider" = 'OLLAMA'`, [organizationId, secretRefId]);
      await m.query(`DELETE FROM "assist_user_configs" WHERE "organizationId" = $1 AND "apiKeySecretRefId" = $2`, [organizationId, secretRefId]);
      await m.save(SecretAccessLog, {
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: actorUserId,
        ipAddress,
        source: SecretAccessSourceENUM.SVC,
        action: SecretAccessActionENUM.DELETE,
        succeeded: true,
      });
      // The address goes too: without the secret, a deleted flow that is brought back would send its messages unsigned
      // (svc-122-05). One that was brought back meanwhile keeps both, and so the secret stays. Asked here, because no
      // foreign key does when the row only becomes inactive.
      await m.query(`UPDATE "flows" SET "webhookUrl" = NULL, "webhookSecretRefId" = NULL WHERE "organizationId" = $1 AND "webhookSecretRefId" = $2 AND "deletedDate" IS NOT NULL`, [organizationId, secretRefId]);
      if ((await m.count(Flow, { where: { organizationId, webhookSecretRefId: secretRefId } })) > 0) throw inUse();
      if ((await m.count(FlowSecretBinding, { where: { secretRefId, organizationId } })) > 0) {
        await m.update(SecretRef, { secretRefId, organizationId }, { isActive: false });
        return false;
      }
      await this.values.discard(m, organizationId, row.vaultPath, !isPhase2Ref(row));
      await m.remove(SecretRef, row);
      return true;
    });
    const hardDeleted = await removal.catch((err: unknown) => {
      // A foreign key that is not known here. From Postgres 18 on, ON DELETE RESTRICT has a code of its own, 23001.
      if (err instanceof QueryFailedError && ['23001', '23503'].includes((err as QueryFailedError & { code?: string }).code ?? '')) throw inUse();
      throw err;
    });
    await this.events.sendMessage('secretref.deleted', { secretRefId, organizationId, hardDeleted, actorUserId: personOrNull(actorUserId) });
    this.resolvedSecretCache.invalidate(organizationId, secretRefId);
    return { hardDeleted };
  }
}
