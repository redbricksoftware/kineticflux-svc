import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const PARTITIONED_TABLES = [
  { table: 'flow_runs', partitionKey: 'enqueuedAt' },
  { table: 'flow_run_vertex_results', partitionKey: 'createdAt' },
  { table: 'run_artifacts', partitionKey: 'createdAt' },
] as const;

const LOCK_NAME = 'partition:maintenance-leader';
const LOCK_TTL_MS = 5 * 60_000;

@Injectable()
export class PartitionMaintenanceService {
  private readonly logger = new Logger(PartitionMaintenanceService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron('0 0 25 * *') // 25th of each month at midnight
  async createUpcomingPartitions(): Promise<void> {
    // Multi-pod safety: only one replica creates the upcoming partitions.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) return;

    const now = new Date();
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const monthAfter = new Date(now.getFullYear(), now.getMonth() + 2, 1);

    const yyyy = String(nextMonth.getFullYear());
    const mm = String(nextMonth.getMonth() + 1).padStart(2, '0');
    const rangeStart = `${nextMonth.getFullYear()}-${mm}-01`;
    const maMm = String(monthAfter.getMonth() + 1).padStart(2, '0');
    const rangeEnd = `${monthAfter.getFullYear()}-${maMm}-01`;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();

    try {
      // Defensive: all date values derive from Date so are always well-formed
      // today, but they land unparameterized in DDL. Reject anything that does
      // not match the exact expected format so a future refactor that widens the
      // input surface can never open a DDL-injection path (svc-28-F7).
      const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
      if (!/^\d{4}$/.test(yyyy) || !/^\d{2}$/.test(mm)) {
        throw new Error(`invalid partition window: yyyy=${yyyy} mm=${mm}`);
      }
      if (!DATE_RE.test(rangeStart) || !DATE_RE.test(rangeEnd)) {
        throw new Error(`invalid partition date range: rangeStart=${rangeStart} rangeEnd=${rangeEnd}`);
      }

      for (const { table } of PARTITIONED_TABLES) {
        const partitionName = `${table}_y${yyyy}m${mm}`;
        const sql = `CREATE TABLE IF NOT EXISTS "${partitionName}" PARTITION OF "${table}" FOR VALUES FROM ('${rangeStart}') TO ('${rangeEnd}')`;
        this.logger.log(`Creating partition: ${partitionName} [${rangeStart}, ${rangeEnd})`);
        await queryRunner.query(sql);
      }
      this.logger.log(`Partition maintenance complete for ${yyyy}-${mm}`);
    } catch (err) {
      this.logger.error(`Partition maintenance failed for ${yyyy}-${mm}`, err instanceof Error ? err.stack : String(err));
      throw err;
    } finally {
      await queryRunner.release();
    }
  }
}
