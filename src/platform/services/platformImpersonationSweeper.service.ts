import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, LessThan, Repository } from 'typeorm';
import { ImpersonationSession } from '@kineticflux/shared-dto';
import { PlatformImpersonationService } from './platformImpersonation.service.js';

@Injectable()
export class PlatformImpersonationSweeperService {
  private readonly logger = new Logger(PlatformImpersonationSweeperService.name);

  constructor(
    @InjectRepository(ImpersonationSession, 'read') private readonly sessionsReader: Repository<ImpersonationSession>,
    private readonly impersonation: PlatformImpersonationService,
  ) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweep(): Promise<void> {
    const start = Date.now();
    const idleMin = Number(process.env['IMPERSONATION_IDLE_TIMEOUT_MIN'] ?? 15);
    const hardCapH = Number(process.env['IMPERSONATION_HARD_CAP_HOURS'] ?? 4);
    const now = Date.now();

    const idleCutoff = new Date(now - idleMin * 60_000);
    const hardCapCutoff = new Date(now - hardCapH * 3_600_000);

    const idle = await this.sessionsReader.find({
      where: { endedAt: IsNull(), lastActivityAt: LessThan(idleCutoff) },
    });
    let idleEnded = 0;
    for (const s of idle) {
      try {
        await this.impersonation.end({ adminUserId: s.adminUserId, adminRole: 'PLATFORM_ADMIN', endReason: 'idle' });
        idleEnded += 1;
      } catch (err) {
        this.logger.error(`Sweeper failed to end idle session ${s.id}`, err as Error);
      }
    }

    const overCap = await this.sessionsReader.find({
      where: { endedAt: IsNull(), startedAt: LessThan(hardCapCutoff) },
    });
    let hardCapEnded = 0;
    for (const s of overCap) {
      try {
        await this.impersonation.end({ adminUserId: s.adminUserId, adminRole: 'PLATFORM_ADMIN', endReason: 'hard_cap' });
        hardCapEnded += 1;
      } catch (err) {
        this.logger.error(`Sweeper failed to end hard-capped session ${s.id}`, err as Error);
      }
    }

    this.logger.log(`sweep complete idleEnded=${idleEnded} hardCapEnded=${hardCapEnded} durationMs=${Date.now() - start}`);
  }
}
