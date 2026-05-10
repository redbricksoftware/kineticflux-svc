import { Repository } from 'typeorm';
import { SecretRef, SecretAccessLog } from '@kineticflux/shared-dto';
import {
  SecretAccessActionENUM,
  SecretAccessActorTypeENUM,
  SecretAccessSourceENUM,
} from '@kineticflux/shared-dto/dist/secrets/secretAccessLog.entity';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretRefMigrationState.enum';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { KDerivedCacheService } from './kDerivedCache.service';
import { MigrationSweeperService } from './migrationSweeper.service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRef(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: 'sr-1',
    organizationId: 'org-1',
    name: 'MY_SECRET',
    vaultPath: 'orgs/org-1/sr-1',
    migrationState: SecretRefMigrationStateENUM.MIGRATING,
    kekVersion: 2,
    wrappedDek: 'wrapped-dek-value',
    updatedAt: new Date(Date.now() - 5 * 60 * 1000), // 5 minutes ago — stale
    ...overrides,
  } as SecretRef;
}

function makeRepoMock<T>(): jest.Mocked<Repository<T>> {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  } as unknown as jest.Mocked<Repository<T>>;
}

function makeQueryBuilderMock(results: SecretRef[]) {
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(results),
  };
  return qb;
}

function makeVaultClientMock(): jest.Mocked<Pick<VaultClient, 'kvReadVersion' | 'kvRollback' | 'kvDestroyVersions'>> {
  return {
    kvReadVersion: jest.fn(),
    kvRollback: jest.fn(),
    kvDestroyVersions: jest.fn(),
  };
}

function makeKDerivedCacheMock(): jest.Mocked<Pick<KDerivedCacheService, 'getForKekVersion'>> {
  return {
    getForKekVersion: jest.fn(),
  };
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('MigrationSweeperService', () => {
  let secretRefRead: jest.Mocked<Repository<SecretRef>>;
  let secretRefWrite: jest.Mocked<Repository<SecretRef>>;
  let secretAccessLogWrite: jest.Mocked<Repository<SecretAccessLog>>;
  let vaultClient: ReturnType<typeof makeVaultClientMock>;
  let kDerivedCache: ReturnType<typeof makeKDerivedCacheMock>;
  let sweeper: MigrationSweeperService;

  beforeEach(() => {
    secretRefRead = makeRepoMock<SecretRef>();
    secretRefWrite = makeRepoMock<SecretRef>();
    secretAccessLogWrite = makeRepoMock<SecretAccessLog>();
    vaultClient = makeVaultClientMock();
    kDerivedCache = makeKDerivedCacheMock();

    sweeper = new MigrationSweeperService(
      secretRefRead as unknown as Repository<SecretRef>,
      secretRefWrite as unknown as Repository<SecretRef>,
      secretAccessLogWrite as unknown as Repository<SecretAccessLog>,
      kDerivedCache as unknown as KDerivedCacheService,
      vaultClient as unknown as VaultClient,
    );
  });

  // -------------------------------------------------------------------------
  // Case 1: WHERE clause — MIGRATING + updatedAt < cutoff
  // -------------------------------------------------------------------------

  it('queries the read replica for MIGRATING rows with updatedAt before the 2-minute cutoff', async () => {
    const qb = makeQueryBuilderMock([]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    await sweeper.sweep();

    expect(secretRefRead.createQueryBuilder).toHaveBeenCalledWith('ref');
    expect(qb.where).toHaveBeenCalledWith(
      'ref.migrationState = :state',
      { state: SecretRefMigrationStateENUM.MIGRATING },
    );
    expect(qb.andWhere).toHaveBeenCalledWith(
      expect.stringContaining('ref."updatedAt" < :cutoff'),
      expect.objectContaining({ cutoff: expect.any(Date) }),
    );

    // Verify the cutoff is approximately 2 minutes in the past
    const callArgs = qb.andWhere.mock.calls[0][1] as { cutoff: Date };
    const cutoffMs = callArgs.cutoff.getTime();
    const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
    // Allow 5-second tolerance for test execution time
    expect(Math.abs(cutoffMs - twoMinutesAgo)).toBeLessThan(5000);
  });

  // -------------------------------------------------------------------------
  // Case 2: K_derived cached → rollback Vault KV, set PHASE1, audit log
  // -------------------------------------------------------------------------

  it('rolls back Vault KV and sets PHASE1 when K_derived is cached', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    // K_derived IS cached for this org/version
    kDerivedCache.getForKekVersion.mockReturnValue(Buffer.from('k-derived-key'));

    // kvReadVersion returns current version 3 (migration wrote v2, previous is v1... or
    // migration wrote v3, rollback target is v2). Spec says rollback to prevVersion = latest - 1.
    vaultClient.kvReadVersion.mockResolvedValue({ value: 'current-ciphertext', version: 3 });
    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 } as any);
    secretAccessLogWrite.save.mockResolvedValue({} as any);

    await sweeper.sweep();

    // Vault read + rollback called correctly
    expect(vaultClient.kvReadVersion).toHaveBeenCalledWith(ref.vaultPath);
    expect(vaultClient.kvRollback).toHaveBeenCalledWith(ref.vaultPath, 2); // prevVersion = 3 - 1

    // DB row set to PHASE1 with cleared wrappedDek and kekVersion
    expect(secretRefWrite.update).toHaveBeenCalledWith(
      { secretRefId: ref.secretRefId },
      {
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      },
    );

    // Audit log written with MIGRATION_ROLLBACK, SYSTEM actor, succeeded=true
    expect(secretAccessLogWrite.save).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ref.organizationId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'migration-sweeper',
        action: SecretAccessActionENUM.MIGRATION_ROLLBACK,
        source: SecretAccessSourceENUM.SVC,
        secretRefId: ref.secretRefId,
        succeeded: true,
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Case 2b: version is already at 1 — no Vault rollback performed, still sets PHASE1
  // -------------------------------------------------------------------------

  it('skips Vault rollback when current version is 1 (nothing to roll back to)', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    kDerivedCache.getForKekVersion.mockReturnValue(Buffer.from('k-derived-key'));
    vaultClient.kvReadVersion.mockResolvedValue({ value: 'only-version', version: 1 });
    secretRefWrite.update.mockResolvedValue({ affected: 1 } as any);
    secretAccessLogWrite.save.mockResolvedValue({} as any);

    await sweeper.sweep();

    // kvRollback must NOT be called when prevVersion would be 0
    expect(vaultClient.kvRollback).not.toHaveBeenCalled();

    // But the DB row is still reset to PHASE1
    expect(secretRefWrite.update).toHaveBeenCalledWith(
      { secretRefId: ref.secretRefId },
      expect.objectContaining({
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: undefined,
        kekVersion: undefined,
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Case 3: K_derived NOT cached → skip, no writes
  // -------------------------------------------------------------------------

  it('skips a stuck ref when K_derived is not in the cache', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    // K_derived is NOT cached
    kDerivedCache.getForKekVersion.mockReturnValue(undefined);

    await sweeper.sweep();

    // No Vault calls, no DB writes
    expect(vaultClient.kvReadVersion).not.toHaveBeenCalled();
    expect(vaultClient.kvRollback).not.toHaveBeenCalled();
    expect(secretRefWrite.update).not.toHaveBeenCalled();
    expect(secretAccessLogWrite.save).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Case 4: PHASE2 cleanup retry — marked as follow-up
  // -------------------------------------------------------------------------

  it.todo('PHASE2 with retained KV v2 versions → calls destroy — implemented in follow-up');

  // -------------------------------------------------------------------------
  // Case 5: Multiple stuck refs — all processed
  // -------------------------------------------------------------------------

  it('processes all stuck MIGRATING refs in a single tick', async () => {
    const ref1 = makeRef({ secretRefId: 'sr-1', organizationId: 'org-1', vaultPath: 'orgs/org-1/sr-1' });
    const ref2 = makeRef({ secretRefId: 'sr-2', organizationId: 'org-2', vaultPath: 'orgs/org-2/sr-2' });
    const ref3 = makeRef({ secretRefId: 'sr-3', organizationId: 'org-3', vaultPath: 'orgs/org-3/sr-3' });

    const qb = makeQueryBuilderMock([ref1, ref2, ref3]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    // All orgs have K_derived cached
    kDerivedCache.getForKekVersion.mockReturnValue(Buffer.from('k-derived-key'));

    vaultClient.kvReadVersion.mockResolvedValue({ value: 'ciphertext', version: 2 });
    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 } as any);
    secretAccessLogWrite.save.mockResolvedValue({} as any);

    await sweeper.sweep();

    // All three refs processed
    expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(3);
    expect(vaultClient.kvRollback).toHaveBeenCalledTimes(3);
    expect(secretRefWrite.update).toHaveBeenCalledTimes(3);
    expect(secretAccessLogWrite.save).toHaveBeenCalledTimes(3);

    // Each update targets the correct secretRefId
    const updateCalls = secretRefWrite.update.mock.calls;
    const updatedIds = updateCalls.map((c) => (c[0] as { secretRefId: string }).secretRefId);
    expect(updatedIds).toEqual(expect.arrayContaining(['sr-1', 'sr-2', 'sr-3']));
  });

  // -------------------------------------------------------------------------
  // Case 6: Error during rollback — logged as failed audit row, continues to next ref
  // -------------------------------------------------------------------------

  it('writes a failed MIGRATION_ROLLBACK audit log when Vault rollback throws', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    kDerivedCache.getForKekVersion.mockReturnValue(Buffer.from('k-derived-key'));
    vaultClient.kvReadVersion.mockResolvedValue({ value: 'ciphertext', version: 2 });
    vaultClient.kvRollback.mockRejectedValue(new Error('Vault unavailable'));
    secretAccessLogWrite.save.mockResolvedValue({} as any);

    await sweeper.sweep();

    // DB update should NOT be called after failed rollback
    expect(secretRefWrite.update).not.toHaveBeenCalled();

    // Failure audit log written
    expect(secretAccessLogWrite.save).toHaveBeenCalledWith(
      expect.objectContaining({
        secretRefId: ref.secretRefId,
        action: SecretAccessActionENUM.MIGRATION_ROLLBACK,
        succeeded: false,
        errorReason: 'Vault unavailable',
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Case 7: Multiple refs — error in one does not prevent processing others
  // -------------------------------------------------------------------------

  it('continues processing subsequent refs after one fails', async () => {
    const ref1 = makeRef({ secretRefId: 'sr-1', vaultPath: 'orgs/org-1/sr-1' });
    const ref2 = makeRef({ secretRefId: 'sr-2', vaultPath: 'orgs/org-1/sr-2' });

    const qb = makeQueryBuilderMock([ref1, ref2]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb as any);

    kDerivedCache.getForKekVersion.mockReturnValue(Buffer.from('k-derived-key'));

    // First ref throws; second succeeds
    vaultClient.kvReadVersion
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ value: 'ciphertext', version: 2 });

    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 } as any);
    secretAccessLogWrite.save.mockResolvedValue({} as any);

    await sweeper.sweep();

    // Second ref still processed despite first failing
    expect(secretRefWrite.update).toHaveBeenCalledTimes(1);
    expect(secretRefWrite.update).toHaveBeenCalledWith(
      { secretRefId: 'sr-2' },
      expect.objectContaining({ migrationState: SecretRefMigrationStateENUM.PHASE1 }),
    );

    // Two audit log entries — one failed, one succeeded
    expect(secretAccessLogWrite.save).toHaveBeenCalledTimes(2);
  });
});
