import { Injectable, Logger } from '@nestjs/common';
import { Processor, WorkerHost, OnWorkerEvent } from '@nestjs/bullmq';
import { Job } from 'bullmq';
import * as opentelemetry from '@opentelemetry/api';
import type { Counter } from '@opentelemetry/api';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { FlowRunVertexResultService } from '../../flowRunVertexResults/services/flowRunVertexResult.service.js';

export interface UsageRetryJobData {
  type: 'llm' | 'connector';
  body: Record<string, unknown>;
  orgId: string;
  flowRunId: string;
  vertexId: string;
  eventSeq?: number;
}

/**
 * BullMQ processor for the `usage-retry` queue.
 *
 * Re-POSTs failed usage events to token-svc. On successful LLM re-POST,
 * backfills `usageEventId` onto the FlowRunVertexResult row.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-24-metering-and-usage-alerts-design.md §4.5.4
 */
@Processor('usage-retry')
@Injectable()
export class UsageRetryProcessor extends WorkerHost {
  private readonly logger = new Logger(UsageRetryProcessor.name);
  private readonly meteringFailuresCounter: Counter;

  constructor(
    private readonly tokenSvc: TokenSvcClientService,
    private readonly vertexResultSvc: FlowRunVertexResultService,
  ) {
    super();
    const meter = opentelemetry.metrics.getMeter('kineticflux-svc');
    this.meteringFailuresCounter = meter.createCounter('kf_metering_failures_total', { description: 'Total metering event failures' });
  }

  async process(job: Job<UsageRetryJobData>): Promise<void> {
    const { type, body, orgId, flowRunId, vertexId, eventSeq } = job.data;

    if (type === 'llm') {
      const resp = await this.tokenSvc.recordUsageAdmin(body as never);
      if (resp.id && eventSeq !== undefined) {
        // Pass orgId so the backfill UPDATE is org-scoped at the DB layer (the
        // raw QueryBuilder bypasses the dev-only org-filter guard).
        await this.vertexResultSvc.setUsageEventId(orgId, flowRunId, vertexId, eventSeq, resp.id);
      }
      this.logger.log(`usage-retry LLM success`, { flowRunId, vertexId, usageEventId: resp.id });
    } else if (type === 'connector') {
      await this.tokenSvc.recordConnectorUsageAdmin(body as never);
      this.logger.log(`usage-retry connector success`, { flowRunId, vertexId });
    } else {
      this.logger.warn(`usage-retry unknown type: ${String(type)}; dropping job`);
    }
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<UsageRetryJobData> | undefined, err: Error): void {
    const data = job?.data;
    if (job && job.attemptsMade >= (job.opts?.attempts ?? 5)) {
      this.meteringFailuresCounter.add(1, { reason: 'retry_exhausted', type: data?.type ?? 'unknown', org_id: data?.orgId ?? '' });
      this.logger.error(`usage-retry job exhausted after ${job.attemptsMade} attempts`, { flowRunId: data?.flowRunId, vertexId: data?.vertexId, error: err.message });
    }
  }
}
