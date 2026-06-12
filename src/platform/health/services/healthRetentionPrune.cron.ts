// svc/src/platform/health/services/healthRetentionPrune.cron.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';

// svc-26-F2: lock name and TTL for the daily leader-election gate.
const LOCK_NAME = 'health:retention-prune-leader';
// 5 minutes — long enough to cover one prune run; expires well before the
// next daily fire so consecutive daily runs are never blocked by a stale lock.
// release() in the finally block frees it immediately on success so the TTL
// is just a safety net for a crashed pod mid-run.
const LOCK_TTL_MS = 5 * 60_000;

@Injectable()
export class HealthRetentionPruneCron {
  private readonly log = new Logger('HealthRetentionPrune');

  constructor(
    @InjectRepository(PlatformHealthTransition) private readonly repo: Repository<PlatformHealthTransition>,
    // svc-26-F2: leader lock so only one pod runs the daily bulk DELETE on a
    // multi-replica deployment.  The poller uses the same pattern.
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'platform-health-retention-prune' })
  async run(): Promise<void> {
    // svc-26-F2: gate behind the leader lock.  Treat a Redis rejection the same
    // as "not acquired" (skip this tick) per RedisLeaderLockService contract.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) return;

    try {
      const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);
      // N2: column renamed snake_case -> camelCase (at_ts -> atTs).
      const r = await this.repo.createQueryBuilder().delete().where('"atTs" < :cutoff', { cutoff }).execute();
      this.log.log('health-transition retention prune', { deleted: r.affected ?? 0, cutoff: cutoff.toISOString() });
    } finally {
      // Release immediately so the lock doesn't outlive this run. The TTL above
      // is the safety net for a crashed pod; a healthy run frees the lock now.
      await this.leaderLock.release(LOCK_NAME);
    }
  }
}
