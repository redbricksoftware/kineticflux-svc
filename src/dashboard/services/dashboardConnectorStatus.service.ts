import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConnectorStatusRowDTO, FlowRunVertexResult, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { bandFor } from './dashboardConnectorHealth.service.js';
import { BUILT_IN_VENDORS } from './dashboardSql.js';
import { resolveDashboardWindow } from './dashboardWindow.util.js';
import { IS_STEP_OF_WORK } from './stepsOfWork.const.js';

interface VendorStatusRow {
  vendor: string;
  succeeded: string;
  failed: string;
  total: string;
  p50_latency_ms: string | null;
}

/**
 * Per-vendor status table backing the dashboard's "Connector status" widget.
 *
 * Sources from `flow_run_vertex_results` (FRVR) so latency is per-vertex
 * (the right granularity for "Stripe call latency"), not per-run.
 *
 * Display name is currently the vendor slug — the dashboard doesn't yet have
 * a `Connector` catalog read path mounted. When that's wired, swap in the
 * catalog `displayName` here without changing the wire shape.
 */
@Injectable()
export class DashboardConnectorStatusService {
  constructor(@InjectRepository(FlowRunVertexResult, 'read') private readonly frvrReadRepo: Repository<FlowRunVertexResult>) {}

  async get(organizationId: string, range: TimeRangeENUM, now: Date = new Date()): Promise<ConnectorStatusRowDTO[]> {
    const w = resolveDashboardWindow(range, now);

    // svc-17-F4: FAILED_HANDLED (error caught by an error-branch) is included in
    // both the failure numerator and the total denominator.  A connector that
    // fails but is handled downstream still means the connector had an issue;
    // hiding it from the error-rate band causes the widget to read "green" for
    // flaky connectors that happen to be wrapped in error-handlers.
    const rows: VendorStatusRow[] = await this.frvrReadRepo.query(
      `SELECT
         v."vendor"                                                 AS vendor,
         COUNT(*) FILTER (WHERE v."status" = 'BUILT')               AS succeeded,
         COUNT(*) FILTER (WHERE v."status" IN ('FAILED','TIMED_OUT','FAILED_HANDLED')) AS failed,
         COUNT(*) FILTER (WHERE v."status" IN ('BUILT','FAILED','TIMED_OUT','FAILED_HANDLED')) AS total,
         PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY v."durationMs")
           FILTER (WHERE v."durationMs" IS NOT NULL AND v."status" IN ('BUILT','FAILED','TIMED_OUT','FAILED_HANDLED')) AS p50_latency_ms
       FROM "flow_run_vertex_results" v
       WHERE v."organizationId" = $1
         AND v."vendor" NOT IN ${BUILT_IN_VENDORS}
         AND v."createdAt" >= $2
         AND v."createdAt" < $3
         AND ${IS_STEP_OF_WORK}
       GROUP BY v."vendor"
       HAVING COUNT(*) FILTER (WHERE v."status" IN ('BUILT','FAILED','TIMED_OUT','FAILED_HANDLED')) > 0
       ORDER BY (COUNT(*) FILTER (WHERE v."status" IN ('FAILED','TIMED_OUT','FAILED_HANDLED')))::float
                / NULLIF(COUNT(*) FILTER (WHERE v."status" IN ('BUILT','FAILED','TIMED_OUT','FAILED_HANDLED')), 0) DESC NULLS LAST,
                v."vendor" ASC`,
      [organizationId, w.windowStart, w.windowEnd],
    );

    return rows.map((r) => {
      const total = Number(r.total);
      const failed = Number(r.failed);
      const errorRatePct = total > 0 ? (failed * 100) / total : 0;
      return {
        vendor: r.vendor,
        displayName: r.vendor, // pending catalog lookup — see class JSDoc.
        status: bandFor(errorRatePct),
        errorRatePct: Math.round(errorRatePct * 100) / 100,
        p50LatencyMs: r.p50_latency_ms == null ? null : Math.round(Number(r.p50_latency_ms)),
        totalRuns: total,
      };
    });
  }
}
