/**
 * SecretRefService unit tests.
 *
 * Covers:
 *   - Phase 1 (existing) path: no OrganizationVault row → plaintext write to Vault KV
 *   - Phase 2 path: ACTIVE org + K_derived cached → DEK inner-wrap
 *   - VAULT_LOCKED: ACTIVE org + cache miss → ConflictException
 *   - ROTATION_IN_PROGRESS: advisory lock held → ConflictException
 *   - update: Phase 2 path for value changes; name-only update skips Vault write
 */

import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import type { Relation } from 'typeorm';
import type { DeepPartial } from 'typeorm';
import { DataSource, EntityManager, ObjectLiteral, QueryFailedError, Repository } from 'typeorm';
import { FlowSecretBinding, OrganizationVault, OrgVaultStatusENUM, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import type { Organization } from '@kineticflux/shared-dto/auth/organization.entity';
import type { StandardFields } from '@kineticflux/shared-dto/shared/models/standardField.entity';
import type { CreateSecretRefDTO } from '@kineticflux/shared-dto/secrets/secretRef.dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { VaultClient } from './vault.client.js';
import type { AccessContext } from './vault.client.js';
import { SecretRefService } from './secretRef.service.js';
import { KDerivedCacheService } from '../../orgVault/services/kDerivedCache.service.js';
import { ResolvedSecretCacheService } from '../../orgVault/services/resolvedSecretCache.service.js';
import { VaultLockService } from '../../orgVault/services/vaultLock.service.js';
import { OrgVaultUnsealService } from '../../orgVault/services/orgVaultUnseal.service.js';
import { aesGcmEncrypt, packAesGcm } from '../../orgVault/utils/aesGcm.util.js';
import { computeAdvisoryLockKey } from '../../orgVault/utils/advisoryLock.util.js';

// Relations / embedded value objects the SUT never reads but the entity type
// requires. Declaring them `undefined` and widening to the real field type
// keeps the rest of each fixture literal fully type-checked (vs. a blanket
// `as any` on the field).
const UNSET_ORG_RELATION = undefined as unknown as Relation<Organization>;
const UNSET_STANDARD_FIELDS = undefined as unknown as StandardFields;

/**
 * Return the `argIndex`-th argument of the `callIndex`-th call to a mock
 * function (jest.Mock or jest.MockedFunction), typed as the caller-declared
 * shape. `jest.Mock.mock.calls` is `any[][]`, so reading
 * `mock.calls[0][0].field` is a `no-unsafe-member-access` cascade;
 * funnel those reads through this one typed accessor instead.
 */
function callArg<T>(fn: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }, argIndex = 0, callIndex = 0): T {
  const call = fn.mock.calls[callIndex] as unknown[] | undefined;
  if (!call) throw new Error(`callArg: mock has no call at index ${callIndex}`);
  return call[argIndex] as T;
}

// ---------------------------------------------------------------------------
// Mock helpers
// ---------------------------------------------------------------------------

type RepoMock<T extends ObjectLiteral> = {
  find: jest.MockedFunction<Repository<T>['find']>;
  findOne: jest.MockedFunction<Repository<T>['findOne']>;
  count: jest.MockedFunction<Repository<T>['count']>;
  save: jest.MockedFunction<Repository<T>['save']>;
  remove: jest.MockedFunction<Repository<T>['remove']>;
};

function makeRepoMock<T extends ObjectLiteral>(): RepoMock<T> {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
    // Echo the saved entity, defaulting a `secretRefId` when the row is new.
    save: jest.fn().mockImplementation((entity: DeepPartial<T> & { secretRefId?: string }) => Promise.resolve({ ...entity, secretRefId: entity.secretRefId ?? 'new-ref-id' })),
    remove: jest.fn().mockResolvedValue(undefined),
  };
}

type VaultClientMock = {
  write: jest.MockedFunction<VaultClient['write']>;
  read: jest.MockedFunction<VaultClient['read']>;
  delete: jest.MockedFunction<VaultClient['delete']>;
  kvDeleteMetadata: jest.MockedFunction<VaultClient['kvDeleteMetadata']>;
  transitEncrypt: jest.MockedFunction<VaultClient['transitEncrypt']>;
  transitDecrypt: jest.MockedFunction<VaultClient['transitDecrypt']>;
  transitDecryptServiceToken: jest.MockedFunction<VaultClient['transitDecryptServiceToken']>;
  tokenCreate: jest.MockedFunction<VaultClient['tokenCreate']>;
  kvWriteVersion: jest.MockedFunction<VaultClient['kvWriteVersion']>;
  kvReadVersion: jest.MockedFunction<VaultClient['kvReadVersion']>;
  kvRollback: jest.MockedFunction<VaultClient['kvRollback']>;
};

function makeVaultMock(): VaultClientMock {
  return {
    write: jest.fn().mockResolvedValue(undefined),
    read: jest.fn().mockResolvedValue('plaintext-value'),
    delete: jest.fn().mockResolvedValue(undefined),
    kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
    transitEncrypt: jest.fn().mockResolvedValue('vault:v1:abc'),
    transitDecrypt: jest.fn().mockResolvedValue(Buffer.from('stub')),
    transitDecryptServiceToken: jest.fn().mockResolvedValue(Buffer.from('stub')),
    tokenCreate: jest.fn().mockResolvedValue({ clientToken: 'test-child-token' }),
    kvWriteVersion: jest.fn().mockResolvedValue({ version: 1 }),
    kvReadVersion: jest.fn().mockResolvedValue({ value: 'stub-ct', version: 1 }),
    kvRollback: jest.fn().mockResolvedValue(undefined),
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  service: SecretRefService;
  kDerivedCache: KDerivedCacheService;
  resolvedSecretCache: ResolvedSecretCacheService;
  repos: {
    secretRefWrite: RepoMock<SecretRef>;
    secretRefRead: RepoMock<SecretRef>;
    orgVaultRead: RepoMock<OrganizationVault>;
    orgVaultWrite: RepoMock<OrganizationVault>;
    bindingRepo: RepoMock<FlowSecretBinding>;
    secretAccessLogWrite: RepoMock<SecretAccessLog>;
  };
  vault: VaultClientMock;
  dataSource: { query: jest.MockedFunction<DataSource['query']>; createQueryRunner: jest.Mock; transaction: jest.Mock };
  /** The most recently created (mock) QueryRunner — the one the shared rotation lock pinned. */
  lastQueryRunner: () => { release: jest.Mock; releasePostgresConnection: jest.Mock; query: jest.Mock };
  em: { findOne: jest.Mock; update: jest.Mock; save: jest.Mock; remove: jest.Mock };
  events: { sendMessage: jest.MockedFunction<KFEventEmitterV2['sendMessage']> };
}

async function createHarness(): Promise<Harness> {
  const secretRefWrite = makeRepoMock<SecretRef>();
  const secretRefRead = makeRepoMock<SecretRef>();
  const orgVaultRead = makeRepoMock<OrganizationVault>();
  const orgVaultWrite = makeRepoMock<OrganizationVault>();
  // SVC-BUG-009: create()/update() gate the LOCKED-check + phase routing on the
  // WRITER repo (read-your-write); resolve() stays on the read replica. By default
  // the writer delegates to the reader so the many existing tests that seed
  // orgVaultRead drive both paths unchanged; the BUG-009 test overrides the writer
  // to prove the gate reads the writer (not the stale replica).
  orgVaultWrite.findOne.mockImplementation((options) => orgVaultRead.findOne(options));
  const bindingRepo = makeRepoMock<FlowSecretBinding>();
  const secretAccessLogWrite = makeRepoMock<SecretAccessLog>();
  const vault = makeVaultMock();
  const events = { sendMessage: jest.fn().mockResolvedValue(undefined) };

  // DataSource mock: by default lock acquisition succeeds immediately.
  // `pg_try_advisory_lock` covers both the plain and the `_shared` variants used
  // by the held-lock writer path (createPhase2 / update Phase 2).
  const query = jest.fn().mockImplementation((sql: string) => {
    if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: true }]);
    if (sql.includes('pg_advisory_unlock')) return Promise.resolve([{}]);
    return Promise.resolve([]);
  });
  // Mock EntityManager threaded through the reissueActive / markInactive txn.
  // save echoes the payload (defaulting a secretRefId when the row is new);
  // update reports one affected row; findOne defaults to "no prior active ref".
  const em = {
    query: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockImplementation((_entity: unknown, payload: { secretRefId?: string }) => Promise.resolve({ ...payload, secretRefId: payload?.secretRefId ?? 'new-ref-id' })),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  // The held shared lock pins a dedicated QueryRunner; route its query through
  // the same jest mock so per-test lock overrides still take effect.
  // `releasePostgresConnection` mirrors TypeORM's PostgresQueryRunner: passing it
  // an Error makes pg-pool DESTROY the client instead of reusing it (F6).
  const queryRunners: Array<{ release: jest.Mock; releasePostgresConnection: jest.Mock; query: jest.Mock }> = [];
  const dataSource = {
    query,
    createQueryRunner: jest.fn().mockImplementation(() => {
      const runner = {
        connect: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
        releasePostgresConnection: jest.fn().mockResolvedValue(undefined),
        query,
      };
      queryRunners.push(runner);
      return runner;
    }),
    // reissueActive(no em) opens its own txn — run the callback with the em mock.
    transaction: jest.fn().mockImplementation((cb: (mgr: typeof em) => Promise<unknown>) => cb(em)),
  };

  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      SecretRefService,
      KDerivedCacheService,
      ResolvedSecretCacheService,
      // Real instance — its deps (repos, VaultClient, KDerivedCacheService) are
      // all provided below already, same pattern as the two caches above.
      OrgVaultUnsealService,
      { provide: VaultLockService, useValue: { mayStillRead: jest.fn().mockResolvedValue(false) } },
      { provide: VaultClient, useValue: vault },
      { provide: KFEventEmitterV2, useValue: events },
      { provide: getRepositoryToken(SecretRef), useValue: secretRefWrite },
      { provide: getRepositoryToken(SecretRef, 'read'), useValue: secretRefRead },
      { provide: getRepositoryToken(OrganizationVault, 'read'), useValue: orgVaultRead },
      { provide: getRepositoryToken(OrganizationVault), useValue: orgVaultWrite },
      { provide: getRepositoryToken(FlowSecretBinding), useValue: bindingRepo },
      { provide: getRepositoryToken(SecretAccessLog), useValue: secretAccessLogWrite },
      { provide: getDataSourceToken(), useValue: dataSource },
    ],
  }).compile();

  const service = mod.get(SecretRefService);
  const kDerivedCache = mod.get(KDerivedCacheService);
  const resolvedSecretCache = mod.get(ResolvedSecretCacheService);

  return {
    service,
    kDerivedCache,
    resolvedSecretCache,
    repos: { secretRefWrite, secretRefRead, orgVaultRead, orgVaultWrite, bindingRepo, secretAccessLogWrite },
    vault,
    dataSource,
    lastQueryRunner: () => {
      const runner = queryRunners[queryRunners.length - 1];
      if (!runner) throw new Error('lastQueryRunner: no QueryRunner was created');
      return runner;
    },
    em,
    events,
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORG_ID = 'org-test-111';
const USER_ID = 'user-test-abc';
const KEK_VERSION = 1;
const TRANSIT_KEY = `org-kek-${ORG_ID}`;

function makeActiveVault(overrides?: Partial<OrganizationVault>): OrganizationVault {
  return {
    orgVaultId: `vault-${ORG_ID}`,
    organizationId: ORG_ID,
    organization: UNSET_ORG_RELATION,
    transitKeyName: TRANSIT_KEY,
    kekVersion: KEK_VERSION,
    status: OrgVaultStatusENUM.ACTIVE,
    canaryCiphertext: 'vault:v1:CANARY',
    canaryExpected: 'kf-canary-v1',
    vaultEntityId: 'entity-id',
    pendingCanaryCiphertext: undefined,
    pendingKekVersion: undefined,
    rotatedAt: undefined,
    standardFields: {} as StandardFields,
    // RES-X-4: matches the real DB DEFAULT TRUE. sealedKDerived stays
    // undefined by default (optional, not listed here), so
    // OrgVaultUnsealService.ensureUnsealed still refuses and every EXISTING
    // VAULT_LOCKED-on-cache-miss test is unaffected.
    autoUnsealEnabled: true,
    ...overrides,
  };
}

const BASE_DTO: CreateSecretRefDTO = {
  name: 'my-secret',
  kind: SecretKindENUM.API_KEY,
  value: 'super-secret-value',
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('SecretRefService', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await createHarness();
  });

  afterEach(() => {
    jest.clearAllMocks();
    h.kDerivedCache.dropAll();
  });

  // -------------------------------------------------------------------------
  // Phase 1 (backward-compat) path
  // -------------------------------------------------------------------------

  describe('create — Phase 1 fallback (no OrganizationVault row)', () => {
    it('writes plaintext to Vault KV, saves SecretRef with migrationState=PHASE1, no wrappedDek', async () => {
      // No orgVault row → Phase 1 path.
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.save.mockImplementation((entity: DeepPartial<SecretRef>) => Promise.resolve({ ...entity, secretRefId: 'ref-phase1-id' } as unknown as SecretRef));

      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // Phase 1: writes plaintext via vault.write, not kvWriteVersion.
      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();

      // Row saved without wrappedDek / kekVersion.
      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.migrationState).toBe(SecretRefMigrationStateENUM.PHASE1);
      expect(savedArg.wrappedDek).toBeUndefined();
      expect(savedArg.kekVersion).toBeUndefined();

      expect(ref.secretRefId).toBe('ref-phase1-id');
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID }));
    });

    it('writes plaintext to Vault KV when orgVault status is UNINITIALIZED', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.UNINITIALIZED }));

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 — happy path
  // -------------------------------------------------------------------------

  describe('create — Phase 2 (ACTIVE org + K_derived cached)', () => {
    it('generates DEK, encrypts value under DEK, inner-wraps DEK under K_derived, transit-encrypts inner blob, saves with migrationState=PHASE2', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);

      // Seed K_derived in the cache.
      const kDerived = Buffer.alloc(32, 0xab);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived,
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      h.vault.transitEncrypt.mockResolvedValue('vault:v1:abc');
      h.vault.kvWriteVersion.mockResolvedValue({ version: 1 });
      h.repos.secretRefWrite.save.mockImplementation((entity: DeepPartial<SecretRef>) => Promise.resolve({ ...entity, secretRefId: 'ref-phase2-id' } as unknown as SecretRef));

      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // Phase 2 path: kvWriteVersion (ciphertext), NOT vault.write (plaintext).
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      expect(h.vault.write).not.toHaveBeenCalled();

      // Vault KV must NOT contain the plaintext.
      const [, ciphertextArg] = (h.vault.kvWriteVersion as jest.Mock).mock.calls[0] as [string, string];
      expect(ciphertextArg).not.toContain('super-secret-value');
      // Base64 content — should decode to binary without being the plaintext.
      const decoded = Buffer.from(ciphertextArg, 'base64');
      expect(decoded.length).toBeGreaterThan(0);

      // Transit encrypt was called with the transit key name.
      expect(h.vault.transitEncrypt).toHaveBeenCalledWith(TRANSIT_KEY, expect.any(Buffer));

      // Saved row has wrappedDek, kekVersion, migrationState=PHASE2.
      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.wrappedDek).toBe('vault:v1:abc');
      expect(savedArg.kekVersion).toBe(KEK_VERSION);
      expect(savedArg.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);

      expect(ref.secretRefId).toBe('ref-phase2-id');
    });

    it('emits secretref.created event', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID }));
    });

    it('appends a DEK_WRAP audit log entry with succeeded=true', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      const saveCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Partial<SecretAccessLog>]>;
      const dekWrapLog = saveCalls.find(([entry]) => entry.action === SecretAccessActionENUM.DEK_WRAP);
      expect(dekWrapLog).toBeDefined();
      expect(dekWrapLog![0].succeeded).toBe(true);
      expect(dekWrapLog![0].organizationId).toBe(ORG_ID);
      expect(dekWrapLog![0].actorId).toBe(USER_ID);
    });

    it('holds the SHARED rotation lock across the Vault write + row insert (no probe-and-release)', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const order: string[] = [];
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock_shared')) {
          order.push('lock');
          return Promise.resolve([{ acquired: true }]);
        }
        if (sql.includes('pg_advisory_unlock_shared')) {
          order.push('unlock');
          return Promise.resolve([{}]);
        }
        return Promise.resolve([]);
      });
      h.vault.kvWriteVersion.mockImplementation(() => {
        order.push('kvWrite');
        return Promise.resolve({ version: 1 });
      });
      h.repos.secretRefWrite.save.mockImplementation((entity: DeepPartial<SecretRef>) => {
        order.push('rowSave');
        return Promise.resolve({ ...entity, secretRefId: 'ref-locked' } as unknown as SecretRef);
      });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // The exclusive probe-and-release `pg_advisory_lock` (non-shared) must NOT
      // be used by the writer path any more.
      const usedExclusiveProbe = (h.dataSource.query as jest.Mock).mock.calls.some(([sql]: [string]) => /pg_try_advisory_lock\(/.test(sql));
      expect(usedExclusiveProbe).toBe(false);
      // Lock acquired first; both the KV write and the row save happen while held;
      // unlock comes last.
      expect(order).toEqual(['lock', 'kvWrite', 'rowSave', 'unlock']);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 — compensating vault purge on row-save failure
  // -------------------------------------------------------------------------

  describe('create — Phase 2 compensating vault purge', () => {
    it('purges the vaultPath and rethrows when em.save throws after kvWriteVersion', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // Simulate a row-insert failure AFTER the vault writes have happened
      // (e.g. UQ collision on org_id+name, or any transient DB error inside
      // the outer rotation txn). Without the catch, the kvWriteVersion blob
      // would be orphaned.
      const dbErr = new Error('row insert failed (simulated UQ collision)');
      h.repos.secretRefWrite.save.mockRejectedValueOnce(dbErr);

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(dbErr);

      // Vault KV write happened.
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      const writtenPath = callArg<string>(h.vault.kvWriteVersion, 0);

      // Compensating purge fired against the SAME path. F3: the path was minted
      // for a row that will never exist, so it is destroyed outright — the
      // version-only soft delete would leave the orphan recoverable.
      expect(h.vault.kvDeleteMetadata).toHaveBeenCalledTimes(1);
      expect(h.vault.delete).not.toHaveBeenCalled();
      const deletedPath = callArg<string>(h.vault.kvDeleteMetadata, 0);
      const ctx = callArg<AccessContext>(h.vault.kvDeleteMetadata, 1);
      expect(deletedPath).toBe(writtenPath);
      expect(ctx.organizationId).toBe(ORG_ID);
      expect(ctx.actorType).toBe(SecretAccessActorTypeENUM.SYSTEM);
      expect(ctx.source).toBe(SecretAccessSourceENUM.SVC);

      // No success event fired — the create failed.
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('swallows vault purge failures during compensation and still rethrows the original error', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const dbErr = new Error('row insert failed');
      h.repos.secretRefWrite.save.mockRejectedValueOnce(dbErr);
      // Vault is down for the cleanup call — must NOT mask the original DB error.
      h.vault.kvDeleteMetadata.mockRejectedValueOnce(new Error('vault unreachable'));

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(dbErr);
      expect(h.vault.kvDeleteMetadata).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 — VAULT_LOCKED (cache miss)
  // -------------------------------------------------------------------------

  describe('create — VAULT_LOCKED', () => {
    it('throws ConflictException with VAULT_LOCKED when K_derived not in cache', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      // Do NOT seed K_derived in cache.

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_LOCKED/i);

      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // SVC-BUG-313 — a persisted-LOCKED vault must reject writes, never silently
  // downgrade to a plaintext (Phase-1) write. adminLock persists status=LOCKED
  // in the row; the pre-fix `isPhase2 = status === ACTIVE` was false for a LOCKED
  // vault → create() routed to createPhase1 (plaintext KV). That plaintext then
  // failed to resolve() post-unlock (ACTIVE + PHASE2 tries a GCM decrypt of it).
  // -------------------------------------------------------------------------

  describe('create — persisted-LOCKED vault (SVC-BUG-313)', () => {
    it('throws VAULT_LOCKED and writes NOTHING when the vault status is LOCKED', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_LOCKED/i);

      // Neither the plaintext (Phase-1) nor the ciphertext (Phase-2) write path ran.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 — ROTATION_IN_PROGRESS (advisory lock held)
  // -------------------------------------------------------------------------

  describe('create — ROTATION_IN_PROGRESS', () => {
    it('throws ConflictException with ROTATION_IN_PROGRESS when rotation lock is held', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // Rotation lock is held by someone else → pg_try_advisory_lock returns false.
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: false }]);
        return Promise.resolve([{}]);
      });

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/ROTATION_IN_PROGRESS/i);

      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });

    it('releases the probe lock when rotation is NOT in progress', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // Both advisory lock probe AND release must have been called.
      const queryCalls = (h.dataSource.query as jest.Mock).mock.calls as Array<[string]>;
      const lockCall = queryCalls.find(([sql]) => sql.includes('pg_try_advisory_lock'));
      const unlockCall = queryCalls.find(([sql]) => sql.includes('pg_advisory_unlock'));
      expect(lockCall).toBeDefined();
      expect(unlockCall).toBeDefined();
    });
  });

  // -------------------------------------------------------------------------
  // F4 — the org-vault snapshot (status + kekVersion) must be taken INSIDE the
  // shared rotation lock. Capturing it before the lock leaves a window in which
  // a rotation completes: the pre-lock kekVersion is then stale, so
  // getForKekVersion(stale) misses the cache and the write fails with a
  // misleading VAULT_LOCKED 409 ("admin must run /verify-token") when nothing is
  // locked and the correct answer is simply to wrap under the new version.
  //
  // F6 — withRotationSharedLock's finally-unlock must not (a) replace the body's
  // outcome with the unlock's rejection, nor (b) return a session still holding
  // a shared advisory lock to the pool, where it would block the exclusive
  // rotation lock for that org indefinitely.
  // -------------------------------------------------------------------------

  describe('withRotationSharedLock — snapshot inside the lock (F4) + unlock safety (F6)', () => {
    /** Seed an ACTIVE vault at `preLockKek` on the writer; K_derived cached only for `cachedKek`. */
    function seedRotatingVault(preLockKek: number, postLockKek: number, cachedKek: number): void {
      let call = 0;
      h.repos.orgVaultWrite.findOne.mockImplementation(() => {
        // First read is the pre-lock routing read; every read after the lock is
        // taken sees the state a concurrent rotation just committed.
        call += 1;
        return Promise.resolve(makeActiveVault({ kekVersion: call === 1 ? preLockKek : postLockKek }));
      });
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: cachedKek, populatedAt: new Date(), populatedBy: 'rotate' });
    }

    it('createPhase2 — a rotation landing in the pre-lock window no longer produces a spurious VAULT_LOCKED', async () => {
      // Vault was at kekVersion 1 when create() read it for routing; a rotation
      // committed to kekVersion 2 before the lock was taken, and the cache holds
      // only K_derived@2. Pre-fix: getForKekVersion(org, 1) misses → VAULT_LOCKED.
      seedRotatingVault(1, 2, 2);

      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // The ref is wrapped under the version that is actually current.
      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.kekVersion).toBe(2);
      expect(ref.secretRefId).toBeDefined();
    });

    it('createPhase2 — the org-vault row is re-read AFTER the lock is acquired', async () => {
      seedRotatingVault(1, 2, 2);
      const order: string[] = [];
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock_shared')) {
          order.push('lock');
          return Promise.resolve([{ acquired: true }]);
        }
        if (sql.includes('pg_advisory_unlock_shared')) {
          order.push('unlock');
          return Promise.resolve([{}]);
        }
        return Promise.resolve([]);
      });
      h.repos.orgVaultWrite.findOne.mockImplementation(() => {
        order.push('vaultRead');
        return Promise.resolve(makeActiveVault({ kekVersion: 2 }));
      });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // Pre-lock routing read, then the lock, then the authoritative re-read.
      expect(order.slice(0, 3)).toEqual(['vaultRead', 'lock', 'vaultRead']);
    });

    it('update() Phase-2 — a rotation landing in the pre-lock window no longer produces a spurious VAULT_LOCKED', async () => {
      const existingRef: SecretRef = {
        secretRefId: 'ref-f4',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-f4`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old',
        kekVersion: 1,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      seedRotatingVault(1, 2, 2);

      await h.service.update(ORG_ID, 'ref-f4', { value: 'v2' }, USER_ID);

      const refSave = (h.em.save.mock.calls as ReadonlyArray<readonly [unknown, SecretRef]>).find(([e]) => e === SecretRef);
      expect(refSave![1].kekVersion).toBe(2);
    });

    it('the vault becoming LOCKED inside the lock window still hard-fails (the re-read is a gate, not just a refresh)', async () => {
      let call = 0;
      h.repos.orgVaultWrite.findOne.mockImplementation(() => {
        call += 1;
        // ACTIVE at routing time; an admin lock committed before we got the lock.
        return Promise.resolve(makeActiveVault(call === 1 ? {} : { status: OrgVaultStatusENUM.LOCKED }));
      });
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });

    it('the vault becoming STRANDED inside the lock window hard-fails rather than writing under a dead KEK', async () => {
      let call = 0;
      h.repos.orgVaultWrite.findOne.mockImplementation(() => {
        call += 1;
        return Promise.resolve(makeActiveVault(call === 1 ? {} : { status: OrgVaultStatusENUM.STRANDED }));
      });
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_STRANDED/i);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // F6
    // -----------------------------------------------------------------------

    it('a failing unlock does NOT replace the body result — the create still returns', async () => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock_shared')) return Promise.resolve([{ acquired: true }]);
        if (sql.includes('pg_advisory_unlock_shared')) return Promise.reject(new Error('connection reset during unlock'));
        return Promise.resolve([]);
      });
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      // Pre-fix the finally's rejection replaced the successful create's result.
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).resolves.toBeDefined();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('advisory unlock failed'), expect.objectContaining({ organizationId: ORG_ID }));
      errorSpy.mockRestore();
    });

    it('a failing unlock does NOT mask the body error either', async () => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock_shared')) return Promise.resolve([{ acquired: true }]);
        if (sql.includes('pg_advisory_unlock_shared')) return Promise.reject(new Error('connection reset during unlock'));
        return Promise.resolve([]);
      });
      const bodyErr = new Error('kv write failed');
      h.vault.kvWriteVersion.mockRejectedValue(bodyErr);
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      // The caller must see the REAL failure, not the unlock's.
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(bodyErr);
      errorSpy.mockRestore();
    });

    it('a failing unlock DESTROYS the pooled connection instead of returning a lock-holding session to the pool', async () => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      const unlockErr = new Error('connection reset during unlock');
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock_shared')) return Promise.resolve([{ acquired: true }]);
        if (sql.includes('pg_advisory_unlock_shared')) return Promise.reject(unlockErr);
        return Promise.resolve([]);
      });
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).resolves.toBeDefined();

      // TypeORM's PostgresQueryRunner.releasePostgresConnection(err) forwards the
      // error to pg-pool, which DESTROYS the client rather than reusing it —
      // ending the session and, with it, every advisory lock it still held. The
      // plain release() would hand the lock-holding session straight back.
      const runner = h.lastQueryRunner();
      expect(runner.releasePostgresConnection).toHaveBeenCalledWith(unlockErr);
      expect(runner.release).not.toHaveBeenCalled();
      errorSpy.mockRestore();
    });

    it('a SUCCESSFUL unlock releases the connection normally (never destroys a healthy pooled client)', async () => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      const runner = h.lastQueryRunner();
      expect(runner.release).toHaveBeenCalledTimes(1);
      expect(runner.releasePostgresConnection).not.toHaveBeenCalled();
    });

    it('a failed lock PROBE still releases the connection normally (no lock was ever held)', async () => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.dataSource.query.mockImplementation((sql: string) => {
        if (sql.includes('pg_try_advisory_lock_shared')) return Promise.resolve([{ acquired: false }]);
        return Promise.resolve([]);
      });

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/ROTATION_IN_PROGRESS/i);
      const runner = h.lastQueryRunner();
      expect(runner.release).toHaveBeenCalledTimes(1);
      expect(runner.releasePostgresConnection).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // SVC-BUG-009 — create()/update() gate on the WRITER repo (read-your-write), so
  // a just-committed rotation/lock is never read stale from the replica.
  // -------------------------------------------------------------------------

  describe('create/update — mutation gate reads the writer (SVC-BUG-009)', () => {
    it('create() routes Phase-2 off the WRITER even when the read replica is stale (returns null)', async () => {
      // Fresh writer: vault is ACTIVE. Stale replica: still returns null (lag).
      const activeVault = makeActiveVault();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(activeVault);
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // Gate read came from the writer → Phase-2 ciphertext write, NOT the Phase-1
      // plaintext path a stale-null replica read would have taken.
      expect(h.repos.orgVaultWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      expect(h.vault.write).not.toHaveBeenCalled();
    });

    it('update() gates its LOCKED-check on the WRITER (a writer-LOCKED vault rejects even if the replica lags ACTIVE)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue({
        secretRefId: 'ref-upd',
        organizationId: ORG_ID,
        name: 'n',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-upd`,
        isActive: true,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:x',
        kekVersion: KEK_VERSION,
        organization: UNSET_ORG_RELATION,
        standardFields: UNSET_STANDARD_FIELDS,
      });
      // Writer sees the fresh LOCKED status; replica still lags ACTIVE.
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.update(ORG_ID, 'ref-upd', { value: 'new' }, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.repos.orgVaultWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
    });
  });

  // -------------------------------------------------------------------------
  // update — Phase 2 path (value change)
  // -------------------------------------------------------------------------

  describe('update — Phase 2 (value change)', () => {
    it('re-wraps DEK when value is updated in a PHASE2 org', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);

      h.vault.transitEncrypt.mockResolvedValue('vault:v1:new-wrapped-dek');
      h.vault.kvWriteVersion.mockResolvedValue({ version: 2 });

      await h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID);

      // kvWriteVersion called with new ciphertext (not plaintext).
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      expect(h.vault.write).not.toHaveBeenCalled();

      // F7: the audit + row save now run through ONE dataSource.transaction, so
      // both writes go via the txn EntityManager rather than the bare repos.
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      const refSave = (h.em.save.mock.calls as ReadonlyArray<readonly [unknown, SecretRef]>).find(([e]) => e === SecretRef);
      expect(refSave).toBeDefined();
      expect(refSave![1].wrappedDek).toBe('vault:v1:new-wrapped-dek');
      expect(refSave![1].kekVersion).toBe(KEK_VERSION);
      expect(refSave![1].migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);

      // Audit log includes DEK_WRAP — through the SAME EntityManager.
      expect(h.em.save).toHaveBeenCalledWith(SecretAccessLog, expect.objectContaining({ action: SecretAccessActionENUM.DEK_WRAP, succeeded: true }));
    });

    // -----------------------------------------------------------------------
    // F7 — the succeeded=true DEK_WRAP audit used to be written BEFORE and
    // independently of the row save, so a failed save left an audit row
    // asserting a re-wrap that never landed. Both must commit or neither.
    // -----------------------------------------------------------------------
    it('F7 — the DEK_WRAP audit and the row save commit in ONE transaction (audit-then-row, same manager)', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);

      await h.service.update(ORG_ID, 'ref-existing-id', { value: 'v2' }, USER_ID);

      // Both writes went through the txn manager, never the bare repos.
      expect(h.repos.secretAccessLogWrite.save).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
      const auditIdx = (h.em.save.mock.calls as ReadonlyArray<readonly [unknown, unknown]>).findIndex(([e]) => e === SecretAccessLog);
      const rowIdx = (h.em.save.mock.calls as ReadonlyArray<readonly [unknown, unknown]>).findIndex(([e]) => e === SecretRef);
      expect(auditIdx).toBeGreaterThanOrEqual(0);
      expect(rowIdx).toBeGreaterThanOrEqual(0);
      expect(auditIdx).toBeLessThan(rowIdx);
    });

    it('F7 — a failing row save takes the DEK_WRAP audit down with it (txn rejects, no update event)', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      // The real txn would roll the audit INSERT back; here the assertion is
      // that the row save happens INSIDE the transaction callback, so its
      // failure rejects the whole unit of work rather than only the row.
      h.dataSource.transaction.mockImplementationOnce(async (cb: (mgr: typeof h.em) => Promise<unknown>) => {
        h.em.save.mockImplementation((entity: unknown) => (entity === SecretRef ? Promise.reject(new Error('db down')) : Promise.resolve({})));
        return cb(h.em);
      });

      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'v2' }, USER_ID)).rejects.toThrow('db down');
      // The audit sink was never written to outside the (rejected) txn.
      expect(h.repos.secretAccessLogWrite.save).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('restores the prior KV version when the row save fails after kvWriteVersion (H4)', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);

      // Prior KV version is 7; the new write bumps it; then the row save fails.
      h.vault.kvReadVersion.mockResolvedValueOnce({ value: 'old-ct', version: 7 });
      h.vault.kvWriteVersion.mockResolvedValue({ version: 8 });
      // F7: the row save now runs inside the txn manager.
      h.em.save.mockImplementation((entity: unknown) => (entity === SecretRef ? Promise.reject(new Error('db down')) : Promise.resolve({})));

      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID)).rejects.toThrow('db down');

      // The KV was rolled back to the version the still-current wrappedDek can unwrap.
      expect(h.vault.kvRollback).toHaveBeenCalledTimes(1);
      expect(h.vault.kvRollback).toHaveBeenCalledWith(existingRef.vaultPath, 7);
    });

    it('skips Vault write when only name is updated', async () => {
      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'old-name',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:wrapped',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);

      await h.service.update(ORG_ID, 'ref-existing-id', { name: 'new-name' }, USER_ID);

      // No Vault writes for name-only update.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();

      // Name is updated on the row.
      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.name).toBe('new-name');
    });
  });

  // -------------------------------------------------------------------------
  // F8 — update()'s Phase-1 value-overwrite branch had ZERO coverage. It is the
  // only path in the service that calls vault.write on an EXISTING path, and the
  // only value-write that does no compensating cleanup, so nothing pinned that
  // it writes the plaintext, reuses the ref's stored vaultPath, leaves the
  // Phase-2 columns alone, and still emits.
  // -------------------------------------------------------------------------

  describe('update — Phase 1 value overwrite (F8)', () => {
    function seedPhase1Ref(overrides?: Partial<SecretRef>): SecretRef {
      const existingRef: SecretRef = {
        secretRefId: 'ref-p1',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'p1-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-p1`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        ...overrides,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);
      return existingRef;
    }

    it('no org-vault row — overwrites the plaintext at the ref’s EXISTING vaultPath and saves the row', async () => {
      const ref = seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { value: 'rotated-plaintext' }, USER_ID, '10.1.2.3');

      expect(h.vault.write).toHaveBeenCalledTimes(1);
      const [path, value, ctx] = (h.vault.write as jest.Mock).mock.calls[0] as [string, string, AccessContext];
      // The stored path is reused — a fresh path here would strand the old value
      // and leave the row pointing at a location nothing ever wrote.
      expect(path).toBe(ref.vaultPath);
      expect(value).toBe('rotated-plaintext');
      expect(ctx).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          secretRefId: 'ref-p1',
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: USER_ID,
          source: SecretAccessSourceENUM.SVC,
          ipAddress: '10.1.2.3',
        }),
      );
      // Phase-2 machinery must stay untouched on this branch.
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();
      expect(h.vault.kvReadVersion).not.toHaveBeenCalled();
      expect(h.vault.kvRollback).not.toHaveBeenCalled();
    });

    it('leaves migrationState PHASE1 and the Phase-2 columns null (a plaintext write must not claim to be encrypted)', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID);

      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.migrationState).toBe(SecretRefMigrationStateENUM.PHASE1);
      expect(savedArg.wrappedDek).toBeUndefined();
      expect(savedArg.kekVersion).toBeUndefined();
    });

    it('takes the Phase-1 branch on an UNINITIALIZED vault too (only ACTIVE routes to Phase 2)', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.UNINITIALIZED }));

      await h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID);

      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
    });

    it('emits secretref.updated after the Vault write and the row save', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID);

      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.updated', { secretRefId: 'ref-p1', organizationId: ORG_ID });
      expect((h.vault.write as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((h.events.sendMessage as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('applies a simultaneous name change in the same call', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { name: 'renamed-p1', value: 'v2' }, USER_ID);

      expect(h.vault.write).toHaveBeenCalledTimes(1);
      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.name).toBe('renamed-p1');
    });

    it('a failing Vault write aborts the update — no row save, no event', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.vault.write.mockRejectedValueOnce(new Error('vault unreachable'));

      await expect(h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID)).rejects.toThrow('vault unreachable');
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('takes NO rotation lock — a plaintext overwrite is not KEK-versioned work', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID);

      const tookLock = (h.dataSource.query as jest.Mock).mock.calls.some(([sql]: [string]) => String(sql).includes('advisory_lock'));
      expect(tookLock).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // SVC-BUG-313 — a value update against a persisted-LOCKED vault must hard-fail,
  // never take the Phase-1 branch and plaintext-overwrite an existing PHASE2 ref's
  // ciphertext KV path (which resolve() could then never unwrap).
  // -------------------------------------------------------------------------

  describe('update — persisted-LOCKED vault (SVC-BUG-313)', () => {
    function seedLockedPhase2Ref(): SecretRef {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);
      return existingRef;
    }

    it('throws VAULT_LOCKED on a value update and does NOT plaintext-overwrite the PHASE2 ciphertext', async () => {
      seedLockedPhase2Ref();

      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID)).rejects.toThrow(/VAULT_LOCKED/i);

      // Neither the plaintext (Phase-1) nor the ciphertext (Phase-2) write ran.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });

    it('still allows a name-only update on a LOCKED vault (the gate scopes to value writes only)', async () => {
      seedLockedPhase2Ref();

      await h.service.update(ORG_ID, 'ref-existing-id', { name: 'renamed' }, USER_ID);

      // Rename does not enter the value-write branch, so no Vault I/O and the row saves.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      const savedArg = callArg<SecretRef>(h.repos.secretRefWrite.save);
      expect(savedArg.name).toBe('renamed');
    });
  });

  // -------------------------------------------------------------------------
  // secretrefser-1-1 (MED, encryption-at-rest) — a value update against an
  // EXISTING PHASE2 ref whose vault is NOT ACTIVE and NOT LOCKED (STRANDED /
  // UNINITIALIZED / absent) must FAIL CLOSED, never plaintext-overwrite the
  // ciphertext KV path. The LOCKED case is BUG-313 above; this is the
  // STRANDED/UNINITIALIZED/absent twin. Routing keys on the REF's phase, not just
  // vault status, so a reconciler-STRANDED vault (reachable via OAuth token
  // write-backs / Assist key updates) can no longer corrupt a live credential.
  // -------------------------------------------------------------------------
  describe('update — PHASE2 ref on a non-ACTIVE, non-LOCKED vault (secretrefser-1-1)', () => {
    function seedPhase2Ref(): SecretRef {
      const existingRef: SecretRef = {
        secretRefId: 'ref-p2-stranded',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-p2-stranded`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);
      return existingRef;
    }

    it('STRANDED vault + PHASE2 ref → throws VAULT_STRANDED and writes NO plaintext (ciphertext untouched)', async () => {
      seedPhase2Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.STRANDED }));

      await expect(h.service.update(ORG_ID, 'ref-p2-stranded', { value: 'attacker-visible-plaintext' }, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.update(ORG_ID, 'ref-p2-stranded', { value: 'attacker-visible-plaintext' }, USER_ID)).rejects.toThrow(/VAULT_STRANDED/i);

      // The core encryption-at-rest guarantee: no cleartext reached the vault, the
      // existing ciphertext KV path was never overwritten/re-versioned, no row saved.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('UNINITIALIZED vault + PHASE2 ref → throws SECRET_REF_UNREADABLE, no plaintext write', async () => {
      seedPhase2Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.UNINITIALIZED }));

      await expect(h.service.update(ORG_ID, 'ref-p2-stranded', { value: 'plaintext' }, USER_ID)).rejects.toThrow(/SECRET_REF_UNREADABLE/i);
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
    });

    it('absent vault row (null) + a half-migrated ref carrying only wrappedDek → still fails closed (refIsPhase2 = EITHER marker)', async () => {
      // migrationState left PHASE1 but wrappedDek present — the gate must treat it
      // as encrypted rather than guess and plaintext-overwrite the wrapped value.
      const halfRef: SecretRef = {
        secretRefId: 'ref-half',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'half-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-half`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:orphan-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(halfRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(halfRef);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await expect(h.service.update(ORG_ID, 'ref-half', { value: 'plaintext' }, USER_ID)).rejects.toThrow(/SECRET_REF_UNREADABLE/i);
      expect(h.vault.write).not.toHaveBeenCalled();
    });

    it('negative control — a genuine PHASE1 ref on a STRANDED vault still plaintext-overwrites (gate keys on the REF, not just the vault)', async () => {
      const p1Ref: SecretRef = {
        secretRefId: 'ref-p1-on-stranded',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'p1-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-p1-on-stranded`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(p1Ref);
      h.repos.secretRefRead.findOne.mockResolvedValue(p1Ref);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.STRANDED }));

      await h.service.update(ORG_ID, 'ref-p1-on-stranded', { value: 'rotated-plaintext' }, USER_ID);

      // A plaintext-by-design ref is unaffected — its overwrite still lands, no Phase-2 crypto.
      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // secretrefser-1-2 (LOW, concurrency) — concurrent value-updates of the SAME
  // ref must not desync the KV DEK from the row's wrappedDek. A per-ref EXCLUSIVE
  // advisory lock (keyed on secretRefId) is held across the kv-write + row-save
  // pair, nested inside the shared rotation lock. Deterministic concurrency is
  // impractical in the mocked harness, so this pins the LOCK ORDERING that makes
  // the serialization real (no @VersionColumn migration was needed).
  // -------------------------------------------------------------------------
  describe('update — per-ref serialization lock (secretrefser-1-2)', () => {
    function seedPhase2Active(): void {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      const ref: SecretRef = {
        secretRefId: 'ref-lock',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'lock-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-lock`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(ref);
      h.repos.secretRefRead.findOne.mockResolvedValue(ref);
    }

    it('takes an EXCLUSIVE pg_advisory_lock keyed on the secretRefId, BEFORE the KV write and released AFTER the row save', async () => {
      seedPhase2Active();
      const expectedKey = computeAdvisoryLockKey('ref-lock', 'secretref-update');

      await h.service.update(ORG_ID, 'ref-lock', { value: 'v2' }, USER_ID);

      const queryCalls = h.dataSource.query.mock.calls as unknown as ReadonlyArray<readonly [string, unknown[]?]>;
      const lockCallIdx = queryCalls.findIndex(([sql, params]) => sql === 'SELECT pg_advisory_lock($1)' && params?.[0] === expectedKey);
      const unlockCallIdx = queryCalls.findIndex(([sql, params]) => sql === 'SELECT pg_advisory_unlock($1)' && params?.[0] === expectedKey);
      expect(lockCallIdx).toBeGreaterThanOrEqual(0);
      expect(unlockCallIdx).toBeGreaterThanOrEqual(0);

      // Ordering across the shared query mock + the vault mock (invocationCallOrder
      // is a single global monotonic counter across all jest mocks).
      const lockOrder = h.dataSource.query.mock.invocationCallOrder[lockCallIdx];
      const unlockOrder = h.dataSource.query.mock.invocationCallOrder[unlockCallIdx];
      const kvWriteOrder = (h.vault.kvWriteVersion as jest.Mock).mock.invocationCallOrder[0];
      expect(lockOrder).toBeLessThan(kvWriteOrder);
      expect(kvWriteOrder).toBeLessThan(unlockOrder);
    });

    it('acquires the per-ref lock INSIDE the shared rotation lock (rotation-shared try first)', async () => {
      seedPhase2Active();
      const expectedKey = computeAdvisoryLockKey('ref-lock', 'secretref-update');

      await h.service.update(ORG_ID, 'ref-lock', { value: 'v2' }, USER_ID);

      const queryCalls = h.dataSource.query.mock.calls as unknown as ReadonlyArray<readonly [string, unknown[]?]>;
      const rotationTryIdx = queryCalls.findIndex(([sql]) => sql.includes('pg_try_advisory_lock_shared'));
      const perRefLockIdx = queryCalls.findIndex(([sql, params]) => sql === 'SELECT pg_advisory_lock($1)' && params?.[0] === expectedKey);
      expect(rotationTryIdx).toBeGreaterThanOrEqual(0);
      expect(perRefLockIdx).toBeGreaterThanOrEqual(0);
      expect(h.dataSource.query.mock.invocationCallOrder[rotationTryIdx]).toBeLessThan(h.dataSource.query.mock.invocationCallOrder[perRefLockIdx]);
    });
  });

  // -------------------------------------------------------------------------
  // F2 — a duplicate (organizationId, name) must surface as the 409 the
  // controller documents (@ApiConflictResponse), not a raw QueryFailedError
  // that GlobalExceptionFilter turns into a 500. The partial unique index
  // UQ_secret_refs_org_name (WHERE isActive = true) is the one that fires; a
  // user renaming one secret onto another's name, or the frontend double-
  // submitting a create, both hit it.
  // -------------------------------------------------------------------------

  describe('duplicate (org, name) → 409 ConflictException (F2)', () => {
    /** A QueryFailedError shaped exactly like the pg driver's 23505 on our partial index. */
    function uqCollision(): QueryFailedError {
      const err = new QueryFailedError('INSERT INTO secret_refs', [], new Error('duplicate key value violates unique constraint "UQ_secret_refs_org_name"'));
      (err as QueryFailedError & { code?: string; constraint?: string }).code = '23505';
      (err as QueryFailedError & { constraint?: string }).constraint = 'UQ_secret_refs_org_name';
      return err;
    }

    function seedExistingRef(): SecretRef {
      const existingRef: SecretRef = {
        secretRefId: 'ref-rename',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'old-name',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-rename`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef);
      return existingRef;
    }

    it('createPhase1 — maps the 23505 to a ConflictException naming the duplicate', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null); // Phase-1 org
      h.repos.secretRefWrite.save.mockRejectedValue(uqCollision());

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/already exists/i);
    });

    it('createPhase1 — still performs the compensating Vault delete before throwing the 409', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.save.mockRejectedValueOnce(uqCollision());

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      // The orphan-cleanup contract is unchanged by the 409 mapping.
      expect(h.vault.kvDeleteMetadata).toHaveBeenCalledTimes(1);
    });

    it('createPhase2 — maps the 23505 to a ConflictException', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.repos.secretRefWrite.save.mockRejectedValueOnce(uqCollision());

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('update() rename — maps the 23505 to a ConflictException', async () => {
      seedExistingRef();
      h.repos.secretRefWrite.save.mockRejectedValue(uqCollision());

      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name' }, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name' }, USER_ID)).rejects.toThrow(/already exists/i);
    });

    it('update() Phase-1 value+rename — maps the 23505 to a ConflictException', async () => {
      seedExistingRef();
      h.repos.orgVaultRead.findOne.mockResolvedValue(null); // Phase-1 org
      h.repos.secretRefWrite.save.mockRejectedValueOnce(uqCollision());

      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name', value: 'v' }, USER_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('update() Phase-2 value change — maps the 23505 to a ConflictException', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      seedExistingRef();
      h.em.save.mockImplementation((entity: unknown) => (entity === SecretRef ? Promise.reject(uqCollision()) : Promise.resolve({})));

      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name', value: 'v' }, USER_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    // NEGATIVE CONTROLS — the mapping must be narrow. Anything that is not a
    // 23505 on THIS index keeps propagating unchanged, so a transient DB error
    // is never mis-reported to the user as "name already exists" (and the
    // caller's retry logic is not defeated by a non-retryable 409).
    it('a non-23505 QueryFailedError propagates unchanged (not swallowed into a 409)', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      const other = new QueryFailedError('INSERT INTO secret_refs', [], new Error('deadlock detected'));
      (other as QueryFailedError & { code?: string }).code = '40P01';
      h.repos.secretRefWrite.save.mockRejectedValueOnce(other);

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(other);
    });

    it('a 23505 on a DIFFERENT constraint propagates unchanged', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      const other = new QueryFailedError('INSERT INTO secret_refs', [], new Error('duplicate key value violates unique constraint "PK_secret_refs"'));
      (other as QueryFailedError & { code?: string; constraint?: string }).code = '23505';
      (other as QueryFailedError & { constraint?: string }).constraint = 'PK_secret_refs';
      h.repos.secretRefWrite.save.mockRejectedValueOnce(other);

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(other);
    });

    it('a plain Error propagates unchanged', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      const plain = new Error('db down');
      h.repos.secretRefWrite.save.mockRejectedValueOnce(plain);

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(plain);
    });
  });

  // -------------------------------------------------------------------------
  // list — read-replica usage
  // -------------------------------------------------------------------------

  describe('list', () => {
    it('uses read replica and includes organizationId in where clause', async () => {
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.list(ORG_ID);

      expect(h.repos.secretRefRead.find).toHaveBeenCalledWith(expect.objectContaining({ where: { organizationId: ORG_ID, isActive: true } }));
      expect(h.repos.secretRefWrite.find).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // resolve — three canonical paths
  // -------------------------------------------------------------------------

  describe('resolve', () => {
    const SECRET_REF_ID = 'ref-resolve-test';
    const VAULT_PATH = `orgs/${ORG_ID}/${SECRET_REF_ID}`;

    function makePhase1Ref(overrides?: Partial<SecretRef>): SecretRef {
      return {
        secretRefId: SECRET_REF_ID,
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'resolve-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: VAULT_PATH,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        ...overrides,
      };
    }

    it('Phase 1 path — returns plaintext from vault.read when vault not ACTIVE or ref not PHASE2', async () => {
      // No orgVault row at all → isPhase2 = false.
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase1Ref());
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('plaintext-secret');

      const result = await h.service.resolve(ORG_ID, SECRET_REF_ID);

      expect(result).toBe('plaintext-secret');
      expect(h.vault.read).toHaveBeenCalledTimes(1);
      expect(h.vault.tokenCreate).not.toHaveBeenCalled();
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
    });

    it('NotFoundException — throws when secretRef lookup returns null', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(SECRET_REF_ID);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the SecretRef is soft-deleted (isActive=false filtered at the access layer)', async () => {
      // After the access-layer fix, resolve() must include `isActive: true` in
      // its where clause so soft-deleted refs (isActive=false) are invisible to
      // it. We simulate the filter by asserting both (a) the where clause
      // includes `isActive: true` and (b) the implementation handles a null
      // result from findOne by throwing NotFoundException. The mock repo does
      // not filter on its own; the assertion on the where clause is what
      // pins the behavior to the access layer.
      h.repos.secretRefRead.findOne.mockResolvedValue(null);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/not found/i);

      // The findOne call must include `isActive: true` so the DB never returns
      // soft-deleted rows to resolve(). This is the load-bearing assertion: if
      // somebody removes the filter in the future, this test fails even though
      // the simulated null-return path would still pass.
      expect(h.repos.secretRefRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            secretRefId: SECRET_REF_ID,
            organizationId: ORG_ID,
            isActive: true,
          },
        }),
      );
      // Vault must not have been touched for a soft-deleted / missing ref.
      expect(h.vault.read).not.toHaveBeenCalled();
      expect(h.vault.tokenCreate).not.toHaveBeenCalled();
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
    });

    it('still resolves active refs (regression — Phase 1 happy path with the isActive filter in place)', async () => {
      // An active Phase 1 ref must continue to resolve to its plaintext value
      // after the access-layer filter is added.
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase1Ref({ isActive: true }));
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('active-ref-plaintext');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('active-ref-plaintext');

      // Same load-bearing assertion as above — the where clause must filter
      // soft-deleted refs out at the access layer.
      expect(h.repos.secretRefRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            secretRefId: SECRET_REF_ID,
            organizationId: ORG_ID,
            isActive: true,
          },
        }),
      );
    });

    it('Phase 2 path — uses tokenCreate + transitDecrypt + AES-GCM to return plaintext', async () => {
      // Build a real AES-GCM fixture that mirrors the create path exactly.
      const kDerived = Buffer.alloc(32, 0xcd);
      const plaintext = 'my-phase2-secret';

      const dek = Buffer.alloc(32, 0xef); // deterministic for test
      const valueCt = aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek);
      const valueCtPacked = packAesGcm(valueCt);

      const innerBlob = aesGcmEncrypt(dek, kDerived);
      const innerBlobPacked = packAesGcm(innerBlob);

      const phase2Ref = makePhase1Ref({
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:wrapped-dek-stub',
        kekVersion: KEK_VERSION,
      });

      h.repos.secretRefRead.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());

      // Seed K_derived so the kDerived cache lookup succeeds.
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived,
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // tokenCreate returns a child token (same shape as OrgVaultService usage).
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok-resolve' });

      // transitDecrypt returns the inner blob buffer (the DEK wrapped under K_derived).
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));

      // kvReadVersion returns the packed value ciphertext.
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      const result = await h.service.resolve(ORG_ID, SECRET_REF_ID);

      expect(result).toBe(plaintext);

      // Verify tokenCreate used the correct policy (must match OrgVaultService).
      expect(h.vault.tokenCreate).toHaveBeenCalledWith(expect.objectContaining({ policies: ['svc-org-vault-decrypt'] }));

      // Verify transitDecrypt received the child token, not the service token.
      expect(h.vault.transitDecrypt).toHaveBeenCalledWith(TRANSIT_KEY, 'vault:v1:wrapped-dek-stub', { childToken: 'child-tok-resolve' });

      // Phase 2 must NOT call the plaintext KV read.
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    // -----------------------------------------------------------------------
    // SVC-SEC-004 — Phase-2 reads must leave an audit trail. Phase-1 self-audits
    // via vault.read → execute() → recordAccess; Phase-2's vault calls bypass
    // execute(), so without this a migrated org's credential resolutions are
    // unaudited. + SVC-SEC-012 reliability: no silent audit drop.
    // -----------------------------------------------------------------------

    // Build a working Phase-2 AES-GCM fixture + wire the mocks. Returns the
    // plaintext the resolve should yield.
    function seedPhase2Resolve(): { plaintext: string } {
      const kDerived = Buffer.alloc(32, 0xcd);
      const plaintext = 'audited-phase2-secret';
      const dek = Buffer.alloc(32, 0xef);
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerived));

      const phase2Ref = makePhase1Ref({
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:wrapped-dek-stub',
        kekVersion: KEK_VERSION,
      });
      h.repos.secretRefRead.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });
      return { plaintext };
    }

    function findUnwrapLog(): Partial<SecretAccessLog> | undefined {
      const saveCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Partial<SecretAccessLog>]>;
      return saveCalls.find(([entry]) => entry.action === SecretAccessActionENUM.DEK_UNWRAP)?.[0];
    }

    it('Phase 2 — writes a DEK_UNWRAP audit row (succeeded=true) attributable to the caller', async () => {
      const { plaintext } = seedPhase2Resolve();

      const result = await h.service.resolve(ORG_ID, SECRET_REF_ID, 'runner-credential-resolver');
      expect(result).toBe(plaintext);

      const unwrapLog = findUnwrapLog();
      expect(unwrapLog).toBeDefined();
      expect(unwrapLog).toEqual(
        expect.objectContaining({
          organizationId: ORG_ID,
          secretRefId: SECRET_REF_ID,
          action: SecretAccessActionENUM.DEK_UNWRAP,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: 'runner-credential-resolver',
          source: SecretAccessSourceENUM.SVC,
          succeeded: true,
        }),
      );
    });

    it('Phase 2 failure — vault transitDecrypt throws → writes a succeeded=false DEK_UNWRAP row and re-throws the ORIGINAL error', async () => {
      seedPhase2Resolve();
      const vaultErr = new Error('transit decrypt failed (simulated vault outage)');
      h.vault.transitDecrypt.mockRejectedValueOnce(vaultErr);

      // The original vault/crypto error propagates unchanged (crypto/return behaviour intact).
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBe(vaultErr);

      // But the failed read attempt is now audited (SVC-SEC-012: not silently lost).
      const unwrapLog = findUnwrapLog();
      expect(unwrapLog).toBeDefined();
      expect(unwrapLog!.succeeded).toBe(false);
      expect(unwrapLog!.organizationId).toBe(ORG_ID);
      expect(unwrapLog!.secretRefId).toBe(SECRET_REF_ID);
      expect(unwrapLog!.errorReason).toContain('transit decrypt failed');
    });

    it('Phase 2 — a failed audit write is logged at ERROR (no silent drop) and does NOT fail the resolve (SVC-SEC-012)', async () => {
      const { plaintext } = seedPhase2Resolve();
      // Audit sink is down for this write.
      h.repos.secretAccessLogWrite.save.mockRejectedValueOnce(new Error('audit db unreachable'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      // The credential read must not hinge on the audit sink — resolve still returns.
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);

      // No silent drop — the audit failure was surfaced at ERROR with structured fields.
      // WS-4b: the id key is `refId`, not `secretRefId` — the latter is close
      // enough to KFLogger's redaction key patterns to risk being scrubbed.
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('DEK_UNWRAP insert failed'), expect.objectContaining({ succeeded: true, refId: SECRET_REF_ID }));
      const [, meta] = errorSpy.mock.calls[0] as [string, Record<string, unknown>];
      expect(meta).not.toHaveProperty('secretRefId');
      errorSpy.mockRestore();
    });

    // -----------------------------------------------------------------------
    // SVC-BUG-008 — resolve() must fetch K_derived at the REF's own kekVersion,
    // not the vault's current kekVersion. When a KEK rotation has bumped the
    // vault's kekVersion but not yet rewrapped this ref, the ref's inner blob is
    // still wrapped under the `previous` K_derived; keying on the vault's current
    // version fetches the wrong key → GCM auth-tag failure.
    // -----------------------------------------------------------------------
    it('SVC-BUG-008 — fetches K_derived at ref.kekVersion (previous slot), NOT the vault current kekVersion', async () => {
      // Vault just rotated to kekVersion 3; this ref still lags at kekVersion 2.
      const kDerivedV2 = Buffer.alloc(32, 0x22); // the key the ref was actually wrapped under
      const kDerivedV3 = Buffer.alloc(32, 0x33); // the vault's CURRENT key (wrong for this ref)
      const plaintext = 'ref-lags-vault-secret';
      const dek = Buffer.alloc(32, 0xef);
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerivedV2)); // wrapped under V2

      const phase2Ref = makePhase1Ref({
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:wrapped-dek-stub',
        kekVersion: 2, // ref lags
      });
      h.repos.secretRefRead.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault({ kekVersion: 3 })); // vault ahead

      // Cache holds current=V3 and previous=V2 (the state right after a rotation
      // bumped kekVersion but before every ref was rewrapped).
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: kDerivedV3, kekVersion: 3, populatedAt: new Date(), populatedBy: 'rotate' });
      h.kDerivedCache.setPrevious(ORG_ID, { kDerived: kDerivedV2, kekVersion: 2, populatedAt: new Date(), populatedBy: 'rotate' });

      const getSpy = jest.spyOn(h.kDerivedCache, 'getForKekVersion');
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      // With the fix the decrypt succeeds (uses V2); pre-fix it fetched V3 → GCM failure.
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);
      expect(getSpy).toHaveBeenCalledWith(ORG_ID, 2); // ref.kekVersion, NOT the vault's 3
      getSpy.mockRestore();
    });

    // -----------------------------------------------------------------------
    // SVC-BUG-010 — read-path sibling of the closed BUG-314. resolve() must OWN a
    // copy of the K_derived buffer for the decrypt's duration: a concurrent
    // rotation/verify (setCurrent → zeroEntry) zeroes the cached buffer IN PLACE
    // while resolve() is suspended at the transitDecrypt await. Holding the cache
    // buffer by reference would decrypt against an all-zero key.
    // -----------------------------------------------------------------------
    it('SVC-BUG-010 — a concurrent rotation zeroing K_derived mid-resolve does not corrupt the in-flight decrypt', async () => {
      const kDerivedV1 = Buffer.alloc(32, 0xcd); // the live cache buffer the rotation will zero
      const plaintext = 'concurrent-rotation-secret';
      const dek = Buffer.alloc(32, 0xef);
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerivedV1));

      const phase2Ref = makePhase1Ref({
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:wrapped-dek-stub',
        kekVersion: KEK_VERSION,
      });
      h.repos.secretRefRead.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: kDerivedV1, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'verify-token' });

      // Suspend resolve() inside transitDecrypt on a test-controlled barrier.
      let releaseDecrypt!: () => void;
      const barrier = new Promise<void>((r) => {
        releaseDecrypt = r;
      });
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockImplementationOnce(async () => {
        await barrier;
        return Buffer.from(innerBlobPacked, 'utf8');
      });
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      const p = h.service.resolve(ORG_ID, SECRET_REF_ID);
      // Flush microtasks so resolve() reaches the suspended transitDecrypt (past tokenCreate).
      await new Promise((r) => setImmediate(r));

      // Concurrent rotation replaces current → zeroes the previously-current (V1)
      // buffer IN PLACE. If resolve() held that buffer by reference, its decrypt
      // would now run against an all-zero key.
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0x11), kekVersion: KEK_VERSION + 1, populatedAt: new Date(), populatedBy: 'rotate' });
      expect(kDerivedV1.every((b) => b === 0)).toBe(true); // sanity: the cache buffer really was zeroed in place

      releaseDecrypt();
      // resolve() used its OWN copy → still yields the correct plaintext.
      await expect(p).resolves.toBe(plaintext);
    });
  });

  // -------------------------------------------------------------------------
  // resolve — LOCKED vault gate (SVC-SEC-131)
  //
  // Sibling of the SVC-SEC-129 gate in OrgVaultService.resolveSecretsForRun.
  // resolve() is the OTHER secret-read path (~18 call sites: runner credential
  // resolution, ADP proxy, webhook HMAC, S3 signed URLs, Assist keys), so a
  // gate on only one of the two leaves the admin lock advisory.
  // -------------------------------------------------------------------------

  describe('resolve — LOCKED vault gate (SVC-SEC-131)', () => {
    const SECRET_REF_ID = 'ref-locked-test';

    function makeRef(overrides?: Partial<SecretRef>): SecretRef {
      return {
        secretRefId: SECRET_REF_ID,
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'locked-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/${SECRET_REF_ID}`,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        ...overrides,
      };
    }

    it('refuses a PHASE1 ref on a LOCKED vault — no plaintext KV read', async () => {
      // The bug this pins: a LOCKED vault makes isPhase2 false, so resolve()
      // fell THROUGH to the Phase-1 plaintext read and handed out the secret.
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('refuses a PHASE2 ref on a LOCKED vault before any decrypt, even with K_derived still warm in cache', async () => {
      // The lock exists precisely for a compromised org; a pod whose K_derived
      // cache is still warm must not keep decrypting after the admin locks.
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:dek', kekVersion: KEK_VERSION }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: Buffer.alloc(32, 0xab), kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.vault.tokenCreate).not.toHaveBeenCalled();
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
      expect(h.vault.kvReadVersion).not.toHaveBeenCalled();
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('gates on the WRITER — a writer-LOCKED vault refuses even while the read replica still lags ACTIVE (SVC-BUG-009)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef());
      // Fresh writer sees the lock; the replica has not caught up yet. Reading
      // the gate off the replica would re-open the exact window the lock closes.
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.repos.orgVaultWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('audits the refusal (succeeded=false) so a locked-org read attempt is never invisible', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID, 'runner-credential-resolver')).rejects.toThrow(/VAULT_LOCKED/i);

      expect(h.repos.secretAccessLogWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_ID,
          secretRefId: SECRET_REF_ID,
          actorId: 'runner-credential-resolver',
          action: SecretAccessActionENUM.KEK_VERIFY,
          succeeded: false,
          errorReason: 'vault-locked-on-resolve',
        }),
      );
    });

    it('a failed vault-locked-refusal audit write is logged at ERROR with `refId`, not `secretRefId` (WS-4b)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      h.repos.secretAccessLogWrite.save.mockRejectedValueOnce(new Error('audit db unreachable'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      // The refusal itself must still throw regardless of the audit sink's health.
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID, 'runner-credential-resolver')).rejects.toThrow(/VAULT_LOCKED/i);

      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('resolve-refusal insert failed'), expect.objectContaining({ refId: SECRET_REF_ID, organizationId: ORG_ID, errorReason: 'vault-locked-on-resolve' }));
      const [, meta] = errorSpy.mock.calls[0] as [string, Record<string, unknown>];
      expect(meta).not.toHaveProperty('secretRefId');
      errorSpy.mockRestore();
    });

    it('still resolves on every non-LOCKED status (regression — the gate must be LOCKED-only)', async () => {
      for (const status of [OrgVaultStatusENUM.ACTIVE, OrgVaultStatusENUM.UNINITIALIZED]) {
        jest.clearAllMocks();
        h.repos.secretRefRead.findOne.mockResolvedValue(makeRef());
        h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status }));
        h.vault.read.mockResolvedValue('plaintext-ok');

        await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('plaintext-ok');
      }
    });
  });

  // -------------------------------------------------------------------------
  // F5 — resolve() reads the SecretRef row from the read REPLICA, so replica lag
  // turns two ordinary sequences into user-visible failures:
  //   * a ref just inserted by reissueActive (the OAuth-reconnect path) is not
  //     on the replica yet, so the very next runner resolve 404s;
  //   * after finalizeRotation, a stale row still carries the retired kekVersion,
  //     so getForKekVersion misses and the caller gets a spurious VAULT_LOCKED.
  // Both are fixed by falling back to the WRITER — on a replica miss, and once
  // more when the cached K_derived lookup misses for the replica's kekVersion.
  // -------------------------------------------------------------------------

  describe('resolve — writer fallback on replica lag (F5)', () => {
    const SECRET_REF_ID = 'ref-lag-test';
    const VAULT_PATH = `orgs/${ORG_ID}/${SECRET_REF_ID}`;

    function makeRef(overrides?: Partial<SecretRef>): SecretRef {
      return {
        secretRefId: SECRET_REF_ID,
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'lagging-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: VAULT_PATH,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        ...overrides,
      };
    }

    it('replica MISS → re-reads from the writer and resolves (a just-reissued ref no longer 404s)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null); // replica has not caught up
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('freshly-reissued-value');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('freshly-reissued-value');

      // The writer fallback must carry the SAME org + isActive scoping as the
      // replica read — a fallback that dropped either would be a tenancy hole.
      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith({
        where: { secretRefId: SECRET_REF_ID, organizationId: ORG_ID, isActive: true },
      });
    });

    it('replica miss AND writer miss → still NotFoundException (the fallback is not a bypass)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(NotFoundException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('replica HIT → does NOT touch the writer (the hot path stays on the replica)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('replica-value');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('replica-value');
      expect(h.repos.secretRefWrite.findOne).not.toHaveBeenCalled();
    });

    it('stale replica kekVersion → re-reads the row from the writer and decrypts under the CURRENT version', async () => {
      // finalizeRotation rewrapped this ref to kekVersion 2 and retired 1. The
      // replica still serves the pre-rotation row (kekVersion 1, old wrappedDek),
      // and the cache no longer holds K_derived@1 — pre-fix that is a bare
      // VAULT_LOCKED 409 for a perfectly healthy secret.
      const kDerivedV2 = Buffer.alloc(32, 0x22);
      const plaintext = 'post-rotation-secret';
      const dek = Buffer.alloc(32, 0xef);
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerivedV2));

      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:retired', kekVersion: 1 }));
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:current', kekVersion: 2 }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ kekVersion: 2 }));
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived: kDerivedV2, kekVersion: 2, populatedAt: new Date(), populatedBy: 'rotate' });
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);
      // The decrypt used the writer's CURRENT wrappedDek, not the replica's retired one.
      expect(h.vault.transitDecrypt).toHaveBeenCalledWith(TRANSIT_KEY, 'vault:v1:current', expect.anything());
    });

    it('K_derived genuinely absent on BOTH replica and writer versions → still VAULT_LOCKED (the retry is not a bypass)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: 1 }));
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: 1 }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      // Cache is cold — the vault really does need /verify-token.

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
    });

    it('a warm cache never triggers the writer re-read (no extra writer round-trip on the hot path)', async () => {
      const kDerived = Buffer.alloc(32, 0xcd);
      const dek = Buffer.alloc(32, 0xef);
      const plaintext = 'warm-cache-secret';
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerived));

      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: KEK_VERSION }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);
      expect(h.repos.secretRefWrite.findOne).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // resolve — PHASE2 ref on a non-ACTIVE vault must FAIL CLOSED (F1).
  //
  // A PHASE2 ref's KV path holds the aes-gcm-packed CIPHERTEXT written by
  // kvWriteVersion. `isPhase2` requires the vault to be ACTIVE, so a STRANDED
  // vault (or a PHASE2 row whose wrappedDek went missing) made isPhase2 false
  // and resolve() fell through to the Phase-1 branch — vault.read() of that same
  // path — handing the raw ciphertext blob back to the caller AS the secret.
  // ~18 call sites then ship it to third parties as an API key / HMAC secret /
  // mTLS client secret. The in-file BUG-011 note covered only the write side.
  // -------------------------------------------------------------------------

  describe('resolve — PHASE2 ref on a non-ACTIVE vault fails closed (F1)', () => {
    const SECRET_REF_ID = 'ref-stranded-test';
    const VAULT_PATH = `orgs/${ORG_ID}/${SECRET_REF_ID}`;

    function makePhase2Ref(overrides?: Partial<SecretRef>): SecretRef {
      return {
        secretRefId: SECRET_REF_ID,
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'stranded-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: VAULT_PATH,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        wrappedDek: 'vault:v1:wrapped-dek',
        kekVersion: KEK_VERSION,
        ...overrides,
      };
    }

    it('STRANDED vault + PHASE2 ref — throws VAULT_STRANDED and NEVER reads the ciphertext KV path', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.STRANDED }));
      // The KV path holds ciphertext; vault.read would hand it back verbatim.
      h.vault.read.mockResolvedValue('AAAAAAAA-this-is-the-aes-gcm-packed-ciphertext');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_STRANDED/i);

      // The load-bearing assertion: the ciphertext was never fetched, so it can
      // never have been returned.
      expect(h.vault.read).not.toHaveBeenCalled();
      expect(h.vault.kvReadVersion).not.toHaveBeenCalled();
    });

    it('UNINITIALIZED vault + PHASE2 ref — throws a secret-integrity ConflictException, no plaintext read', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.UNINITIALIZED }));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/SECRET_REF_UNREADABLE/i);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('missing org-vault row + PHASE2 ref — fails closed (a PHASE2 ref cannot exist without a vault)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('ACTIVE vault + PHASE2 ref whose wrappedDek is NULL — fails closed instead of reading the ciphertext', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref({ wrappedDek: undefined }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/SECRET_REF_UNREADABLE/i);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('a wrappedDek present on a row still marked PHASE1 — fails closed (half-migrated row)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref({ migrationState: SecretRefMigrationStateENUM.PHASE1 }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('audits the refusal (succeeded=false) so a ciphertext-leak refusal is never invisible', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.STRANDED }));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID, 'adp-proxy')).rejects.toThrow(/VAULT_STRANDED/i);

      expect(h.repos.secretAccessLogWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ORG_ID,
          secretRefId: SECRET_REF_ID,
          actorId: 'adp-proxy',
          succeeded: false,
          errorReason: 'phase2-ref-unreadable-on-resolve',
        }),
      );
    });

    // NEGATIVE CONTROLS — the guard must be narrow. A genuine PHASE1 ref (no
    // wrappedDek, migrationState PHASE1) keeps resolving on every non-LOCKED
    // vault status, including STRANDED: its KV path holds real plaintext, and
    // refusing it would break every un-migrated org the moment Vault's storage
    // is re-inited in dev.
    it('PHASE1 ref + STRANDED vault still resolves (guard is scoped to PHASE2 refs only)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref({ migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: undefined, kekVersion: undefined }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.STRANDED }));
      h.vault.read.mockResolvedValue('genuine-phase1-plaintext');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('genuine-phase1-plaintext');
    });

    it('PHASE2 ref + ACTIVE vault + wrappedDek still decrypts (guard does not touch the happy path)', async () => {
      const kDerived = Buffer.alloc(32, 0xcd);
      const dek = Buffer.alloc(32, 0xef);
      const plaintext = 'happy-path-phase2';
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerived));

      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.setCurrent(ORG_ID, { kDerived, kekVersion: KEK_VERSION, populatedAt: new Date(), populatedBy: 'initialize' });
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);
    });
  });

  // -------------------------------------------------------------------------
  // reissueActive — OAuth-reconnect recovery primitive (SVC-BUG-244)
  // -------------------------------------------------------------------------

  describe('reissueActive', () => {
    /** Invocation order of the em.save call whose first arg is the given entity class. */
    function emSaveOrder(entity: unknown): number {
      const calls = h.em.save.mock.calls as ReadonlyArray<readonly [unknown, unknown]>;
      const idx = calls.findIndex(([e]) => e === entity);
      if (idx < 0) throw new Error('no em.save call for the requested entity');
      return h.em.save.mock.invocationCallOrder[idx];
    }

    beforeEach(() => {
      // Phase 1 org (no vault row) so create() takes the plaintext path.
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
    });

    it('no prior active ref → opens its own txn and plain-creates (no markInactive)', async () => {
      h.em.findOne.mockResolvedValue(null);

      const ref = await h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID);

      // Opened its own transaction.
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      // markInactive never fired — nothing to retire.
      expect(h.em.update).not.toHaveBeenCalled();
      // The new row was inserted through the txn manager (Phase-1 create path).
      expect(h.em.save).toHaveBeenCalledWith(SecretRef, expect.objectContaining({ organizationId: ORG_ID, name: BASE_DTO.name, migrationState: SecretRefMigrationStateENUM.PHASE1 }));
      expect(ref.secretRefId).toBeDefined();
    });

    it('the (org, name) lookup keys on the EXACT partial-unique-index columns', async () => {
      h.em.findOne.mockResolvedValue(null);

      await h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID);

      expect(h.em.findOne).toHaveBeenCalledWith(SecretRef, {
        where: { organizationId: ORG_ID, name: BASE_DTO.name, isActive: true },
      });
    });

    it('prior active ref present → markInactive(old) + create(new) atomically, markInactive BEFORE the new insert', async () => {
      const prior = { secretRefId: 'old-ref-id', organizationId: ORG_ID, name: BASE_DTO.name, isActive: true } as SecretRef;
      h.em.findOne.mockResolvedValue(prior);

      const ref = await h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID);

      // Old ref flipped inactive on the SAME em (joins the create txn).
      expect(h.em.update).toHaveBeenCalledWith(SecretRef, { secretRefId: 'old-ref-id', organizationId: ORG_ID }, { isActive: false });
      // A DELETE audit row was written through the txn manager (markInactive).
      expect(h.em.save).toHaveBeenCalledWith(SecretAccessLog, expect.objectContaining({ action: SecretAccessActionENUM.DELETE }));
      // Ordering: the old ref is retired BEFORE the new ref is inserted, so the
      // partial unique index never sees two active rows for (org, name).
      expect(h.em.update.mock.invocationCallOrder[0]).toBeLessThan(emSaveOrder(SecretRef));
      expect(ref.secretRefId).toBeDefined();
    });

    it('when the caller supplies an EntityManager it joins that txn (does NOT open its own)', async () => {
      const callerFindOne = jest.fn().mockResolvedValue(null);
      const callerUpdate = jest.fn().mockResolvedValue({ affected: 1 });
      const callerSave = jest.fn().mockImplementation((_e: unknown, p: { secretRefId?: string }) => Promise.resolve({ ...p, secretRefId: p?.secretRefId ?? 'caller-ref-id' }));
      const callerEm = { query: jest.fn(), findOne: callerFindOne, update: callerUpdate, save: callerSave } as unknown as EntityManager;

      await h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID, callerEm);

      // Joined the caller's txn — no fresh dataSource.transaction, and the
      // caller's em (not the harness em) did the work.
      expect(h.dataSource.transaction).not.toHaveBeenCalled();
      expect(callerFindOne).toHaveBeenCalledWith(SecretRef, {
        where: { organizationId: ORG_ID, name: BASE_DTO.name, isActive: true },
      });
      expect(h.em.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // secretrefser-1-3 (LOW) — secretref.created must NOT be emitted while the
  // caller's outer transaction is still open (a rollback then fires a phantom
  // event synchronous @OnEvent consumers act on). createPhase1/2 defer the emit
  // on the em path; the transaction owner emits it post-commit.
  // -------------------------------------------------------------------------
  describe('reissueActive — secretref.created emit timing (secretrefser-1-3)', () => {
    beforeEach(() => {
      // Phase-1 org (no vault row) so create() takes the em-threaded plaintext path.
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
    });

    function createdEmits(): ReadonlyArray<readonly [string, unknown]> {
      return (h.events.sendMessage.mock.calls as ReadonlyArray<readonly [string, unknown]>).filter(([name]) => name === 'secretref.created');
    }

    it('own-txn path (no em): emits exactly one secretref.created AFTER the transaction commits', async () => {
      h.em.findOne.mockResolvedValue(null);

      await h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID);

      // One created event, emitted by reissueActive after its own commit —
      // createPhase1 (em path) did NOT emit it inline.
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID }));
      expect(createdEmits()).toHaveLength(1);
    });

    it('own-txn path: a rolled-back transaction (cb runs, then commit fails) emits NO secretref.created', async () => {
      h.em.findOne.mockResolvedValue(null);
      // Run the create body inside the txn (em path), THEN fail the commit — the
      // exact "em-path create whose outer txn rolls back" scenario.
      h.dataSource.transaction.mockImplementationOnce(async (cb: (mgr: typeof h.em) => Promise<unknown>) => {
        await cb(h.em);
        throw new Error('commit failed');
      });

      await expect(h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow('commit failed');

      expect(createdEmits()).toHaveLength(0);
    });

    it('caller-em path (em supplied): does NOT emit secretref.created — the caller owns the post-commit emit', async () => {
      const callerEm = {
        query: jest.fn(),
        findOne: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({ affected: 1 }),
        save: jest.fn().mockImplementation((_e: unknown, p: { secretRefId?: string }) => Promise.resolve({ ...p, secretRefId: p?.secretRefId ?? 'caller-ref-id' })),
      } as unknown as EntityManager;

      await h.service.reissueActive(ORG_ID, BASE_DTO, USER_ID, callerEm);

      // No inline emit anywhere on the em path (reissueOAuthInstance.util emits it
      // post-commit — covered in reissueOAuthInstance.util.spec).
      expect(createdEmits()).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // softDelete — SVC-SEC-011: BOTH branches must write a DELETE audit, atomically
  // with the mutation (an audit-write failure fails the destructive delete).
  // -------------------------------------------------------------------------
  describe('softDelete (SVC-SEC-011 audit on both branches)', () => {
    const DEL_REF_ID = 'ref-del-test';
    const DEL_PATH = `orgs/${ORG_ID}/${DEL_REF_ID}`;

    function makeRef(): SecretRef {
      return {
        secretRefId: DEL_REF_ID,
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'to-delete',
        kind: SecretKindENUM.API_KEY,
        vaultPath: DEL_PATH,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      };
    }

    it('retain branch (bound ref) — writes a DELETE SecretAccessLog in the SAME txn as the isActive flip, emits, does NOT touch Vault', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(2); // still bound → soft-retain

      const res = await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID);

      expect(res).toEqual({ hardDeleted: false });
      // Mutation + audit ran inside one transaction.
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(h.em.update).toHaveBeenCalledWith(SecretRef, { secretRefId: DEL_REF_ID, organizationId: ORG_ID }, { isActive: false });
      expect(h.em.save).toHaveBeenCalledWith(
        SecretAccessLog,
        expect.objectContaining({
          organizationId: ORG_ID,
          secretRefId: DEL_REF_ID,
          action: SecretAccessActionENUM.DELETE,
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: USER_ID,
          source: SecretAccessSourceENUM.SVC,
          succeeded: true,
        }),
      );
      expect(h.vault.delete).not.toHaveBeenCalled();
      expect(h.em.remove).not.toHaveBeenCalled();
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.deleted', expect.objectContaining({ hardDeleted: false }));
    });

    it('hard branch (unbound ref) — writes a DELETE audit + removes the row in one txn, THEN best-effort Vault purge, then emits', async () => {
      const ref = makeRef();
      h.repos.secretRefWrite.findOne.mockResolvedValue(ref);
      h.repos.bindingRepo.count.mockResolvedValue(0); // unbound → hard delete

      const res = await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID, '10.0.0.9');

      expect(res).toEqual({ hardDeleted: true });
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(h.em.save).toHaveBeenCalledWith(SecretAccessLog, expect.objectContaining({ action: SecretAccessActionENUM.DELETE, succeeded: true }));
      expect(h.em.remove).toHaveBeenCalledWith(SecretRef, ref);
      // Vault purge happens AFTER the txn (best-effort external cleanup).
      expect(h.vault.kvDeleteMetadata).toHaveBeenCalledWith(DEL_PATH, expect.objectContaining({ organizationId: ORG_ID, secretRefId: DEL_REF_ID }));
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.deleted', expect.objectContaining({ hardDeleted: true }));
    });

    it('hard branch — a failed post-commit Vault purge is ERROR-logged (orphaned material observability) and does NOT fail the delete (SVC-SEC-011)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);
      // The row + audit already committed; the best-effort Vault purge then fails.
      h.vault.kvDeleteMetadata.mockRejectedValueOnce(new Error('vault unreachable'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      // The delete STANDS — a Vault-cleanup failure must not surface as a failed delete.
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).resolves.toEqual({ hardDeleted: true });
      // But the orphan risk is surfaced at ERROR with structured fields (no silent swallow).
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Vault material may be orphaned'), expect.objectContaining({ secretRefId: DEL_REF_ID, organizationId: ORG_ID }));
      // The deletion event still fires.
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.deleted', expect.objectContaining({ hardDeleted: true }));
      errorSpy.mockRestore();
    });

    it('retain branch — an audit-write failure FAILS the delete (txn rejects, no deletion event)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(1);
      // The audit INSERT (em.save on SecretAccessLog) fails inside the txn.
      h.em.save.mockRejectedValueOnce(new Error('audit db unreachable'));

      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).rejects.toThrow('audit db unreachable');
      // Destructive mutation NOT confirmed: no deletion event fired.
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('hard branch — an audit-write failure FAILS the delete (txn rejects, no Vault purge, no event)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);
      h.em.save.mockRejectedValueOnce(new Error('audit db unreachable'));

      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).rejects.toThrow('audit db unreachable');
      // The external Vault purge (post-commit) must NOT have run.
      expect(h.vault.kvDeleteMetadata).not.toHaveBeenCalled();
      expect(h.vault.delete).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the ref does not exist', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).rejects.toThrow(/not found/i);
    });

    // -----------------------------------------------------------------------
    // F3 — "the row and Vault path are hard-deleted" (the controller's own
    // wording) must actually destroy the material. vault.delete is a KV-v2
    // SOFT delete of the CURRENT version only: every prior version — the
    // original Phase-1 plaintext, every pre-update value — stays readable via
    // kvReadVersion(path, n), and the path metadata persists. Purging the
    // metadata removes all versions + metadata in one irreversible call.
    // -----------------------------------------------------------------------

    it('hard branch — PURGES the Vault path (all versions), never the version-only soft delete', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);

      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID, '10.0.0.9')).resolves.toEqual({ hardDeleted: true });

      expect(h.vault.kvDeleteMetadata).toHaveBeenCalledWith(DEL_PATH, expect.objectContaining({ organizationId: ORG_ID, secretRefId: DEL_REF_ID, actorId: USER_ID, ipAddress: '10.0.0.9' }));
      // The load-bearing assertion: the soft delete alone would leave the whole
      // version history recoverable, so it must NOT be the deletion primitive.
      expect(h.vault.delete).not.toHaveBeenCalled();
    });

    it('hard branch — a failed purge is ERROR-logged and does NOT fail the delete (unchanged best-effort contract)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);
      h.vault.kvDeleteMetadata.mockRejectedValueOnce(new Error('vault unreachable'));
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).resolves.toEqual({ hardDeleted: true });
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Vault material may be orphaned'), expect.objectContaining({ secretRefId: DEL_REF_ID, organizationId: ORG_ID }));
      errorSpy.mockRestore();
    });

    it('retain branch — still touches Vault not at all (a bound ref keeps its value)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(3);

      await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID);

      expect(h.vault.kvDeleteMetadata).not.toHaveBeenCalled();
      expect(h.vault.delete).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // SVC-TEST-004: markInactive direct coverage (the reissueActive tests only
  // exercise it indirectly, never its own affected===0 throw case).
  // -------------------------------------------------------------------------
  describe('markInactive (SVC-TEST-004)', () => {
    it('throws NotFoundException when the (secretRefId, organizationId) pair matches no row (affected===0)', async () => {
      h.em.update.mockResolvedValueOnce({ affected: 0 });
      await expect(h.service.markInactive(h.em as unknown as EntityManager, ORG_ID, 'ref-does-not-exist', USER_ID)).rejects.toThrow(NotFoundException);
      // A NotFoundException on the update must not still write the audit row.
      expect(h.em.save).not.toHaveBeenCalled();
    });

    it('flips isActive to false and writes a DELETE SecretAccessLog audit entry through the SAME EntityManager', async () => {
      h.em.update.mockResolvedValueOnce({ affected: 1 });
      await h.service.markInactive(h.em as unknown as EntityManager, ORG_ID, 'ref-1', USER_ID);

      expect(h.em.update).toHaveBeenCalledWith(SecretRef, { secretRefId: 'ref-1', organizationId: ORG_ID }, { isActive: false });
      expect(h.em.save).toHaveBeenCalledWith(
        SecretAccessLog,
        expect.objectContaining({
          organizationId: ORG_ID,
          secretRefId: 'ref-1',
          actorType: SecretAccessActorTypeENUM.USER,
          actorId: USER_ID,
          source: SecretAccessSourceENUM.SVC,
          action: SecretAccessActionENUM.DELETE,
          succeeded: true,
        }),
      );
    });
  });

  // -------------------------------------------------------------------------
  // SVC-TEST-004: createFromForm — zero prior coverage.
  // -------------------------------------------------------------------------
  describe('createFromForm (SVC-TEST-004)', () => {
    it('builds a KF_VAR_<slug>_<rand> variable name from displayName and delegates to create()', async () => {
      const createSpy = jest.spyOn(h.service, 'create').mockResolvedValue({ name: 'KF_VAR_api_secret_abcd1234', secretRefId: 'ref-form-1' } as unknown as SecretRef);

      const result = await h.service.createFromForm(ORG_ID, 'flow-1', USER_ID, 'plaintext-value', 'API Secret!');

      expect(createSpy).toHaveBeenCalledWith(
        ORG_ID,
        expect.objectContaining({
          name: expect.stringMatching(/^KF_VAR_api_secret_[0-9a-f]{8}$/),
          kind: SecretKindENUM.GENERIC,
          value: 'plaintext-value',
        }),
        USER_ID,
      );
      // Returns the CREATED ref's name/id, not a locally-recomputed name.
      expect(result).toEqual({ variableName: 'KF_VAR_api_secret_abcd1234', secretRefId: 'ref-form-1' });
    });

    it('falls back to the "secret" slug when displayName is omitted', async () => {
      const createSpy = jest.spyOn(h.service, 'create').mockResolvedValue({ name: 'KF_VAR_secret_deadbeef', secretRefId: 'ref-form-2' } as unknown as SecretRef);

      await h.service.createFromForm(ORG_ID, 'flow-1', USER_ID, 'plaintext-value');

      expect(createSpy).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ name: expect.stringMatching(/^KF_VAR_secret_[0-9a-f]{8}$/) }), USER_ID);
    });

    it('slugifies a displayName with punctuation/spaces into lowercase-underscore form', async () => {
      const createSpy = jest.spyOn(h.service, 'create').mockResolvedValue({ name: 'KF_VAR_hubspot_api_key_11112222', secretRefId: 'ref-form-3' } as unknown as SecretRef);

      await h.service.createFromForm(ORG_ID, 'flow-1', USER_ID, 'v', 'HubSpot API Key!!');

      expect(createSpy).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ name: expect.stringMatching(/^KF_VAR_hubspot_api_key_[0-9a-f]{8}$/) }), USER_ID);
    });
  });

  // -------------------------------------------------------------------------
  // SVC-TEST-004: resolveByVariableName — zero prior coverage.
  // -------------------------------------------------------------------------
  describe('resolveByVariableName (SVC-TEST-004)', () => {
    it('looks up the ACTIVE ref by (organizationId, name) then delegates to resolve() with the resolved secretRefId', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue({ secretRefId: 'ref-9', organizationId: ORG_ID, name: 'KF_VAR_x', isActive: true } as unknown as SecretRef);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      const out = await h.service.resolveByVariableName(ORG_ID, 'KF_VAR_x', 'test-caller');

      expect(h.repos.secretRefRead.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID, name: 'KF_VAR_x', isActive: true } });
      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-9', 'test-caller');
      expect(out).toBe('decrypted-value');
    });

    it('defaults callerContext to "assist-creds-ref-resolver" when omitted', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue({ secretRefId: 'ref-9', organizationId: ORG_ID, name: 'KF_VAR_x', isActive: true } as unknown as SecretRef);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      await h.service.resolveByVariableName(ORG_ID, 'KF_VAR_x');

      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-9', 'assist-creds-ref-resolver');
    });

    it('throws NotFoundException when no active ref matches the variable name in this org', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_missing')).rejects.toThrow(NotFoundException);
    });
  });

  // -------------------------------------------------------------------------
  // resolveByVariableName — writer fallback on replica lag. Same hazard F5 fixed
  // inside resolve(), one level up: this method's own name → secretRefId lookup
  // is replica-only, and the Assist credential flow CREATES a ref and
  // dereferences it moments later (collect the value → create_connector_instance
  // / test_credentials pass `{ variableName }`), so a lagging replica 404s a ref
  // that certainly exists. F5's fallback inside resolve() cannot help — the miss
  // happens before resolve() is ever reached.
  // -------------------------------------------------------------------------

  describe('resolveByVariableName — writer fallback on replica lag', () => {
    const REF = { secretRefId: 'ref-lagged', organizationId: ORG_ID, name: 'KF_VAR_fresh', isActive: true } as unknown as SecretRef;

    it('replica MISS → re-reads from the writer and resolves (a just-created variable no longer 404s)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null); // replica has not caught up
      h.repos.secretRefWrite.findOne.mockResolvedValue(REF);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_fresh')).resolves.toBe('decrypted-value');

      // The writer fallback must carry the SAME org + isActive scoping as the
      // replica read — a fallback that dropped either would be a tenancy hole.
      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith({
        where: { organizationId: ORG_ID, name: 'KF_VAR_fresh', isActive: true },
      });
      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-lagged', 'assist-creds-ref-resolver');
    });

    it('replica miss AND writer miss → still NotFoundException, and resolve() is never reached (the fallback is not a bypass)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      const resolveSpy = jest.spyOn(h.service, 'resolve');

      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_missing')).rejects.toThrow(NotFoundException);
      expect(resolveSpy).not.toHaveBeenCalled();
    });

    it('replica HIT → does NOT touch the writer (the hot path stays on the replica)', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(REF);
      jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_fresh')).resolves.toBe('decrypted-value');

      expect(h.repos.secretRefWrite.findOne).not.toHaveBeenCalled();
    });

    it('resolves the WRITER row’s secretRefId, not a stale one — an inactive replica row is a miss, so the fallback wins', async () => {
      // Rotation flips the old ref inactive and inserts the replacement under the
      // same name in ONE txn; a replica that has neither change yet is a miss on
      // the isActive predicate, and the writer holds the row that must be used.
      h.repos.secretRefRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValue({ ...REF, secretRefId: 'ref-rotated-in' });
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('post-rotation-value');

      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_fresh', 'test-caller')).resolves.toBe('post-rotation-value');
      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-rotated-in', 'test-caller');
    });
  });

  // -------------------------------------------------------------------------
  // SVC-TEST-004: listVariableNamesForFlow — zero prior coverage. This is the
  // method the finding flags as the "langflow regression" risk: it MUST filter
  // by BOTH organizationId AND flowId (via a join to FlowSecretBinding), or a
  // one-predicate regression leaks variable names across orgs/flows.
  // -------------------------------------------------------------------------
  describe('listVariableNamesForFlow (SVC-TEST-004)', () => {
    function makeQb(rows: Array<{ name: string; kind: string | null }>) {
      const qb = {
        innerJoin: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        distinct: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue(rows),
      };
      (h.repos.secretRefRead as unknown as { createQueryBuilder: jest.Mock }).createQueryBuilder = jest.fn().mockReturnValue(qb);
      return qb;
    }

    it('scopes the join by BOTH organizationId AND flowId (langflow-regression guard)', async () => {
      const qb = makeQb([{ name: 'KF_VAR_api_key_1', kind: 'API_KEY' }]);

      const out = await h.service.listVariableNamesForFlow(ORG_ID, 'flow-1');

      expect(qb.innerJoin).toHaveBeenCalledWith(FlowSecretBinding, 'fsb', 'fsb.secretRefId = sr.secretRefId');
      expect(qb.where).toHaveBeenCalledWith('sr.organizationId = :organizationId', { organizationId: ORG_ID });
      expect(qb.andWhere).toHaveBeenCalledWith('sr.isActive = TRUE');
      expect(qb.andWhere).toHaveBeenCalledWith('fsb.flowId = :flowId', { flowId: 'flow-1' });
      expect(out).toEqual([{ variableName: 'KF_VAR_api_key_1', displayName: 'KF_VAR_api_key_1', kind: 'API_KEY' }]);
    });

    it('maps a null kind to null (never undefined) on the output', async () => {
      makeQb([{ name: 'KF_VAR_x', kind: null }]);
      const out = await h.service.listVariableNamesForFlow(ORG_ID, 'flow-1');
      expect(out[0].kind).toBeNull();
    });

    it('returns an empty array when the flow has no bound secrets', async () => {
      makeQb([]);
      const out = await h.service.listVariableNamesForFlow(ORG_ID, 'flow-1');
      expect(out).toEqual([]);
    });
  });
});
