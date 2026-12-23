import { Injectable } from '@nestjs/common';
import type { ConnectorVendorHealthSnapshotDTO, VendorKpiDTO } from '@kineticflux/shared-dto/health/connectorVendorHealth.dto';
import { VendorBreakdownProbe } from '../probes/vendorBreakdown.probe.js';
import { RecentVendorFailuresProbe } from '../probes/recentVendorFailures.probe.js';

/** Shorter than the 30 seconds after which the page asks again. (svc-080-04) */
const SHARED_FOR_MS = 20_000;

@Injectable()
export class ConnectorVendorHealthSnapshotService {
  private shared?: { since: number; snapshot: Promise<ConnectorVendorHealthSnapshotDTO> };

  constructor(
    private readonly vendors: VendorBreakdownProbe,
    private readonly failures: RecentVendorFailuresProbe,
  ) {}

  /** One answer for everybody who looks at the page, instead of the same two queries for each. */
  build(): Promise<ConnectorVendorHealthSnapshotDTO> {
    if (this.shared && Date.now() - this.shared.since < SHARED_FOR_MS) return this.shared.snapshot;
    const shared = { since: Date.now(), snapshot: this.query() };
    this.shared = shared;
    shared.snapshot.catch(() => {
      if (this.shared === shared) this.shared = undefined;
    });
    return shared.snapshot;
  }

  private async query(): Promise<ConnectorVendorHealthSnapshotDTO> {
    const [vendors, recentFailures] = await Promise.all([this.vendors.probe(), this.failures.probe()]);
    const kpi = this.deriveKpi(vendors);
    return {
      kpi,
      vendors,
      recentFailures,
      snapshotAt: new Date().toISOString(),
    };
  }

  private deriveKpi(vendors: Array<{ total: number; failed: number; failedHandled: number; timedOut: number }>): VendorKpiDTO {
    let totalCalls = 0;
    let totalErrors = 0;
    for (const v of vendors) {
      totalCalls += v.total;
      totalErrors += v.failed + v.failedHandled + v.timedOut;
    }
    return {
      totalCalls,
      totalErrors,
      errorRate: totalCalls === 0 ? 0 : totalErrors / totalCalls,
    };
  }
}
