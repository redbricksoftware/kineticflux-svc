import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Alert, AlertSeverityENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';

/**
 * Daily retention cron for `alerts`.
 *
 * Per spec §7: prunes alerts where (ackAt OR resolvedAt) IS NOT NULL AND
 * older than 365 days. CRITICAL severity is NEVER auto-pruned regardless of
 * state (manual delete only).
 *
 * Phase 1 ships with the cron registered but feature-flagged off via the
 * `ALERTS_RETENTION_ENABLED` env var (default false). Turn on once the
 * stream is stable in prod.
 */

const DEFAULT_RETENTION_DAYS = 365;
const PER_RUN_LIMIT = 1000;

export const ALERTS_RETENTION_ENABLED_ENV = 'ALERTS_RETENTION_ENABLED';
export const ALERTS_RETENTION_DAYS_ENV = 'ALERTS_RETENTION_DAYS';

@Injectable()
export class AlertsRetentionService {
  private readonly log = new Logger(AlertsRetentionService.name);

  constructor(@InjectRepository(Alert) private readonly alertsRepo: Repository<Alert>) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'alerts-retention-prune' })
  async run(): Promise<void> {
    if (!this.isEnabled()) {
      this.log.debug(`alerts retention disabled (${ALERTS_RETENTION_ENABLED_ENV} != true); skipping`);
      return;
    }
    try {
      const deleted = await this.pruneOnce();
      this.log.log(`pruned ${deleted} alert rows older than retention window`);
    } catch (err) {
      this.log.error(`alerts retention prune failed: ${(err as Error).message}`);
    }
  }

  /**
   * Pulled out so tests can call without waiting for cron. Honors the
   * never-prune-CRITICAL invariant.
   */
  async pruneOnce(): Promise<number> {
    const days = this.retentionDays();
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    // Two-step: select the candidate ids (so we can enforce per-run cap +
    // CRITICAL guard simply), then delete by id. Postgres LIMIT on DELETE
    // requires a subquery anyway.
    //
    // The `@cross-org:` comment opts this query out of the MissingOrgFilter guard —
    // retention intentionally sweeps across all orgs (no organization predicate).
    // So does the DELETE below, which the guard refused (svc-1018-02).
    const candidates = await this.alertsRepo
      .createQueryBuilder('a')
      .comment('@cross-org: retention sweep — prunes acknowledged/resolved alerts older than retention window across all orgs')
      .select(['a.alertId'])
      .where(
        `a.severity != :critical
         AND a."createdAt" < :cutoff
         AND (a."ackAt" IS NOT NULL OR a."resolvedAt" IS NOT NULL)`,
        { critical: AlertSeverityENUM.CRITICAL, cutoff },
      )
      .limit(PER_RUN_LIMIT)
      .getMany();
    if (candidates.length === 0) return 0;
    const ids = candidates.map((c) => c.alertId);
    const result = await this.alertsRepo.createQueryBuilder().comment('@cross-org: retention sweep, the alerts found above').delete().from(Alert).where('alertId IN (:...ids)', { ids }).execute();
    return result.affected ?? 0;
  }

  isEnabled(): boolean {
    return (process.env[ALERTS_RETENTION_ENABLED_ENV] ?? 'false').toLowerCase() === 'true';
  }

  private retentionDays(): number {
    const raw = process.env[ALERTS_RETENTION_DAYS_ENV];
    if (!raw) return DEFAULT_RETENTION_DAYS;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_RETENTION_DAYS;
    return Math.trunc(n);
  }
}
