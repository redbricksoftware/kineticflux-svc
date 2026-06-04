import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Flow, FlowRun, RunTerminalEventPayload, WebhookDelivery } from '@kineticflux/shared-dto';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

/**
 * Enriched payload that the dispatcher builds by combining the slim event
 * payload with FlowRun row data. Passed as BullMQ job data.
 */
export interface WebhookDeliveryJobData {
  deliveryId: string;
  flowRunId: string;
  flowId: string;
  organizationId: string;
  webhookUrl: string;
  webhookSecretRefId: string | null;
  body: {
    event: string;
    flowId: string;
    flowRunId: string;
    status: string;
    attempt: number;
    startedAt: string | null;
    finishedAt: string | null;
    durationMs: number | null;
    error: { code: string; message: string } | null;
    totalCostMicros: string;
    triggeredBy: string;
    timestamp: string;
  };
}

/**
 * Checks whether a flow has an outbound webhookUrl configured, and if so,
 * builds the delivery payload from the terminal FlowRun and enqueues a job
 * to the `webhooks-delivery` BullMQ queue.
 *
 * The event controller calls `dispatchIfConfigured` with the event name
 * (which encodes the terminal status) plus the slim RunTerminalEventPayload.
 */
@Injectable()
export class WebhookOutboundDispatcherService {
  private readonly log = new Logger(WebhookOutboundDispatcherService.name);

  constructor(
    @InjectRepository(Flow, 'read')
    private readonly flowRepo: Repository<Flow>,
    @InjectRepository(FlowRun, 'read')
    private readonly flowRunRepo: Repository<FlowRun>,
    @InjectRepository(WebhookDelivery)
    private readonly deliveryRepo: Repository<WebhookDelivery>,
    @InjectQueue('webhooks-delivery')
    private readonly queue: Queue,
    private readonly events: KFEventEmitterV2,
  ) {}

  async dispatchIfConfigured(eventName: string, payload: RunTerminalEventPayload): Promise<void> {
    const flow = await this.flowRepo.findOne({
      where: { flowId: payload.flowId, organizationId: payload.organizationId },
      select: {
        webhookUrl: true,
        webhookSecretRefId: true,
      },
    });

    if (!flow?.webhookUrl) return;

    // Look up the FlowRun to get timing/cost/attempt details
    const run = await this.flowRunRepo.findOne({
      where: { flowRunId: payload.flowRunId, organizationId: payload.organizationId },
      select: {
        status: true,
        startedAt: true,
        finishedAt: true,
        attempt: true,
        totalCostMicros: true,
        triggeredBy: true,
      },
    });

    const status = run?.status ?? eventNameToStatus(eventName);
    const startedAt = run?.startedAt ?? null;
    const finishedAt = run?.finishedAt ?? null;
    const durationMs = startedAt && finishedAt ? finishedAt.getTime() - startedAt.getTime() : null;

    const deliveryId = randomUUID();

    const jobPayload: WebhookDeliveryJobData = {
      deliveryId,
      flowRunId: payload.flowRunId,
      flowId: payload.flowId,
      organizationId: payload.organizationId,
      webhookUrl: flow.webhookUrl,
      webhookSecretRefId: flow.webhookSecretRefId,
      body: {
        event: 'run.terminal',
        flowId: payload.flowId,
        flowRunId: payload.flowRunId,
        status,
        attempt: run?.attempt ?? 1,
        startedAt: startedAt?.toISOString() ?? null,
        finishedAt: finishedAt?.toISOString() ?? null,
        durationMs,
        error: payload.errorMessage ? { code: payload.errorType ?? 'UNKNOWN', message: payload.errorMessage } : null,
        totalCostMicros: run?.totalCostMicros ?? '0',
        triggeredBy: run?.triggeredBy ?? 'UNKNOWN',
        timestamp: new Date().toISOString(),
      },
    };

    await this.queue.add('deliver', jobPayload, {
      jobId: deliveryId,
      attempts: 5,
      backoff: { type: 'exponential', delay: 2000 },
      removeOnComplete: { age: 86400 },
      removeOnFail: { age: 604800 },
    });

    this.log.log(`webhook delivery enqueued deliveryId=${deliveryId} flow=${payload.flowId} run=${payload.flowRunId}`);

    // Emit webhook.outbound.dispatched so downstream consumers (metrics, audit)
    // can observe every outbound delivery attempt.
    // SECURITY (audit W10): strip userinfo + query from the URL before emitting
    // to the event bus — webhook URLs can contain credentials
    // (e.g. https://user:pass@host/path or ?token=…). Emit only origin+pathname.
    let sanitizedWebhookUrl: string;
    try {
      const parsed = new URL(flow.webhookUrl);
      sanitizedWebhookUrl = parsed.origin + parsed.pathname;
    } catch {
      // Malformed URL — omit webhookUrl from the event rather than leaking anything.
      sanitizedWebhookUrl = '[invalid-url]';
    }
    await this.events.sendMessage('webhook.outbound.dispatched', {
      deliveryId,
      flowId: payload.flowId,
      flowRunId: payload.flowRunId,
      organizationId: payload.organizationId,
      webhookUrl: sanitizedWebhookUrl,
    });
  }
}

function eventNameToStatus(eventName: string): string {
  switch (eventName) {
    case 'run.completed':
      return 'SUCCEEDED';
    case 'run.failed':
      return 'FAILED';
    case 'run.timed_out':
      return 'TIMED_OUT';
    case 'run.cancelled':
      return 'CANCELLED';
    default:
      return 'UNKNOWN';
  }
}
