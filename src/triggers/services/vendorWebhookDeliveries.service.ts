import { HttpException, HttpStatus, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowVersion, type Trigger, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import { eventFilterSettings } from './connectorWebhookTriggers.js';
import { WebhookDeliveryService } from './webhookDelivery.service.js';
import { WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';

type Unverified = WebhookDeliveryResultENUM.SIGNATURE_INVALID | WebhookDeliveryResultENUM.ERROR;

/** One request to the address of a trigger. */
export interface VendorWebhookRequest {
  startedAt: number;
  sourceIp: string | null;
  userAgent: string | null;
}

export const vendorWebhookRequest = (req: Request): VendorWebhookRequest => ({
  startedAt: Date.now(),
  sourceIp: req.ip ?? null,
  userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
});

/**
 * What the ingresses of GitHub, Zendesk and Slack share with the general one: the published version
 * says which events start a run (svc-1001-03), and the author of the flow sees what became of an
 * event (svc-999-01).
 */
@Injectable()
export class VendorWebhookDeliveries {
  constructor(
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read') private readonly flowVersionsRead: Repository<FlowVersion>,
    private readonly deliveries: WebhookDeliveryService,
    private readonly ignored: WebhookIgnoredEvents,
  ) {}

  /** Where the event types are that the author selected. Refuses a trigger that is not in the published version, as the general address does (svc-1006-06). */
  async filterSettings(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null): Promise<Record<string, unknown>> {
    const { organizationId, flowId } = trigger;
    const flow = await this.flowsRead.findOne({ where: { flowId, organizationId }, select: { flowId: true, publishedVersionId: true } });
    const version = flow?.publishedVersionId ? await this.flowVersionsRead.findOne({ where: { flowVersionId: flow.publishedVersionId, organizationId }, select: { flowVersionId: true, data: true } }) : null;
    const step = version?.data?.nodes?.find((node) => node.id === trigger.vertexId);
    if (!step) {
      await this.refused(trigger, request, WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED, HttpStatus.NOT_FOUND, eventType, version ? 'Trigger vertex is not in the published flow version.' : 'Flow has no published version.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }
    return eventFilterSettings(step.data, trigger.config);
  }

  accepted(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null, flowRunId: string): Promise<void> {
    return this.deliveries.record({ ...this.row(trigger, request), result: WebhookDeliveryResultENUM.ACCEPTED, status: 200, flowRunId, eventType, verified: true });
  }

  ignore(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null): Promise<void> {
    return this.ignored.ignore({ ...this.row(trigger, request), eventType, verified: true });
  }

  /** A request that anybody can have sent. */
  refusedUnverified(trigger: Trigger, request: VendorWebhookRequest, result: Unverified, errorMessage: string): Promise<void> {
    return this.deliveries.record({ ...this.row(trigger, request), result, status: 401, flowRunId: null, errorMessage });
  }

  refused(trigger: Trigger, request: VendorWebhookRequest, result: WebhookDeliveryResultENUM, status: number, eventType: string | null, errorMessage: string): Promise<void> {
    return this.deliveries.record({ ...this.row(trigger, request), result, status, flowRunId: null, eventType, verified: true, errorMessage });
  }

  /** The event was verified and selected, and no run could be made of it. The vendor gets an error and may send it again. */
  failed(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null, err: unknown): Promise<void> {
    const status = err instanceof HttpException ? err.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    return this.refused(trigger, request, WebhookDeliveryResultENUM.ERROR, status, eventType, `Enqueue failed: ${(err as Error).message}`);
  }

  private row(trigger: Trigger, request: VendorWebhookRequest) {
    return {
      organizationId: trigger.organizationId,
      triggerId: trigger.triggerId,
      flowId: trigger.flowId,
      latencyMs: Date.now() - request.startedAt,
      sourceIp: request.sourceIp,
      userAgent: request.userAgent,
      // These ingresses have their own way to know a repeat. A second accepted row with the same hash is refused by the index of the general one.
      bodyHash: null,
      sigHeader: null,
    };
  }
}
