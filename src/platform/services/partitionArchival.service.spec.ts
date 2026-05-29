import { Test, TestingModule } from '@nestjs/testing';
import { DataSource, QueryRunner } from 'typeorm';
import { PartitionArchivalService } from './partitionArchival.service.js';

describe('PartitionArchivalService', () => {
  let service: PartitionArchivalService;
  let mockQueryRunner: jest.Mocked<Pick<QueryRunner, 'connect' | 'release' | 'query'>>;
  let mockDataSource: jest.Mocked<Pick<DataSource, 'createQueryRunner'>>;

  // Fixed "now" so tests are deterministic. Using 2026-05-01 with 6-month retention,
  // cutoff = 2025-11-01. Partitions for 2025-10 and earlier should be archived.
  const FAKE_NOW = new Date(2026, 4, 1); // May 2026

  beforeEach(async () => {
    mockQueryRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      query: jest.fn(),
    };

    mockDataSource = {
      createQueryRunner: jest.fn().mockReturnValue(mockQueryRunner),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [PartitionArchivalService, { provide: DataSource, useValue: mockDataSource }],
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

  // ── 1. partitions older than retention are detached and dropped ──────────────

  it('detaches and drops partitions older than retention', async () => {
    // 2025-10-01 < cutoff (2025-11-01) → should be archived
    const oldName = 'flow_runs_y2025m10';
    mockPartitionsForAllTables([oldName]);

    await service.archiveOldPartitions();

    // Three parent tables × 1 old partition each → 6 DROP calls total
    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => (sql as string).startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(3); // one per table

    // Confirm DETACH precedes DROP
    const detachCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => (sql as string).startsWith('ALTER TABLE'));
    expect(detachCalls.length).toBe(3);

    // Each DETACH call mentions the partition name
    detachCalls.forEach(([sql]) => {
      expect(sql as string).toContain(oldName);
    });

    // R-0.5: the partition identifier is double-quoted in both DETACH and DROP.
    detachCalls.forEach(([sql]) => {
      expect(sql as string).toContain(`DETACH PARTITION "${oldName}"`);
    });
    dropCalls.forEach(([sql]) => {
      expect(sql as string).toContain(`DROP TABLE "${oldName}"`);
    });
  });

  // ── 2. partitions within retention are kept ──────────────────────────────────

  it('keeps partitions within the retention window', async () => {
    // 2025-11-01 === cutoff → should NOT be archived (partDate >= cutoff)
    const atCutoff = 'flow_runs_y2025m11';
    // 2026-01-01 > cutoff → definitely kept
    const recentName = 'flow_runs_y2026m01';
    mockPartitionsForAllTables([atCutoff, recentName]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => (sql as string).startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
  });

  // ── 3. default partitions are skipped ────────────────────────────────────────

  it('skips default partitions', async () => {
    const defaultPartition = 'flow_runs_default';
    mockPartitionsForAllTables([defaultPartition]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => (sql as string).startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
  });

  // ── 4. partitions with non-matching names are skipped ────────────────────────

  it('skips partitions whose names do not match the expected pattern', async () => {
    const badName = 'flow_runs_legacy_backup';
    mockPartitionsForAllTables([badName]);

    await service.archiveOldPartitions();

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => (sql as string).startsWith('DROP TABLE'));
    expect(dropCalls.length).toBe(0);
  });

  // ── 5. queryRunner is released in the finally block ─────────────────────────

  it('releases the queryRunner even when an error is thrown mid-loop', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      if (sql.trim().startsWith('SELECT inhrelid')) {
        return Promise.resolve(buildPartitionRows(['flow_runs_y2025m10']));
      }
      if ((sql as string).startsWith('ALTER TABLE')) {
        return Promise.reject(new Error('detach failed'));
      }
      return Promise.resolve([]);
    });

    await expect(service.archiveOldPartitions()).rejects.toThrow('detach failed');
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('releases the queryRunner on successful run', async () => {
    mockPartitionsForAllTables([]);

    await service.archiveOldPartitions();

    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  // ── 6. respects PARTITION_RETENTION_MONTHS env override ──────────────────────

  it('respects PARTITION_RETENTION_MONTHS env variable', async () => {
    // Recreate service with a 1-month retention
    process.env.PARTITION_RETENTION_MONTHS = '1';
    const module: TestingModule = await Test.createTestingModule({
      providers: [PartitionArchivalService, { provide: DataSource, useValue: mockDataSource }],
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

    const dropCalls = mockQueryRunner.query.mock.calls.filter(([sql]) => (sql as string).startsWith('DROP TABLE'));
    // 3 tables × 1 old partition each
    expect(dropCalls.length).toBe(3);
    dropCalls.forEach(([sql]) => {
      expect(sql as string).toContain(oldName);
      expect(sql as string).not.toContain(keptName);
    });
  });
});
