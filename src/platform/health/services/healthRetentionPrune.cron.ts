// svc/src/platform/health/services/healthRetentionPrune.cron.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';

@Injectable()
export class HealthRetentionPruneCron {
  private readonly log = new Logger('HealthRetentionPrune');

  constructor(
    @InjectRepository(PlatformHealthTransition) private readonly repo: Repository<PlatformHealthTransition>,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'platform-health-retention-prune' })
  async run(): Promise<void> {
    const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const r = await this.repo
      .createQueryBuilder()
      .delete()
      .where('at_ts < :cutoff', { cutoff })
      .execute();
    this.log.log({ deleted: r.affected ?? 0, cutoff: cutoff.toISOString() }, 'health-transition retention prune');
  }
}
