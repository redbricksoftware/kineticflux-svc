import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformEventLog } from '@kineticflux/shared-dto';

@Injectable()
export class PlatformEventLogPruneService {
  private readonly logger = new Logger(PlatformEventLogPruneService.name);

  constructor(
    @InjectRepository(PlatformEventLog) private readonly repo: Repository<PlatformEventLog>,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async pruneCron(): Promise<void> {
    await this.prune();
  }

  async prune(): Promise<{ deleted: number; cutoff: Date }> {
    const retentionDays = Number(process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'] ?? 30);
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

    const { affected } = await this.repo
      .createQueryBuilder()
      .delete()
      .where('"occurredAt" < :cutoff', { cutoff })
      .execute();

    const deleted = affected ?? 0;
    this.logger.log(`platform_event_logs pruned ${JSON.stringify({ retentionDays, cutoff, deleted })}`);
    return { deleted, cutoff };
  }
}
