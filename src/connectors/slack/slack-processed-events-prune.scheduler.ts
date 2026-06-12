import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

/**
 * Scheduled prune job for the `slack_processed_events` dedup table.
 *
 * svc-15-F3 / XC-webhooks-ingress-F5 / svc-21-F3 (three ids, one defect):
 * The table accumulates one row per processed Slack event_id with no TTL or
 * cleanup job, growing monotonically for the life of the deployment.  Functionally,
 * only the Slack retry window (a few minutes) is needed for dedup; rows older
 * than PRUNE_RETENTION_HOURS are safe to delete.
 *
 * Default retention: 2 hours (well above Slack's 3-retry / ≤ 3s timeout window).
 * Override via `SLACK_PROCESSED_EVENTS_RETENTION_HOURS` env var.
 *
 * Default schedule: hourly (top of hour).
 * Override via `SLACK_PROCESSED_EVENTS_PRUNE_CRON` env var.
 *
 * PATTERN-LEADERLOCK: runs on exactly ONE svc replica per tick.  Without the
 * lock, every replica would issue a DELETE on every cron fire, causing
 * unnecessary DB churn (same class as the closed svc-17-F1 / svc-08-F1).
 *
 * Fail-skip contract: if Redis is unreachable OR another replica holds the lock,
 * this tick is silently skipped.  The next tick re-races.  Never proceed with
 * the DELETE without confirming lock acquisition.
 */

const DEFAULT_CRON = '0 * * * *'; // top of every hour
const DEFAULT_RETENTION_HOURS = 2;
const LOCK_TTL_MS = 10 * 60 * 1000; // 10 minutes (more than enough for a bulk DELETE)

@Injectable()
export class SlackProcessedEventsPruneScheduler {
  private readonly logger = new Logger(SlackProcessedEventsPruneScheduler.name);

  private readonly retentionHours: number;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
  ) {
    const parsed = Number(process.env['SLACK_PROCESSED_EVENTS_RETENTION_HOURS']);
    this.retentionHours = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RETENTION_HOURS;
  }

  @Cron(process.env['SLACK_PROCESSED_EVENTS_PRUNE_CRON'] ?? DEFAULT_CRON, {
    name: 'slack-processed-events-prune',
  })
  async run(): Promise<void> {
    // PATTERN-LEADERLOCK: acquire before any destructive work.
    const won = await this.leaderLock.acquire('cron:slack-processed-events-prune', LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('slack-processed-events prune: did not acquire leader lock — skipping tick');
      return;
    }

    try {
      const result = (await this.ds.query(`
        DELETE FROM "slack_processed_events"
        WHERE "processedAt" < now() - $1::interval
      `, [`${this.retentionHours} hours`])) as { rowCount?: number } | unknown[];

      // DataSource.query returns an array for SELECT; for DELETE it returns an
      // object with rowCount on most Postgres drivers.
      const deleted = Array.isArray(result) ? result.length : ((result as { rowCount?: number }).rowCount ?? 0);
      this.logger.log(`slack-processed-events prune: deleted ${deleted} rows older than ${this.retentionHours}h`);
    } catch (err) {
      this.logger.error(`slack-processed-events prune failed: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      await this.leaderLock.release('cron:slack-processed-events-prune');
    }
  }
}
