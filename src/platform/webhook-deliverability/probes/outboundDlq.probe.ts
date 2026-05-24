import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { OutboundDlqRowDTO } from '@kineticflux/shared-dto/dist/health/webhookDeliverability.dto';
import { Repository } from 'typeorm';
import { withPlatformContext } from '../../helpers/withPlatformContext';

type RawRow = {
  webhookDeliveryId: string;
  organizationId: string;
  organizationName: string | null;
  flowId: string | null;
  flowName: string | null;
  flowRunId: string | null;
  status: number;
  result: WebhookDeliveryResultENUM;
  errorMessage: string | null;
  receivedAt: Date;
};

@Injectable()
export class OutboundDlqProbe {
  constructor(
    @InjectRepository(WebhookDelivery, 'read')
    private readonly repo: Repository<WebhookDelivery>,
  ) {}

  async probe(): Promise<OutboundDlqRowDTO[]> {
    const rows = await withPlatformContext(
      { actorUserId: '__webhook_deliverability__', actorRole: 'PLATFORM_ADMIN' },
      async () =>
        this.repo.query(
          `SELECT d."webhookDeliveryId",
                  d."organizationId",
                  o.name AS "organizationName",
                  d."flowId",
                  f.name AS "flowName",
                  d."flowRunId",
                  d.status,
                  d.result,
                  d."errorMessage",
                  d."receivedAt"
           FROM webhook_deliveries d
           LEFT JOIN organizations o ON o."organizationId" = d."organizationId"
           LEFT JOIN flows f         ON f."flowId"         = d."flowId"
           WHERE d.direction = 'outbound'
             AND d.result <> 'ACCEPTED'
             AND d."receivedAt" > now() - interval '7 days'
           ORDER BY d."receivedAt" DESC
           LIMIT 50`,
        ) as Promise<RawRow[]>,
    );

    return rows.map((r) => ({
      webhookDeliveryId: r.webhookDeliveryId,
      organizationId: r.organizationId,
      organizationName: r.organizationName,
      flowId: r.flowId,
      flowName: r.flowName,
      flowRunId: r.flowRunId,
      status: r.status,
      result: r.result,
      errorMessage: r.errorMessage,
      receivedAt: new Date(r.receivedAt).toISOString(),
    }));
  }
}
