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
import { Flow, FlowSecretBinding, OrganizationVault, OrgVaultStatusENUM, PermissionENUM, SecretAccessLog, SecretMadeForENUM, SecretRef } from '@kineticflux/shared-dto';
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
import { SecretValuePurgeService } from './secretValuePurge.service.js';
import { VaultHandoverService } from '../../orgVault/services/vaultHandover.service.js';
import { VaultLockService } from '../../orgVault/services/vaultLock.service.js';
import { OrgVaultUnsealService } from '../../orgVault/services/orgVaultUnseal.service.js';
import { aesGcmEncrypt, packAesGcm } from '../../orgVault/utils/aesGcm.util.js';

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
  kvCurrentVersion: jest.MockedFunction<VaultClient['kvCurrentVersion']>;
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
    kvCurrentVersion: jest.fn().mockResolvedValue(1),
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
  values: { reserve: jest.Mock; claim: jest.Mock; discard: jest.Mock; purge: jest.Mock; abandon: jest.Mock; allowMove: jest.Mock };
  dataSource: { query: jest.MockedFunction<DataSource['query']>; createQueryRunner: jest.Mock; transaction: jest.Mock };
  em: { findOne: jest.Mock; existsBy: jest.Mock; update: jest.Mock; save: jest.Mock; remove: jest.Mock };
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
    if (sql.includes('"assist_org_configs"')) return Promise.resolve([{}]); // nothing uses the secret
    return Promise.resolve([]);
  });
  // Mock EntityManager threaded through the reissueActive / markInactive txn.
  // save echoes the payload (defaulting a secretRefId when the row is new);
  // update reports one affected row; findOne defaults to "no prior active ref".
  // Rows that a transaction locks or writes come from and go to the writer repos.
  const em = {
    query: jest.fn().mockImplementation((sql: string, params: unknown[]) => (sql.includes('"assist_org_configs"') ? (query(sql, params) as Promise<unknown[]>) : Promise.resolve(sql.includes('"organizations"') ? [{}] : []))),
    // No live flow has it, unless a test says so.
    count: jest.fn().mockImplementation((entity: unknown, options: never) => (entity === Flow ? Promise.resolve(0) : bindingRepo.count(options))),
    findOne: jest.fn().mockImplementation((entity: unknown, options: { lock?: unknown }) => {
      if (entity === OrganizationVault) return orgVaultWrite.findOne(options as never);
      return options.lock ? secretRefWrite.findOne(options as never) : Promise.resolve(null);
    }),
    existsBy: jest.fn().mockResolvedValue(false),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockImplementation((entity: unknown, payload: never) => (entity === SecretRef ? secretRefWrite.save(payload) : secretAccessLogWrite.save(payload))),
    remove: jest.fn().mockResolvedValue(undefined),
  };
  const dataSource = {
    query,
    createQueryRunner: jest.fn(),
    // reissueActive(no em) opens its own txn — run the callback with the em mock.
    transaction: jest.fn().mockImplementation((cb: (mgr: typeof em) => Promise<unknown>) => cb(em)),
  };

  // SQL: keyLifecycle*.int-spec.ts cover it for real.
  let paths = 0;
  const values = {
    reserve: jest.fn((orgId: string) => Promise.resolve(`orgs/${orgId}/new-${++paths}`)),
    claim: jest.fn().mockResolvedValue(true),
    discard: jest.fn().mockResolvedValue(undefined),
    purge: jest.fn().mockResolvedValue('done'),
    abandon: jest.fn().mockResolvedValue(undefined),
    allowMove: jest.fn().mockResolvedValue(undefined),
  };

  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      SecretRefService,
      KDerivedCacheService,
      ResolvedSecretCacheService,
      // Real instance — its deps (repos, VaultClient, KDerivedCacheService) are
      // all provided below already, same pattern as the two caches above.
      OrgVaultUnsealService,
      { provide: SecretValuePurgeService, useValue: values },
      { provide: VaultHandoverService, useValue: { pendingKey: jest.fn().mockResolvedValue(undefined) } },
      { provide: VaultLockService, useValue: { mayStillRead: jest.fn().mockResolvedValue(false) } },
      { provide: VaultClient, useValue: vault },
      { provide: KFEventEmitterV2, useValue: events },
      { provide: getRepositoryToken(SecretRef), useValue: secretRefWrite },
      { provide: getRepositoryToken(SecretRef, 'read'), useValue: secretRefRead },
      { provide: getRepositoryToken(OrganizationVault, 'read'), useValue: orgVaultRead },
      { provide: getRepositoryToken(OrganizationVault), useValue: orgVaultWrite },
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
    values,
    dataSource,
    em,
    events,
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ORG_ID = 'org-test-111';
const USER_ID = '01a00000-0000-7000-8000-00000000abcd';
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
const REISSUED = { ...BASE_DTO, madeFor: SecretMadeForENUM.OAUTH };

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
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID, actorUserId: USER_ID }));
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
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerived);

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
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID, actorUserId: USER_ID }));
    });

    it('appends a DEK_WRAP audit log entry with succeeded=true', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

      await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      const saveCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Partial<SecretAccessLog>]>;
      const dekWrapLog = saveCalls.find(([entry]) => entry.action === SecretAccessActionENUM.DEK_WRAP);
      expect(dekWrapLog).toBeDefined();
      expect(dekWrapLog![0].succeeded).toBe(true);
      expect(dekWrapLog![0].organizationId).toBe(ORG_ID);
      expect(dekWrapLog![0].actorId).toBe(USER_ID);
    });

    it('writes the value to a reserved path, and gives the path to the row in the transaction that checks the vault again', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      const order = [h.values.reserve, h.vault.kvWriteVersion as jest.Mock, h.dataSource.transaction, h.values.claim, h.repos.secretRefWrite.save as jest.Mock].map((m) => m.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(h.em.findOne).toHaveBeenCalledWith(OrganizationVault, { where: { organizationId: ORG_ID }, lock: { mode: 'pessimistic_read' } });
      expect(callArg<string>(h.vault.kvWriteVersion)).toBe(ref.vaultPath);
      expect(h.values.claim).toHaveBeenCalledWith(h.em, ORG_ID, ref.vaultPath);
      // No advisory lock, and no connection held while Vault answers (svc-101-03).
      expect(h.dataSource.createQueryRunner).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 — a create that fails after the Vault write
  // -------------------------------------------------------------------------

  describe('create — a failure after the Vault write', () => {
    it('leaves the path listed for destruction and rethrows; nothing is destroyed or announced now', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      const dbErr = new Error('row insert failed');
      h.repos.secretRefWrite.save.mockRejectedValueOnce(dbErr);

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(dbErr);

      // The claim is rolled back with the row, so the entry made by reserve() is
      // still there for the sweep. Destroying the value here would be wrong when
      // only the answer to the COMMIT was lost.
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      expect(h.values.purge).not.toHaveBeenCalled();
      expect(h.vault.kvDeleteMetadata).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('writes the value again to another path when the sweep has taken the first one', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      h.values.claim.mockResolvedValueOnce(false);

      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(2);
      expect(h.repos.secretRefWrite.save).toHaveBeenCalledTimes(1);
      expect(callArg<string>(h.vault.kvWriteVersion, 0, 1)).toBe(ref.vaultPath);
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
  // A key change, lock or other event between reading the vault and committing.
  // The transaction reads the vault row again under a lock and the write starts
  // over when it is not the same. (Until svc-101-03 an advisory lock was held
  // instead, and every write failed with ROTATION_IN_PROGRESS during a change.)
  // -------------------------------------------------------------------------

  describe('the vault changes while a secret is written', () => {
    /** What the vault row is for each read of it: encryption, commit, encryption again, ... */
    function vaultReads(...states: Array<Partial<OrganizationVault>>): void {
      let call = 0;
      h.repos.orgVaultWrite.findOne.mockImplementation(() => Promise.resolve(makeActiveVault(states[Math.min(call++, states.length - 1)])));
      h.kDerivedCache.put(ORG_ID, 1, Buffer.alloc(32, 0xab));
      h.kDerivedCache.put(ORG_ID, 2, Buffer.alloc(32, 0xcd));
    }

    it('create() — encrypts again under the version that is current at the commit', async () => {
      vaultReads({ kekVersion: 1 }, { kekVersion: 2 });
      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);
      expect(ref.kekVersion).toBe(2);
      expect(h.repos.secretRefWrite.save).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(2);
    });

    it('update() — encrypts again under the version that is current at the commit', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue({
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
      });
      vaultReads({ kekVersion: 1 }, { kekVersion: 2 });
      const ref = await h.service.update(ORG_ID, 'ref-f4', { value: 'v2' }, USER_ID);
      expect(ref.kekVersion).toBe(2);
      expect(h.em.update).toHaveBeenCalledTimes(1);
    });

    it('a key that was retired after the vault was read is not a locked vault', async () => {
      vaultReads({ kekVersion: 1 }, { kekVersion: 1 }, { kekVersion: 2 });
      h.kDerivedCache.dropBelow(ORG_ID, 2);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).resolves.toMatchObject({ kekVersion: 2 });
    });

    it('a lock at the commit refuses the write', async () => {
      vaultReads({}, { status: OrgVaultStatusENUM.LOCKED });
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });

    it('a vault that is STRANDED before the encryption or at the commit refuses the write', async () => {
      vaultReads({ status: OrgVaultStatusENUM.STRANDED });
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_STRANDED/i);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      vaultReads({}, { status: OrgVaultStatusENUM.STRANDED });
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_STRANDED/i);
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });

    it('a STRANDED vault refuses a new secret instead of storing it as plaintext (svc-100-05, svc-101-06)', async () => {
      vaultReads({ status: OrgVaultStatusENUM.STRANDED });
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_STRANDED/i);
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
    });

    it('transactionWithNewSecrets() — what the transaction finds that it needs is written to Vault outside of it, once (svc-919-08)', async () => {
      vaultReads({});
      let open = false;
      h.dataSource.transaction.mockImplementation(async (cb: (mgr: typeof h.em) => Promise<unknown>) => {
        open = true;
        try {
          return await cb(h.em);
        } finally {
          open = false;
        }
      });
      const writtenInside: boolean[] = [];
      h.vault.kvWriteVersion.mockImplementation(() => {
        writtenInside.push(open);
        return Promise.resolve({ version: 1 });
      });
      const values = jest.fn((n: number) => `value-${n}`);
      let runs = 0;
      const created = await h.service.transactionWithNewSecrets(ORG_ID, { first: BASE_DTO }, USER_ID, async (_em, secrets) => {
        runs++;
        secrets.require({ second: { ...BASE_DTO, name: 'second', value: values(runs) } });
        const made = [(await secrets.create('first')).value, (await secrets.create('second')).value];
        expect(h.events.sendMessage).not.toHaveBeenCalled();
        return made;
      });
      expect(runs).toBe(2);
      // The value of the first run is the one that was stored, so it is also the one that is returned.
      expect(created).toEqual([BASE_DTO.value, 'value-1']);
      expect(writtenInside).toEqual([false, false]);
      expect(h.events.sendMessage.mock.calls.map(([event]: unknown[]) => event)).toEqual(['secretref.created', 'secretref.created']);
    });

    it('gives up with a 409 when it never settles', async () => {
      let version = 0;
      h.repos.orgVaultWrite.findOne.mockImplementation(() => {
        version++;
        h.kDerivedCache.put(ORG_ID, version, Buffer.alloc(32, 1));
        return Promise.resolve(makeActiveVault({ kekVersion: version }));
      });
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/SECRET_WRITE_CONFLICT/);
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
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
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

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
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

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
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);

      h.vault.transitEncrypt.mockResolvedValue('vault:v1:new-wrapped-dek');
      h.vault.kvWriteVersion.mockResolvedValue({ version: 2 });

      await h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID);

      // kvWriteVersion called with new ciphertext (not plaintext).
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      expect(h.vault.write).not.toHaveBeenCalled();

      // F7: the audit + row save now run through ONE dataSource.transaction, so
      // both writes go via the txn EntityManager rather than the bare repos.
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      // Only what belongs to the value, so that nothing else that changed meanwhile is undone.
      const newPath = callArg<string>(h.vault.kvWriteVersion);
      expect(newPath).not.toBe(`orgs/${ORG_ID}/ref-existing-id`);
      expect(h.em.update.mock.calls).toEqual([
        [
          SecretRef,
          { secretRefId: 'ref-existing-id', organizationId: ORG_ID },
          { vaultPath: newPath, wrappedDek: 'vault:v1:new-wrapped-dek', kekVersion: KEK_VERSION, migrationState: SecretRefMigrationStateENUM.PHASE2, pendingKvDestroyVersion: expect.any(Function) as unknown },
        ],
      ]);
      expect(h.values.claim).toHaveBeenCalledWith(h.em, ORG_ID, newPath);
      expect(h.values.allowMove.mock.invocationCallOrder[0]).toBeLessThan(h.em.update.mock.invocationCallOrder[0]);
      expect(h.values.discard).toHaveBeenCalledWith(h.em, ORG_ID, `orgs/${ORG_ID}/ref-existing-id`, false);
      expect(h.values.purge).not.toHaveBeenCalled(); // its time comes later (svc-919-05)

      // Audit log includes DEK_WRAP — through the SAME EntityManager.
      expect(h.em.save).toHaveBeenCalledWith(SecretAccessLog, expect.objectContaining({ action: SecretAccessActionENUM.DEK_WRAP, succeeded: true }));
    });

    // -----------------------------------------------------------------------
    // F7 — the succeeded=true DEK_WRAP audit used to be written BEFORE and
    // independently of the row save, so a failed save left an audit row
    // asserting a re-wrap that never landed. Both must commit or neither.
    // -----------------------------------------------------------------------
    it('F7 — a failing row save takes the DEK_WRAP audit down with it (txn rejects, no update event)', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault);
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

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
      h.em.update.mockRejectedValueOnce(new Error('db down'));

      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'v2' }, USER_ID)).rejects.toThrow('db down');
      // The audit sink was never written to outside the (rejected) txn.
      expect(h.repos.secretAccessLogWrite.save).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('a failure after the Vault write leaves the value it had: that path is never written or destroyed (H4)', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      const vaultPath = `orgs/${ORG_ID}/ref-existing-id`;
      h.repos.secretRefWrite.findOne.mockResolvedValue({
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: UNSET_ORG_RELATION,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath,
        isActive: true,
        standardFields: UNSET_STANDARD_FIELDS,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      });
      h.em.update.mockRejectedValueOnce(new Error('db down'));

      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID)).rejects.toThrow('db down');

      expect(callArg<string>(h.vault.kvWriteVersion)).not.toBe(vaultPath);
      expect(h.vault.kvRollback).not.toHaveBeenCalled();
      expect(h.values.purge).not.toHaveBeenCalled();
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);

      await h.service.update(ORG_ID, 'ref-existing-id', { name: 'new-name' }, USER_ID);

      // No Vault writes for name-only update.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();

      // Only the name: a new value or key that arrives meanwhile is not undone (svc-100-04, svc-101-04).
      expect(h.em.update.mock.calls).toEqual([[SecretRef, { secretRefId: 'ref-existing-id', organizationId: ORG_ID }, { name: 'new-name' }]]);
    });
  });

  // -------------------------------------------------------------------------
  // F8 — update() of a plaintext value in an organization without a vault.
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      return existingRef;
    }

    it('no org-vault row — writes the plaintext to a new path, moves the row there and lists the old one to be destroyed', async () => {
      const ref = seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { value: 'rotated-plaintext' }, USER_ID, '10.1.2.3');

      expect(h.vault.write).toHaveBeenCalledTimes(1);
      const [path, value, ctx] = (h.vault.write as jest.Mock).mock.calls[0] as [string, string, AccessContext];
      expect(path).not.toBe(`orgs/${ORG_ID}/ref-p1`);
      expect(ref.vaultPath).toBe(path);
      expect(callArg<Partial<SecretRef>>(h.em.update, 2)).toMatchObject({ vaultPath: path });
      expect(h.values.discard).toHaveBeenCalledWith(h.em, ORG_ID, `orgs/${ORG_ID}/ref-p1`, true);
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

      const changes = callArg<Partial<SecretRef>>(h.em.update, 2);
      expect(changes.migrationState).toBe(SecretRefMigrationStateENUM.PHASE1);
      expect(changes).not.toHaveProperty('wrappedDek');
      expect(changes).not.toHaveProperty('kekVersion');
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

      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.updated', { secretRefId: 'ref-p1', organizationId: ORG_ID, actorUserId: USER_ID });

      // No person: the audit has no place for the name of a job. (svc-969-01)
      await h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, 'system-oauth-refresh');
      expect(h.events.sendMessage).toHaveBeenLastCalledWith('secretref.updated', { secretRefId: 'ref-p1', organizationId: ORG_ID, actorUserId: null });
      expect((h.vault.write as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((h.events.sendMessage as jest.Mock).mock.invocationCallOrder[0]);
    });

    it('applies a simultaneous name change in the same call', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await h.service.update(ORG_ID, 'ref-p1', { name: 'renamed-p1', value: 'v2' }, USER_ID);

      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(callArg<Partial<SecretRef>>(h.em.update, 2).name).toBe('renamed-p1');
    });

    it('a failing Vault write aborts the update — no row save, no event', async () => {
      seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.vault.write.mockRejectedValueOnce(new Error('vault unreachable'));

      await expect(h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID)).rejects.toThrow('vault unreachable');
      expect(h.em.update).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('a ref that was migrated meanwhile gets the new value encrypted, not as plaintext', async () => {
      const ref = seedPhase1Ref();
      // The vault becomes ACTIVE, and the ref PHASE2, between the read and the commit.
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      h.repos.orgVaultWrite.findOne.mockResolvedValueOnce(null).mockResolvedValue(makeActiveVault());
      h.repos.secretRefWrite.findOne.mockResolvedValueOnce({ ...ref }).mockResolvedValue({ ...ref, migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: KEK_VERSION });

      await h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID);

      expect(h.em.update).toHaveBeenCalledTimes(1);
      expect(callArg<Partial<SecretRef>>(h.em.update, 2)).toMatchObject({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:abc' });
    });

    it('a ref that was deleted meanwhile stays deleted', async () => {
      const ref = seedPhase1Ref();
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValueOnce(ref).mockResolvedValue(null);
      await expect(h.service.update(ORG_ID, 'ref-p1', { value: 'v2' }, USER_ID)).rejects.toMatchObject({ status: 404 });
      await expect(h.service.update(ORG_ID, 'ref-p1', { name: 'n' }, USER_ID)).rejects.toMatchObject({ status: 404 });
      expect(h.em.update).not.toHaveBeenCalled();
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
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
      expect(callArg<Partial<SecretRef>>(h.em.update, 2)).toEqual({ name: 'renamed' });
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(halfRef);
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(p1Ref);
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.STRANDED }));

      await h.service.update(ORG_ID, 'ref-p1-on-stranded', { value: 'rotated-plaintext' }, USER_ID);

      // A plaintext-by-design ref is unaffected — its overwrite still lands, no Phase-2 crypto.
      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef);
      return existingRef;
    }

    it('createPhase1 — maps the 23505 to a ConflictException naming the duplicate', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null); // Phase-1 org
      h.repos.secretRefWrite.save.mockRejectedValue(uqCollision());

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/already exists/i);
    });

    it('createPhase1 — the value written for the duplicate stays listed for destruction', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.save.mockRejectedValueOnce(uqCollision());

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.values.reserve).toHaveBeenCalledTimes(1);
      expect(callArg<string>(h.vault.write)).toBe(`orgs/${ORG_ID}/new-1`);
    });

    it('createPhase2 — maps the 23505 to a ConflictException', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      h.repos.secretRefWrite.save.mockRejectedValueOnce(uqCollision());

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('update() rename — maps the 23505 to a ConflictException', async () => {
      seedExistingRef();
      h.em.update.mockRejectedValue(uqCollision());

      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name' }, USER_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name' }, USER_ID)).rejects.toThrow(/already exists/i);
    });

    it('update() Phase-1 value+rename — maps the 23505 to a ConflictException', async () => {
      seedExistingRef();
      h.repos.orgVaultRead.findOne.mockResolvedValue(null); // Phase-1 org
      h.em.update.mockRejectedValueOnce(uqCollision());

      await expect(h.service.update(ORG_ID, 'ref-rename', { name: 'taken-name', value: 'v' }, USER_ID)).rejects.toBeInstanceOf(ConflictException);
    });

    it('update() Phase-2 value change — maps the 23505 to a ConflictException', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      seedExistingRef();
      h.em.update.mockRejectedValueOnce(uqCollision());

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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase1Ref());
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('plaintext-secret');

      const result = await h.service.resolve(ORG_ID, SECRET_REF_ID);

      expect(result).toBe('plaintext-secret');
      expect(h.vault.read).toHaveBeenCalledTimes(1);
      expect(h.vault.tokenCreate).not.toHaveBeenCalled();
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
    });

    it('NotFoundException — throws when secretRef lookup returns null', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);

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
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/not found/i);

      // The findOne call must include `isActive: true` so the DB never returns
      // soft-deleted rows to resolve(). This is the load-bearing assertion: if
      // somebody removes the filter in the future, this test fails even though
      // the simulated null-return path would still pass.
      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith(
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase1Ref({ isActive: true }));
      h.repos.orgVaultRead.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('active-ref-plaintext');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('active-ref-plaintext');

      // Same load-bearing assertion as above — the where clause must filter
      // soft-deleted refs out at the access layer.
      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith(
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

      h.repos.secretRefWrite.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());

      // Seed K_derived so the kDerived cache lookup succeeds.
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerived);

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
      h.repos.secretRefWrite.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerived);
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault({ kekVersion: 3 })); // vault ahead

      // Cache holds current=V3 and previous=V2 (the state right after a rotation
      // bumped kekVersion but before every ref was rewrapped).
      h.kDerivedCache.put(ORG_ID, 3, kDerivedV3);
      h.kDerivedCache.put(ORG_ID, 2, kDerivedV2);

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
      h.repos.secretRefWrite.findOne.mockResolvedValue(phase2Ref);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerivedV1);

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

      // The end of a concurrent rotation wipes the cached key. If resolve() held
      // that buffer, its decrypt would now run against an all-zero key.
      h.kDerivedCache.dropBelow(ORG_ID, KEK_VERSION + 1);
      kDerivedV1.fill(0);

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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));

      // agentSecrets.service.ts knows it by the code.
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toMatchObject({ response: { code: 'VAULT_LOCKED' } });
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('refuses a PHASE2 ref on a LOCKED vault before any decrypt, even with K_derived still warm in cache', async () => {
      // The lock exists precisely for a compromised org; a pod whose K_derived
      // cache is still warm must not keep decrypting after the admin locks.
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:dek', kekVersion: KEK_VERSION }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.vault.tokenCreate).not.toHaveBeenCalled();
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
      expect(h.vault.kvReadVersion).not.toHaveBeenCalled();
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('gates on the WRITER — a writer-LOCKED vault refuses even while the read replica still lags ACTIVE (SVC-BUG-009)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      // Fresh writer sees the lock; the replica has not caught up yet. Reading
      // the gate off the replica would re-open the exact window the lock closes.
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.LOCKED }));
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.repos.orgVaultWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID } });
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('audits the refusal (succeeded=false) so a locked-org read attempt is never invisible', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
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
        h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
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

  describe('resolve — reads the row from the writer (F5, svc-919-05)', () => {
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

    it('a row that the replica does not have yet is found, with the scoping of org + isActive', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null); // replica has not caught up
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.vault.read.mockResolvedValue('freshly-reissued-value');

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('freshly-reissued-value');

      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith({
        where: { secretRefId: SECRET_REF_ID, organizationId: ORG_ID, isActive: true },
      });
    });

    it('an old row in the replica is not used: the value it points to may still exist', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(makeRef({ vaultPath: 'old-path' }));
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);
      h.vault.read.mockImplementation((path: string) => Promise.resolve(path === VAULT_PATH ? 'new-value' : 'old-value'));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('new-value');
    });

    it('a key change that ends after the row was read → reads the row again and decrypts under the CURRENT version', async () => {
      // The change rewrapped this ref to kekVersion 2 and retired 1. The row was
      // read just before it (kekVersion 1, old wrappedDek), and the cache no longer holds K_derived@1 — pre-fix that is a bare
      // VAULT_LOCKED 409 for a perfectly healthy secret.
      const kDerivedV2 = Buffer.alloc(32, 0x22);
      const plaintext = 'post-rotation-secret';
      const dek = Buffer.alloc(32, 0xef);
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerivedV2));

      h.repos.secretRefWrite.findOne.mockResolvedValueOnce(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:retired', kekVersion: 1 }));
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:current', kekVersion: 2 }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ kekVersion: 2 }));
      h.kDerivedCache.put(ORG_ID, 2, kDerivedV2);
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);
      // The decrypt used the CURRENT wrappedDek, not the retired one.
      expect(h.vault.transitDecrypt).toHaveBeenCalledWith(TRANSIT_KEY, 'vault:v1:current', expect.anything());
    });

    it('K_derived genuinely absent → still VAULT_LOCKED (the retry is not a bypass)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: 1 }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      // Cache is cold — the vault really does need /verify-token.

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/VAULT_LOCKED/i);
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
    });

    it('with a warm cache the row is read once', async () => {
      const kDerived = Buffer.alloc(32, 0xcd);
      const dek = Buffer.alloc(32, 0xef);
      const plaintext = 'warm-cache-secret';
      const valueCtPacked = packAesGcm(aesGcmEncrypt(Buffer.from(plaintext, 'utf8'), dek));
      const innerBlobPacked = packAesGcm(aesGcmEncrypt(dek, kDerived));

      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef({ migrationState: SecretRefMigrationStateENUM.PHASE2, wrappedDek: 'vault:v1:x', kekVersion: KEK_VERSION }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerived);
      h.vault.tokenCreate.mockResolvedValue({ clientToken: 'child-tok' });
      h.vault.transitDecrypt.mockResolvedValue(Buffer.from(innerBlobPacked, 'utf8'));
      h.vault.kvReadVersion.mockResolvedValue({ value: valueCtPacked, version: 1 });

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe(plaintext);
      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledTimes(1);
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref());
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.UNINITIALIZED }));

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/SECRET_REF_UNREADABLE/i);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('missing org-vault row + PHASE2 ref — fails closed (a PHASE2 ref cannot exist without a vault)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(null);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('ACTIVE vault + PHASE2 ref whose wrappedDek is NULL — fails closed instead of reading the ciphertext', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref({ wrappedDek: undefined }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/SECRET_REF_UNREADABLE/i);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('a wrappedDek present on a row still marked PHASE1 — fails closed (half-migrated row)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref({ migrationState: SecretRefMigrationStateENUM.PHASE1 }));
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toBeInstanceOf(ConflictException);
      expect(h.vault.read).not.toHaveBeenCalled();
    });

    it('audits the refusal (succeeded=false) so a ciphertext-leak refusal is never invisible', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref());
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
      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref({ migrationState: SecretRefMigrationStateENUM.PHASE1, wrappedDek: undefined, kekVersion: undefined }));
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

      h.repos.secretRefWrite.findOne.mockResolvedValue(makePhase2Ref());
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, kDerived);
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

      const ref = await h.service.reissueActive(ORG_ID, REISSUED, USER_ID, (_em, secret) => Promise.resolve(secret));

      // Opened its own transaction.
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      // markInactive never fired — nothing to retire.
      expect(h.em.update).not.toHaveBeenCalled();
      // The new row was inserted through the txn manager (Phase-1 create path).
      expect(h.em.save).toHaveBeenCalledWith(SecretRef, expect.objectContaining({ organizationId: ORG_ID, name: BASE_DTO.name, migrationState: SecretRefMigrationStateENUM.PHASE1 }));
      expect(ref.secretRefId).toBeDefined();
    });

    it('the (org, name) lookup keys on the EXACT partial-unique-index columns, and locks only what svc made for the same purpose', async () => {
      h.em.findOne.mockResolvedValue(null);

      await h.service.reissueActive(ORG_ID, REISSUED, USER_ID, (_em, secret) => Promise.resolve(secret));

      expect(h.em.findOne).toHaveBeenCalledWith(SecretRef, {
        where: { organizationId: ORG_ID, name: BASE_DTO.name, isActive: true, madeFor: SecretMadeForENUM.OAUTH },
        lock: { mode: 'for_no_key_update' },
      });
      expect(h.em.existsBy).toHaveBeenCalledWith(SecretRef, { organizationId: ORG_ID, name: BASE_DTO.name, isActive: true });
    });

    it('prior active ref present → markInactive(old) + create(new) atomically, markInactive BEFORE the new insert', async () => {
      const prior = { secretRefId: 'old-ref-id', organizationId: ORG_ID, name: BASE_DTO.name, madeFor: SecretMadeForENUM.OAUTH, isActive: true } as SecretRef;
      h.em.findOne.mockResolvedValue(prior);

      const ref = await h.service.reissueActive(ORG_ID, REISSUED, USER_ID, (_em, secret) => Promise.resolve(secret));

      // Old ref flipped inactive on the SAME em (joins the create txn).
      expect(h.em.update).toHaveBeenCalledWith(SecretRef, { secretRefId: 'old-ref-id', organizationId: ORG_ID }, { isActive: false });
      // A DELETE audit row was written through the txn manager (markInactive).
      expect(h.em.save).toHaveBeenCalledWith(SecretAccessLog, expect.objectContaining({ action: SecretAccessActionENUM.DELETE }));
      // Ordering: the old ref is retired BEFORE the new ref is inserted, so the
      // partial unique index never sees two active rows for (org, name).
      expect(h.em.update.mock.invocationCallOrder[0]).toBeLessThan(emSaveOrder(SecretRef));
      expect(ref.secretRefId).toBeDefined();
    });

    it('svc-994-01: a secret that is not of an OAuth sign-in keeps its name and stays active; the new one gets another name', async () => {
      h.em.findOne.mockResolvedValue(null);
      h.em.existsBy.mockResolvedValue(true);

      const ref = await h.service.reissueActive(ORG_ID, REISSUED, USER_ID, (_em, secret) => Promise.resolve(secret));

      expect(h.em.update).not.toHaveBeenCalled();
      expect(ref.name).toBe(`${BASE_DTO.name} (${ref.secretRefId})`);
    });

    it('the caller does its part in the same transaction, after the new row, and its failure undoes both', async () => {
      h.em.findOne.mockResolvedValue(null);
      const part = jest.fn((_em: EntityManager, _secret: SecretRef) => Promise.reject(new Error('repoint failed')));

      await expect(h.service.reissueActive(ORG_ID, REISSUED, USER_ID, part)).rejects.toThrow('repoint failed');

      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(part).toHaveBeenCalledWith(h.em, expect.objectContaining({ name: BASE_DTO.name }));
      expect(emSaveOrder(SecretRef)).toBeLessThan(part.mock.invocationCallOrder[0]);
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // secretrefser-1-3 (LOW) — secretref.created must NOT be emitted while the
  // transaction is still open (a rollback then fires a phantom event synchronous
  // @OnEvent consumers act on).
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

    it('emits exactly one secretref.created AFTER the transaction commits', async () => {
      h.em.findOne.mockResolvedValue(null);

      await h.service.reissueActive(ORG_ID, REISSUED, USER_ID, (_em, secret) => Promise.resolve(secret));

      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID, actorUserId: USER_ID }));
      expect(createdEmits()).toHaveLength(1);
    });

    it('a rolled-back transaction (cb runs, then commit fails) emits NO secretref.created', async () => {
      h.em.findOne.mockResolvedValue(null);
      // Run the create body inside the txn, THEN fail the commit.
      h.dataSource.transaction.mockImplementationOnce(async (cb: (mgr: typeof h.em) => Promise<unknown>) => {
        await cb(h.em);
        throw new Error('commit failed');
      });

      await expect(h.service.reissueActive(ORG_ID, REISSUED, USER_ID, (_em, secret) => Promise.resolve(secret))).rejects.toThrow('commit failed');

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
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.deleted', expect.objectContaining({ hardDeleted: false, actorUserId: USER_ID }));
    });

    it('hard branch (unbound ref) — writes a DELETE audit + removes the row and lists its value to be destroyed in one txn, then emits', async () => {
      const ref = makeRef();
      h.repos.secretRefWrite.findOne.mockResolvedValue(ref);
      h.repos.bindingRepo.count.mockResolvedValue(0); // unbound → hard delete

      const res = await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID, '10.0.0.9');

      expect(res).toEqual({ hardDeleted: true });
      expect(h.dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(h.em.save).toHaveBeenCalledWith(SecretAccessLog, expect.objectContaining({ action: SecretAccessActionENUM.DELETE, succeeded: true }));
      expect(h.em.remove).toHaveBeenCalledWith(SecretRef, ref);
      expect(h.values.discard).toHaveBeenCalledWith(h.em, ORG_ID, DEL_PATH, true);
      expect(h.values.purge).not.toHaveBeenCalled(); // its time comes later (svc-919-05)
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.deleted', expect.objectContaining({ hardDeleted: true, actorUserId: USER_ID }));
    });

    it('hard branch — destroys the value the row has when it is locked, not the one it had before', async () => {
      const moved = { ...makeRef(), vaultPath: `orgs/${ORG_ID}/moved` };
      h.repos.secretRefWrite.findOne.mockImplementation((options) => Promise.resolve(options.lock ? moved : makeRef()));
      h.repos.bindingRepo.count.mockResolvedValue(0);

      await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID);

      expect(h.values.discard.mock.calls).toEqual([[h.em, ORG_ID, moved.vaultPath, true]]);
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
      expect(h.values.purge).not.toHaveBeenCalled();
      expect(h.vault.delete).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the ref does not exist', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).rejects.toThrow(/not found/i);
    });

    it.each(['connection', 'trigger', 'flow', 'assist', 'billing'])('in use (%s): refused, with and without a flow that has it, whoever asks (svc-944-03)', async (use) => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.dataSource.query.mockResolvedValue([{ [use]: true }]);
      for (const bindings of [0, 1]) {
        h.repos.bindingRepo.count.mockResolvedValue(bindings);
        for (const caller of [undefined, { userId: USER_ID, may: () => true }]) {
          await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID, undefined, caller)).rejects.toMatchObject({ status: 409, response: { code: 'SECRET_IN_USE' } });
        }
      }
      expect(h.em.update).not.toHaveBeenCalled();
      expect(h.em.remove).not.toHaveBeenCalled();
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it.each(['23503', '23001'])('in use by something that is not asked for here: the foreign key refuses it (%s, svc-099-05)', async (code) => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);
      const failure = (sqlState: string) => Object.assign(new QueryFailedError('DELETE', [], new Error('violates a foreign key')), { code: sqlState });
      h.em.remove.mockRejectedValueOnce(failure(code));
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).rejects.toMatchObject({ status: 409, response: { code: 'SECRET_IN_USE' } });
      // Any other failure stays what it is.
      h.em.remove.mockRejectedValueOnce(failure('57014'));
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).rejects.toBeInstanceOf(QueryFailedError);
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('asks for both secrets of a trigger, also the one for polling (svc-101-09)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);
      await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID);
      const asked = h.dataSource.query.mock.calls.map(([sql]) => String(sql)).find((sql) => sql.includes('AS "trigger"'));
      expect(asked).toMatch(/"signingSecretRefId" = \$1 OR "pollingSecretRefId" = \$1/);
    });

    it('the Assist key of a person who has left: whoever manages the Assist of the organization can delete it (svc-944-01)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue({ ...makeRef(), madeFor: SecretMadeForENUM.ASSIST_USER });
      h.repos.bindingRepo.count.mockResolvedValue(0);
      const may = (...rights: PermissionENUM[]) => ({ userId: USER_ID, may: (p: PermissionENUM) => rights.includes(p) });
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID, undefined, may(PermissionENUM.CONNECTOR_MANAGE))).rejects.toMatchObject({ status: 403 });
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID, undefined, may(PermissionENUM.ASSIST_ORG_CONFIGURE))).resolves.toEqual({ hardDeleted: true });
    });

    // F3: all versions at the path are destroyed, and that is repeated until it
    // works: keyLifecycle*.int-spec.ts, against a real Vault.
    it('hard branch — the version-only soft delete of Vault is not the deletion primitive', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(0);
      await expect(h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID)).resolves.toEqual({ hardDeleted: true });
      expect(h.vault.delete).not.toHaveBeenCalled();
    });

    it('retain branch — still touches Vault not at all (a bound ref keeps its value)', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(makeRef());
      h.repos.bindingRepo.count.mockResolvedValue(3);

      await h.service.softDelete(ORG_ID, DEL_REF_ID, USER_ID);

      expect(h.values.purge).not.toHaveBeenCalled();
      expect(h.values.discard).not.toHaveBeenCalled();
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
          name: expect.stringMatching(/^KF_VAR_api_secret_[0-9a-f]{8}$/) as unknown,
          kind: SecretKindENUM.GENERIC,
          value: 'plaintext-value',
        }),
        USER_ID,
      );
      // Returns the CREATED ref's name/id, not a locally-recomputed name, and that it holds its first value. (svc-1003-01)
      expect(result).toEqual({ variableName: 'KF_VAR_api_secret_abcd1234', secretRefId: 'ref-form-1', valueVersion: 0 });
    });

    it('falls back to the "secret" slug when displayName is omitted', async () => {
      const createSpy = jest.spyOn(h.service, 'create').mockResolvedValue({ name: 'KF_VAR_secret_deadbeef', secretRefId: 'ref-form-2' } as unknown as SecretRef);

      await h.service.createFromForm(ORG_ID, 'flow-1', USER_ID, 'plaintext-value');

      expect(createSpy).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ name: expect.stringMatching(/^KF_VAR_secret_[0-9a-f]{8}$/) as unknown }), USER_ID);
    });

    it('slugifies a displayName with punctuation/spaces into lowercase-underscore form', async () => {
      const createSpy = jest.spyOn(h.service, 'create').mockResolvedValue({ name: 'KF_VAR_hubspot_api_key_11112222', secretRefId: 'ref-form-3' } as unknown as SecretRef);

      await h.service.createFromForm(ORG_ID, 'flow-1', USER_ID, 'v', 'HubSpot API Key!!');

      expect(createSpy).toHaveBeenCalledWith(ORG_ID, expect.objectContaining({ name: expect.stringMatching(/^KF_VAR_hubspot_api_key_[0-9a-f]{8}$/) as unknown }), USER_ID);
    });
  });

  // -------------------------------------------------------------------------
  // SVC-TEST-004: resolveByVariableName — zero prior coverage.
  // -------------------------------------------------------------------------
  describe('resolveByVariableName (SVC-TEST-004)', () => {
    it('looks up the ACTIVE ref by (organizationId, name) then delegates to resolve() with the resolved secretRefId', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue({ secretRefId: 'ref-9', organizationId: ORG_ID, name: 'KF_VAR_x', isActive: true } as unknown as SecretRef);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      const out = await h.service.resolveByVariableName(ORG_ID, 'KF_VAR_x', 'test-caller');

      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith({ where: { organizationId: ORG_ID, name: 'KF_VAR_x', isActive: true } });
      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-9', 'test-caller');
      expect(out).toBe('decrypted-value');
    });

    it('defaults callerContext to "assist-creds-ref-resolver" when omitted', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue({ secretRefId: 'ref-9', organizationId: ORG_ID, name: 'KF_VAR_x', isActive: true } as unknown as SecretRef);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      await h.service.resolveByVariableName(ORG_ID, 'KF_VAR_x');

      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-9', 'assist-creds-ref-resolver');
    });

    it('throws NotFoundException when no active ref matches the variable name in this org', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('resolveByVariableName — reads the row from the writer', () => {
    const REF = { secretRefId: 'ref-lagged', organizationId: ORG_ID, name: 'KF_VAR_fresh', isActive: true } as unknown as SecretRef;

    it('a variable that the replica does not have yet is found', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null); // replica has not caught up
      h.repos.secretRefWrite.findOne.mockResolvedValue(REF);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_fresh')).resolves.toBe('decrypted-value');

      expect(h.repos.secretRefWrite.findOne).toHaveBeenCalledWith({
        where: { organizationId: ORG_ID, name: 'KF_VAR_fresh', isActive: true },
      });
      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-lagged', 'assist-creds-ref-resolver');
    });

    it('no such row → NotFoundException, and resolve() is never reached', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null);
      h.repos.secretRefWrite.findOne.mockResolvedValue(null);
      const resolveSpy = jest.spyOn(h.service, 'resolve');

      await expect(h.service.resolveByVariableName(ORG_ID, 'KF_VAR_missing')).rejects.toThrow(NotFoundException);
      expect(resolveSpy).not.toHaveBeenCalled();
    });

    it('a name that has moved on to another ref gives that one, not the one in the replica', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue({ ...REF, secretRefId: 'ref-before' });
      h.repos.secretRefWrite.findOne.mockResolvedValue(REF);
      const resolveSpy = jest.spyOn(h.service, 'resolve').mockResolvedValue('decrypted-value');

      await h.service.resolveByVariableName(ORG_ID, 'KF_VAR_fresh');
      expect(resolveSpy).toHaveBeenCalledWith(ORG_ID, 'ref-lagged', 'assist-creds-ref-resolver');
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

  describe('a value that no secret gets is listed to be destroyed (svc-925-06)', () => {
    beforeEach(() => {
      h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
      h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
    });
    const abandoned = () => h.values.abandon.mock.calls.flatMap(([, paths]: unknown[]) => paths as string[]);
    const path = (n: number) => `orgs/${ORG_ID}/new-${n}`;

    it('because the path had been destroyed before the value was written', async () => {
      h.values.claim.mockResolvedValueOnce(false);
      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);
      expect(ref.vaultPath).toBe(path(2));
      expect(abandoned()).toEqual([path(1)]);
    });

    it('because the transaction failed', async () => {
      h.dataSource.transaction.mockRejectedValueOnce(new Error('Postgres is down'));
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow('Postgres is down');
      expect(abandoned()).toEqual([path(1)]);
    });

    it('because Vault did not answer to the write', async () => {
      h.vault.kvWriteVersion.mockRejectedValueOnce(new Error('timed out'));
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow('timed out');
      expect(abandoned()).toEqual([path(1)]);
    });

    it('a new value of a secret too', async () => {
      h.repos.secretRefWrite.findOne.mockResolvedValue(phase1Ref());
      h.values.claim.mockResolvedValueOnce(false);
      await expect(h.service.update(ORG_ID, 'ref-1', { value: 'new' }, USER_ID)).resolves.toMatchObject({ vaultPath: path(2) });
      expect(abandoned()).toEqual([path(1)]);
    });
  });

  const phase1Ref = (name = 'my-secret') => ({ secretRefId: 'ref-1', organizationId: ORG_ID, name, kind: SecretKindENUM.API_KEY, vaultPath: 'the-old-path', isActive: true, migrationState: SecretRefMigrationStateENUM.PHASE1 }) as unknown as SecretRef;

  describe('an earlier version of svc has stored a new plaintext at the same path meanwhile (svc-925-07)', () => {
    beforeEach(() => {
      h.repos.secretRefWrite.findOne.mockImplementation(() => Promise.resolve(phase1Ref()));
      const row = [{ valueVersion: 0, vaultPath: 'the-old-path', migrationState: SecretRefMigrationStateENUM.PHASE1 }];
      h.dataSource.query.mockResolvedValue(row);
      (h.em as unknown as { query: jest.Mock }).query.mockResolvedValue(row);
    });

    it('that value stays', async () => {
      h.vault.kvCurrentVersion.mockResolvedValueOnce(1).mockResolvedValue(2);
      await expect(h.service.update(ORG_ID, 'ref-1', { value: 'late' }, USER_ID)).rejects.toMatchObject({ status: 409, response: { code: 'SECRET_VALUE_SUPERSEDED' } });
      expect(h.em.update).not.toHaveBeenCalled();
    });

    it('without one, the new value is stored', async () => {
      await expect(h.service.update(ORG_ID, 'ref-1', { value: 'new' }, USER_ID)).resolves.toMatchObject({ vaultPath: `orgs/${ORG_ID}/new-1` });
      expect(h.vault.kvCurrentVersion).toHaveBeenCalledWith('the-old-path');
    });
  });

  describe('setValue: who may give a secret a new value', () => {
    const caller = { userId: USER_ID, may: () => false, ipAddress: '10.0.0.1' };
    const named = (name: string, madeFor: SecretMadeForENUM | null = null) => h.repos.secretRefWrite.findOne.mockImplementation(() => Promise.resolve({ ...phase1Ref(name), madeFor }));
    /** What the database says about who uses the secret. The real one is asked in the e2e spec. */
    const usedBy = (used: object) => h.dataSource.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('"assist_org_configs"') ? [used] : []));
    beforeEach(() => usedBy({}));

    it.each([
      ['made for a connection', 'x', {}, [PermissionENUM.CONNECTOR_MANAGE], SecretMadeForENUM.CONNECTION],
      ['made by OAuth', 'x', {}, [PermissionENUM.CONNECTOR_MANAGE], SecretMadeForENUM.OAUTH],
      ['made for Assist', 'x', {}, [PermissionENUM.ASSIST_ORG_CONFIGURE], SecretMadeForENUM.ASSIST_ORG],
      ['of a connection', 'Slack OAuth - x', { connection: true }, [PermissionENUM.CONNECTOR_MANAGE], null],
      ['of a flow', 'x', { flow: true }, [PermissionENUM.FLOW_EDIT], null],
      ['of Assist', 'x', { assist: true }, [PermissionENUM.ASSIST_ORG_CONFIGURE], null],
      ['of all of them', 'x', { connection: true, flow: true, assist: true }, [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.FLOW_EDIT, PermissionENUM.ASSIST_ORG_CONFIGURE], null],
    ])('one %s needs the right to manage what uses it (svc-934-01)', async (_what, name, used, rights, madeFor) => {
      named(name, madeFor);
      usedBy(used);
      for (const missing of rights) await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', { ...caller, may: (p) => rights.includes(p) && p !== missing })).rejects.toMatchObject({ status: 403 });
      expect(h.vault.write).not.toHaveBeenCalled();
      await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', { ...caller, may: (p) => rights.includes(p) })).resolves.toMatchObject({ secretRefId: 'ref-1' });
    });

    it('one of billing can only be set by platform staff', async () => {
      named('x');
      usedBy({ billing: true });
      await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', { ...caller, may: (_p, everywhere) => !everywhere })).rejects.toMatchObject({ status: 403 });
      await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', { ...caller, may: () => true })).resolves.toMatchObject({ secretRefId: 'ref-1' });
    });

    it('the Assist key of a person can only be set by that person', async () => {
      named('x', SecretMadeForENUM.ASSIST_USER);
      await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', { ...caller, may: () => true })).rejects.toMatchObject({ status: 403 });
      expect(h.vault.write).not.toHaveBeenCalled();
      usedBy({ ownAssist: true });
      await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', caller)).resolves.toMatchObject({ secretRefId: 'ref-1' });
      expect(h.dataSource.query).toHaveBeenCalledWith(expect.stringContaining('assist_user_configs'), ['ref-1', ORG_ID, USER_ID]);
    });

    it('is asked again in the transaction that moves the secret (svc-944-04)', async () => {
      named('x');
      h.dataSource.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('"assist_org_configs"') ? [{ connection: h.vault.write.mock.calls.length > 0 }] : []));
      await expect(h.service.setValue(ORG_ID, 'ref-1', 'new', caller)).rejects.toMatchObject({ status: 403 });
      expect(h.em.update).not.toHaveBeenCalled();
      expect(h.values.abandon).toHaveBeenCalled(); // what was written is destroyed
    });

    it.each([false, true])('the audit says who did it, from where and what it was (encrypted: %s)', async (encrypted) => {
      named('my-secret');
      if (encrypted) {
        h.repos.orgVaultWrite.findOne.mockResolvedValue(makeActiveVault());
        h.kDerivedCache.put(ORG_ID, KEK_VERSION, Buffer.alloc(32, 0xab));
      }
      await h.service.setValue(ORG_ID, 'ref-1', 'new', caller);
      expect(h.repos.secretAccessLogWrite.save).toHaveBeenCalledTimes(1);
      expect(h.repos.secretAccessLogWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({ actorId: USER_ID, ipAddress: '10.0.0.1', errorReason: 'value-set-by-person', secretRefId: 'ref-1', action: encrypted ? SecretAccessActionENUM.DEK_WRAP : SecretAccessActionENUM.WRITE, succeeded: true }),
      );
    });
  });
});
