import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { VendorRowDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { Repository } from 'typeorm';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';
import { parseVendor } from '../helpers/parseVendor.js';
import { UNKNOWN_VENDOR } from '../vendorMap.const.js';

type RawRow = { userAgent: string | null; result: WebhookDeliveryResultENUM; n: string };

interface Bucket {
  total: number;
  accepted: number;
  rejected: number;
  rejectCounts: Map<WebhookDeliveryResultENUM, number>;
}

@Injectable()
export class VendorBreakdownProbe {
  constructor(
    @InjectRepository(WebhookDelivery, 'read')
    private readonly repo: Repository<WebhookDelivery>,
  ) {}

  async probe(): Promise<VendorRowDTO[]> {
    const rows = await withPlatformContext(
      { actorUserId: '__webhook_deliverability__', actorRole: 'PLATFORM_ADMIN' },
      async () =>
        this.repo.query(
          `SELECT "userAgent", result, count(*) AS n
           FROM webhook_deliveries
           WHERE direction = 'inbound'
             AND "receivedAt" > now() - interval '24 hours'
           GROUP BY "userAgent", result`,
        ) as Promise<RawRow[]>,
    );

    const buckets = new Map<string, Bucket>();
    for (const r of rows) {
      const vendor = parseVendor(r.userAgent);
      const n = Number(r.n);
      let bucket = buckets.get(vendor);
      if (!bucket) {
        bucket = { total: 0, accepted: 0, rejected: 0, rejectCounts: new Map() };
        buckets.set(vendor, bucket);
      }
      bucket.total += n;
      if (r.result === WebhookDeliveryResultENUM.ACCEPTED) {
        bucket.accepted += n;
      } else {
        bucket.rejected += n;
        bucket.rejectCounts.set(r.result, (bucket.rejectCounts.get(r.result) ?? 0) + n);
      }
    }

    const out: VendorRowDTO[] = Array.from(buckets.entries()).map(([vendor, b]) => ({
      vendor,
      total: b.total,
      accepted: b.accepted,
      rejected: b.rejected,
      topRejectReason: topRejectReason(b.rejectCounts),
    }));

    out.sort((a, b) => {
      const aUnknown = a.vendor === UNKNOWN_VENDOR ? 1 : 0;
      const bUnknown = b.vendor === UNKNOWN_VENDOR ? 1 : 0;
      if (aUnknown !== bUnknown) return aUnknown - bUnknown;
      if (a.total !== b.total) return b.total - a.total;
      return a.vendor.localeCompare(b.vendor);
    });

    return out;
  }
}

function topRejectReason(
  counts: Map<WebhookDeliveryResultENUM, number>,
): WebhookDeliveryResultENUM | null {
  if (counts.size === 0) return null;
  let best: WebhookDeliveryResultENUM | null = null;
  let bestN = -1;
  for (const [reason, n] of counts) {
    if (n > bestN || (n === bestN && best !== null && reason < best)) {
      best = reason;
      bestN = n;
    }
  }
  return best;
}
