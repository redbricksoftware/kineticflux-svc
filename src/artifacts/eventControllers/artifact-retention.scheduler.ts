import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RunArtifactService } from '../services/run-artifact.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

/**
 * Daily retention cron for run artifacts.
 *
 * Default schedule: 03:00 UTC daily (same as AlertsRetentionService).
 * Override via `ARTIFACT_RETENTION_CRON` env var.
 *
 * Sweep rules (§9.1):
 *   - S3 rows past expiresAt: DeleteObject + delete row. On 404: delete row.
 *     On creds failure: log warn + emit artifact.sweep_failed, leave row.
 *   - SFTP/LOCAL_FS rows older than ARTIFACT_PASSIVE_METADATA_RETENTION_DAYS
 *     (default 365): delete row (metadata only — never touch the destination).
 *
 * PATTERN-LEADERLOCK: the destructive DeleteObject + row delete must run on
 * exactly ONE replica per tick. Without the lock, all replicas race to sweep
 * the same S3 objects and rows, potentially causing double-deletes or
 * phantom 404s that surface as spurious artifact.sweep_failed events.
 *
 * Fail-skip contract: if Redis is unreachable OR another replica holds the
 * lock, this tick is silently skipped. The next tick re-races. Never proceed
 * with destructive deletes without confirming lock acquisition.
 *
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §9
 */
const DEFAULT_CRON = '0 3 * * *';

/** Lock TTL covers the expected worst-case sweep duration (4 hours). */
const LOCK_TTL_MS = 4 * 60 * 60 * 1000;

@Injectable()
export class ArtifactRetentionScheduler {
  private readonly logger = new Logger(ArtifactRetentionScheduler.name);

  constructor(
    private readonly artifactService: RunArtifactService,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(process.env['ARTIFACT_RETENTION_CRON'] ?? DEFAULT_CRON, {
    name: 'artifact-retention-sweep',
  })
  async run(): Promise<void> {
    // PATTERN-LEADERLOCK: acquire before any destructive work.
    // `.catch(() => false)` ensures a Redis outage skips the tick rather than
    // propagating an exception that could crash the scheduler fiber.
    const won = await this.leaderLock.acquire('cron:artifact-retention', LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('artifact retention sweep: did not acquire leader lock — skipping tick');
      return;
    }

    this.logger.log('artifact retention sweep: starting (leader lock acquired)');
    try {
      const { deletedCount, s3SweepAborted } = await this.artifactService.sweepExpired();
      if (s3SweepAborted) {
        // SVC-PERF-001: the S3 phase gave up early after repeated all-fail
        // batches (see RunArtifactService.sweepExpired) — surfaced here too so
        // this shows up in the scheduler's own log line, not just the
        // artifact.sweep_aborted event.
        this.logger.warn(`artifact retention sweep: S3 phase ABORTED after repeated batch failures — deleted ${deletedCount} rows before aborting; remaining expired rows retry on the next scheduled sweep`);
      } else {
        this.logger.log(`artifact retention sweep: complete — deleted ${deletedCount} rows`);
      }
    } catch (err) {
      this.logger.error(`artifact retention sweep failed: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      await this.leaderLock.release('cron:artifact-retention');
    }
  }
}
