import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRunVertexResult, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { ConnectorVendorRowDTO } from '@kineticflux/shared-dto/health/connectorVendorHealth.dto';
import { Repository } from 'typeorm';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';
import { BUILT_IN_NAMESPACES } from '../builtInNamespaces.const.js';
import { topErrorReason } from '../helpers/topErrorReason.js';

type RawRow = {
  vendor: string;
  status: VertexResultStatusENUM;
  error_code: string | null;
  error_type: string | null;
  n: string;
};

interface Bucket {
  total: number;
  succeeded: number;
  failed: number;
  failedHandled: number;
  timedOut: number;
  errorCounts: Map<string, number>;
}

@Injectable()
export class VendorBreakdownProbe {
  constructor(
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly repo: Repository<FlowRunVertexResult>,
  ) {}

  async probe(): Promise<ConnectorVendorRowDTO[]> {
    const rows = await withPlatformContext({ actorUserId: '__connector_vendor_health__', actorRole: 'PLATFORM_ADMIN' }, () =>
      this.repo.query<RawRow[]>(
        `SELECT vendor,
                  status,
                  error ->> 'code'      AS error_code,
                  error ->> 'errorType' AS error_type,
                  count(*)              AS n
           FROM flow_run_vertex_results
           WHERE vendor <> ALL($1) -- which leaves a NULL out as well
             AND "createdAt" > now() - interval '24 hours'
             -- Not the steps of template tests; they stay when the run of the test is deleted (svc-1024-05).
             -- No run goes on for a month; without a limit Postgres would read all runs there are.
             AND "flowRunId" IN (
               SELECT fr."flowRunId" FROM flow_runs fr
               WHERE fr."enqueuedAt" > now() - interval '31 days' AND fr."triggeredBy" <> 'TEMPLATE_TEST')
           GROUP BY vendor, status, error_code, error_type`,
        [BUILT_IN_NAMESPACES],
      ),
    );

    const buckets = new Map<string, Bucket>();
    for (const r of rows) {
      const n = Number(r.n);
      let bucket = buckets.get(r.vendor);
      if (!bucket) {
        bucket = {
          total: 0,
          succeeded: 0,
          failed: 0,
          failedHandled: 0,
          timedOut: 0,
          errorCounts: new Map(),
        };
        buckets.set(r.vendor, bucket);
      }
      bucket.total += n;
      switch (r.status) {
        case VertexResultStatusENUM.BUILT:
          bucket.succeeded += n;
          break;
        case VertexResultStatusENUM.FAILED:
          bucket.failed += n;
          break;
        case VertexResultStatusENUM.FAILED_HANDLED:
          bucket.failedHandled += n;
          break;
        case VertexResultStatusENUM.TIMED_OUT:
          bucket.timedOut += n;
          break;
        default:
          // Other statuses (CACHED / SKIPPED) aren't vendor calls; ignore.
          // They still contribute to GROUP BY rows, but they don't roll up
          // into any specific counter. Subtract them off total so the
          // success/fail counters sum cleanly.
          bucket.total -= n;
          continue;
      }
      if (r.status !== VertexResultStatusENUM.BUILT) {
        const key = r.error_code ?? r.error_type;
        if (key !== null && key !== undefined) {
          bucket.errorCounts.set(key, (bucket.errorCounts.get(key) ?? 0) + n);
        }
      }
    }

    const out: ConnectorVendorRowDTO[] = Array.from(buckets.entries()).map(([vendor, b]) => {
      const errs = b.failed + b.failedHandled + b.timedOut;
      return {
        vendor,
        total: b.total,
        succeeded: b.succeeded,
        failed: b.failed,
        failedHandled: b.failedHandled,
        timedOut: b.timedOut,
        errorRate: b.total === 0 ? 0 : errs / b.total,
        topErrorCode: topErrorReason(b.errorCounts),
      };
    });

    out.sort((a, b) => {
      if (a.total !== b.total) return b.total - a.total;
      return a.vendor.localeCompare(b.vendor);
    });

    return out;
  }
}
