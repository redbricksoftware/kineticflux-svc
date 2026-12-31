import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RUN_QUEUE_BY_TIER, RUN_QUEUE_NAMES, type RunPriorityTierENUM } from '@kineticflux/shared-dto';
import type { QueueDepthDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import type { Repository } from 'typeorm';

export type QueueCounts = Pick<QueueDepthDTO, 'name' | 'wait' | 'active' | 'delayed' | 'failed'>;
type CountRow = Omit<QueueCounts, 'name'> & { tier: RunPriorityTierENUM };

/** Runs of an agent are in no queue: svc hands them out. */
const CLOUD = `r."executionTargetAgentId" IS NULL`;

/**
 * How many runs of each tier wait, run and have failed. The database is the queue, so it is asked.
 *
 * `failed` and `completedLastHour` go by the time at which a run was queued, for that is what the table is partitioned and
 * indexed by: a run that took longer than the time in question does not count.
 */
@Injectable()
export class QueueDepthProbe {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
    private readonly completedScanCeiling: number,
  ) {}

  async counts(): Promise<QueueCounts[]> {
    const rows = await this.runs.query<CountRow[]>(
      `/* @cross-org: platform-wide counts */
       SELECT t.tier,
              COALESCE(w.wait, 0) AS wait, COALESCE(w.delayed, 0) AS delayed, COALESCE(a.active, 0) AS active, COALESCE(f.failed, 0) AS failed
         FROM unnest(enum_range(NULL::run_priority_tier_enum)) t(tier)
         LEFT JOIN (SELECT r."priorityTier" AS tier, (count(*) FILTER (WHERE COALESCE(r."retryAvailableAt", r."enqueuedAt") <= now()))::int AS wait,
                           (count(*) FILTER (WHERE COALESCE(r."retryAvailableAt", r."enqueuedAt") > now()))::int AS delayed
                      FROM "flow_runs" r WHERE r."status" = 'QUEUED' AND ${CLOUD} GROUP BY 1) w ON w.tier = t.tier
         LEFT JOIN (SELECT r."priorityTier" AS tier, count(*)::int AS active FROM "flow_runs" r WHERE r."status" = 'RUNNING' AND ${CLOUD} GROUP BY 1) a ON a.tier = t.tier
         LEFT JOIN (SELECT r."priorityTier" AS tier, count(*)::int AS failed FROM "flow_runs" r
                     WHERE r."status" IN ('FAILED', 'TIMED_OUT') AND ${CLOUD} AND r."enqueuedAt" > now() - interval '1 day' GROUP BY 1) f ON f.tier = t.tier`,
    );
    const byName = new Map(rows.map(({ tier, wait, active, delayed, failed }) => [RUN_QUEUE_BY_TIER[tier], { wait, active, delayed, failed }]));
    return RUN_QUEUE_NAMES.map((name) => ({ name, ...(byName.get(name) ?? { wait: 0, active: 0, delayed: 0, failed: 0 }) }));
  }

  async probe(): Promise<QueueDepthDTO[]> {
    const [counts, completed] = await Promise.all([
      this.counts(),
      this.runs.query<Array<{ tier: RunPriorityTierENUM; completed: number }>>(
        `/* @cross-org: platform-wide counts */
         SELECT x."priorityTier" AS tier, count(*)::int AS completed
           FROM unnest(enum_range(NULL::run_priority_tier_enum)) t(tier)
          CROSS JOIN LATERAL (SELECT r."priorityTier" FROM "flow_runs" r
                               WHERE r."status" = 'SUCCEEDED' AND ${CLOUD} AND r."priorityTier" = t.tier AND r."enqueuedAt" > now() - interval '1 hour'
                               ORDER BY r."enqueuedAt" DESC LIMIT $1) x
          GROUP BY 1`,
        [this.completedScanCeiling],
      ),
    ]);
    const completedOf = new Map(completed.map((row) => [RUN_QUEUE_BY_TIER[row.tier], row.completed]));
    return counts.map((count) => {
      const completedLastHour = completedOf.get(count.name) ?? 0;
      return { ...count, completedLastHour, completedLastHourCappedAt500: completedLastHour >= this.completedScanCeiling };
    });
  }
}
