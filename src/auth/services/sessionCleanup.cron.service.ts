import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { RefreshTokenSession } from '@kineticflux/shared-dto';
import { LessThan, Repository } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

/**
 * svc-08-F1: the cleanup cron is guarded by a Redis leader lock so that in a
 * multi-replica deployment exactly one pod performs the DELETE per tick.
 * Without the lock, every replica fires the same full-table-scan DELETE at
 * 03:00 simultaneously — wasted lock contention proportional to replica count.
 *
 * Fail-skip contract: if Redis is unreachable OR another replica holds the
 * lock, this tick is silently skipped. The next tick re-races.
 */

/** Lock TTL covers the expected worst-case prune duration (1 minute is generous). */
const LOCK_TTL_MS = 60_000;

@Injectable()
export class SessionCleanupCronService {
  private readonly logger = new Logger(SessionCleanupCronService.name);

  constructor(
    @InjectRepository(RefreshTokenSession)
    private readonly sessionRepo: Repository<RefreshTokenSession>,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async deleteExpiredSessions(): Promise<void> {
    const won = await this.leaderLock.acquire('cron:session-cleanup', LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('session cleanup: did not acquire leader lock — skipping tick');
      return;
    }
    try {
      const now = new Date();
      const result = await this.sessionRepo.delete({ expiresAt: LessThan(now) });
      this.logger.log(`Pruned ${result.affected ?? 0} expired refresh-token sessions.`);
    } finally {
      await this.leaderLock.release('cron:session-cleanup');
    }
  }
}
