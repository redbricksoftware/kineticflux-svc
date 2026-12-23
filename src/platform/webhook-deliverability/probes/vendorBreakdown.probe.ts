import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { VendorRowDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { Repository } from 'typeorm';
import { EVENT_NOT_SELECTED } from '../../../triggers/services/webhookDeliveryResults.js';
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
    const rows = await withPlatformContext({ actorUserId: '__webhook_deliverability__', actorRole: 'PLATFORM_ADMIN' }, () =>
      this.repo.query<RawRow[]>(
        // CHALLENGE-AUDIT-TRAIL: a CHALLENGE row is a successfully-answered
        // vendor endpoint-ownership handshake, not a run-path delivery — it is
        // neither an acceptance nor a rejection in this dashboard's sense, so
        // it is excluded here rather than falling into "rejected" by the
        // catch-all else branch below (which would surface it as a vendor's
        // topRejectReason, actively misleading an operator).
        `SELECT "userAgent", result, count(*) AS n
           FROM webhook_deliveries
           WHERE direction = 'inbound'
             AND result::text NOT IN ('CHALLENGE', 'EVENT_NOT_SELECTED')
             AND "receivedAt" > now() - interval '24 hours'
           GROUP BY "userAgent", result`,
      ),
    );

    const buckets = new Map<string, Bucket>();
    for (const r of rows) {
      // Defense in depth alongside the SQL exclusion above: a CHALLENGE row
      // reaching this loop (a query regression, a mocked repo in a test) must
      // still not fall into the catch-all "rejected" arm below.
      if (r.result === WebhookDeliveryResultENUM.CHALLENGE || r.result === EVENT_NOT_SELECTED) continue;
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

function topRejectReason(counts: Map<WebhookDeliveryResultENUM, number>): WebhookDeliveryResultENUM | null {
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
