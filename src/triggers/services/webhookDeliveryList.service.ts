import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, type WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import type { ListWebhookDeliveriesQueryDTO, WebhookDeliveryListDTO } from '../dto/webhookDeliveryList.dto.js';

/** What became of the events that a vendor sent to a trigger, for the author of the flow (svc-999-01). */
@Injectable()
export class WebhookDeliveryListService {
  constructor(@InjectRepository(WebhookDelivery, 'read') private readonly read: Repository<WebhookDelivery>) {}

  /** The caller has checked that the trigger is in the organization. */
  async list(organizationId: string, triggerId: string, { before, limit = 50 }: ListWebhookDeliveriesQueryDTO): Promise<WebhookDeliveryListDTO> {
    const [rows, unverified] = await Promise.all([
      this.read.query<Array<{ webhookDeliveryId: string; receivedAt: Date; result: WebhookDeliveryResultENUM; eventType: string | null; flowRunId: string | null }>>(
        `SELECT "webhookDeliveryId", "receivedAt", result, "eventType", "flowRunId"
           FROM "webhook_deliveries"
          WHERE "triggerId" = $1 AND "organizationId" = $2 AND verified
            AND ($3::uuid IS NULL OR ("receivedAt", "webhookDeliveryId") <
                 ((SELECT "receivedAt" FROM "webhook_deliveries" WHERE "webhookDeliveryId" = $3 AND "triggerId" = $1), $3::uuid))
          ORDER BY "receivedAt" DESC, "webhookDeliveryId" DESC
          LIMIT $4`,
        [triggerId, organizationId, before ?? null, limit + 1],
      ),
      this.read.query<Array<{ result: WebhookDeliveryResultENUM; count: number; last: Date }>>(
        `SELECT result, count(*)::int AS count, max("receivedAt") AS last
           FROM (SELECT result, "receivedAt" FROM "webhook_deliveries"
                  WHERE "triggerId" = $1 AND "organizationId" = $2 AND NOT verified AND "receivedAt" > now() - interval '24 hours'
                  ORDER BY "receivedAt" DESC LIMIT 1000) newest
          GROUP BY result ORDER BY last DESC`,
        [triggerId, organizationId],
      ),
    ]);
    const deliveries = rows.slice(0, limit).map((row) => ({ ...row, receivedAt: row.receivedAt.toISOString() }));
    return {
      deliveries,
      nextBefore: rows.length > limit ? deliveries[limit - 1].webhookDeliveryId : null,
      unverified: unverified.map(({ result, count, last }) => ({ result, count, lastReceivedAt: last.toISOString() })),
    };
  }
}
