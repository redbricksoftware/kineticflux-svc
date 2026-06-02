import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { PartitionMaintenanceService } from './partitionMaintenance.service.js';

interface MockQueryRunner {
  connect: jest.Mock;
  query: jest.Mock;
  release: jest.Mock;
}

describe('PartitionMaintenanceService', () => {
  let svc: PartitionMaintenanceService;
  let mockQueryRunner: MockQueryRunner;
  let mockDataSource: { createQueryRunner: jest.Mock };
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

    const mod = await Test.createTestingModule({
      providers: [PartitionMaintenanceService, { provide: DataSource, useValue: mockDataSource }],
    }).compile();

    svc = mod.get(PartitionMaintenanceService);
  });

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
});
