import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformEventLog } from '@kineticflux/shared-dto';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

const LOCK_NAME = 'platform-event-log:prune-leader';
const LOCK_TTL_MS = 5 * 60_000;

@Injectable()
export class PlatformEventLogPruneService {
  private readonly logger = new Logger(PlatformEventLogPruneService.name);

  constructor(
    @InjectRepository(PlatformEventLog) private readonly repo: Repository<PlatformEventLog>,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async pruneCron(): Promise<void> {
    // Multi-pod safety: only one replica performs the prune per day.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) return;
    await this.prune();
  }

  async prune(): Promise<{ deleted: number; cutoff: Date }> {
    // SVC-BUG-013: a non-numeric env value made Number(...) return NaN, which produced an
    // Invalid Date cutoff and silently broke the prune (unbounded table growth). Fail loud
    // on a misconfigured value — matching parseImpersonationEnvInt's convention — rather
    // than binding an Invalid Date into the DELETE. A positive retention is also required
    // (0/negative would prune everything).
    const raw = process.env['PLATFORM_EVENT_LOG_RETENTION_DAYS'];
    const retentionDays = raw === undefined || raw === '' ? 30 : Number(raw);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      throw new Error(`Env var PLATFORM_EVENT_LOG_RETENTION_DAYS must be a positive finite number; got: "${raw}"`);
    }
    const cutoff = new Date(Date.now() - retentionDays * 86_400_000);

    const { affected } = await this.repo.createQueryBuilder().delete().where('"occurredAt" < :cutoff', { cutoff }).execute();

    const deleted = affected ?? 0;
    this.logger.log(`platform_event_logs pruned ${JSON.stringify({ retentionDays, cutoff, deleted })}`);
    return { deleted, cutoff };
  }
}
