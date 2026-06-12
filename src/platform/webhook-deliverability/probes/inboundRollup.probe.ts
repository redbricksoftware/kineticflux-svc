import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery } from '@kineticflux/shared-dto';
import type { InboundKpiDTO, InboundRollupBucketDTO } from '@kineticflux/shared-dto/health/webhookDeliverability.dto';
import { Repository } from 'typeorm';
import { withPlatformContext } from '../../helpers/withPlatformContext.js';

type RawRow = { hour: Date; isAccepted: boolean; n: string };

function truncateToHourUTC(d: Date): string {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours())).toISOString();
}

@Injectable()
export class InboundRollupProbe {
  constructor(
    @InjectRepository(WebhookDelivery, 'read')
    private readonly repo: Repository<WebhookDelivery>,
  ) {}

  async probe(): Promise<{ kpi: InboundKpiDTO; hourly: InboundRollupBucketDTO[] }> {
    const rows = await withPlatformContext({ actorUserId: '__webhook_deliverability__', actorRole: 'PLATFORM_ADMIN' }, () =>
      this.repo.query<RawRow[]>(
        // svc-29-F4: pin date_trunc to UTC via 'AT TIME ZONE UTC' so the SQL
        // bucket boundaries always match the JS UTC keys built below, regardless
        // of the DB session TimeZone setting.  Without this a non-UTC session TZ
        // can shift hour edges and cause rows near the boundary to fall into a
        // bucket key that does not exist in the JS map, silently dropping them
        // from the hourly chart.
        `SELECT date_trunc('hour', "receivedAt" AT TIME ZONE 'UTC') AS hour,
                  (result = 'ACCEPTED')             AS "isAccepted",
                  count(*)                          AS n
           FROM webhook_deliveries
           WHERE direction = 'inbound'
             AND "receivedAt" > now() - interval '24 hours'
           GROUP BY hour, "isAccepted"`,
      ),
    );

    const buckets = new Map<string, { accepted: number; rejected: number }>();
    const now = new Date();
    const topOfHour = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()));
    for (let i = 23; i >= 0; i--) {
      const ts = new Date(topOfHour.getTime() - i * 60 * 60 * 1000);
      buckets.set(ts.toISOString(), { accepted: 0, rejected: 0 });
    }

    let accepted = 0;
    let rejected = 0;
    for (const row of rows) {
      const key = truncateToHourUTC(new Date(row.hour));
      const bucket = buckets.get(key);
      const n = Number(row.n);
      if (row.isAccepted) accepted += n;
      else rejected += n;
      if (bucket) {
        if (row.isAccepted) bucket.accepted += n;
        else bucket.rejected += n;
      }
    }

    return {
      kpi: { total: accepted + rejected, accepted, rejected },
      hourly: Array.from(buckets.entries()).map(([hourStart, v]) => ({
        hourStart,
        accepted: v.accepted,
        rejected: v.rejected,
      })),
    };
  }
}
