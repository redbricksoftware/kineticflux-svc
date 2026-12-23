import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, SuccessHeatmapCellDTO, SuccessHeatmapDTO } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ENDED_RUN_STATUSES } from './dashboardSql.js';

interface HeatmapRow {
  flowId: string;
  flow_name: string;
  bucket: string;
  total_runs: string;
  success_pct: string | null;
}

/** Max flows on the y-axis. */
const MAX_FLOWS = 12;
/** Fixed window length, in days. */
const WINDOW_DAYS = 30;

/**
 * Execution-success heatmap. Always last-30-days × per-flow regardless of the
 * dashboard time-range selector (the selector is greyed in the widget). Cells
 * are bucketed by calendar day in UTC and returned sparse — only flow/day
 * pairs with at least one run that ended, and only those runs count.
 *
 * Y-axis ordering: most-active flows first (by total runs over the window),
 * capped at MAX_FLOWS. The widget shows them in the order we return.
 */
@Injectable()
export class DashboardHeatmapService {
  constructor(@InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>) {}

  async get(organizationId: string, now: Date = new Date()): Promise<SuccessHeatmapDTO> {
    const windowStart = new Date(now.getTime() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

    const rows: HeatmapRow[] = await this.runsReadRepo.query(
      `WITH per_bucket AS (
         SELECT
           r."flowId"                                                                AS "flowId",
           f."name"                                                                   AS flow_name,
           to_char(date_trunc('day', r."enqueuedAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS bucket,
           COUNT(*)                                                                   AS total_runs,
           COUNT(*) FILTER (WHERE r."status" = 'SUCCEEDED') * 100.0
             / NULLIF(COUNT(*), 0)                                                    AS success_pct
         FROM "flow_runs" r
         JOIN "flows" f ON f."flowId" = r."flowId"
           AND f."deletedDate" IS NULL
         WHERE r."organizationId" = $1
           AND r."enqueuedAt" >= $2
           AND r."enqueuedAt" < $3
           AND r."status" IN ${ENDED_RUN_STATUSES}
         GROUP BY r."flowId", f."name", bucket
       ),
       top_flows AS (
         SELECT "flowId"
         FROM per_bucket
         GROUP BY "flowId"
         ORDER BY SUM(total_runs) DESC
         LIMIT $4
       )
       SELECT pb.*
       FROM per_bucket pb
       JOIN top_flows tf ON tf."flowId" = pb."flowId"
       ORDER BY pb."flowId", pb.bucket`,
      [organizationId, windowStart, now, MAX_FLOWS],
    );

    const flowIdsInOrder: string[] = [];
    const flowNames: Record<string, string> = {};
    const totalsByFlow = new Map<string, number>();
    const cells: SuccessHeatmapCellDTO[] = [];

    for (const r of rows) {
      const total = Number(r.total_runs);
      cells.push({
        flowId: r.flowId,
        bucket: r.bucket,
        successPct: r.success_pct == null ? 0 : Math.round(Number(r.success_pct) * 100) / 100,
        totalRuns: total,
      });
      flowNames[r.flowId] = r.flow_name;
      totalsByFlow.set(r.flowId, (totalsByFlow.get(r.flowId) ?? 0) + total);
    }

    flowIdsInOrder.push(...[...totalsByFlow.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id));

    return { flowIds: flowIdsInOrder, flowNames, cells };
  }
}
