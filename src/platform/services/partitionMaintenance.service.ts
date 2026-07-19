import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource, QueryRunner } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const PARTITIONED_TABLES = [
  { table: 'flow_runs', partitionKey: 'enqueuedAt' },
  { table: 'flow_run_vertex_results', partitionKey: 'createdAt' },
  { table: 'run_artifacts', partitionKey: 'createdAt' },
] as const;

const LOCK_NAME = 'partition:maintenance-leader';
const LOCK_TTL_MS = 5 * 60_000;

@Injectable()
export class PartitionMaintenanceService implements OnApplicationBootstrap {
  private readonly logger = new Logger(PartitionMaintenanceService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  // SVC-BUG-209: on a fresh deploy nothing had ever created the CURRENT month's
  // partition — only the `@Cron('0 0 25 * *')` below, which creates NEXT month.
  // So current-month rows landed in the permanent `<table>_default` partition,
  // where they are invisible to archival forever AND block Postgres from ever
  // creating a dedicated partition for that range (CREATE … PARTITION OF fails
  // once overlapping rows exist in DEFAULT). Provision current + next month at
  // boot, idempotently, reusing the same leader-locked CREATE-IF-NOT-EXISTS path.
  // A transient failure (DB/Redis not ready at boot) must NEVER crash startup —
  // the monthly cron and the permanent DEFAULT partition are the safety nets.
  async onApplicationBootstrap(): Promise<void> {
    const now = new Date();
    const currentMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    try {
      await this.provisionPartitions([currentMonth, nextMonth], { checkDefaults: true });
    } catch (err) {
      this.logger.error('Boot-time partition provisioning failed (continuing startup)', err instanceof Error ? err.stack : String(err));
    }
  }

  @Cron('0 0 25 * *') // 25th of each month at midnight
  async createUpcomingPartitions(): Promise<void> {
    const now = new Date();
    const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    await this.provisionPartitions([nextMonth]);
  }

  /**
   * Idempotently create the monthly partition for each requested month across all
   * partitioned tables under the shared leader lock (multi-pod safety: only one
   * replica does the DDL; peers skip). A Redis error is treated as "skip this run".
   */
  private async provisionPartitions(months: Date[], opts: { checkDefaults?: boolean } = {}): Promise<void> {
    // Multi-pod safety: only one replica creates the partitions per run. Treat a
    // Redis error as "skip" (mirror the destructive-cron pattern) — CREATE IF NOT
    // EXISTS means a missed run is recovered by the next boot/cron.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) return;

    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();

    try {
      for (const month of months) {
        await this.createPartitionsForMonth(queryRunner, month);
      }
      if (opts.checkDefaults) {
        await this.warnOnDefaultPartitionRows(queryRunner);
      }
    } finally {
      await queryRunner.release();
    }
  }

  /** CREATE IF NOT EXISTS the partition covering the month that contains `month`. */
  private async createPartitionsForMonth(queryRunner: QueryRunner, month: Date): Promise<void> {
    const rangeStartDate = new Date(month.getFullYear(), month.getMonth(), 1);
    const rangeEndDate = new Date(month.getFullYear(), month.getMonth() + 1, 1);

    const yyyy = String(rangeStartDate.getFullYear());
    const mm = String(rangeStartDate.getMonth() + 1).padStart(2, '0');
    const rangeStart = `${rangeStartDate.getFullYear()}-${mm}-01`;
    const endMm = String(rangeEndDate.getMonth() + 1).padStart(2, '0');
    const rangeEnd = `${rangeEndDate.getFullYear()}-${endMm}-01`;

    // Defensive: all date values derive from Date so are always well-formed today,
    // but they land unparameterized in DDL. Reject anything that does not match the
    // exact expected format so a future refactor that widens the input surface can
    // never open a DDL-injection path (svc-28-F7).
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    if (!/^\d{4}$/.test(yyyy) || !/^\d{2}$/.test(mm)) {
      throw new Error(`invalid partition window: yyyy=${yyyy} mm=${mm}`);
    }
    if (!DATE_RE.test(rangeStart) || !DATE_RE.test(rangeEnd)) {
      throw new Error(`invalid partition date range: rangeStart=${rangeStart} rangeEnd=${rangeEnd}`);
    }

    try {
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
    }
  }

  /**
   * SVC-BUG-209: surface silent misrouting. Any rows sitting in a `<table>_default`
   * partition fall outside every dedicated monthly partition and are invisible to
   * the archival job — WARN so the condition is observable (a full metric/alert is
   * ops follow-up). A failed diagnostic count must never fail provisioning.
   */
  private async warnOnDefaultPartitionRows(queryRunner: QueryRunner): Promise<void> {
    for (const { table } of PARTITIONED_TABLES) {
      try {
        const rows = (await queryRunner.query(`SELECT count(*)::int AS count FROM "${table}_default"`)) as Array<{ count: number }>;
        const count = Number(rows?.[0]?.count ?? 0);
        if (count > 0) {
          this.logger.warn(
            `Partition misrouting: "${table}_default" holds ${count} row(s) that fall outside every ` +
              `dedicated monthly partition and are invisible to archival — check partition provisioning coverage.`,
          );
        }
      } catch (err) {
        this.logger.error(`Failed to check _default row count for ${table}`, err instanceof Error ? err.stack : String(err));
      }
    }
  }
}
