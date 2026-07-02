import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, MoreThan, Repository } from 'typeorm';
import { Queue } from 'bullmq';
import { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { UsageRetryJobData } from '../processors/usage-retry.processor.js';
import { isRunEventsConsumerEnabled } from '../runEvents.constants.js';

/**
 * Boot-time reconciler: finds FlowRunVertexResult rows with costMicros > 0
 * and usageEventId IS NULL within the last 24 hours and re-enqueues them for
 * retry. These are rows whose initial token-svc POST failed (e.g., token-svc
 * was temporarily down) and whose retry was never enqueued (pod crashed, etc.).
 *
 * Spec: meta/docs/superpowers/specs/2026-05-24-metering-and-usage-alerts-design.md §4.6
 */
@Injectable()
export class UsageRetryReconciler implements OnApplicationBootstrap {
  private readonly logger = new Logger(UsageRetryReconciler.name);

  constructor(
    @InjectRepository(FlowRunVertexResult, 'read')
    private readonly readRepo: Repository<FlowRunVertexResult>,
    @InjectQueue('usage-retry') private readonly usageRetryQueue: Queue,
    // svc-31-F4: tokenSvc was injected here but never used — the reconciler only
    // enqueues jobs; the actual token-svc POST happens in the processor.  Removed
    // to eliminate the dead DI coupling (the module no longer needs to provide it).
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (!isRunEventsConsumerEnabled()) {
      // Same gate as the consumer read loop: a metering-disabled replica (and
      // route-level e2e suites) must not scan for orphans and enqueue retries,
      // or a stray re-enqueued POST trips a nock-disabled token-svc.
      this.logger.log('UsageRetryReconciler skipped (RUN_EVENTS_CONSUMER_ENABLED=false)');
      return;
    }
    try {
      await this.reconcile();
    } catch (err) {
      // Non-fatal: log and continue. The next pod restart will retry.
      this.logger.warn(`UsageRetryReconciler boot scan failed: ${(err as Error).message}`);
    }
  }

  private async reconcile(): Promise<void> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // Cross-org by design: the reconciler sweeps all orgs to find orphaned rows.
    const orphans = await this.readRepo.find({
      where: {
        usageEventId: IsNull(),
        costMicros: MoreThan('0'),
        createdAt: MoreThan(cutoff),
      },
      select: {
        flowRunId: true,
        vertexId: true,
        organizationId: true,
        costMicros: true,
        eventSeq: true,
        modelSlug: true,
        providerSlug: true,
        inputTokens: true,
        outputTokens: true,
        cacheCreationTokens: true,
        cacheReadTokens: true,
        usageOccurredAt: true,
      },
    });

    const llmOrphans = orphans.filter((r) => BigInt(r.costMicros ?? '0') > 0n);

    if (llmOrphans.length === 0) return;

    this.logger.log(`UsageRetryReconciler found ${llmOrphans.length} orphaned LLM usage rows; enqueuing retries`);

    for (const row of llmOrphans) {
      // SVC-BUG-006: an aggregated multi-record (multi-model) vertex has
      // modelSlug/providerSlug set to null (aggregateUsageResults,
      // flowRunVertexResult.service.ts) because summed cross-model tokens
      // can't be faithfully re-priced under one model/provider. The sibling
      // 5-minute cron (usage-event-retry.schedule.ts) explicitly skips these
      // rows for the same reason — mirror that guard here so the boot-time
      // reconciler doesn't re-POST them to token-svc with an empty model/llm.
      if (!row.modelSlug || !row.providerSlug) {
        this.logger.warn(`UsageRetryReconciler skipping orphan flowRunId=${row.flowRunId} vertexId=${row.vertexId}: missing model/provider (aggregated multi-model row)`);
        continue;
      }
      try {
        const body = {
          orgId: row.organizationId,
          name: `flow-run:${row.vertexId}`,
          occurredAt: row.usageOccurredAt?.toISOString() ?? new Date().toISOString(),
          llm: row.providerSlug ?? '',
          model: row.modelSlug ?? '',
          inputTokens: String(row.inputTokens ?? 0),
          outputTokens: String(row.outputTokens ?? 0),
          cacheWriteTokens: String(row.cacheCreationTokens ?? 0),
          cacheReadTokens: String(row.cacheReadTokens ?? 0),
          idempotencyKey: `${row.flowRunId}:${row.vertexId}:${String(row.eventSeq)}`,
          metadata: { flowRunId: row.flowRunId, vertexId: row.vertexId },
        };
        const jobData: UsageRetryJobData = {
          type: 'llm',
          body,
          orgId: row.organizationId,
          flowRunId: row.flowRunId,
          vertexId: row.vertexId,
          // eventSeq is a Postgres bigint; TypeORM hydrates it as a string. Pass
          // it through verbatim — a Number() coercion would lose precision above
          // 2^53 and break the downstream backfill UPDATE (P0.3).
          eventSeq: String(row.eventSeq),
        };
        await this.usageRetryQueue.add('usage-retry', jobData, {
          delay: 5_000,
          attempts: 3,
          backoff: { type: 'exponential', delay: 30_000 },
          removeOnComplete: 100,
          removeOnFail: 100,
        });
      } catch (err) {
        this.logger.warn(`Failed to enqueue reconciler retry for flowRunId=${row.flowRunId} vertexId=${row.vertexId}: ${(err as Error).message}`);
      }
    }
  }
}
