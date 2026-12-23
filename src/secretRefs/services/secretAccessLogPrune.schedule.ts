import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { SecretAccessLogService } from './secretAccessLog.service.js';

export const SECRET_AUDIT_RETENTION_DAYS_TOKEN = 'SECRET_AUDIT_RETENTION_DAYS';

/** A century. Some millions of days before today is no valid date, and every prune failed. (svc-952-02) */
const MAX_RETENTION_DAYS = 36_500;

export const secretAuditRetentionDays = (): number => requirePosIntEnv('SECRET_AUDIT_RETENTION_DAYS', process.env.SECRET_AUDIT_RETENTION_DAYS, 365, 1, MAX_RETENTION_DAYS);

@Injectable()
export class SecretAccessLogPruneSchedule {
  private readonly logger = new Logger(SecretAccessLogPruneSchedule.name);

  constructor(
    private readonly svc: SecretAccessLogService,
    @Inject(SECRET_AUDIT_RETENTION_DAYS_TOKEN)
    private readonly retentionDays: number,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async prune(): Promise<void> {
    try {
      const removed = await this.svc.pruneOlderThan(this.retentionDays);
      this.logger.log(`pruned ${removed} secret_access_log rows older than ${this.retentionDays} days`);
    } catch (err) {
      this.logger.error(`prune failed: ${(err as Error).message}`);
    }
  }
}
