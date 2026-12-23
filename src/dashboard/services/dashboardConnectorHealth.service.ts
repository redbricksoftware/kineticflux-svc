import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConnectorHealthDTO, ConnectorHealthStatusENUM, Flow, FlowRunVertexResult, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { BUILT_IN_VENDORS } from './dashboardSql.js';
import { resolveDashboardWindow } from './dashboardWindow.util.js';
import { IS_STEP_OF_WORK } from './stepsOfWork.const.js';

interface VendorAggregateRow {
  vendor: string;
  succeeded: string;
  failed: string;
  total: string;
}

interface ActiveVendorRow {
  vendor: string;
}

/**
 * Connector-health donut counts.
 *
 * Sources from `flow_run_vertex_results` (FRVR) — every row has `(vendor,
 * status, durationMs, createdAt)` already, so we get accurate per-vendor
 * health without the spec's §5 "first vendor in flowSnapshot" workaround.
 *
 * Active-vendor enumeration uses `flow_versions.data.nodes[*].componentId`
 * (joined to `flows` via `COALESCE(publishedVersionId, draftVersionId)`) for
 * the PAUSED detection ("vendor configured in some flow but no executions").
 * The COALESCE captures brand-new draft-only flows alongside published ones.
 */
@Injectable()
export class DashboardConnectorHealthService {
  constructor(
    @InjectRepository(FlowRunVertexResult, 'read') private readonly frvrReadRepo: Repository<FlowRunVertexResult>,
    @InjectRepository(Flow, 'read') private readonly flowsReadRepo: Repository<Flow>,
  ) {}

  async get(organizationId: string, range: TimeRangeENUM, now: Date = new Date()): Promise<ConnectorHealthDTO> {
    const w = resolveDashboardWindow(range, now);

    const [vendorRows, configuredVendorRows] = await Promise.all([this.aggregateByVendor(organizationId, w.windowStart, w.windowEnd), this.configuredVendors(organizationId, /* activeOnly */ false)]);

    const seenVendors = new Set<string>();
    let healthy = 0;
    let degraded = 0;
    let errored = 0;

    for (const row of vendorRows) {
      seenVendors.add(row.vendor);
      const total = Number(row.total);
      const failed = Number(row.failed);
      if (total === 0) continue;
      const errorRate = (failed * 100) / total;
      const band = bandFor(errorRate);
      if (band === ConnectorHealthStatusENUM.HEALTHY) healthy += 1;
      else if (band === ConnectorHealthStatusENUM.DEGRADED) degraded += 1;
      else errored += 1;
    }

    // PAUSED = configured in any flow but no executions in window.
    let paused = 0;
    for (const row of configuredVendorRows) {
      if (!seenVendors.has(row.vendor)) paused += 1;
    }

    const total = healthy + degraded + errored + paused;
    return { healthy, degraded, error: errored, paused, total };
  }

  /** Exposed so the connector-status table can reuse the aggregate. */
  async aggregateByVendor(organizationId: string, start: Date, end: Date): Promise<VendorAggregateRow[]> {
    // svc-17-F4: include FAILED_HANDLED in both numerator and denominator so
    // connectors that fail but are handled by an error-branch still surface
    // their true error rate.  Mirrors the dashboardConnectorStatus query.
    return this.frvrReadRepo.query(
      `SELECT
         v."vendor"                                                 AS vendor,
         COUNT(*) FILTER (WHERE v."status" = 'BUILT')               AS succeeded,
         COUNT(*) FILTER (WHERE v."status" IN ('FAILED','TIMED_OUT','FAILED_HANDLED')) AS failed,
         COUNT(*) FILTER (WHERE v."status" IN ('BUILT','FAILED','TIMED_OUT','FAILED_HANDLED')) AS total
       FROM "flow_run_vertex_results" v
       WHERE v."organizationId" = $1
         AND v."vendor" NOT IN ${BUILT_IN_VENDORS}
         AND v."createdAt" >= $2
         AND v."createdAt" < $3
         AND ${IS_STEP_OF_WORK}
       GROUP BY v."vendor"
       HAVING COUNT(*) FILTER (WHERE v."status" IN ('BUILT','FAILED','TIMED_OUT','FAILED_HANDLED')) > 0`,
      [organizationId, start, end],
    );
  }

  private async configuredVendors(organizationId: string, activeOnly: boolean): Promise<ActiveVendorRow[]> {
    return this.flowsReadRepo.query(
      `SELECT DISTINCT split_part(n->'data'->>'componentId', '.', 1) AS vendor
       FROM "flows" f
       INNER JOIN "flow_versions" v
         ON v."flowVersionId" = COALESCE(f."publishedVersionId", f."draftVersionId")
        AND v."organizationId" = f."organizationId"
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(v."data"->'nodes', '[]'::jsonb)) AS n
       WHERE f."organizationId" = $1
         AND f."deletedDate" IS NULL
         AND NOT f."isEphemeralTestRun"
         ${activeOnly ? 'AND f."isActive" = true' : ''}
         AND n->'data'->>'componentId' IS NOT NULL
         AND split_part(n->'data'->>'componentId', '.', 1) NOT IN ${BUILT_IN_VENDORS}
         AND length(split_part(n->'data'->>'componentId', '.', 1)) > 0`,
      [organizationId],
    );
  }
}

export function bandFor(errorRatePct: number): ConnectorHealthStatusENUM {
  if (errorRatePct < 1) return ConnectorHealthStatusENUM.HEALTHY;
  if (errorRatePct < 10) return ConnectorHealthStatusENUM.DEGRADED;
  return ConnectorHealthStatusENUM.ERROR;
}
