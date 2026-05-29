import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RunArtifactService } from '../services/run-artifact.service.js';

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
 * See: meta/docs/superpowers/specs/2026-05-08-artifact-storage-design.md §9
 */
const DEFAULT_CRON = '0 3 * * *';

@Injectable()
export class ArtifactRetentionScheduler {
  private readonly logger = new Logger(ArtifactRetentionScheduler.name);

  constructor(private readonly artifactService: RunArtifactService) {}

  @Cron(process.env['ARTIFACT_RETENTION_CRON'] ?? DEFAULT_CRON, {
    name: 'artifact-retention-sweep',
  })
  async run(): Promise<void> {
    this.logger.log('artifact retention sweep: starting');
    try {
      const { deletedCount } = await this.artifactService.sweepExpired();
      this.logger.log(`artifact retention sweep: complete — deleted ${deletedCount} rows`);
    } catch (err) {
      this.logger.error(`artifact retention sweep failed: ${(err as Error).message}`, (err as Error).stack);
    }
  }
}
