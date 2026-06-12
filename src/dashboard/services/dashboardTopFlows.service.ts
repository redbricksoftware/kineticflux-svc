import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, TimeRangeENUM, TopFlowsRowDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { resolveDashboardWindow } from './dashboardWindow.util.js';

interface TopFlowsRow {
  flowId: string;
  flow_name: string;
  total_runs: string;
  success_pct: string | null;
}

/**
 * "Top flows by volume + success rate" widget data.
 *
 * Per spec §5.6 — orders by total run count desc, capped by `limit`. The svc
 * controller validates `limit` (default 10, max 50).
 */
@Injectable()
export class DashboardTopFlowsService {
  constructor(@InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>) {}

  async get(organizationId: string, range: TimeRangeENUM, limit = 10, now: Date = new Date()): Promise<TopFlowsRowDTO[]> {
    const w = resolveDashboardWindow(range, now);

    const rows: TopFlowsRow[] = await this.runsReadRepo.query(
      `SELECT
         r."flowId"                                              AS "flowId",
         f."name"                                                AS flow_name,
         COUNT(*)                                                AS total_runs,
         COUNT(*) FILTER (WHERE r."status" = 'SUCCEEDED') * 100.0
           / NULLIF(COUNT(*), 0)                                 AS success_pct
       FROM "flow_runs" r
       JOIN "flows" f ON f."flowId" = r."flowId"
         AND f."deletedDate" IS NULL
       WHERE r."organizationId" = $1
         AND r."enqueuedAt" >= $2
         AND r."enqueuedAt" < $3
       GROUP BY r."flowId", f."name"
       ORDER BY total_runs DESC, f."name" ASC
       LIMIT $4`,
      [organizationId, w.windowStart, w.windowEnd, limit],
    );

    return rows.map((r) => ({
      flowId: r.flowId,
      flowName: r.flow_name,
      totalRuns: Number(r.total_runs),
      successPct: r.success_pct == null ? 0 : Math.round(Number(r.success_pct) * 100) / 100,
    }));
  }
}
