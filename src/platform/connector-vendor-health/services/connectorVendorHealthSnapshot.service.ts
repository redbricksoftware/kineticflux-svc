import { Injectable } from '@nestjs/common';
import type { ConnectorVendorHealthSnapshotDTO, VendorKpiDTO } from '@kineticflux/shared-dto/health/connectorVendorHealth.dto';
import { VendorBreakdownProbe } from '../probes/vendorBreakdown.probe.js';
import { RecentVendorFailuresProbe } from '../probes/recentVendorFailures.probe.js';

@Injectable()
export class ConnectorVendorHealthSnapshotService {
  constructor(
    private readonly vendors: VendorBreakdownProbe,
    private readonly failures: RecentVendorFailuresProbe,
  ) {}

  async build(): Promise<ConnectorVendorHealthSnapshotDTO> {
    const [vendors, recentFailures] = await Promise.all([
      this.vendors.probe(),
      this.failures.probe(),
    ]);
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
