import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DashboardKpisDTO, Flow, FlowRun, KpiValueDTO, TimeRangeENUM } from '@kineticflux/shared-dto';
import type { KpiDeltaDirection } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { BUILT_IN_VENDORS, ENDED_RUN_STATUSES } from './dashboardSql.js';
import { resolveDashboardWindow } from './dashboardWindow.util.js';

interface RunAggregateRow {
  succeeded: string;
  failed: string;
  ended: string;
  total: string;
  avg_latency_ms: string | null;
}

interface ActiveConnectorRow {
  vendor: string;
}

/**
 * Computes the KPI strip (active connectors / events-per-min / error-rate /
 * avg-latency / SLA-compliance) for the dashboard.
 *
 * All queries use the read replica. The current and previous windows are run
 * sequentially (cheap aggregates, ~30ms each on the new
 * `idx_flow_runs_org_enqueuedAt`). Active-connector counts are derived from
 * the published `flow_versions.data.nodes[*].componentId` per spec §11 Q6
 * option (a) (the v1 decision); §5 keeps the JSON path-based extraction in svc.
 * (Post the flow-versioning migration, the graph lives on `flow_versions.data`
 * — `flows.publishedVersionId` points at the runnable version.)
 */
@Injectable()
export class DashboardKpisService {
  constructor(
    @InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowsReadRepo: Repository<Flow>,
  ) {}

  async get(organizationId: string, range: TimeRangeENUM, now: Date = new Date()): Promise<DashboardKpisDTO> {
    const w = resolveDashboardWindow(range, now);

    const [curr, prev, currConnectors, prevConnectors] = await Promise.all([
      this.aggregateRuns(organizationId, w.windowStart, w.windowEnd),
      this.aggregateRuns(organizationId, w.prevWindowStart, w.prevWindowEnd),
      this.countActiveConnectors(organizationId, w.windowStart, w.windowEnd),
      this.countActiveConnectors(organizationId, w.prevWindowStart, w.prevWindowEnd),
    ]);

    const windowMs = w.windowEnd.getTime() - w.windowStart.getTime();
    const windowMinutes = windowMs / 60000;

    const currEvents = curr.total / windowMinutes;
    const prevEvents = prev.total / windowMinutes;

    const currErrorRate = curr.ended > 0 ? (curr.failed * 100) / curr.ended : 0;
    const prevErrorRate = prev.ended > 0 ? (prev.failed * 100) / prev.ended : 0;

    const currLatency = curr.avgLatencyMs ?? 0;
    const prevLatency = prev.avgLatencyMs ?? 0;

    // SLA compliance v1 = 100 - errorRatePct (no per-flow SLA targets yet).
    const currSla = 100 - currErrorRate;
    const prevSla = 100 - prevErrorRate;

    return {
      activeConnectors: this.delta(currConnectors, prevConnectors),
      eventsPerMin: this.delta(round2(currEvents), round2(prevEvents)),
      errorRatePct: this.delta(round2(currErrorRate), round2(prevErrorRate)),
      avgLatencyMs: this.delta(Math.round(currLatency), Math.round(prevLatency)),
      slaCompliancePct: this.delta(round2(currSla), round2(prevSla)),
      generatedAt: now.toISOString(),
      windowStart: w.windowStart.toISOString(),
      windowEnd: w.windowEnd.toISOString(),
    };
  }

  private async aggregateRuns(organizationId: string, start: Date, end: Date): Promise<{ succeeded: number; failed: number; ended: number; total: number; avgLatencyMs: number | null }> {
    const rows = await this.runsReadRepo.query<RunAggregateRow[]>(
      `SELECT
         COUNT(*) FILTER (WHERE r."status" = 'SUCCEEDED')                 AS succeeded,
         COUNT(*) FILTER (WHERE r."status" IN ('FAILED','TIMED_OUT'))     AS failed,
         COUNT(*) FILTER (WHERE r."status" IN ${ENDED_RUN_STATUSES})      AS ended,
         COUNT(*)                                                         AS total,
         AVG(EXTRACT(EPOCH FROM (r."finishedAt" - r."startedAt")) * 1000)
           FILTER (WHERE r."finishedAt" IS NOT NULL AND r."startedAt" IS NOT NULL) AS avg_latency_ms
       FROM "flow_runs" r
       WHERE r."organizationId" = $1
         AND r."enqueuedAt" >= $2
         AND r."enqueuedAt" < $3
         AND r."triggeredBy" <> 'TEMPLATE_TEST'`,
      [organizationId, start, end],
    );
    const row: RunAggregateRow = rows[0] ?? { succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null };
    return {
      succeeded: Number(row.succeeded),
      failed: Number(row.failed),
      ended: Number(row.ended),
      total: Number(row.total),
      avgLatencyMs: row.avg_latency_ms == null ? null : Number(row.avg_latency_ms),
    };
  }

  /**
   * Count distinct vendors appearing in `flow_versions.data.nodes[*].componentId`
   * (via `flows.publishedVersionId`) for active flows that had at least one run
   * in the window. We split componentId at the first '.' to get the vendor —
   * same convention as the rest of the codebase (see `FlowRunVertexResult.vendor`).
   *
   * INNER JOIN on `publishedVersionId` is correct: only published flows can
   * produce runs, so the EXISTS filter already implies a published version.
   *
   * Performance note: the LATERAL jsonb_array_elements + EXISTS correlation is
   * bounded by active published flows (typically small). A GIN index on
   * flow_versions(data) backs this scan (migration
   * FlowVersionsDataNodesGinIndex1780235873000, ASMISC-16). If it ever becomes
   * hot at scale, the heavier follow-up is to materialize the per-flow vendor
   * set into a side column on each publish event (avoids the per-load unnest).
   */
  private async countActiveConnectors(organizationId: string, start: Date, end: Date): Promise<number> {
    const rows: ActiveConnectorRow[] = await this.flowsReadRepo.query(
      `SELECT DISTINCT split_part(n->'data'->>'componentId', '.', 1) AS vendor
       FROM "flows" f
       INNER JOIN "flow_versions" v
         ON v."flowVersionId" = f."publishedVersionId"
        AND v."organizationId" = f."organizationId"
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(v."data"->'nodes', '[]'::jsonb)) AS n
       WHERE f."organizationId" = $1
         AND f."isActive" = true
         AND f."deletedDate" IS NULL
         AND n->'data'->>'componentId' IS NOT NULL
         AND split_part(n->'data'->>'componentId', '.', 1) NOT IN ${BUILT_IN_VENDORS}
         AND EXISTS (
           SELECT 1 FROM "flow_runs" r
           WHERE r."flowId" = f."flowId"
             AND r."organizationId" = $1
             AND r."enqueuedAt" >= $2
             AND r."enqueuedAt" < $3
             AND r."triggeredBy" <> 'TEMPLATE_TEST'
         )`,
      [organizationId, start, end],
    );
    // Filter out empty/null vendors that survive the split.
    return rows.filter((r) => r.vendor && r.vendor.length > 0).length;
  }

  private delta(current: number, previous: number): KpiValueDTO {
    if (previous === 0) {
      // No previous data: delta percentage is undefined, direction still computable.
      return { current, previous: 0, deltaPct: null, deltaDirection: directionFor(current - previous) };
    }
    const pct = ((current - previous) / previous) * 100;
    return { current, previous, deltaPct: round2(pct), deltaDirection: directionFor(current - previous) };
  }
}

function round2(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function directionFor(diff: number): KpiDeltaDirection {
  if (diff > 0) return 'UP';
  if (diff < 0) return 'DOWN';
  return 'FLAT';
}
