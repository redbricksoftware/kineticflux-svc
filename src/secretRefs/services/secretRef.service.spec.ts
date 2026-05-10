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
import {
  FlowSecretBinding,
  OrganizationVault,
  OrgVaultStatusENUM,
  SecretAccessLog,
  SecretRef,
} from '@kineticflux/shared-dto';
import type { CreateSecretRefDTO } from '@kineticflux/shared-dto/dist/secrets/secretRef.entity';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretRefMigrationState.enum';
import {
  SecretAccessActionENUM,
  SecretAccessActorTypeENUM,
  SecretAccessSourceENUM,
} from '@kineticflux/shared-dto/dist/secrets/secretAccessLog.entity';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { VaultClient } from './vault.client';
import { SecretRefService } from './secretRef.service';
import { KDerivedCacheService } from '../../orgVault/services/kDerivedCache.service';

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
  } as unknown as RepoMock<T>;
}

type VaultClientMock = {
  write: jest.MockedFunction<VaultClient['write']>;
  read: jest.MockedFunction<VaultClient['read']>;
  delete: jest.MockedFunction<VaultClient['delete']>;
  transitEncrypt: jest.MockedFunction<VaultClient['transitEncrypt']>;
  kvWriteVersion: jest.MockedFunction<VaultClient['kvWriteVersion']>;
};

function makeVaultMock(): VaultClientMock {
  return {
    write: jest.fn().mockResolvedValue(undefined),
    read: jest.fn().mockResolvedValue('plaintext-value'),
    delete: jest.fn().mockResolvedValue(undefined),
    transitEncrypt: jest.fn().mockResolvedValue('vault:v1:abc'),
    kvWriteVersion: jest.fn().mockResolvedValue({ version: 1 }),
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
  dataSource: { query: jest.MockedFunction<DataSource['query']> };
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
  const dataSource = {
    query: jest.fn().mockImplementation((sql: string) => {
      if (sql.includes('pg_try_advisory_lock')) return Promise.resolve([{ acquired: true }]);
      if (sql.includes('pg_advisory_unlock')) return Promise.resolve([{}]);
      return Promise.resolve([]);
    }),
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
        vaultPath: `secret/data/orgs/${ORG_ID}/ref-existing-id`,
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

    it('skips Vault write when only name is updated', async () => {
      const existingRef: SecretRef = {
        secretRefId: 'ref-existing-id',
        organizationId: ORG_ID,
        organization: undefined as any,
        name: 'old-name',
        kind: SecretKindENUM.API_KEY,
        vaultPath: `secret/data/orgs/${ORG_ID}/ref-existing-id`,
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

      expect(h.repos.secretRefRead.find).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG_ID }) }),
      );
      expect(h.repos.secretRefWrite.find).not.toHaveBeenCalled();
    });
  });
});
