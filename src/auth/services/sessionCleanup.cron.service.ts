import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { RefreshTokenSession } from '@integrationbuilder/shared-dto';
import { LessThan, Repository } from 'typeorm';

@Injectable()
export class SessionCleanupCronService {
  private readonly logger = new Logger(SessionCleanupCronService.name);

  constructor(
    @InjectRepository(RefreshTokenSession)
    private readonly sessionRepo: Repository<RefreshTokenSession>,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async deleteExpiredSessions(): Promise<void> {
    const now = new Date();
    const result = await this.sessionRepo.delete({ expiresAt: LessThan(now) });
    this.logger.log(
      `Pruned ${result.affected ?? 0} expired refresh-token sessions.`,
    );
  }
}
