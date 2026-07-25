import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { MoreThan, Repository } from 'typeorm';
import { Organization } from '@kineticflux/shared-dto';
import { DependencyGraphService } from '../services/dependencyGraph.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

// ASMISC-4: page the org list cursor-style rather than loading every org row
// into memory up front. Keeps the nightly job's working set bounded as the org
// count grows. Read at call time (not module-load) so ops can tune it without a
// restart. Default 200.
//
// Number(env)-fail-open sweep: the old `Number(env ?? '200') || 200` guarded
// against NaN (falsy) but NOT a negative value (`-1 || 200` stays `-1`, a
// truthy number) — a negative page size would reach the org-list query.
// requirePosIntEnv closes that gap too (min=1 by default).
function orgPageSize(): number {
  return requirePosIntEnv('DEPGRAPH_RECONCILE_ORG_PAGE_SIZE', process.env['DEPGRAPH_RECONCILE_ORG_PAGE_SIZE'], 200);
}

// svc-17-F1: nightly sweep duration is bounded by org count × flows per org.
// 4-hour TTL matches the artifact-retention pattern; if the sweep runs longer
// the lock auto-expires and the next replica can re-acquire on the next cron tick.
const LOCK_TTL_MS = 4 * 60 * 60 * 1000;
const LOCK_NAME = 'cron:depgraph-reconcile';

@Injectable()
export class DependencyGraphReconcilerSchedule {
  private readonly log = new Logger(DependencyGraphReconcilerSchedule.name);

  constructor(
    private readonly graph: DependencyGraphService,
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
    // svc-17-F1: leader lock prevents every svc replica running the full org
    // sweep concurrently on a multi-pod deployment. SharedModule is @Global(),
    // so no re-import in DependencyGraphModule is required.
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(process.env['DEPGRAPH_RECONCILE_CRON'] ?? CronExpression.EVERY_DAY_AT_3AM)
  async nightlyReconcile(): Promise<void> {
    // PATTERN-LEADERLOCK (svc-17-F1): acquire before touching any org. Without
    // the lock, all N replicas fire at 3AM and each pages through every org
    // concurrently — N× DB load and N× event-bus emissions (drift/reconcile
    // events double-count). `.catch(() => false)` skips the tick on Redis outage
    // rather than propagating an exception.
    const won = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.log.debug('depgraph.reconcile: did not acquire leader lock — skipping tick');
      return;
    }

    this.log.log('depgraph.reconcile: starting (leader lock acquired)');
    try {
      // Cursor pagination over organizationId (ASMISC-4): fetch a bounded page,
      // process it, then page past the last id. A slow org no longer forces the
      // whole org list to stay resident in memory.
      const pageSize = orgPageSize();
      let cursor: string | null = null;
      for (;;) {
        const page: Organization[] = await this.orgs.find({
          select: { organizationId: true },
          where: cursor ? { organizationId: MoreThan(cursor) } : {},
          order: { organizationId: 'ASC' },
          take: pageSize,
        });
        if (page.length === 0) break;
        for (const o of page) {
          try {
            const out = await this.graph.reconcileOrg(o.organizationId);
            this.log.log(`depgraph.reconcile.org_done org=${o.organizationId} flowsScanned=${out.flowsScanned} edgesAdded=${out.edgesAdded} edgesRemoved=${out.edgesRemoved} driftDetected=${out.driftDetected}`);
          } catch (err) {
            this.log.error(`depgraph.reconcile.org_failed org=${o.organizationId} error=${err instanceof Error ? err.message : String(err)}`);
          }
        }
        cursor = page[page.length - 1].organizationId;
        if (page.length < pageSize) break;
      }
    } finally {
      await this.leaderLock.release(LOCK_NAME);
    }
  }
}
