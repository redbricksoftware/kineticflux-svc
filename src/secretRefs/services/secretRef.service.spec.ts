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
import { ConflictException } from '@nestjs/common';
import { DataSource, ObjectLiteral, Repository } from 'typeorm';
import { FlowSecretBinding, OrganizationVault, OrgVaultStatusENUM, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import type { CreateSecretRefDTO } from '@kineticflux/shared-dto/secrets/secretRef.entity';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.entity';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { VaultClient } from './vault.client.js';
import { SecretRefService } from './secretRef.service.js';
import { KDerivedCacheService } from '../../orgVault/services/kDerivedCache.service.js';
import { aesGcmEncrypt, packAesGcm } from '../../orgVault/utils/aesGcm.util.js';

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
    save: jest.fn().mockImplementation(async (entity: any) => ({ ...entity, secretRefId: entity.secretRefId ?? 'new-ref-id' })),
    remove: jest.fn().mockResolvedValue(undefined),
  };
}

type VaultClientMock = {
  write: jest.MockedFunction<VaultClient['write']>;
  read: jest.MockedFunction<VaultClient['read']>;
  delete: jest.MockedFunction<VaultClient['delete']>;
  transitEncrypt: jest.MockedFunction<VaultClient['transitEncrypt']>;
  transitDecrypt: jest.MockedFunction<VaultClient['transitDecrypt']>;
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
    transitEncrypt: jest.fn().mockResolvedValue('vault:v1:abc'),
    transitDecrypt: jest.fn().mockResolvedValue(Buffer.from('stub')),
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
  repos: {
    secretRefWrite: RepoMock<SecretRef>;
    secretRefRead: RepoMock<SecretRef>;
    orgVaultRead: RepoMock<OrganizationVault>;
    bindingRepo: RepoMock<FlowSecretBinding>;
    secretAccessLogWrite: RepoMock<SecretAccessLog>;
  };
  vault: VaultClientMock;
  dataSource: { query: jest.MockedFunction<DataSource['query']>; createQueryRunner: jest.Mock };
  events: { sendMessage: jest.MockedFunction<KFEventEmitterV2['sendMessage']> };
}

async function createHarness(): Promise<Harness> {
  const secretRefWrite = makeRepoMock<SecretRef>();
  const secretRefRead = makeRepoMock<SecretRef>();
  const orgVaultRead = makeRepoMock<OrganizationVault>();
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
  // The held shared lock pins a dedicated QueryRunner; route its query through
  // the same jest mock so per-test lock overrides still take effect.
  const dataSource = {
    query,
    createQueryRunner: jest.fn().mockImplementation(() => ({
      connect: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query,
    })),
  };

  const mod: TestingModule = await Test.createTestingModule({
    providers: [
      SecretRefService,
      KDerivedCacheService,
      { provide: VaultClient, useValue: vault },
      { provide: KFEventEmitterV2, useValue: events },
      { provide: getRepositoryToken(SecretRef), useValue: secretRefWrite },
      { provide: getRepositoryToken(SecretRef, 'read'), useValue: secretRefRead },
      { provide: getRepositoryToken(OrganizationVault, 'read'), useValue: orgVaultRead },
      { provide: getRepositoryToken(FlowSecretBinding), useValue: bindingRepo },
      { provide: getRepositoryToken(SecretAccessLog), useValue: secretAccessLogWrite },
      { provide: getDataSourceToken(), useValue: dataSource },
    ],
  }).compile();

  const service = mod.get(SecretRefService);
  const kDerivedCache = mod.get(KDerivedCacheService);

  return {
    service,
    kDerivedCache,
    repos: { secretRefWrite, secretRefRead, orgVaultRead, bindingRepo, secretAccessLogWrite },
    vault,
    dataSource,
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
    organization: undefined as any,
    transitKeyName: TRANSIT_KEY,
    kekVersion: KEK_VERSION,
    status: OrgVaultStatusENUM.ACTIVE,
    canaryCiphertext: 'vault:v1:CANARY',
    canaryExpected: 'kf-canary-v1',
    vaultEntityId: 'entity-id',
    pendingCanaryCiphertext: undefined,
    pendingKekVersion: undefined,
    rotatedAt: undefined,
    createdAt: new Date('2026-01-01'),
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
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);
      h.repos.secretRefWrite.save.mockImplementation(async (entity: any) => ({
        ...entity,
        secretRefId: 'ref-phase1-id',
      }));

      const ref = await h.service.create(ORG_ID, BASE_DTO, USER_ID);

      // Phase 1: writes plaintext via vault.write, not kvWriteVersion.
      expect(h.vault.write).toHaveBeenCalledTimes(1);
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();

      // Row saved without wrappedDek / kekVersion.
      const savedArg = (h.repos.secretRefWrite.save as jest.Mock).mock.calls[0][0];
      expect(savedArg.migrationState).toBe(SecretRefMigrationStateENUM.PHASE1);
      expect(savedArg.wrappedDek).toBeUndefined();
      expect(savedArg.kekVersion).toBeUndefined();

      expect(ref.secretRefId).toBe('ref-phase1-id');
      expect(h.events.sendMessage).toHaveBeenCalledWith('secretref.created', expect.objectContaining({ organizationId: ORG_ID }));
    });

    it('writes plaintext to Vault KV when orgVault status is UNINITIALIZED', async () => {
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault({ status: OrgVaultStatusENUM.UNINITIALIZED }) as any);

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
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);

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
      h.repos.secretRefWrite.save.mockImplementation(async (entity: any) => ({
        ...entity,
        secretRefId: 'ref-phase2-id',
      }));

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
      const savedArg = (h.repos.secretRefWrite.save as jest.Mock).mock.calls[0][0];
      expect(savedArg.wrappedDek).toBe('vault:v1:abc');
      expect(savedArg.kekVersion).toBe(KEK_VERSION);
      expect(savedArg.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);

      expect(ref.secretRefId).toBe('ref-phase2-id');
    });

    it('emits secretref.created event', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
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
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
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
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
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
      h.vault.kvWriteVersion.mockImplementation(async () => {
        order.push('kvWrite');
        return { version: 1 };
      });
      h.repos.secretRefWrite.save.mockImplementation(async (entity: any) => {
        order.push('rowSave');
        return { ...entity, secretRefId: 'ref-locked' };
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
  // Phase 2 — compensating vault delete on row-save failure
  // -------------------------------------------------------------------------

  describe('create — Phase 2 compensating vault delete', () => {
    it('fires vault.delete on the vaultPath and rethrows when em.save throws after kvWriteVersion', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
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
      const [writtenPath] = (h.vault.kvWriteVersion as jest.Mock).mock.calls[0] as [string, string];

      // Compensating delete fired against the SAME path.
      expect(h.vault.delete).toHaveBeenCalledTimes(1);
      const [deletedPath, ctx] = (h.vault.delete as jest.Mock).mock.calls[0] as [string, any];
      expect(deletedPath).toBe(writtenPath);
      expect(ctx.organizationId).toBe(ORG_ID);
      expect(ctx.actorType).toBe(SecretAccessActorTypeENUM.SYSTEM);
      expect(ctx.source).toBe(SecretAccessSourceENUM.SVC);

      // No success event fired — the create failed.
      expect(h.events.sendMessage).not.toHaveBeenCalled();
    });

    it('swallows vault.delete failures during compensation and still rethrows the original error', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const dbErr = new Error('row insert failed');
      h.repos.secretRefWrite.save.mockRejectedValueOnce(dbErr);
      // Vault is down for the cleanup call — must NOT mask the original DB error.
      h.vault.delete.mockRejectedValueOnce(new Error('vault unreachable'));

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toBe(dbErr);
      expect(h.vault.delete).toHaveBeenCalledTimes(1);
    });
  });

  // -------------------------------------------------------------------------
  // Phase 2 — VAULT_LOCKED (cache miss)
  // -------------------------------------------------------------------------

  describe('create — VAULT_LOCKED', () => {
    it('throws ConflictException with VAULT_LOCKED when K_derived not in cache', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
      // Do NOT seed K_derived in cache.

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/VAULT_LOCKED/i);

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
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      // Rotation lock is held by someone else → pg_try_advisory_lock returns false.
      h.dataSource.query.mockImplementation(async (sql: string) => {
        if (sql.includes('pg_try_advisory_lock')) return [{ acquired: false }];
        return [{}];
      });

      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(ConflictException);
      await expect(h.service.create(ORG_ID, BASE_DTO, USER_ID)).rejects.toThrow(/ROTATION_IN_PROGRESS/i);

      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.repos.secretRefWrite.save).not.toHaveBeenCalled();
    });

    it('releases the probe lock when rotation is NOT in progress', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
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
  // update — Phase 2 path (value change)
  // -------------------------------------------------------------------------

  describe('update — Phase 2 (value change)', () => {
    it('re-wraps DEK when value is updated in a PHASE2 org', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: undefined as any,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: undefined as any,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef as any);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef as any);

      h.vault.transitEncrypt.mockResolvedValue('vault:v1:new-wrapped-dek');
      h.vault.kvWriteVersion.mockResolvedValue({ version: 2 });

      await h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID);

      // kvWriteVersion called with new ciphertext (not plaintext).
      expect(h.vault.kvWriteVersion).toHaveBeenCalledTimes(1);
      expect(h.vault.write).not.toHaveBeenCalled();

      // wrappedDek updated.
      const savedArg = (h.repos.secretRefWrite.save as jest.Mock).mock.calls[0][0];
      expect(savedArg.wrappedDek).toBe('vault:v1:new-wrapped-dek');
      expect(savedArg.kekVersion).toBe(KEK_VERSION);
      expect(savedArg.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);

      // Audit log includes DEK_WRAP.
      const saveCalls = (h.repos.secretAccessLogWrite.save as jest.Mock).mock.calls as Array<[Partial<SecretAccessLog>]>;
      const dekWrapLog = saveCalls.find(([entry]) => entry.action === SecretAccessActionENUM.DEK_WRAP);
      expect(dekWrapLog).toBeDefined();
    });

    it('restores the prior KV version when the row save fails after kvWriteVersion (H4)', async () => {
      const activeVault = makeActiveVault();
      h.repos.orgVaultRead.findOne.mockResolvedValue(activeVault as any);
      h.kDerivedCache.setCurrent(ORG_ID, {
        kDerived: Buffer.alloc(32, 0xab),
        kekVersion: KEK_VERSION,
        populatedAt: new Date(),
        populatedBy: 'initialize',
      });

      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: undefined as any,
        name: 'my-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: undefined as any,
        wrappedDek: 'vault:v1:old-wrapped-dek',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef as any);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef as any);

      // Prior KV version is 7; the new write bumps it; then the row save fails.
      h.vault.kvReadVersion.mockResolvedValueOnce({ value: 'old-ct', version: 7 });
      h.vault.kvWriteVersion.mockResolvedValue({ version: 8 });
      h.repos.secretRefWrite.save.mockRejectedValueOnce(new Error('db down'));

      await expect(h.service.update(ORG_ID, 'ref-existing-id', { value: 'new-secret-value' }, USER_ID)).rejects.toThrow('db down');

      // The KV was rolled back to the version the still-current wrappedDek can unwrap.
      expect(h.vault.kvRollback).toHaveBeenCalledTimes(1);
      expect(h.vault.kvRollback).toHaveBeenCalledWith(existingRef.vaultPath, 7);
    });

    it('skips Vault write when only name is updated', async () => {
      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: undefined as any,
        name: 'old-name',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `orgs/${ORG_ID}/ref-existing-id`,
        isActive: true,
        standardFields: undefined as any,
        wrappedDek: 'vault:v1:wrapped',
        kekVersion: KEK_VERSION,
        migrationState: SecretRefMigrationStateENUM.PHASE2,
      };
      h.repos.secretRefWrite.findOne.mockResolvedValue(existingRef as any);
      h.repos.secretRefRead.findOne.mockResolvedValue(existingRef as any);

      await h.service.update(ORG_ID, 'ref-existing-id', { name: 'new-name' }, USER_ID);

      // No Vault writes for name-only update.
      expect(h.vault.write).not.toHaveBeenCalled();
      expect(h.vault.kvWriteVersion).not.toHaveBeenCalled();
      expect(h.vault.transitEncrypt).not.toHaveBeenCalled();

      // Name is updated on the row.
      const savedArg = (h.repos.secretRefWrite.save as jest.Mock).mock.calls[0][0];
      expect(savedArg.name).toBe('new-name');
    });
  });

  // -------------------------------------------------------------------------
  // list — read-replica usage
  // -------------------------------------------------------------------------

  describe('list', () => {
    it('uses read replica and includes organizationId in where clause', async () => {
      h.repos.secretRefRead.find.mockResolvedValue([]);

      await h.service.list(ORG_ID);

      expect(h.repos.secretRefRead.find).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG_ID }) }));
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
        organization: undefined as any,
        name: 'resolve-secret',
        kind: SecretKindENUM.API_KEY,
        vaultPath: VAULT_PATH,
        isActive: true,
        standardFields: undefined as any,
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
        ...overrides,
      };
    }

    it('Phase 1 path — returns plaintext from vault.read when vault not ACTIVE or ref not PHASE2', async () => {
      // No orgVault row at all → isPhase2 = false.
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase1Ref() as any);
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);
      h.vault.read.mockResolvedValue('plaintext-secret' as any);

      const result = await h.service.resolve(ORG_ID, SECRET_REF_ID);

      expect(result).toBe('plaintext-secret');
      expect(h.vault.read).toHaveBeenCalledTimes(1);
      expect(h.vault.tokenCreate).not.toHaveBeenCalled();
      expect(h.vault.transitDecrypt).not.toHaveBeenCalled();
    });

    it('NotFoundException — throws when secretRef lookup returns null', async () => {
      h.repos.secretRefRead.findOne.mockResolvedValue(null as any);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(expect.objectContaining({ message: expect.stringContaining(SECRET_REF_ID) }));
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
      h.repos.secretRefRead.findOne.mockResolvedValue(null as any);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).rejects.toThrow(/not found/i);

      // The findOne call must include `isActive: true` so the DB never returns
      // soft-deleted rows to resolve(). This is the load-bearing assertion: if
      // somebody removes the filter in the future, this test fails even though
      // the simulated null-return path would still pass.
      expect(h.repos.secretRefRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            secretRefId: SECRET_REF_ID,
            organizationId: ORG_ID,
            isActive: true,
          }),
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
      h.repos.secretRefRead.findOne.mockResolvedValue(makePhase1Ref({ isActive: true }) as any);
      h.repos.orgVaultRead.findOne.mockResolvedValue(null as any);
      h.vault.read.mockResolvedValue('active-ref-plaintext' as any);

      await expect(h.service.resolve(ORG_ID, SECRET_REF_ID)).resolves.toBe('active-ref-plaintext');

      // Same load-bearing assertion as above — the where clause must filter
      // soft-deleted refs out at the access layer.
      expect(h.repos.secretRefRead.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            secretRefId: SECRET_REF_ID,
            organizationId: ORG_ID,
            isActive: true,
          }),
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

      h.repos.secretRefRead.findOne.mockResolvedValue(phase2Ref as any);
      h.repos.orgVaultRead.findOne.mockResolvedValue(makeActiveVault() as any);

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
  });
});
