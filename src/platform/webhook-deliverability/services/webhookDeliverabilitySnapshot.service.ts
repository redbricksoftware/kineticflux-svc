import { Injectable } from '@nestjs/common';
import type { WebhookDeliverabilitySnapshotDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { InboundRollupProbe } from '../probes/inboundRollup.probe.js';
import { VendorBreakdownProbe } from '../probes/vendorBreakdown.probe.js';
import { OutboundDlqProbe } from '../probes/outboundDlq.probe.js';

@Injectable()
export class WebhookDeliverabilitySnapshotService {
  constructor(
    private readonly inbound: InboundRollupProbe,
    private readonly vendors: VendorBreakdownProbe,
    private readonly dlq: OutboundDlqProbe,
  ) {}

  async build(): Promise<WebhookDeliverabilitySnapshotDTO> {
    const [inbound, vendors, outboundDlq] = await Promise.all([
      this.inbound.probe(),
      this.vendors.probe(),
      this.dlq.probe(),
    ]);
    return {
      inboundKpi: inbound.kpi,
      inboundHourly: inbound.hourly,
      vendors,
      outboundDlq,
      snapshotAt: new Date().toISOString(),
    };
  }
}
