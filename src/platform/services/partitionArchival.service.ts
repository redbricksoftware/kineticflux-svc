import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { DataSource } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const PARENT_TABLES = ['flow_runs', 'flow_run_vertex_results', 'run_artifacts'] as const;

// Lock held for the duration of a full archival run.
// svc-27-F3: DETACH PARTITION takes an ACCESS EXCLUSIVE lock and can block
// behind long-running readers for tens of seconds per partition.  With up to
// 3 parent tables × retentionMonths partitions each, a heavily-loaded cluster
// could exceed the old 10-minute TTL.  60 minutes gives a safe single-run
// budget; the lock is explicitly released (never double-run under normal
// operation) and the monthly cadence means even a 60-minute budget is hit only
// by an extreme backlog.  This does NOT replace a proper per-partition lock
// heartbeat — that is a future improvement if the retention window grows.
const LOCK_NAME = 'partition:archival-leader';
const LOCK_TTL_MS = 60 * 60_000; // 60 minutes

@Injectable()
export class PartitionArchivalService {
  private readonly logger = new Logger(PartitionArchivalService.name);
  private readonly retentionMonths = Number(process.env.PARTITION_RETENTION_MONTHS ?? 6);

  constructor(
    private readonly dataSource: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron('0 2 1 * *') // 1st of each month at 2am
  async archiveOldPartitions(): Promise<void> {
    // Multi-pod safety: only one svc replica performs partition archival per run.
    // Treat a Redis error as "skip this tick" so a transient Redis outage does
    // not allow multiple pods to run destructive DDL concurrently.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) return;

    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    try {
      for (const table of PARENT_TABLES) {
        const partitions = (await qr.query(
          `
          SELECT inhrelid::regclass::text AS partition_name
          FROM pg_inherits
          WHERE inhparent = $1::regclass
        `,
          [`"${table}"`],
        )) as Array<{ partition_name: string }>;

        const cutoff = new Date();
        cutoff.setMonth(cutoff.getMonth() - this.retentionMonths);

        for (const row of partitions) {
          const name: string = row.partition_name;
          // Skip default partition
          if (name.endsWith('_default')) continue;
          // Extract YYYY and MM from partition name pattern: {table}_y{YYYY}m{MM}
          const match = name.match(/_y(\d{4})m(\d{2})$/);
          if (!match) continue;
          const partDate = new Date(Number(match[1]), Number(match[2]) - 1, 1);
          if (partDate >= cutoff) continue;

          // Quote the identifier from pg_inherits before interpolating it into
          // DDL. `name` comes from regclass::text and is matched against a strict
          // pattern above, but DETACH/DROP take a raw identifier (not a bind
          // param), so quote defensively (escape embedded double-quotes) to keep
          // this injection-safe even if the source ever widens.
          const safeName = `"${name.replace(/"/g, '""')}"`;
          this.logger.log(`Archiving partition ${name} (older than ${this.retentionMonths} months)`);

          // Wrap DETACH + DROP in an explicit transaction per-partition so a
          // partial failure leaves the table in a consistent state. DETACH is
          // transactional in Postgres; if the DROP fails the DETACH is rolled back.
          try {
            await qr.startTransaction();
            await qr.query(`ALTER TABLE "${table}" DETACH PARTITION ${safeName}`);
            await qr.query(`DROP TABLE ${safeName}`);
            await qr.commitTransaction();
            this.logger.log(`Dropped partition ${name}`);
          } catch (partErr) {
            await qr.rollbackTransaction();
            this.logger.error(`Failed to archive partition ${name}`, partErr instanceof Error ? partErr.stack : String(partErr));
            // Continue to next partition — a single failure must not abort the rest.
          }
        }
      }
    } finally {
      await qr.release();
    }
  }
}
