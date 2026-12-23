import { Test, TestingModule } from '@nestjs/testing';
import { DataSource, QueryRunner } from 'typeorm';
import { PartitionArchivalService } from './partitionArchival.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

describe('PartitionArchivalService', () => {
  let service: PartitionArchivalService;
  let mockQueryRunner: jest.Mocked<Pick<QueryRunner, 'connect' | 'release' | 'query' | 'startTransaction' | 'commitTransaction' | 'rollbackTransaction'>>;
  let mockDataSource: jest.Mocked<Pick<DataSource, 'createQueryRunner'>>;
  const mockRedis = { set: jest.fn() };
  let mockLeaderLock: jest.Mocked<Pick<RedisLeaderLockService, 'acquire'>>;

  // Fixed "now" so tests are deterministic. Using 2026-05-01 with 6-month retention,
  // cutoff = 2025-11-01. Partitions for 2025-10 and earlier should be archived.
  //
  // SVC-BUG-207 regression guard: `now` is deliberately set to 02:00 (NOT midnight).
  // The cron fires at 02:00, and the old code kept that 02:00 wall-clock on `cutoff`
  // while partition dates are local midnight — so the boundary-month partition was
  // 2h younger than the cutoff and got DROPped one month early. A midnight FAKE_NOW
  // masked this skew entirely; the 02:00 value makes the boundary-kept assertions
  // below fail against the buggy cutoff arithmetic.
  const FAKE_NOW = new Date(2026, 4, 1, 2, 0, 0); // May 1 2026, 02:00 local

  beforeEach(async () => {
    mockQueryRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
      startTransaction: jest.fn().mockResolvedValue(undefined),
      commitTransaction: jest.fn().mockResolvedValue(undefined),
      rollbackTransaction: jest.fn().mockResolvedValue(undefined),
    };

    mockDataSource = {
      createQueryRunner: jest.fn().mockReturnValue(mockQueryRunner),
    };

    mockLeaderLock = {
      acquire: jest.fn().mockResolvedValue(true),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PartitionArchivalService,
        { provide: DataSource, useValue: mockDataSource },
        { provide: RedisLeaderLockService, useValue: mockLeaderLock },
        { provide: SHARED_REDIS_CLIENT, useValue: mockRedis },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();

    service = module.get<PartitionArchivalService>(PartitionArchivalService);

    // Pin Date to a known value so cutoff arithmetic is stable
    jest.useFakeTimers();
    jest.setSystemTime(FAKE_NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    delete process.env.PARTITION_RETENTION_MONTHS;
  });

  function buildPartitionRows(names: string[]): { partition_name: string }[] {
    return names.map((n) => ({ partition_name: n }));
  }

  /**
   * mock qr.query so the pg_inherits SELECT returns the given rows for every
   * parent table, and ALTER/DROP calls succeed (return []).
   */
  function mockPartitionsForAllTables(names: string[]): void {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      if (sql.trim().startsWith('SELECT inhrelid')) {
        return Promise.resolve(buildPartitionRows(names));
      }
      return Promise.resolve([]);
    });
  }

  it('keeps a partition of run_artifacts as long as a file in S3 depends on it (svc-936-02)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      if (sql.includes('"destinationKind"'))
        return Promise.resolve(sql.includes('"run_artifacts_y2025m09"') ? [{ organizationId: 'o', connectorInstanceId: 'c', bucket: 'b', endpoint: null, unreachable: false, files: 1, stuck: 0, bucketKeys: ['k'] }] : []);
      return Promise.resolve(sql.trim().startsWith('SELECT inhrelid') ? buildPartitionRows(['run_artifacts_y2025m09', 'run_artifacts_y2025m10']) : []);
    });
    await service.archiveOldPartitions();
    const ddl = mockQueryRunner.query.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('"run_artifacts" DETACH'));
    expect(ddl).toEqual(['ALTER TABLE "run_artifacts" DETACH PARTITION "run_artifacts_y2025m10"']);
  });

  // ── 0. leader-lock guard ──────────────────────────────────────────────────────

  it('skips archival when leader lock is not acquired', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(false);
    mockPartitionsForAllTables(['flow_runs_y2025m10']);
    await service.archiveOldPartitions();
    // QueryRunner should not be created when the lock is not held.
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('skips archival (safe) when leader lock acquire rejects (Redis down)', async () => {
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('connection refused'));
    mockPartitionsForAllTables(['flow_runs_y2025m10']);
    await service.archiveOldPartitions();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  // ── 1. partitions older than retention are detached and dropped ──────────────

  it('detaches and drops partitions older than retention', async () => {
    // 2025-10-01 < cutoff (2025-11-01) → should be archived
    const oldName = 'flow_runs_y2025m10';
    mockPartitionsForAllTables([oldName]);

    await service.archiveOldPartitions();

    // Three parent tables × 1 old partition each → 3 transactions started
    expect(mockQueryRunner.startTransaction).toHaveBeenCalledTimes(3);
    expect(mockQueryRunner.commitTransaction).toHaveBeenCalledTimes(3);

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(3); // one per table

    // Confirm DETACH precedes DROP
    const detachCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('ALTER TABLE'));
    expect(detachCalls.length).toBe(3);

    // Each DETACH call mentions the partition name
    detachCalls.forEach(([sql]) => {
      expect(sql).toContain(oldName);
    });

    // R-0.5: the partition identifier is double-quoted in both DETACH and DROP.
    detachCalls.forEach(([sql]) => {
      expect(sql).toContain(`DETACH PARTITION "${oldName}"`);
    });
    dropCalls.forEach(([sql]) => {
      expect(sql).toContain(`DROP TABLE "${oldName}"`);
    });
  });

  // ── SVC-PERF-055: DETACH sets a bounded lock_timeout inside its txn ──────────
  it('sets a bounded lock_timeout before DETACH so it cannot block run traffic (PERF-055)', async () => {
    mockPartitionsForAllTables(['flow_runs_y2025m10']);

    await service.archiveOldPartitions();

    const calls: string[] = mockQueryRunner.query.mock.calls.map(([sql]) => sql);
    const timeoutCalls = calls.filter((sql) => /SET LOCAL lock_timeout/i.test(sql));
    // one per archived partition (3 tables × 1 partition)
    expect(timeoutCalls.length).toBe(3);
    timeoutCalls.forEach((sql) => expect(sql).toMatch(/lock_timeout = '\d+s'/));

    // and it is issued BEFORE the DETACH within the transaction
    const firstTimeoutIdx = calls.findIndex((sql) => /SET LOCAL lock_timeout/i.test(sql));
    const firstDetachIdx = calls.findIndex((sql) => sql.startsWith('ALTER TABLE'));
    expect(firstTimeoutIdx).toBeGreaterThanOrEqual(0);
    expect(firstTimeoutIdx).toBeLessThan(firstDetachIdx);
  });

  // ── 2. partitions within retention are kept ──────────────────────────────────

  it('keeps partitions within the retention window', async () => {
    // 2025-11-01 === cutoff → should NOT be archived (partDate >= cutoff)
    const atCutoff = 'flow_runs_y2025m11';
    // 2026-01-01 > cutoff → definitely kept
    const recentName = 'flow_runs_y2026m01';
    mockPartitionsForAllTables([atCutoff, recentName]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
  });

  // ── SVC-BUG-207: boundary month (age === retention) MUST be kept ──────────────
  // With `now` at 02:00 and 6-month retention, the cutoff is 2025-11-01. The
  // 2025-11 partition is exactly `retentionMonths` old and must be KEPT. Against
  // the pre-fix cutoff arithmetic (which retained the 02:00 wall-clock) 2025-11's
  // local-midnight partDate compared as < cutoff and was DROPped a month early.
  it('keeps the boundary-month partition whose age equals the retention window (BUG-207)', async () => {
    const boundaryMonth = 'flow_runs_y2025m11'; // exactly 6 months before May 2026
    mockPartitionsForAllTables([boundaryMonth]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
    const detachCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('ALTER TABLE'));
    expect(detachCalls.length).toBe(0);
  });

  // The month immediately before the boundary IS older than retention and must
  // still be archived — proves the fix keeps the boundary without over-retaining.
  it('still archives the month immediately older than the retention boundary (BUG-207)', async () => {
    const justPastBoundary = 'flow_runs_y2025m10'; // 7 months before May 2026 → drop
    mockPartitionsForAllTables([justPastBoundary]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(3); // one per parent table
  });

  // ── 3. default partitions are skipped ────────────────────────────────────────

  it('skips default partitions', async () => {
    const defaultPartition = 'flow_runs_default';
    mockPartitionsForAllTables([defaultPartition]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
  });

  // ── 4. partitions with non-matching names are skipped ────────────────────────

  it('skips partitions whose names do not match the expected pattern', async () => {
    const badName = 'flow_runs_legacy_backup';
    mockPartitionsForAllTables([badName]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
  });

  // ── 5. queryRunner is released in the finally block ─────────────────────────

  it('releases the queryRunner even when a partition DETACH fails', async () => {
    // Simulate DETACH failing — the per-partition try/catch must log and continue;
    // the outer finally must still release the queryRunner.
    mockQueryRunner.query.mockImplementation((sql: string) => {
      if (sql.trim().startsWith('SELECT inhrelid')) {
        return Promise.resolve(buildPartitionRows(['flow_runs_y2025m10']));
      }
      if (sql.startsWith('ALTER TABLE')) {
        return Promise.reject(new Error('detach failed'));
      }
      return Promise.resolve([]);
    });

    // With per-partition try/catch the outer archiveOldPartitions() no longer
    // re-throws — it swallows per-partition errors and continues.
    await service.archiveOldPartitions();
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
    expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalledTimes(3); // one per table
  });

  // svc-945-01: a lock that is not free for a day is no reason for an alert.
  it.each([
    [6, []],
    [9, ['flow_runs_y2025m10']],
  ])('reports a partition that it could not drop as overdue after a week: on day %i of the month', async (day, overdue) => {
    jest.setSystemTime(new Date(2026, 4, day, 2, 0, 0));
    mockQueryRunner.query.mockImplementation((sql: string, params?: unknown) => {
      if (sql.trim().startsWith('SELECT inhrelid')) return Promise.resolve((params as unknown[] | undefined)?.[0] === '"flow_runs"' ? buildPartitionRows(['flow_runs_y2025m10']) : []);
      return sql.includes('DETACH') ? Promise.reject(new Error('lock timeout')) : Promise.resolve([]);
    });

    await service.archiveOldPartitions();

    const [, stored] = mockRedis.set.mock.calls.at(-1) as [string, string];
    expect((JSON.parse(stored) as { overdue: string[] }).overdue).toEqual(overdue);
  });

  it('releases the queryRunner on successful run', async () => {
    mockPartitionsForAllTables([]);

    await service.archiveOldPartitions();

    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  // ── 6. transaction per partition ensures atomic DETACH + DROP ─────────────────

  it('rolls back the per-partition transaction when DROP fails after DETACH', async () => {
    let detachCalled = false;
    mockQueryRunner.query.mockImplementation((sql: string) => {
      if (sql.trim().startsWith('SELECT inhrelid')) return Promise.resolve(buildPartitionRows(['flow_runs_y2025m10']));
      if (sql.startsWith('ALTER TABLE')) {
        detachCalled = true;
        return Promise.resolve([]);
      }
      if (sql.startsWith('DROP TABLE') && detachCalled) {
        detachCalled = false;
        return Promise.reject(new Error('drop failed'));
      }
      return Promise.resolve([]);
    });

    await service.archiveOldPartitions(); // must not throw — per-partition catch
    expect(mockQueryRunner.rollbackTransaction).toHaveBeenCalled();
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  // ── SVC-BUG-208: fail CLOSED on a malformed PARTITION_RETENTION_MONTHS ────────
  // A NaN/0 retention made `partDate >= cutoff` false for every partition and
  // DROPped all three tables incl. the live month. Construction must throw on a bad
  // operator-set value instead of running destructive DDL with a silently-wrong one.

  async function buildService(): Promise<PartitionArchivalService> {
    const mod: TestingModule = await Test.createTestingModule({
      providers: [
        PartitionArchivalService,
        { provide: DataSource, useValue: mockDataSource },
        { provide: RedisLeaderLockService, useValue: mockLeaderLock },
        { provide: SHARED_REDIS_CLIENT, useValue: mockRedis },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    return mod.get<PartitionArchivalService>(PartitionArchivalService);
  }

  it.each(['6 months', '', '0', '-1', '6.5'])('throws at construction on PARTITION_RETENTION_MONTHS=%p (BUG-208)', async (bad) => {
    process.env.PARTITION_RETENTION_MONTHS = bad;
    await expect(buildService()).rejects.toThrow(/PARTITION_RETENTION_MONTHS/);
  });

  it('constructs with a clean integer PARTITION_RETENTION_MONTHS (BUG-208)', async () => {
    process.env.PARTITION_RETENTION_MONTHS = '3';
    await expect(buildService()).resolves.toBeInstanceOf(PartitionArchivalService);
  });

  it('constructs with PARTITION_RETENTION_MONTHS unset (falls back to default 6) (BUG-208)', async () => {
    delete process.env.PARTITION_RETENTION_MONTHS;
    await expect(buildService()).resolves.toBeInstanceOf(PartitionArchivalService);
  });

  // ── 7. respects PARTITION_RETENTION_MONTHS env override ──────────────────────

  it('respects PARTITION_RETENTION_MONTHS env variable', async () => {
    // Recreate service with a 1-month retention
    process.env.PARTITION_RETENTION_MONTHS = '1';
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PartitionArchivalService,
        { provide: DataSource, useValue: mockDataSource },
        { provide: RedisLeaderLockService, useValue: mockLeaderLock },
        { provide: SHARED_REDIS_CLIENT, useValue: mockRedis },
        { provide: KFEventEmitterV2, useValue: { emit: jest.fn() } },
      ],
    }).compile();
    const svcWith1Month = module.get<PartitionArchivalService>(PartitionArchivalService);

    // 2026-04-01 < cutoff (2026-04-01 with 1-month retention from 2026-05-01)
    // Actually cutoff = 2026-04-01, so 2026-03 < cutoff → archived; 2026-04 === cutoff → kept
    const oldName = 'flow_runs_y2026m03';
    const keptName = 'flow_runs_y2026m04';
    mockQueryRunner.query.mockImplementation((sql: string) => {
      if (sql.trim().startsWith('SELECT inhrelid')) {
        return Promise.resolve(buildPartitionRows([oldName, keptName]));
      }
      return Promise.resolve([]);
    });

    await svcWith1Month.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => sql.startsWith('DROP TABLE'));
    // 3 tables × 1 old partition each
    expect(dropCalls.length).toBe(3);
    dropCalls.forEach(([sql]) => {
      expect(sql).toContain(oldName);
      expect(sql).not.toContain(keptName);
    });
  });
});

/**
 * WS-A follow-up: DETACH_LOCK_TIMEOUT was a hardcoded '5s' string; it now goes
 * through `requirePosIntEnv('PARTITION_DETACH_LOCK_TIMEOUT_SECONDS', ...)`,
 * same fail-closed-on-malformed-value contract as PARTITION_RETENTION_MONTHS
 * (SVC-BUG-208). The knob is read at module scope (it's a plain exported
 * string both this file and partitionMaintenance.service.ts's DETACH SQL
 * interpolate directly — not a per-instance class field), so these cases must
 * re-evaluate the module — hence `resetModules()` + a fresh dynamic import
 * per case, mirroring diagnosisSweep.service.spec.ts's established pattern
 * for module-scope requirePosIntEnv knobs.
 */
describe('partitionArchival.service — DETACH_LOCK_TIMEOUT (PARTITION_DETACH_LOCK_TIMEOUT_SECONDS)', () => {
  const prev = process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS;
  afterEach(() => {
    if (prev === undefined) delete process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS;
    else process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS = prev;
    jest.resetModules();
  });

  it.each(['5 seconds', '', 'abc', '0', '-1', '2.5'])('refuses to load on a malformed value (%p) instead of silently running DETACH with no lock bound', async (bad) => {
    process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS = bad;
    jest.resetModules();
    await expect(import('./partitionArchival.service.js')).rejects.toThrow(/PARTITION_DETACH_LOCK_TIMEOUT_SECONDS/);
  });

  it('defaults to 5s when unset', async () => {
    delete process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS;
    jest.resetModules();
    const mod = await import('./partitionArchival.service.js');
    expect(mod.DETACH_LOCK_TIMEOUT).toBe('5s');
  });

  it('honors a valid operator override', async () => {
    process.env.PARTITION_DETACH_LOCK_TIMEOUT_SECONDS = '30';
    jest.resetModules();
    const mod = await import('./partitionArchival.service.js');
    expect(mod.DETACH_LOCK_TIMEOUT).toBe('30s');
  });
});
