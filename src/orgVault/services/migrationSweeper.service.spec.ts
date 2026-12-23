import { Repository } from 'typeorm';
import { SecretRef, SecretAccessLog } from '@kineticflux/shared-dto';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto/secrets/secretAccessLog.enum';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import type { SecretValuePurgeService } from '../../secretRefs/services/secretValuePurge.service.js';
import type { VaultHandoverService } from './vaultHandover.service.js';
import type { OldSecretPathService } from './oldSecretPath.service.js';
import type { KekRetirementService } from './kekRetirement.service.js';
import { VaultClient } from '../../secretRefs/services/vault.client.js';
import { ABANDON_AFTER_MS, COLD_RETRY_INTERVAL_MS, MigrationSweeperService } from './migrationSweeper.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The audit timestamps are an EMBEDDED StandardFields column group, so a stuck
 * row's age lives at `ref.standardFields.updatedDate` — not `ref.updatedAt`,
 * which the entity has never had. (An earlier fixture asserted the latter; it
 * type-checked only because the literal is cast to SecretRef, and nothing read
 * it until the retry budget did.)
 */
function stuckSince(at: Date | undefined): SecretRef['standardFields'] {
  return { updatedDate: at } as SecretRef['standardFields'];
}

function makeRef(overrides: Partial<SecretRef> = {}): SecretRef {
  return {
    secretRefId: 'sr-1',
    organizationId: 'org-1',
    name: 'MY_SECRET',
    vaultPath: 'orgs/org-1/sr-1',
    migrationState: SecretRefMigrationStateENUM.MIGRATING,
    kekVersion: 2,
    wrappedDek: 'wrapped-dek-value',
    standardFields: stuckSince(new Date(Date.now() - 5 * 60 * 1000)), // 5 minutes ago — stale
    ...overrides,
  } as SecretRef;
}

// Repo mocks are plain jest.Mock bags (one Mock per method we stub); cast to
// the real Repository<T> only at the constructor boundary. Typing each method
// as jest.Mock keeps `expect(repo.update)` off the unbound-method rule.
interface MockRepo {
  find: jest.Mock;
  findOne: jest.Mock;
  save: jest.Mock;
  update: jest.Mock;
  delete: jest.Mock;
  createQueryBuilder: jest.Mock;
}

// Read a single positional argument from a recorded mock call as `unknown`
// (narrowable) — replaces `mock.calls[i][j]` access that would otherwise be `any`.
function callArg(fn: jest.Mock, argIndex: number, callIndex = 0): unknown {
  const calls = fn.mock.calls as unknown[][];
  return calls[callIndex][argIndex];
}

function makeRepoMock(): MockRepo {
  return {
    find: jest.fn(),
    findOne: jest.fn(),
    save: jest.fn(),
    update: jest.fn(),
    delete: jest.fn(),
    createQueryBuilder: jest.fn(),
  };
}

interface MockQueryBuilder {
  comment: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  getMany: jest.Mock;
}

/** The rows of the last scans, which the sweeper reads again under a lock. */
let rows: SecretRef[] = [];

function makeQueryBuilderMock(results: SecretRef[]): MockQueryBuilder {
  rows.push(...results);
  return {
    comment: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(results),
  };
}

interface MockVaultClient {
  kvReadVersion: jest.Mock;
  kvRollback: jest.Mock;
  kvDestroyVersions: jest.Mock;
  kvReadCustomMetadata: jest.Mock;
}

function makeVaultClientMock(): MockVaultClient {
  return {
    kvReadVersion: jest.fn(),
    kvRollback: jest.fn(),
    kvDestroyVersions: jest.fn(),
    // Default: no recorded pre-migration version, so the sweeper compares the
    // last two versions.
    kvReadCustomMetadata: jest.fn().mockResolvedValue({}),
  };
}

const PLAINTEXT = 'plain';
/** What the old migration stored: nonce, ciphertext of the same length, tag. */
const ENCRYPTED = Buffer.alloc(12 + PLAINTEXT.length + 16, 7).toString('base64');
/** The answers of Vault for a path whose latest version is the encrypted form of the one before. */
const encryptedAt = (version: number) => (_path: string, asked?: number) => Promise.resolve(asked === undefined ? { value: ENCRYPTED, version } : { value: PLAINTEXT, version: asked });

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('MigrationSweeperService', () => {
  let secretRefRead: MockRepo;
  let secretRefWrite: MockRepo;
  let secretAccessLogWrite: MockRepo;
  let vaultClient: MockVaultClient;
  let leaderLock: { acquire: jest.Mock; release: jest.Mock };
  let handovers: { sweep: jest.Mock };
  let values: { sweep: jest.Mock };
  let keks: { sweep: jest.Mock };
  let sweeper: MigrationSweeperService;

  beforeEach(() => {
    rows = [];
    secretRefRead = makeRepoMock();
    secretRefWrite = makeRepoMock();
    secretAccessLogWrite = makeRepoMock();
    vaultClient = makeVaultClientMock();
    handovers = { sweep: jest.fn().mockResolvedValue(undefined) };
    values = { sweep: jest.fn().mockResolvedValue(undefined) };
    keks = { sweep: jest.fn().mockResolvedValue(undefined) };
    const em = {
      findOne: (_e: unknown, { where }: { where: Partial<SecretRef> }) => Promise.resolve(rows.find((r) => r.secretRefId === where.secretRefId && r.migrationState === where.migrationState && r.vaultPath === where.vaultPath) ?? null),
      update: (_e: unknown, ...args: unknown[]) => secretRefWrite.update(...args) as Promise<unknown>,
      save: (_e: unknown, row: unknown) => secretAccessLogWrite.save(row) as Promise<unknown>,
    };
    (secretRefWrite as unknown as { manager: unknown }).manager = { transaction: (work: (m: unknown) => Promise<unknown>) => work(em) };
    leaderLock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };

    sweeper = new MigrationSweeperService(
      secretRefRead as unknown as Repository<SecretRef>,
      secretRefWrite as unknown as Repository<SecretRef>,
      secretAccessLogWrite as unknown as Repository<SecretAccessLog>,
      vaultClient as unknown as VaultClient,
      leaderLock as unknown as RedisLeaderLockService,
      handovers as unknown as VaultHandoverService,
      values as unknown as SecretValuePurgeService,
      keks as unknown as KekRetirementService,
      { sweep: () => Promise.resolve() } as unknown as OldSecretPathService,
    );
  });

  // -------------------------------------------------------------------------
  // Case 1: WHERE clause — MIGRATING + updatedDate < cutoff
  // -------------------------------------------------------------------------

  it('queries the read replica for MIGRATING rows with updatedDate before the 2-minute cutoff', async () => {
    const qb = makeQueryBuilderMock([]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    await sweeper.sweep();

    expect(secretRefRead.createQueryBuilder).toHaveBeenCalledWith('ref');
    // The sweep is cross-org by design — must carry the @cross-org marker so
    // installMissingOrgFilterGuard doesn't throw when the dev guard is active.
    expect(qb.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
    expect(qb.where).toHaveBeenCalledWith('ref.migrationState = :state', { state: SecretRefMigrationStateENUM.MIGRATING });
    const anyDate: unknown = expect.any(Date);
    expect(qb.andWhere).toHaveBeenCalledWith(expect.stringContaining('ref."updatedDate" < :cutoff'), expect.objectContaining({ cutoff: anyDate }));

    // Verify the cutoff is approximately 2 minutes in the past
    const callArgs = callArg(qb.andWhere, 1) as { cutoff: Date };
    const cutoffMs = callArgs.cutoff.getTime();
    const twoMinutesAgo = Date.now() - 2 * 60 * 1000;
    // Allow 5-second tolerance for test execution time
    expect(Math.abs(cutoffMs - twoMinutesAgo)).toBeLessThan(5000);
  });

  // -------------------------------------------------------------------------
  // Case 2: stuck MIGRATING ref → rollback Vault KV, set PHASE1, audit log
  // (crypto-free: no K_derived required — SVC-BUG-315)
  // -------------------------------------------------------------------------

  it('rolls back Vault KV and sets PHASE1 for a stuck MIGRATING ref', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    vaultClient.kvReadVersion.mockImplementation(encryptedAt(3));
    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 });
    secretAccessLogWrite.save.mockResolvedValue({});

    await sweeper.sweep();

    // Vault read + rollback called correctly
    expect(vaultClient.kvReadVersion).toHaveBeenCalledWith(ref.vaultPath);
    expect(vaultClient.kvRollback).toHaveBeenCalledWith(ref.vaultPath, 2); // prevVersion = 3 - 1

    // DB row set to PHASE1 with wrappedDek and kekVersion explicitly NULLed via
    // the raw-SQL () => 'NULL' form. TypeORM's update() SKIPS undefined values
    // (no SET clause emitted), so `undefined` would silently leave the stale
    // MIGRATING-era values on the row — only the raw-SQL form actually clears
    // them (svc-22-F1). The predicate carries organizationId for org-scoping.
    expect(secretRefWrite.update).toHaveBeenCalledWith(
      { secretRefId: ref.secretRefId, organizationId: ref.organizationId },
      expect.objectContaining({
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        // Verify the raw-SQL NULL forms are used, not `undefined`.
        wrappedDek: expect.any(Function) as unknown,
        kekVersion: expect.any(Function) as unknown,
      }),
    );
    // Additionally verify the functions actually produce the NULL literal.
    const updateCall = secretRefWrite.update.mock.calls[0] as [unknown, { wrappedDek: () => string; kekVersion: () => string }];
    expect(updateCall[1].wrappedDek()).toBe('NULL');
    expect(updateCall[1].kekVersion()).toBe('NULL');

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
  // Case 2a: only the version that the migration itself wrote is undone. This
  // spec once asserted a rollback to a recorded version 4 from version 7, which
  // would replace the current value by an old one.
  // -------------------------------------------------------------------------

  it.each([
    ['the migration recorded the version before the latest', { kf_pre_migration_version: '2' }, encryptedAt(3), 2],
    ['it recorded the latest and died before it wrote', { kf_pre_migration_version: '3' }, () => Promise.resolve({ value: PLAINTEXT, version: 3 }), undefined],
    ['the path was rolled back or written since', { kf_pre_migration_version: '1' }, () => Promise.resolve({ value: PLAINTEXT, version: 3 }), undefined],
    ['nothing is recorded, and the latest is the encrypted form of the one before', {}, encryptedAt(3), 2],
    ['nothing is recorded, and the latest is another value', {}, () => Promise.resolve({ value: PLAINTEXT, version: 3 }), undefined],
  ])('%s', async (_, metadata, read, restored) => {
    const ref = makeRef();
    secretRefRead.createQueryBuilder.mockReturnValue(makeQueryBuilderMock([ref]));
    vaultClient.kvReadCustomMetadata.mockResolvedValue(metadata);
    vaultClient.kvReadVersion.mockImplementation(read);

    await sweeper.sweep();

    expect(vaultClient.kvRollback.mock.calls).toEqual(restored === undefined ? [] : [[ref.vaultPath, restored]]);
    expect(secretRefWrite.update).toHaveBeenCalledWith({ secretRefId: ref.secretRefId, organizationId: ref.organizationId }, expect.objectContaining({ migrationState: SecretRefMigrationStateENUM.PHASE1 }));
  });

  it('leaves a ref alone that got a new value or was deleted since the scan', async () => {
    secretRefRead.createQueryBuilder.mockReturnValue(makeQueryBuilderMock([makeRef()]));
    rows = [];

    await sweeper.sweep();

    expect(vaultClient.kvRollback).not.toHaveBeenCalled();
    expect(secretRefWrite.update).not.toHaveBeenCalled();
    expect(secretAccessLogWrite.save).not.toHaveBeenCalled();
  });

  it('also sweeps the values and the KEK versions that nothing uses', async () => {
    secretRefRead.createQueryBuilder.mockReturnValue(makeQueryBuilderMock([]));
    await sweeper.sweep();
    expect(handovers.sweep).toHaveBeenCalledTimes(1);
    expect(values.sweep).toHaveBeenCalledTimes(1);
    expect(keks.sweep).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Case 2b: version is already at 1 — no Vault rollback performed, still sets PHASE1
  // -------------------------------------------------------------------------

  it('skips Vault rollback when current version is 1 (nothing to roll back to)', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    vaultClient.kvReadVersion.mockResolvedValue({ value: 'only-version', version: 1 });
    secretRefWrite.update.mockResolvedValue({ affected: 1 });
    secretAccessLogWrite.save.mockResolvedValue({});

    await sweeper.sweep();

    // kvRollback must NOT be called when prevVersion would be 0
    expect(vaultClient.kvRollback).not.toHaveBeenCalled();

    // But the DB row is still reset to PHASE1 with wrappedDek/kekVersion cleared.
    // TypeORM skips `undefined` values in update(), so the fix uses raw-SQL functions
    // (svc-22-F1: () => 'NULL') which actually NULL the columns instead of skipping them.
    expect(secretRefWrite.update).toHaveBeenCalledWith(
      { secretRefId: ref.secretRefId, organizationId: ref.organizationId },
      expect.objectContaining({
        migrationState: SecretRefMigrationStateENUM.PHASE1,
        wrappedDek: expect.any(Function) as unknown,
        kekVersion: expect.any(Function) as unknown,
      }),
    );
    // Verify the raw-SQL functions evaluate to NULL so the columns are actually cleared.
    const updatePayload = (secretRefWrite.update.mock.calls[0] as [unknown, Record<string, unknown>])[1];
    expect(typeof updatePayload.wrappedDek).toBe('function');
    expect((updatePayload.wrappedDek as () => string)()).toBe('NULL');
    expect((updatePayload.kekVersion as () => string)()).toBe('NULL');
  });

  // -------------------------------------------------------------------------
  // Case 3 (SVC-BUG-315): the rollback is crypto-free — it proceeds WITHOUT any
  // cached K_derived. Exercises the exact previously-wedged shape: a MIGRATING
  // row (kekVersion NULL) in an org that has since rotated. The old code probed
  // getForKekVersion(org, ref.kekVersion ?? 1) → version 1, which in a rotated
  // org is never cached, so the ref stayed MIGRATING forever and resolve() 503'd.
  // -------------------------------------------------------------------------

  it('rolls back a stuck MIGRATING ref with kekVersion NULL (rotated org) without any cached K_derived', async () => {
    // A real mid-migration row: kekVersion is only stamped at the PHASE2 commit,
    // so a MIGRATING row has it NULL. The org rotated long ago (current version > 1).
    const ref = makeRef({ kekVersion: null as unknown as number, wrappedDek: null as unknown as string });
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    vaultClient.kvReadVersion.mockImplementation(encryptedAt(3));
    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 });
    secretAccessLogWrite.save.mockResolvedValue({});

    await sweeper.sweep();

    // The rollback runs — it needs no key material.
    expect(vaultClient.kvRollback).toHaveBeenCalledWith(ref.vaultPath, 2); // prevVersion = 3 - 1
    expect(secretRefWrite.update).toHaveBeenCalledWith({ secretRefId: ref.secretRefId, organizationId: ref.organizationId }, expect.objectContaining({ migrationState: SecretRefMigrationStateENUM.PHASE1 }));
    expect(secretAccessLogWrite.save).toHaveBeenCalledWith(
      expect.objectContaining({
        action: SecretAccessActionENUM.MIGRATION_ROLLBACK,
        secretRefId: ref.secretRefId,
        succeeded: true,
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Case 4: PHASE2 pending-destroy retry (spec §8.5 step 3) — SVC-TEST-005
  // -------------------------------------------------------------------------

  describe('PHASE2 pending-destroy retry', () => {
    function makePendingRef(overrides: Partial<SecretRef> = {}): SecretRef {
      return makeRef({
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        pendingKvDestroyVersion: 3,
        ...overrides,
      });
    }

    // The sweeper issues two read queries per tick: first the MIGRATING
    // rollback scan, then the PHASE2 pending-destroy scan.
    function mockSweepQueries(migrating: SecretRef[], pending: SecretRef[]): { qbMigrating: MockQueryBuilder; qbPending: MockQueryBuilder } {
      const qbMigrating = makeQueryBuilderMock(migrating);
      const qbPending = makeQueryBuilderMock(pending);
      secretRefRead.createQueryBuilder.mockReturnValueOnce(qbMigrating).mockReturnValueOnce(qbPending);
      return { qbMigrating, qbPending };
    }

    it('queries PHASE2 refs with a pending destroy version older than the cutoff', async () => {
      const { qbPending } = mockSweepQueries([], []);

      await sweeper.sweep();

      // Cross-org by design — must carry the @cross-org marker so the dev
      // missing-org-filter guard doesn't throw.
      expect(qbPending.comment).toHaveBeenCalledWith(expect.stringContaining('@cross-org:'));
      expect(qbPending.where).toHaveBeenCalledWith('ref.migrationState = :state', { state: SecretRefMigrationStateENUM.PHASE2 });
      expect(qbPending.andWhere).toHaveBeenCalledWith('ref."pendingKvDestroyVersion" IS NOT NULL');
      const anyDate: unknown = expect.any(Date);
      expect(qbPending.andWhere).toHaveBeenCalledWith(expect.stringContaining('ref."updatedDate" < :cutoff'), expect.objectContaining({ cutoff: anyDate }));
    });

    it('destroys the retained plaintext version, clears the marker, and writes a MIGRATION_DESTROY audit row', async () => {
      const ref = makePendingRef();
      mockSweepQueries([], [ref]);
      vaultClient.kvDestroyVersions.mockResolvedValue(undefined);
      secretRefWrite.update.mockResolvedValue({ affected: 1 });
      secretAccessLogWrite.save.mockResolvedValue({});

      await sweeper.sweep();

      expect(vaultClient.kvDestroyVersions).toHaveBeenCalledWith(ref.vaultPath, [1, 2, 3]);

      // Marker cleared via the raw-SQL NULL form (TypeORM update() skips
      // `undefined` — svc-22-F1), org-scoped predicate.
      expect(secretRefWrite.update).toHaveBeenCalledWith({ secretRefId: ref.secretRefId, organizationId: ref.organizationId }, expect.objectContaining({ pendingKvDestroyVersion: expect.any(Function) as unknown }));
      const updatePayload = (secretRefWrite.update.mock.calls[0] as [unknown, { pendingKvDestroyVersion: () => string }])[1];
      expect(updatePayload.pendingKvDestroyVersion()).toBe('NULL');

      expect(secretAccessLogWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: ref.organizationId,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: 'migration-sweeper',
          action: SecretAccessActionENUM.MIGRATION_DESTROY,
          source: SecretAccessSourceENUM.SVC,
          secretRefId: ref.secretRefId,
          succeeded: true,
        }),
      );
    });

    it('runs the destroy retry (a pure Vault metadata op, no key material)', async () => {
      const ref = makePendingRef();
      mockSweepQueries([], [ref]);
      vaultClient.kvDestroyVersions.mockResolvedValue(undefined);
      secretRefWrite.update.mockResolvedValue({ affected: 1 });
      secretAccessLogWrite.save.mockResolvedValue({});

      await sweeper.sweep();

      expect(vaultClient.kvDestroyVersions).toHaveBeenCalledWith(ref.vaultPath, [1, 2, 3]);
      expect(secretRefWrite.update).toHaveBeenCalledTimes(1);
    });

    it('keeps the marker and writes a failed MIGRATION_DESTROY audit row when the Vault destroy throws', async () => {
      const ref = makePendingRef();
      mockSweepQueries([], [ref]);
      vaultClient.kvDestroyVersions.mockRejectedValue(new Error('Vault unavailable'));
      secretAccessLogWrite.save.mockResolvedValue({});

      await sweeper.sweep();

      // Marker NOT cleared — the sweeper retries on the next tick.
      expect(secretRefWrite.update).not.toHaveBeenCalled();

      expect(secretAccessLogWrite.save).toHaveBeenCalledWith(
        expect.objectContaining({
          secretRefId: ref.secretRefId,
          action: SecretAccessActionENUM.MIGRATION_DESTROY,
          succeeded: false,
          errorReason: 'Vault unavailable',
        }),
      );
    });

    it('continues to the next pending ref after one fails', async () => {
      const ref1 = makePendingRef({ secretRefId: 'sr-1', vaultPath: 'orgs/org-1/sr-1', pendingKvDestroyVersion: 2 });
      const ref2 = makePendingRef({ secretRefId: 'sr-2', vaultPath: 'orgs/org-1/sr-2', pendingKvDestroyVersion: 5 });
      mockSweepQueries([], [ref1, ref2]);

      vaultClient.kvDestroyVersions.mockRejectedValueOnce(new Error('network error')).mockResolvedValueOnce(undefined);
      secretRefWrite.update.mockResolvedValue({ affected: 1 });
      secretAccessLogWrite.save.mockResolvedValue({});

      await sweeper.sweep();

      expect(vaultClient.kvDestroyVersions).toHaveBeenCalledWith(ref2.vaultPath, [1, 2, 3, 4, 5]);
      expect(secretRefWrite.update).toHaveBeenCalledTimes(1);
      expect(secretRefWrite.update).toHaveBeenCalledWith({ secretRefId: 'sr-2', organizationId: ref2.organizationId }, expect.objectContaining({ pendingKvDestroyVersion: expect.any(Function) as unknown }));

      // Two audit rows — one failed, one succeeded.
      expect(secretAccessLogWrite.save).toHaveBeenCalledTimes(2);
    });

    it('defensively skips rows without a pending version', async () => {
      // Should never match the query in production (IS NOT NULL predicate),
      // but the loop must not destroy anything on a null/undefined version.
      const ref = makePendingRef({ pendingKvDestroyVersion: null });
      mockSweepQueries([], [ref]);

      await sweeper.sweep();

      expect(vaultClient.kvDestroyVersions).not.toHaveBeenCalled();
      expect(secretRefWrite.update).not.toHaveBeenCalled();
      expect(secretAccessLogWrite.save).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // Case 5: Multiple stuck refs — all processed
  // -------------------------------------------------------------------------

  it('processes all stuck MIGRATING refs in a single tick', async () => {
    const ref1 = makeRef({ secretRefId: 'sr-1', organizationId: 'org-1', vaultPath: 'orgs/org-1/sr-1' });
    const ref2 = makeRef({ secretRefId: 'sr-2', organizationId: 'org-2', vaultPath: 'orgs/org-2/sr-2' });
    const ref3 = makeRef({ secretRefId: 'sr-3', organizationId: 'org-3', vaultPath: 'orgs/org-3/sr-3' });

    const qb = makeQueryBuilderMock([ref1, ref2, ref3]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    vaultClient.kvReadVersion.mockImplementation(encryptedAt(2));
    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 });
    secretAccessLogWrite.save.mockResolvedValue({});

    await sweeper.sweep();

    // All three refs processed
    expect(vaultClient.kvRollback).toHaveBeenCalledTimes(3);
    expect(secretRefWrite.update).toHaveBeenCalledTimes(3);
    expect(secretAccessLogWrite.save).toHaveBeenCalledTimes(3);

    // Each update targets the correct secretRefId
    const updateCalls = secretRefWrite.update.mock.calls as unknown[][];
    const updatedIds = updateCalls.map((c) => (c[0] as { secretRefId: string }).secretRefId);
    expect(updatedIds).toEqual(expect.arrayContaining(['sr-1', 'sr-2', 'sr-3']));
  });

  // -------------------------------------------------------------------------
  // Case 6: Error during rollback — logged as failed audit row, continues to next ref
  // -------------------------------------------------------------------------

  it('writes a failed MIGRATION_ROLLBACK audit log when Vault rollback throws', async () => {
    const ref = makeRef();
    const qb = makeQueryBuilderMock([ref]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    vaultClient.kvReadVersion.mockImplementation(encryptedAt(2));
    vaultClient.kvRollback.mockRejectedValue(new Error('Vault unavailable'));
    secretAccessLogWrite.save.mockResolvedValue({});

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
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    // First ref throws; second succeeds
    vaultClient.kvReadVersion.mockImplementation(encryptedAt(2)).mockRejectedValueOnce(new Error('network error'));

    vaultClient.kvRollback.mockResolvedValue(undefined);
    secretRefWrite.update.mockResolvedValue({ affected: 1 });
    secretAccessLogWrite.save.mockResolvedValue({});

    await sweeper.sweep();

    // Second ref still processed despite first failing (org-scoped predicate).
    expect(secretRefWrite.update).toHaveBeenCalledTimes(1);
    expect(secretRefWrite.update).toHaveBeenCalledWith({ secretRefId: 'sr-2', organizationId: ref2.organizationId }, expect.objectContaining({ migrationState: SecretRefMigrationStateENUM.PHASE1 }));

    // Two audit log entries — one failed, one succeeded
    expect(secretAccessLogWrite.save).toHaveBeenCalledTimes(2);
  });

  // -------------------------------------------------------------------------
  // Case 8: Leader lock — only the winning replica runs the sweep
  // -------------------------------------------------------------------------

  it('skips the sweep entirely when the leader lock is not acquired', async () => {
    leaderLock.acquire.mockResolvedValue(false);

    await sweeper.sweep();

    expect(secretRefRead.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('releases the leader lock after a successful sweep', async () => {
    const qb = makeQueryBuilderMock([]);
    secretRefRead.createQueryBuilder.mockReturnValue(qb);

    await sweeper.sweep();

    expect(leaderLock.release).toHaveBeenCalledWith('cron:orgvault-migration-sweeper');
  });

  it('releases the leader lock even when the sweep throws', async () => {
    secretRefRead.createQueryBuilder.mockImplementation(() => {
      throw new Error('db down');
    });

    await expect(sweeper.sweep()).rejects.toThrow('db down');

    expect(leaderLock.release).toHaveBeenCalledWith('cron:orgvault-migration-sweeper');
  });

  // -------------------------------------------------------------------------
  // Bounded retry budget (RW-SVC)
  //
  // Both sweep loops only write on SUCCESS, so a row that keeps failing keeps
  // the updatedDate it got stuck with — row age IS the per-row attempt counter.
  // Past ABANDON_AFTER_MS a row drops from the every-tick cadence to the
  // COLD_RETRY_INTERVAL_MS cadence and is reported once for an operator.
  //
  // Time is advanced by stubbing Date.now (the service reads it once per sweep);
  // `new Date(<number>)` for the cutoff and the fixture timestamps are unaffected.
  // -------------------------------------------------------------------------

  describe('bounded retry budget', () => {
    let nowMs: number;
    let nowSpy: jest.SpyInstance<number, []>;

    beforeEach(() => {
      nowMs = Date.now();
      nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => nowMs);
      // Every rollback attempt fails, exactly as it would during a Vault outage:
      // the row keeps its updatedDate and comes back on the next tick.
      vaultClient.kvReadVersion.mockRejectedValue(new Error('Vault unavailable'));
      secretAccessLogWrite.save.mockResolvedValue({});
    });

    afterEach(() => {
      nowSpy.mockRestore();
    });

    /** Arm the read repo so the rollback query returns `rollback` and the destroy query `destroy`. */
    function armQueries(rollback: SecretRef[], destroy: SecretRef[] = []): void {
      let call = 0;
      secretRefRead.createQueryBuilder.mockImplementation(() => makeQueryBuilderMock(call++ % 2 === 0 ? rollback : destroy));
    }

    it('keeps retrying a stuck ref every tick while it is inside the budget', async () => {
      // One minute inside the budget — still hot after three ticks.
      const ref = makeRef({ standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS - 60_000))) });
      armQueries([ref]);

      await sweeper.sweep();
      await sweeper.sweep();
      await sweeper.sweep();

      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(3);
    });

    it('keeps a ref with no updatedDate on the full cadence rather than freezing it', async () => {
      // Negative control for the vacuous-gate failure mode: `updatedDate` is
      // optional on StandardFields, and reading a field the entity does not have
      // yields undefined → NaN → "older than the budget" under a naive compare,
      // silently parking EVERY row on the slow cadence. Missing age must mean
      // "keep trying", never "give up".
      const ref = makeRef({ standardFields: stuckSince(undefined) });
      armQueries([ref]);

      await sweeper.sweep();
      nowMs += 5 * 60 * 1000;
      await sweeper.sweep();

      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(2);
    });

    it('drops a past-budget ref to the slow cadence instead of retrying it every tick', async () => {
      const ref = makeRef({ standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS + 60_000))) });
      armQueries([ref]);

      // First tick after the budget is exhausted still attempts once...
      await sweeper.sweep();
      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(1);

      // ...and the next several ticks do not touch Vault at all.
      for (let i = 0; i < 5; i++) {
        nowMs += 5 * 60 * 1000;
        await sweeper.sweep();
      }
      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(1);
      // No attempt means no failure audit row either — the outage stops writing
      // one row per ref per tick into secret_access_logs.
      expect(secretAccessLogWrite.save).toHaveBeenCalledTimes(1);
    });

    it('retries a past-budget ref again once the cold interval has elapsed', async () => {
      const ref = makeRef({ standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS + 60_000))) });
      armQueries([ref]);

      await sweeper.sweep();
      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(1);

      nowMs += COLD_RETRY_INTERVAL_MS - 1000;
      await sweeper.sweep();
      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(1);

      nowMs += 2000; // now past the cold interval
      await sweeper.sweep();
      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(2);
    });

    it('reports a past-budget ref to the operator exactly once, not once per tick', async () => {
      const ref = makeRef({ standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS + 60_000))) });
      armQueries([ref]);
      const errorSpy = jest.spyOn(sweeper['logger'], 'error').mockImplementation(() => undefined);

      for (let i = 0; i < 4; i++) {
        nowMs += 5 * 60 * 1000;
        await sweeper.sweep();
      }

      const budgetErrors = errorSpy.mock.calls.filter((c) => String(c[0]).includes('retry budget exhausted'));
      expect(budgetErrors).toHaveLength(1);
      expect(String(budgetErrors[0][0])).toContain(ref.secretRefId);
      errorSpy.mockRestore();
    });

    it('re-reports a ref that recovers and then gets stuck again', async () => {
      const ref = makeRef({ standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS + 60_000))) });
      const errorSpy = jest.spyOn(sweeper['logger'], 'error').mockImplementation(() => undefined);

      armQueries([ref]);
      await sweeper.sweep();

      // Ref recovered: the query no longer returns it, so its bookkeeping must
      // be pruned rather than suppressing the alert forever.
      armQueries([]);
      nowMs += 5 * 60 * 1000;
      await sweeper.sweep();

      armQueries([ref]);
      nowMs += 5 * 60 * 1000;
      await sweeper.sweep();

      const budgetErrors = errorSpy.mock.calls.filter((c) => String(c[0]).includes('retry budget exhausted'));
      expect(budgetErrors).toHaveLength(2);
      // Pruning also cleared the cold-cadence timestamp, so it is attempted again.
      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(2);
      errorSpy.mockRestore();
    });

    it('applies the same budget to the pending-plaintext-destroy loop', async () => {
      const pendingRef = makeRef({
        secretRefId: 'sr-destroy',
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        pendingKvDestroyVersion: 4,
        standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS + 60_000))),
      });
      armQueries([], [pendingRef]);
      vaultClient.kvDestroyVersions.mockRejectedValue(new Error('Vault unavailable'));

      await sweeper.sweep();
      expect(vaultClient.kvDestroyVersions).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 3; i++) {
        nowMs += 5 * 60 * 1000;
        await sweeper.sweep();
      }
      expect(vaultClient.kvDestroyVersions).toHaveBeenCalledTimes(1);
    });

    it('budgets the two loops independently — a cold rollback ref does not mute a hot destroy ref', async () => {
      const coldRollback = makeRef({ secretRefId: 'sr-cold', standardFields: stuckSince(new Date(nowMs - (ABANDON_AFTER_MS + 60_000))) });
      const hotDestroy = makeRef({
        secretRefId: 'sr-cold', // deliberately the SAME id: the key must be loop-scoped
        migrationState: SecretRefMigrationStateENUM.PHASE2,
        pendingKvDestroyVersion: 4,
        standardFields: stuckSince(new Date(nowMs - 5 * 60 * 1000)),
      });
      armQueries([coldRollback], [hotDestroy]);
      vaultClient.kvDestroyVersions.mockRejectedValue(new Error('Vault unavailable'));

      await sweeper.sweep();
      nowMs += 5 * 60 * 1000;
      await sweeper.sweep();

      expect(vaultClient.kvReadVersion).toHaveBeenCalledTimes(1); // cold: deferred
      expect(vaultClient.kvDestroyVersions).toHaveBeenCalledTimes(2); // hot: every tick
    });
  });
});
