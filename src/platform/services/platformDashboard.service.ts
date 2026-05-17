import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, Organization } from '@kineticflux/shared-dto';
import {
  PlatformDashboardDTO,
  PlatformDashboardThroughputBucketDTO,
  PlatformDashboardTopOrgRowDTO,
} from '../dto/platformDashboard.dto';

type Window = '24h' | '7d' | '30d';

function windowToInterval(w: Window): string {
  return ({ '24h': '24 hours', '7d': '7 days', '30d': '30 days' } as const)[w];
}

@Injectable()
export class PlatformDashboardService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runs: Repository<FlowRun>,
    @InjectRepository(Organization, 'read') private readonly orgs: Repository<Organization>,
  ) {}

  async getDashboard(input: { window: Window }): Promise<PlatformDashboardDTO> {
    const interval = windowToInterval(input.window);

    const kpiRow = await this.runs
      .createQueryBuilder('r')
      .select('COUNT(*)::int', 'runsTotal')
      .addSelect(`COUNT(*) FILTER (WHERE r.status = 'FAILED')::int`, 'runsFailed')
      .addSelect(`COUNT(DISTINCT r.organizationId)::int`, 'activeOrgs')
      .addSelect(
        `COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (r.completedAt - r.startedAt)) * 1000), 0)::int`,
        'runP95Ms',
      )
      .where(`r.startedAt >= NOW() - INTERVAL '${interval}'`)
      .getRawOne<{ runsTotal: number; runsFailed: number; activeOrgs: number; runP95Ms: number }>();

    const totalOrgs = await this.orgs.count();

    const bucket = input.window === '24h' ? 'hour' : 'day';
    const buckets = await this.runs
      .createQueryBuilder('r')
      .select(`date_trunc('${bucket}', r.startedAt)`, 'at')
      .addSelect(`COUNT(*) FILTER (WHERE r.status = 'SUCCEEDED')::int`, 'success')
      .addSelect(`COUNT(*) FILTER (WHERE r.status = 'FAILED')::int`, 'failure')
      .where(`r.startedAt >= NOW() - INTERVAL '${interval}'`)
      .groupBy('1')
      .orderBy('1', 'ASC')
      .getRawMany<{ at: Date; success: number; failure: number }>();

    const topOrgs = await this.runs
      .createQueryBuilder('r')
      .innerJoin(Organization, 'o', 'o.organizationId = r.organizationId')
      .select('o.organizationId', 'organizationId')
      .addSelect('o.name', 'name')
      .addSelect('o.externalOrgId', 'externalOrgId')
      .addSelect('COUNT(*)::int', 'runsTotal')
      .addSelect(`COUNT(*) FILTER (WHERE r.status = 'FAILED')::int`, 'runsFailed')
      .addSelect(
        `COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (r.completedAt - r.startedAt)) * 1000), 0)::int`,
        'runP95Ms',
      )
      .where(`r.startedAt >= NOW() - INTERVAL '${interval}'`)
      .groupBy('o.organizationId')
      .addGroupBy('o.name')
      .addGroupBy('o.externalOrgId')
      .orderBy('"runsTotal"', 'DESC')
      .limit(10)
      .getRawMany<PlatformDashboardTopOrgRowDTO>();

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
