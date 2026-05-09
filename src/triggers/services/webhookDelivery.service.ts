import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';

const ERROR_MESSAGE_MAX = 500;

export interface RecordDeliveryArgs {
  organizationId: string | null;
  triggerId: string | null;
  flowId: string | null;
  flowRunId: string | null;
  result: WebhookDeliveryResultENUM;
  status: number;
  receivedAt: Date;
  latencyMs: number | null;
  sourceIp: string | null;
  userAgent: string | null;
  bodyHash: string | null;
  sigHeader: string | null;
  errorMessage?: string | null;
}

/**
 * Append-only write path for `webhook_deliveries`. The service is fire-and
 * forget from the ingress controller's perspective — failures are logged but
 * never bubble up to the caller (we never want a busted audit-log insert to
 * 500 a webhook). Phase 3 adds list/query endpoints via a separate service.
 */
@Injectable()
export class WebhookDeliveryService {
  private readonly logger = new Logger(WebhookDeliveryService.name);

  constructor(
    @InjectRepository(WebhookDelivery) private readonly repo: Repository<WebhookDelivery>,
  ) {}

  async record(args: RecordDeliveryArgs): Promise<void> {
    try {
      const errorMessage = args.errorMessage
        ? args.errorMessage.slice(0, ERROR_MESSAGE_MAX)
        : null;
      // organizationId is non-nullable on the row; for NOT_FOUND on an unknown
      // trigger we log under the placeholder org "00000000-..." and rely on
      // the daily prune to keep these tidy. Better than dropping the audit.
      const organizationId = args.organizationId ?? '00000000-0000-0000-0000-000000000000';
      await this.repo.save(
        this.repo.create({
          organizationId,
          triggerId: args.triggerId,
          flowId: args.flowId,
          flowRunId: args.flowRunId,
          result: args.result,
          status: args.status,
          latencyMs: args.latencyMs,
          sourceIp: args.sourceIp,
          userAgent: args.userAgent,
          bodyHash: args.bodyHash,
          sigHeader: args.sigHeader,
          errorMessage,
        }),
      );
    } catch (err) {
      this.logger.error(
        `Failed to write WebhookDelivery row (result=${args.result}, status=${args.status}): ${(err as Error).message}`,
      );
    }
  }
}
