import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Repository } from 'typeorm';
import { Flow } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

const DEFAULT_RETENTION_DAYS = 90;
const CRON_SCHEDULE = '0 3 * * *';
const LOCK_NAME = 'cron:flow-retention';
const LOCK_TTL_MS = 10 * 60 * 1000; // 10 min — generously above expected sweep duration

@Injectable()
export class FlowRetentionService {
  private readonly logger = new Logger(FlowRetentionService.name);

  constructor(
    @InjectRepository(Flow)
    private readonly flowWrite: Repository<Flow>,
    @InjectRepository(Flow, 'read')
    private readonly flowRead: Repository<Flow>,
    private readonly events: KFEventEmitterV2,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CRON_SCHEDULE, { name: 'flow-retention-hard-delete' })
  async runRetentionCron(): Promise<void> {
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('flow retention hard-delete: did not acquire leader lock — skipping tick');
      return;
    }

    this.logger.log('flow retention hard-delete: starting (leader lock acquired)');
    try {
      const { deleted } = await this.hardDeleteExpired();
      this.logger.log(`flow retention hard-delete: complete — deleted ${deleted} flows`);
    } catch (err) {
      this.logger.error(`flow retention hard-delete failed: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      await this.leaderLock.release(LOCK_NAME);
    }
  }

  async hardDeleteExpired(): Promise<{ deleted: number }> {
    // Number(env)-fail-open sweep (same class as SVC-BUG-207/208's partition
    // retention bug): a malformed value used to silently resolve to NaN, and
    // `Date.now() - NaN*86_400_000` is NaN — the eligibility comparison
    // (`deletedDate <= cutoff`) against an Invalid Date can behave unpredictably
    // on a HARD-DELETE cron. Refuse to run this tick on a bad operator-set value
    // rather than risk destructive DDL/DML on the wrong row set.
    const retentionDays = requirePosIntEnv('FLOW_SOFT_DELETE_RETENTION_DAYS', process.env['FLOW_SOFT_DELETE_RETENTION_DAYS'], DEFAULT_RETENTION_DAYS);
    const cutoffMs = Date.now() - retentionDays * 86_400_000;
    const cutoff = new Date(cutoffMs);

    // withDeleted() so the soft-deleted rows are visible (deletedDate is a
    // @DeleteDateColumn — N3); the explicit IS NOT NULL narrows to deleted flows.
    // @cross-org: TTL retention sweep — intentionally scans all orgs. This is a
    // platform-maintenance cron (not user-facing) and the MissingOrgFilterGuard
    // allowlist explicitly exempts queries carrying this marker.
    const expiredFlows = await this.flowRead
      .createQueryBuilder('f')
      .comment('@cross-org: TTL retention sweep across all orgs')
      .withDeleted()
      .select(['f.flowId', 'f.organizationId', 'f.standardFields.deletedDate'])
      .where('f.deletedDate IS NOT NULL')
      .andWhere('f.deletedDate < :cutoff', { cutoff })
      .getMany();

    const eligible = expiredFlows.filter((f) => f.standardFields?.deletedDate != null && f.standardFields.deletedDate < cutoff);

    let deleted = 0;
    for (const flow of eligible) {
      try {
        // Only if it is still deleted: it may have been restored since the list was read, and that from the replica. (svc-059-13)
        const { affected } = await this.flowWrite.delete({ flowId: flow.flowId, organizationId: flow.organizationId, standardFields: { deletedDate: LessThan(cutoff) } });
        if (!affected) continue;
        this.logger.log(
          `flow.hard_deleted: ${JSON.stringify({
            flowId: flow.flowId,
            organizationId: flow.organizationId,
            deletedAt: flow.standardFields?.deletedDate ?? null,
            retentionDays,
          })}`,
        );
        this.events.emit('flow.hard_deleted', {
          flowId: flow.flowId,
          organizationId: flow.organizationId,
          deletedAt: flow.standardFields?.deletedDate ?? null,
          retentionDays,
        });
        deleted++;
      } catch (err) {
        this.logger.error(`flow retention: failed to hard-delete flow ${flow.flowId}: ${(err as Error).message}`, (err as Error).stack);
      }
    }

    return { deleted };
  }
}
