import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, Organization } from '@kineticflux/shared-dto';
import { PlatformDashboardDTO, PlatformDashboardThroughputBucketDTO, PlatformDashboardTopOrgRowDTO } from '../dto/platformDashboard.dto.js';

type Window = '24h' | '7d' | '30d';

function windowToInterval(w: Window): string {
  return ({ '24h': '24 hours', '7d': '7 days', '30d': '30 days' } as const)[w];
}

/** The same as on the dashboard of an organization. (svc-086-03) */
const HAS_FAILED = `r.status IN ('FAILED', 'TIMED_OUT')`;

@Injectable()
export class PlatformDashboardService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
  ) {}

  async getDashboard(input: { window: Window }): Promise<PlatformDashboardDTO> {
    const interval = windowToInterval(input.window);

    // SVC-BUG-214: startedAt is NULL until a worker claims the run — a run
    // that FAILED before being claimed (e.g. stale-QUEUED reconciliation)
    // never gets a startedAt, so a bare `startedAt >= NOW()-INTERVAL` predicate
    // is NULL-hostile and drops exactly the pre-execution failure class these
    // KPIs exist to surface. COALESCE(startedAt, enqueuedAt) folds those rows
    // back in using the only timestamp they have.
    //
    // SVC-PERF-057: flow_runs is PARTITION BY RANGE(enqueuedAt) (InitialSchema),
    // and Postgres partition pruning only understands a direct predicate on the
    // partition-key COLUMN — a COALESCE(...) expression is opaque to it. The
    // extra `r.enqueuedAt >= NOW() - INTERVAL` predicate below restores pruning.
    // Reusing the SAME interval as the correctness predicate is safe: a run
    // cannot sit QUEUED (unclaimed) indefinitely — runsReconciler auto-fails
    // any run stuck QUEUED past STALE_QUEUED_THRESHOLD_MS (10 minutes), so
    // enqueuedAt and COALESCE(startedAt, enqueuedAt) are never more than ~10
    // minutes apart, negligible against the smallest window (24h).
    const enqueuedWindow = `r.enqueuedAt >= NOW() - INTERVAL '${interval}'`;
    const activityWindow = `COALESCE(r.startedAt, r.enqueuedAt) >= NOW() - INTERVAL '${interval}' AND r.triggeredBy <> 'TEMPLATE_TEST'`;

    const bucket = input.window === '24h' ? 'hour' : 'day';

    // PERF-057: the KPI row, throughput buckets, top-orgs breakdown, and total
    // org count are four independent reads — run them concurrently instead of
    // four sequential awaits.
    const [kpiRow, totalOrgs, buckets, topOrgs] = await Promise.all([
      this.runs
        .createQueryBuilder('r')
        .select('COUNT(*)::int', 'runsTotal')
        .addSelect(`COUNT(*) FILTER (WHERE ${HAS_FAILED})::int`, 'runsFailed')
        .addSelect(`COUNT(DISTINCT r.organizationId)::int`, 'activeOrgs')
        .addSelect(`COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (r.finishedAt - r.startedAt)) * 1000), 0)::int`, 'runP95Ms')
        .where(activityWindow)
        .andWhere(enqueuedWindow)
        .getRawOne<{ runsTotal: number; runsFailed: number; activeOrgs: number; runP95Ms: number }>(),
      this.orgs.count(),
      this.runs
        .createQueryBuilder('r')
        .select(`date_trunc('${bucket}', COALESCE(r.startedAt, r.enqueuedAt))`, 'at')
        .addSelect(`COUNT(*) FILTER (WHERE r.status = 'SUCCEEDED')::int`, 'success')
        .addSelect(`COUNT(*) FILTER (WHERE ${HAS_FAILED})::int`, 'failure')
        .where(activityWindow)
        .andWhere(enqueuedWindow)
        .groupBy('1')
        .orderBy('1', 'ASC')
        .getRawMany<{ at: Date; success: number; failure: number }>(),
      this.runs
        .createQueryBuilder('r')
        .innerJoin(Organization, 'o', 'o.organizationId = r.organizationId')
        .select('o.organizationId', 'organizationId')
        .addSelect('o.name', 'name')
        .addSelect('o.externalOrgId', 'externalOrgId')
        .addSelect('COUNT(*)::int', 'runsTotal')
        .addSelect(`COUNT(*) FILTER (WHERE ${HAS_FAILED})::int`, 'runsFailed')
        .addSelect(`COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (r.finishedAt - r.startedAt)) * 1000), 0)::int`, 'runP95Ms')
        .where(activityWindow)
        .andWhere(enqueuedWindow)
        .groupBy('o.organizationId')
        .addGroupBy('o.name')
        .addGroupBy('o.externalOrgId')
        .orderBy('"runsTotal"', 'DESC')
        .limit(10)
        .getRawMany<PlatformDashboardTopOrgRowDTO>(),
    ]);

    return {
      kpis: {
        runsTotal: kpiRow?.runsTotal ?? 0,
        runsFailed: kpiRow?.runsFailed ?? 0,
        activeOrgs: kpiRow?.activeOrgs ?? 0,
        totalOrgs,
        runP95Ms: kpiRow?.runP95Ms ?? 0,
      },
      runsOverTime: buckets.map<PlatformDashboardThroughputBucketDTO>((b) => ({
        at: b.at.toISOString(),
        success: b.success,
        failure: b.failure,
      })),
      topOrgs,
    };
  }
}
