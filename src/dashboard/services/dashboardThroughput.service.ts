import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DashboardThroughputDTO, FlowRun, ThroughputBucketDTO, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { resolveDashboardWindow } from './dashboardWindow.util';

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
    const rows: ThroughputRow[] = await this.runsReadRepo.query(
      `SELECT
         date_bin($4::interval, r."enqueuedAt", $5)                  AS bucket_start,
         COUNT(*) FILTER (WHERE r."status" = 'SUCCEEDED')            AS success_count,
         COUNT(*) FILTER (WHERE r."status" IN ('FAILED','TIMED_OUT')) AS error_count
       FROM "flow_runs" r
       WHERE r."organizationId" = $1
         AND r."enqueuedAt" >= $2
         AND r."enqueuedAt" < $3
       GROUP BY 1
       ORDER BY 1`,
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
