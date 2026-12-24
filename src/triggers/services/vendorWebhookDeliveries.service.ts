import { HttpException, HttpStatus, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowVersion, type Trigger, WebhookDeliveryResultENUM } from '@kineticflux/shared-dto';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import { eventFilterSettings } from './connectorWebhookTriggers.js';
import { WebhookDeliveryService, type WonClaim } from './webhookDelivery.service.js';
import { WEBHOOK_DEDUP_WINDOW_MS } from './webhookReplay.constants.js';
import { WebhookIgnoredEvents } from './webhookIgnoredEvents.service.js';
import { liveGraph } from '../../flows/liveGraph.js';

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
  private readonly logger = new Logger(VendorWebhookDeliveries.name);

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
    const step = version?.data && liveGraph(version.data, { only: new Set([trigger.vertexId]) }).graph.nodes?.find((node) => node.id === trigger.vertexId);
    if (!step) {
      await this.refused(trigger, request, WebhookDeliveryResultENUM.TRIGGER_UNPUBLISHED, HttpStatus.NOT_FOUND, eventType, version ? 'Trigger vertex is not in the published flow version.' : 'Flow has no published version.');
      throw new UnauthorizedException({ error: 'unauthorized' });
    }
    return eventFilterSettings(step.data, trigger.config);
  }

  accepted(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null, flowRunId: string): Promise<void> {
    return this.deliveries.record({ ...this.row(trigger, request), result: WebhookDeliveryResultENUM.ACCEPTED, status: 200, flowRunId, eventType, verified: true });
  }

  /**
   * Reserves an event before its run is made, and says which row has it and which id the run must get. Null when the event has been accepted
   * before. After that, either `started` or `failed` with the id (svc-1007-01).
   */
  async claim(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null, vendorEventId: string | null): Promise<WonClaim | null> {
    const claim = await this.deliveries.claimAccepted({ ...this.row(trigger, request), eventType, vendorEventId, status: 200, dedupWindowMs: WEBHOOK_DEDUP_WINDOW_MS });
    return claim.won ? claim : null;
  }

  async started(claimId: string, request: VendorWebhookRequest, flowRunId: string): Promise<void> {
    try {
      await this.deliveries.attachRunToClaim(claimId, flowRunId, Date.now() - request.startedAt);
    } catch (err) {
      // The run exists: an error would make the vendor send the event again.
      this.logger.error(`Failed to stamp run ${flowRunId} onto webhook delivery ${claimId}: ${(err as Error).message}`);
    }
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
  async failed(trigger: Trigger, request: VendorWebhookRequest, eventType: string | null, err: unknown, claimId?: string): Promise<void> {
    const status = err instanceof HttpException ? err.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    if (claimId !== undefined) {
      try {
        await this.deliveries.releaseClaim(claimId, { result: WebhookDeliveryResultENUM.ERROR, status, latencyMs: Date.now() - request.startedAt, errorMessage: `Enqueue failed: ${(err as Error).message}` });
      } catch (releaseError) {
        this.logger.error(`Failed to release webhook delivery ${claimId}: ${(releaseError as Error).message}`);
      }
      return;
    }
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
