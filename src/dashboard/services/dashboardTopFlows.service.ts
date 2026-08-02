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
 * Statuses that represent a finished run whose outcome is attributable to the
 * FLOW (SVC-BUG-101). Deliberately excludes:
 *   - QUEUED / RUNNING — not finished; counting them as "not a success" made a
 *     high-volume flow with many in-flight runs read as failing (50 in-flight +
 *     50 succeeded showed "50% success"), understating success worst exactly
 *     where the widget matters most.
 *   - CANCELLED — a user action, not a flow outcome; charging it against the
 *     flow's success rate penalizes the operator for their own cancel.
 * TIMED_OUT stays IN: a run that blew its budget is a genuine flow failure, and
 * this matches the sibling vertex-level KPIs (dashboardConnectorStatus/Health
 * both use the terminal set `BUILT/FAILED/TIMED_OUT/FAILED_HANDLED`).
 */
const TERMINAL_OUTCOME_STATUSES = "('SUCCEEDED','FAILED','TIMED_OUT')";

/**
 * "Top flows by volume + success rate" widget data.
 *
 * Per spec §5.6 — orders by total run count desc, capped by `limit`. The svc
 * controller validates `limit` (default 10, max 50).
 *
 * `totalRuns` remains the raw volume (every run enqueued in the window — that
 * IS the "by volume" ordering key); only `successPct`'s denominator narrows to
 * terminal outcomes.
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
           / NULLIF(COUNT(*) FILTER (WHERE r."status" IN ${TERMINAL_OUTCOME_STATUSES}), 0) AS success_pct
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
      // NULL = the group has runs but NONE of them reached a terminal outcome
      // yet (all QUEUED/RUNNING/CANCELLED). SVC-QUAL-113 called this branch
      // unreachable under the old COUNT(*) denominator — narrowing the
      // denominator (SVC-BUG-101) makes it genuinely reachable. 0 is what the
      // old formula already produced for that flow (0 successes / N runs), and
      // `TopFlowsRowDTO.successPct` is a non-nullable number, so the display
      // value is unchanged for that case while every PARTIALLY-terminal flow
      // now reports an honest rate.
      successPct: r.success_pct == null ? 0 : Math.round(Number(r.success_pct) * 100) / 100,
    }));
  }
}
