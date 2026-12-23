import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DashboardThroughputDTO, FlowRun, ThroughputBucketDTO, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { resolveDashboardWindow } from './dashboardWindow.util.js';

interface ThroughputRow {
  bucket_start: Date;
  success_count: string;
  error_count: string;
}

/**
 * Time-bucketed throughput series for the dashboard area chart.
 *
 * Uses Postgres `date_bin('<interval>', enqueuedAt, $epoch)` (Pg14+) so
 * buckets are stable regardless of when the query runs — `date_trunc` only
 * supports a fixed set of intervals and has alignment quirks for sub-hour
 * sizes.
 */
@Injectable()
export class DashboardThroughputService {
  constructor(@InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>) {}

  async get(organizationId: string, range: TimeRangeENUM, now: Date = new Date()): Promise<DashboardThroughputDTO> {
    const w = resolveDashboardWindow(range, now);

    const epoch = new Date(0); // Unix epoch — the date_bin alignment anchor.
    // Zero-fill via generate_series so every bucket in [windowStart, windowEnd) is
    // present even when no runs occurred. Without this, sparse data collapses the
    // chart's X-axis to the data extent and a "Last 30d" view can look like 5 days.
    const rows: ThroughputRow[] = await this.runsReadRepo.query(
      `WITH series AS (
         SELECT generate_series(
           date_bin($4::interval, $2::timestamptz, $5),
           date_bin($4::interval, $3::timestamptz - interval '1 microsecond', $5),
           $4::interval
         ) AS bucket_start
       )
       SELECT s.bucket_start                                                    AS bucket_start,
              COUNT(r.*) FILTER (WHERE r."status" = 'SUCCEEDED')                AS success_count,
              COUNT(r.*) FILTER (WHERE r."status" IN ('FAILED','TIMED_OUT'))    AS error_count
       FROM series s
       LEFT JOIN "flow_runs" r
         ON r."organizationId" = $1
        AND r."enqueuedAt" >= s.bucket_start
        AND r."enqueuedAt" <  s.bucket_start + $4::interval
        AND r."enqueuedAt" >= $2
        AND r."enqueuedAt" <  $3
        AND r."triggeredBy" <> 'TEMPLATE_TEST'
       GROUP BY s.bucket_start
       ORDER BY s.bucket_start`,
      [organizationId, w.windowStart, w.windowEnd, w.bucketInterval, epoch],
    );

    const buckets: ThroughputBucketDTO[] = rows.map((r) => ({
      bucketStart: (r.bucket_start instanceof Date ? r.bucket_start : new Date(r.bucket_start)).toISOString(),
      successCount: Number(r.success_count),
      errorCount: Number(r.error_count),
    }));

    return { buckets, bucketSizeSeconds: w.bucketSeconds };
  }
}
