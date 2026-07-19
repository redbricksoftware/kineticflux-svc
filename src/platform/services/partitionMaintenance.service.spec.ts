import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { PartitionMaintenanceService } from './partitionMaintenance.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

interface MockQueryRunner {
  connect: jest.Mock;
  query: jest.Mock;
  release: jest.Mock;
}

describe('PartitionMaintenanceService', () => {
  let svc: PartitionMaintenanceService;
  let mockQueryRunner: MockQueryRunner;
  let mockDataSource: { createQueryRunner: jest.Mock };
  let mockLeaderLock: jest.Mocked<Pick<RedisLeaderLockService, 'acquire'>>;
  let executedSql: string[];

  beforeEach(async () => {
    executedSql = [];
    mockQueryRunner = {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockImplementation((sql: string) => {
        executedSql.push(sql);
        return Promise.resolve();
      }),
      release: jest.fn().mockResolvedValue(undefined),
    };
    mockDataSource = {
      createQueryRunner: jest.fn().mockReturnValue(mockQueryRunner),
    };
    mockLeaderLock = {
      acquire: jest.fn().mockResolvedValue(true),
    };

    const mod = await Test.createTestingModule({
      providers: [PartitionMaintenanceService, { provide: DataSource, useValue: mockDataSource }, { provide: RedisLeaderLockService, useValue: mockLeaderLock }],
    }).compile();

    svc = mod.get(PartitionMaintenanceService);
  });

  // ── leader-lock guard ──────────────────────────────────────────────────

  it('skips partition creation when leader lock is not acquired', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(false);
    await svc.createUpcomingPartitions();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('skips partition creation (safe) when leader lock acquire rejects', async () => {
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('connection refused'));
    await svc.createUpcomingPartitions();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  // ── normal operation ───────────────────────────────────────────────────

  it('creates partitions for all three tables', async () => {
    await svc.createUpcomingPartitions();

    const tableNames = ['flow_runs', 'flow_run_vertex_results', 'run_artifacts'];
    for (const table of tableNames) {
      const hasPartition = executedSql.some((sql) => sql.includes(table));
      expect(hasPartition).toBe(true);
    }
  });

  it('uses IF NOT EXISTS for idempotency', async () => {
    await svc.createUpcomingPartitions();

    for (const sql of executedSql) {
      expect(sql.toUpperCase()).toContain('IF NOT EXISTS');
    }
  });

  it('calculates the correct next-month range', async () => {
    const now = new Date();
    const nextMonthDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const monthAfterDate = new Date(now.getFullYear(), now.getMonth() + 2, 1);

    const yyyy = String(nextMonthDate.getFullYear());
    const mm = String(nextMonthDate.getMonth() + 1).padStart(2, '0');
    const rangeStart = `${nextMonthDate.getFullYear()}-${mm}-01`;
    const monthAfterMm = String(monthAfterDate.getMonth() + 1).padStart(2, '0');
    const rangeEnd = `${monthAfterDate.getFullYear()}-${monthAfterMm}-01`;

    await svc.createUpcomingPartitions();

    for (const sql of executedSql) {
      expect(sql).toContain(`y${yyyy}m${mm}`);
      expect(sql).toContain(rangeStart);
      expect(sql).toContain(rangeEnd);
    }
  });

  it('releases queryRunner in finally block even on error', async () => {
    mockQueryRunner.query.mockRejectedValueOnce(new Error('DB error'));

    await expect(svc.createUpcomingPartitions()).rejects.toThrow('DB error');

    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('calls connect before queries and releases after', async () => {
    const callOrder: string[] = [];
    mockQueryRunner.connect.mockImplementation(() => {
      callOrder.push('connect');
      return Promise.resolve();
    });
    mockQueryRunner.query.mockImplementation((_sql: string) => {
      callOrder.push('query');
      return Promise.resolve();
    });
    mockQueryRunner.release.mockImplementation(() => {
      callOrder.push('release');
      return Promise.resolve();
    });

    await svc.createUpcomingPartitions();

    expect(callOrder[0]).toBe('connect');
    expect(callOrder[callOrder.length - 1]).toBe('release');
  });

  // ── SVC-BUG-209: boot-time provisioning of current + next month ──────────────

  function monthTag(d: Date): string {
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `y${yyyy}m${mm}`;
  }

  const createStatements = (): string[] => executedSql.filter((sql) => sql.startsWith('CREATE TABLE'));

  it('provisions BOTH the current and next month partitions on boot (BUG-209)', async () => {
    const now = new Date();
    const curTag = monthTag(new Date(now.getFullYear(), now.getMonth(), 1));
    const nextTag = monthTag(new Date(now.getFullYear(), now.getMonth() + 1, 1));

    await svc.onApplicationBootstrap();

    // current month must be created (the fresh-deploy gap this fixes), for all 3 tables
    for (const table of ['flow_runs', 'flow_run_vertex_results', 'run_artifacts']) {
      expect(createStatements().some((sql) => sql.includes(`${table}_${curTag}`))).toBe(true);
      expect(createStatements().some((sql) => sql.includes(`${table}_${nextTag}`))).toBe(true);
    }
    // 3 tables × 2 months
    expect(createStatements().length).toBe(6);
  });

  it('uses IF NOT EXISTS on the boot path so re-running is a no-op (BUG-209)', async () => {
    await svc.onApplicationBootstrap();
    for (const sql of createStatements()) {
      expect(sql.toUpperCase()).toContain('IF NOT EXISTS');
    }
    // second run issues the same idempotent statements — no throw, no divergence
    const firstCount = createStatements().length;
    await svc.onApplicationBootstrap();
    expect(createStatements().length).toBe(firstCount * 2);
  });

  it('is leader-locked on boot — skips when the lock is not acquired (BUG-209)', async () => {
    mockLeaderLock.acquire.mockResolvedValueOnce(false);
    await svc.onApplicationBootstrap();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('does NOT crash boot when provisioning throws transiently (BUG-209)', async () => {
    mockQueryRunner.query.mockRejectedValue(new Error('DB not ready at boot'));

    // Must resolve (swallow), never reject — a boot hook that throws crashes Nest.
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    // The single queryRunner is still released exactly once.
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });

  it('does NOT crash boot when the leader lock acquire rejects (Redis down) (BUG-209)', async () => {
    mockLeaderLock.acquire.mockRejectedValueOnce(new Error('redis down'));
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(mockDataSource.createQueryRunner).not.toHaveBeenCalled();
  });

  it('WARNs when a _default partition holds misrouted rows (BUG-209)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT count(*)') && sql.includes('flow_runs_default')) {
        return Promise.resolve([{ count: 7 }]);
      }
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await svc.onApplicationBootstrap();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('flow_runs_default'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('7 row(s)'));
    warnSpy.mockRestore();
  });

  it('does NOT WARN when all _default partitions are empty (BUG-209)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT count(*)')) return Promise.resolve([{ count: 0 }]);
      return Promise.resolve([]);
    });
    const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

    await svc.onApplicationBootstrap();

    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('a failing _default count does not fail boot provisioning (BUG-209)', async () => {
    mockQueryRunner.query.mockImplementation((sql: string) => {
      executedSql.push(sql);
      if (sql.startsWith('SELECT count(*)')) return Promise.reject(new Error('count blew up'));
      return Promise.resolve([]);
    });
    // provisioning CREATE statements still ran; the diagnostic failure is swallowed
    await expect(svc.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(createStatements().length).toBe(6);
    expect(mockQueryRunner.release).toHaveBeenCalledTimes(1);
  });
});
